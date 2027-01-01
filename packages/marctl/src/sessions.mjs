import { MarctlError } from './errors.mjs';
import { watchCommand, prepareWorkCommand } from './work-args.mjs';
import { commands } from './session-commands.mjs';
import { prepareAgentNetworkRequest, prepareSessionRequest } from './session-prepare.mjs';
import { waitForSessionRun } from './session-wait.mjs';
import { citation } from './session-citation.mjs';
import { searchSessionHistory } from './session-search.mjs';

export function isSessionWrite(action) {
  return commands[action]?.write === true || action === 'subscribe' || action === 'unsubscribe';
}

export async function runSessionCommand({
  args,
  client,
  env,
  stdin,
  WebSocketClass,
  translate,
  signal
}) {
  const address = args.cite
    ? (args.target ?? { nodeId: env.MAR_CTL_NODE_ID, workspaceId: env.MAR_CTL_WORKSPACE_ID })
    : undefined;
  if (args.action === 'history' && args.runner)
    return client.sessionCommand({
      action: 'history.start',
      workspaceTarget: args.target,
      runner: args.runner,
      clientMessageId: args.clientMessageId
    });
  const special = await prepareWorkCommand(args, stdin);
  if (special)
    return submit({ action: 'collaboration', command: special }, special.clientMessageId);
  args = { ...args, ...(args.images === undefined ? {} : { images: [...args.images] }) };
  if (args.target && !args.wake) {
    // Never carry a local session or parent ID across workspaces. Include selectors only
    // in the signed-context request; the Server verifies both ends before dispatch.
    env = {};
    const transport = client;
    client = {
      sessionCommand: (command, options) =>
        transport.sessionCommand({ ...command, workspaceTarget: args.target }, options)
    };
  }
  if (args.action === 'search') {
    const page = await searchSessionHistory({ args, client, env, translate, signal });
    if (!args.cite) return page;
    const hit = page.matches[args.cite - 1];
    if (!hit)
      return {
        reference: null,
        available: page.matches.length,
        partial: page.partial,
        truncated: page.truncated
      };
    const { snippet } = hit;
    return {
      reference: citation(
        address,
        hit.sessionId,
        hit.title,
        hit,
        args.excerpt ? snippet.before + snippet.match + snippet.after : undefined
      ),
      partial: page.partial,
      truncated: page.truncated
    };
  }
  const targeted = commands[args.action].target !== 'workspace';
  const sessionId =
    args.sessionId ??
    (commands[args.action].target === 'current' ? env.MAR_CTL_SESSION_ID : undefined);
  if (targeted && !sessionId && commands[args.action].target !== 'optional')
    throw new MarctlError(translate('errors.sessionContextRequired'), {
      code: 'MARCTL_SESSION_CONTEXT_REQUIRED'
    });
  if (args.cite === 'session') {
    const { session } = await client.sessionCommand({ action: 'show', sessionId });
    if (session?.id !== sessionId)
      throw new MarctlError(translate('errors.serverInvalidJson'), {
        code: 'MARCTL_RESPONSE_INVALID'
      });
    return { reference: citation(address, sessionId, session.title) };
  }
  if (args.action === 'wait' && args.runId !== undefined)
    return waitForSessionRun({
      client,
      sessionId,
      runId: args.runId,
      timeoutMs: args.timeoutMs ?? 30000,
      until: args.until,
      WebSocketClass,
      translate,
      signal
    });
  const network = commands[args.action].network;
  const body = network
    ? await prepareAgentNetworkRequest({ args, stdin, translate, sessionId })
    : await prepareSessionRequest({ args, env, stdin, translate, sessionId, targeted });
  if (args.cite) {
    const hit = await client.sessionCommand(
      { ...body, cite: args.cite === 'anchor' ? true : Number(args.cite) },
      { timeoutMs: 35000 }
    );
    return {
      ...(args.query === undefined ? {} : { queryMatched: hit.queryMatched }),
      reference: citation(
        address,
        sessionId,
        hit.title,
        args.messageRef ? { ...hit, messageRef: args.messageRef } : hit
      )
    };
  }
  const id = network ? body.command.input.clientMessageId : body.clientMessageId;
  return submit(
    args.wake ? { action: 'collaboration', command: watchCommand(args, body.command.input) } : body,
    id
  );

  async function submit(body, clientMessageId) {
    try {
      const requestedWait = args.timeoutMs ?? 30000;
      const effectiveWait = requestedWait === 0 ? 0 : Math.max(10000, requestedWait);
      const result = await client.sessionCommand(
        body,
        args.action === 'wait'
          ? { timeoutMs: effectiveWait + 10000, signal }
          : body.action === 'history.window'
            ? { timeoutMs: 35_000 }
            : undefined
      );
      if (
        args.action === 'send' &&
        result?.message?.status === 'unknown' &&
        args.target &&
        clientMessageId
      )
        return { ...result, clientMessageId, recovery: recoveryArgs(args, clientMessageId) };
      if (body.action === 'collaboration') {
        if (result?.duplicate && result.bound === false && !result.settled && clientMessageId)
          return { ...result, recovery: recoveryArgs(args, clientMessageId) };
        return result;
      }
      return {
        ...result,
        ...(typeof result?.session?.id === 'string' ? { sessionId: result.session.id } : {}),
        ...(typeof result?.run?.id === 'string' ? { runId: result.run.id } : {}),
        ...(clientMessageId === undefined ? {} : { clientMessageId })
      };
    } catch (error) {
      if (clientMessageId !== undefined) error.clientMessageId = clientMessageId;
      if (
        isSessionWrite(args.action) &&
        ['MARCTL_REQUEST_TIMEOUT', 'MARCTL_SERVER_UNREACHABLE', 'MARCTL_RESPONSE_INVALID'].includes(
          error.code
        )
      ) {
        error.code = 'MARCTL_OUTCOME_UNKNOWN';
        error.message = translate('errors.sessionOutcomeUnknown');
      }
      if (sessionExitCode(error) === 6) error.recovery = recoveryArgs(args, clientMessageId);
      throw error;
    }
  }
}
// Return argv, not an interpolated shell command: IDs are opaque user input.
export function recoveryArgs(args, id) {
  if (
    !args?.target ||
    !id ||
    !['start', 'send'].includes(args.action) ||
    (args.action === 'send' && args.message === undefined && args.messageFile === undefined)
  )
    return;
  return [
    'marctl',
    'agents',
    'history',
    '--node',
    args.target.nodeId,
    '--workspace',
    args.target.workspaceId,
    ...(args.action === 'start' ? ['--runner', args.runner] : ['--session', args.sessionId]),
    '--input',
    id,
    '--json'
  ];
}
// Keep completed steps in stdout even when another step lost its acknowledgement.
export function sessionResultExitCode(action, result) {
  if (action === 'send' && result?.message?.status === 'unknown') return 6;
  if (action === 'stop' && result?.cancel?.status === 'unknown') return 6;
  return 0;
}
export function sessionExitCode(error) {
  // The hosted relay carries the public error code but no HTTP status.
  if (
    ['MARCTL_SESSION_INPUT_INVALID', 'MAR_AGENT_TOOL_INPUT_INVALID', 'USER_INPUT_INVALID'].includes(
      error.code
    )
  )
    return 2;
  if (
    [401, 403].includes(error.statusCode) ||
    ['RESOURCE_ACCESS_DENIED', 'NODE_ACCESS_DENIED', 'WORKSPACE_ACCESS_DENIED'].includes(error.code)
  )
    return 3;
  if (error.code?.includes('UNSUPPORTED')) return 4;
  if (
    [
      'MARCTL_WAIT_TIMEOUT',
      'MARCTL_REQUEST_TIMEOUT',
      'NODE_REQUEST_TIMEOUT',
      'PERSONAL_AGENT_AUTH_TIMEOUT'
    ].includes(error.code)
  )
    return 5;
  if (
    [
      'MARCTL_OUTCOME_UNKNOWN',
      'MARCTL_WAIT_UNKNOWN',
      'MESSAGE_INPUT_NOT_CONFIRMED',
      'APPROVAL_DECISION_OUTCOME_UNKNOWN',
      'SCHEDULE_OUTCOME_UNKNOWN',
      'REMOTE_OPERATION_OUTCOME_UNKNOWN'
    ].includes(error.code)
  )
    return 6;
  if (['MARCTL_WAIT_CANCELLED', 'MARCTL_SEARCH_CANCELLED'].includes(error.code)) return 130;
  return 1;
}

// The host supplies identity, never a token or a Workspace over the sandbox socket.
export function runRelaySession({ args, stdin, translate, call, signal }) {
  const client = {
    sessionCommand: ({ workspaceTarget, ...body }) => {
      if (body.action === 'collaboration') return call(body.command);
      // Approval inspection and one-shot decisions share the Run-owned host guard.
      if (body.action === 'approval.decide')
        return call({
          ...body,
          ...workspaceTarget,
          decision: body.decision === 'APPROVED' ? 'approve' : 'reject'
        });
      return call({ action: 'session', ...workspaceTarget, command: body });
    }
  };
  return runSessionCommand({ args, client, env: {}, stdin, translate, signal });
}

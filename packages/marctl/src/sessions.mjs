import { MarctlError } from './errors.mjs';
import { collaborationRequest, prepareWorkCommand } from './work-args.mjs';
import { sessionTarget } from './session-target.mjs';
import {
  isAgentNetworkAction,
  prepareAgentNetworkRequest,
  prepareSessionRequest
} from './session-prepare.mjs';
import { waitForSessionRun } from './session-wait.mjs';
import { searchSessionHistory } from './session-search.mjs';

export function isSessionWrite(action) {
  return [
    'start',
    'send',
    'config',
    'rename',
    'prompt.set',
    'prompt.clear',
    'approval.decide',
    'question.answer',
    'subscribe',
    'unsubscribe',
    'schedule.create',
    'schedule.update',
    'stop',
    'goal.set',
    'goal.clear'
  ].includes(action);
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
  if ((!args.command && args.action) || collaborationRequest(args)) {
    const command = await prepareWorkCommand(args, stdin);
    try {
      return await client.sessionCommand({ action: 'collaboration', command });
    } catch (error) {
      if (command.clientMessageId) error.clientMessageId = command.clientMessageId;
      if (
        isSessionWrite(command.action) &&
        ['MARCTL_REQUEST_TIMEOUT', 'MARCTL_SERVER_UNREACHABLE', 'MARCTL_RESPONSE_INVALID'].includes(
          error.code
        )
      ) {
        error.code = 'MARCTL_OUTCOME_UNKNOWN';
        error.message = translate('errors.sessionOutcomeUnknown');
      }
      throw error;
    }
  }
  args = { ...args, ...(args.images === undefined ? {} : { images: [...args.images] }) };
  if (args.target) {
    // Never carry a local session or parent ID across workspaces. Include selectors only
    // in the signed-context request; the Server verifies both ends before dispatch.
    env = {};
    const transport = client;
    client = {
      sessionCommand: (command, options) =>
        transport.sessionCommand({ ...command, workspaceTarget: args.target }, options)
    };
  }
  if (args.action === 'search')
    return searchSessionHistory({ args, client, env, translate, signal });
  const targeted = sessionTarget[args.action] !== 'workspace';
  const sessionId =
    args.sessionId ??
    (sessionTarget[args.action] === 'current' ? env.MAR_CTL_SESSION_ID : undefined);
  if (targeted && !sessionId && sessionTarget[args.action] !== 'optional')
    throw new MarctlError(translate('errors.sessionContextRequired'), {
      code: 'MARCTL_SESSION_CONTEXT_REQUIRED'
    });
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
  const network = isAgentNetworkAction(args.action);
  const body = network
    ? await prepareAgentNetworkRequest({ args, stdin, translate, sessionId })
    : await prepareSessionRequest({ args, env, stdin, translate, sessionId, targeted });
  const clientMessageId = network ? body.command.input.clientMessageId : body.clientMessageId;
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
    throw error;
  }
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

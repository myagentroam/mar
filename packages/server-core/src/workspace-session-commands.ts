import { safeErrorCode } from './http-errors.js';
import type { UserNodeAuthorization } from './node-access-contracts.js';
import { SessionInputService, type SessionExecutionOrigin } from './session-input-service.js';
import { prepareRunnerProfileContext } from './runner-profile-context.js';
import {
  relayHistoryCitation,
  readStartReceipt,
  relayHistorySearch,
  relayHistoryWindow
} from './marctl-history.js';

import {
  defaultModel,
  commandSchema,
  startSource,
  SessionRejection,
  isManagedCommand,
  manageWorkspace,
  nodeCaller,
  runNetwork,
  isObject,
  object,
  type SessionDependencies
} from './workspace-session.js';
import type { Actor, SessionBody } from './workspace-session.js';
import type { ReceiptRequest } from './work-dispatch.js';
import type { WorkOrigin } from '@myagentroam/protocol';
/** Explicit targets never inherit a local parent, credentials or a caller-supplied origin. */
export async function executeWorkspaceSession(
  input: SessionDependencies,
  user: UserNodeAuthorization,
  scope: Actor['scope'],
  value: unknown,
  origin: WorkOrigin,
  receiptRequest?: ReceiptRequest
) {
  const parsed = commandSchema.safeParse(value);
  if (!parsed.success) throw Error('MARCTL_SESSION_INPUT_INVALID');
  const body = parsed.data;
  if (
    !body.action.startsWith('schedule.') &&
    !(await input.canUseWorkspace?.(user.userId, scope.nodeId, scope.workspaceId))
  )
    throw Error('RESOURCE_ACCESS_DENIED');
  const actor: Actor = {
    user,
    scope,
    caller: { type: 'terminal' },
    explicit: true,
    startSource: startSource(
      origin.sourceNode,
      origin.sourceWorkspace,
      origin.conversationId,
      origin.revision
    ),
    channel: true,
    scheduled: false
  };
  if (body.action === 'collaboration' || body.action === 'workspaces')
    throw Error('MARCTL_SESSION_INPUT_INVALID');
  return executeSessionCommand(input, actor, body, { origin, receiptRequest });
}

/** The caller binds authority. Hosted requests can never select legacy terminal writes. */
export async function executeSessionCommand(
  input: SessionDependencies,
  actor: Actor,
  originalBody: Exclude<SessionBody, { action: 'collaboration' | 'workspaces' }>,
  options:
    | {
        origin: WorkOrigin;
        receiptRequest?: ReceiptRequest | undefined;
        signal?: never;
        sessionInputs?: never;
      }
    | {
        origin?: never;
        receiptRequest?: never;
        signal: AbortSignal | undefined;
        sessionInputs: SessionInputService;
      }
) {
  const { user, explicit, scope, caller, scheduled, channel } = actor;
  const call = nodeCaller(input, actor);

  // Normalize Goal aliases before preparing resources for the shared network path.
  const body: typeof originalBody =
    (explicit || caller.type === 'execution') &&
    (originalBody.action === 'goal.clear' || originalBody.action === 'goal.set')
      ? {
          action: 'network',
          command: {
            operation: 'send',
            input: {
              agentId: originalBody.sessionId,
              goal:
                originalBody.action === 'goal.clear'
                  ? { clear: true }
                  : { objective: originalBody.content }
            }
          }
        }
      : originalBody;
  // Legacy Run-based writes cannot identify the current target Execution safely.
  if (caller.type === 'execution' && ['start', 'send', 'stop'].includes(body.action))
    throw new SessionRejection(409, 'MARCTL_AGENT_NETWORK_REQUIRED');
  if (isManagedCommand(body)) {
    if (!explicit && !body.action.startsWith('schedule.')) await call('session.cli.context');
    try {
      return await manageWorkspace(
        input,
        scope,
        user.userId,
        body,
        call,
        !explicit && caller.type === 'execution' ? caller.sessionId : undefined
      );
    } catch (error) {
      const code = safeErrorCode(error);
      if (code === 'RESOURCE_ACCESS_DENIED') throw new SessionRejection(403, code);
      if (code === 'CAPABILITY_VERSION_UNSUPPORTED') throw new SessionRejection(409, code);
      throw error;
    }
  }

  if (body.action === 'network') {
    if (options.origin && body.command.operation === 'send' && body.command.input.approval)
      throw Error('RESOURCE_ACCESS_DENIED');
    return runNetwork(
      input,
      actor,
      body,
      call,
      options.signal,
      options.origin,
      options.receiptRequest
    );
  }
  if (body.action === 'history.start') {
    if (!actor.startSource) throw new SessionRejection(400, 'MARCTL_SESSION_INPUT_INVALID');
    const { runner, clientMessageId } = body;
    const raw = await call(
      'session.work.receipt',
      { runner, clientMessageId },
      undefined,
      undefined,
      { dispatchHints: { startSource: actor.startSource } }
    );
    return readStartReceipt(raw, clientMessageId);
  }
  if ((body.action === 'history' || body.action === 'history.window') && body.cite) {
    return relayHistoryCitation(body, call);
  }
  if (body.action === 'search')
    return relayHistorySearch(
      body,
      {
        ...user,
        caller: options.origin ? { type: 'delegation' } : caller,
        workspaceId: scope.workspaceId
      },
      call
    );
  // A hosted invocation has no implicit context. Resolve its exact reads at the target Node.
  if (options.origin) {
    if (body.action === 'history.window') return relayHistoryWindow(body, body.sessionId, call);
    if (body.action === 'history')
      return call('session.turns.list', {
        sessionId: body.sessionId,
        unit: 'SEGMENT',
        cursor: body.cursor,
        limit: body.limit ?? 10
      });
    if (body.action === 'goal.get') return call('session.goal.get', { sessionId: body.sessionId });
    throw Error('MARCTL_SESSION_INPUT_INVALID');
  }
  const { sessionInputs } = options;
  const context = object(
    await call(
      'session.cli.context',
      body.action === 'current' && caller.type === 'execution'
        ? { sessionId: caller.sessionId }
        : {}
    )
  );
  if (body.action === 'current')
    return { nodeId: scope.nodeId, workspaceId: scope.workspaceId, ...context };
  if (body.action === 'list') {
    const result = object(
      await call('session.list', {
        view: 'marctl',
        cursor: body.cursor,
        limit: body.limit ?? 20,
        ...(body.query === undefined ? {} : { query: body.query }),
        ...(body.parentSessionId === undefined ? {} : { parentSessionId: body.parentSessionId })
      })
    );
    if (result.view !== 'marctl') throw new Error('NODE_RESPONSE_INVALID');
    return { sessions: result.sessions, nextCursor: result.nextCursor };
  }

  let session: Record<string, unknown> | undefined;
  if ('sessionId' in body) {
    const result = object(
      await call('session.get', {
        sessionId: body.sessionId
      })
    );
    session = object(result.session);
    if (session.workspaceId !== scope.workspaceId)
      throw new SessionRejection(403, 'RESOURCE_ACCESS_DENIED');
  }
  const sessionId = session?.id;
  if (body.action === 'approval.decide') {
    const capabilities = object(session?.runtime).capabilities;
    if (!Array.isArray(capabilities) || !capabilities.includes('approval.respond'))
      throw new SessionRejection(400, 'NODE_OPERATION_UNSUPPORTED');
    const runs = object(await call('session.runs', { sessionId })).runs;
    const run = Array.isArray(runs)
      ? runs.find(
          (value) => isObject(value) && value.id === body.runId && value.sessionId === sessionId
        )
      : undefined;
    if (!isObject(run)) throw new SessionRejection(404, 'RUN_NOT_FOUND');
    const approval = object(
      object(
        await call('run.approval.decide', {
          runId: body.runId,
          approvalId: body.approvalId,
          decision: body.decision
        })
      ).approval
    );
    return {
      sessionId,
      runId: body.runId,
      approvalId: approval.id,
      decision: approval.status
    };
  }
  if (body.action === 'history.window') {
    if (typeof sessionId !== 'string') throw new Error('NODE_RESPONSE_INVALID');
    const result = await relayHistoryWindow(body, sessionId, call);

    return result;
  }
  if (body.action === 'history')
    return await call('session.turns.list', {
      sessionId,
      unit: 'SEGMENT',
      cursor: body.cursor,
      limit: body.limit ?? 10
    });
  if (body.action === 'goal.get') return await call('session.goal.get', { sessionId });
  if (body.action === 'goal.clear')
    return await call('session.command.execute', {
      sessionId,
      commandId: 'goal',
      input: '/goal --clear'
    });
  if (body.action === 'stop') {
    const runs = object(await call('session.runs', { sessionId })).runs;
    const run = Array.isArray(runs)
      ? runs.find(
          (value) =>
            isObject(value) &&
            (body.runId === undefined
              ? ['RUNNING', 'CANCELLING'].includes(String(value.status))
              : value.id === body.runId)
        )
      : undefined;
    if (!isObject(run) || run.sessionId !== sessionId)
      throw new SessionRejection(404, 'RUN_NOT_FOUND');
    if (!['RUNNING', 'CANCELLING'].includes(String(run.status)))
      throw new SessionRejection(409, 'RUN_STATE_CONFLICT', {
        message: 'The specified Run is no longer active.'
      });
    return await call('run.cancel', { runId: run.id });
  }
  if (body.action === 'watch') {
    if (input.ownsWorkbenchConnection?.(user.sessionHash, body.workbenchConnectionId) !== true)
      throw new SessionRejection(403, 'RESOURCE_ACCESS_DENIED');
    return (
      (await call(body.mode === 'stop' ? 'session.unwatch' : 'session.watch', {
        sessionId,
        workbenchConnectionId: body.workbenchConnectionId,
        watchId: body.watchId,
        ...(body.mode === 'stop' ? {} : { mode: body.mode, unit: 'SEGMENT' })
      })) ?? { accepted: true }
    );
  }

  let runner = session?.runner;
  let model = session?.modelId;
  if (body.action === 'start') {
    runner = body.runner;
    const profiles = object(
      await call('runner.profiles.list', {
        ...(await prepareRunnerProfileContext({
          userId: user.userId,
          nodeId: scope.nodeId,
          workspaceId: scope.workspaceId,
          secrets: input.secrets,
          ...(input.marAgentModels === undefined ? {} : { models: input.marAgentModels })
        })),
        waitForRefresh: true
      })
    );
    model = body.modelId ?? defaultModel(profiles, body.runner);
  }
  if (runner === 'mar-agent' && typeof model !== 'string')
    throw new SessionRejection(400, 'MODEL_ID_REQUIRED');
  const claimedSource = 'sourceSessionId' in body ? body.sourceSessionId : undefined;
  if (
    caller.type === 'execution' &&
    claimedSource !== undefined &&
    claimedSource !== caller.sessionId
  )
    throw new SessionRejection(403, 'MARCTL_EXECUTION_SOURCE_MISMATCH');
  if (
    caller.type === 'execution' &&
    body.action === 'start' &&
    body.parentSessionId !== undefined &&
    body.parentSessionId !== caller.sessionId
  )
    throw new SessionRejection(403, 'MARCTL_EXECUTION_SOURCE_MISMATCH');
  const sourceSessionId = caller.type === 'execution' ? caller.sessionId : undefined;
  const sourceSession =
    sourceSessionId === undefined
      ? undefined
      : sourceSessionId === sessionId
        ? session
        : object(object(await call('session.get', { sessionId: sourceSessionId })).session);
  if (sourceSession !== undefined && sourceSession.workspaceId !== scope.workspaceId)
    throw new SessionRejection(403, 'RESOURCE_ACCESS_DENIED');
  const origin: SessionExecutionOrigin = {
    ...(['start', 'send'].includes(body.action)
      ? {
          marctlOrigin:
            sourceSession === undefined
              ? {}
              : {
                  sessionId: sourceSession.id as string,
                  name:
                    [sourceSession.customTitle, sourceSession.runnerTitle]
                      .find(
                        (title): title is string =>
                          typeof title === 'string' && title.trim().length > 0
                      )
                      ?.trim() ?? (sourceSession.id as string)
                }
        }
      : {}),
    suppressNotifications: true
  };
  const executionContext = {
    nodeId: scope.nodeId,
    workspaceId: scope.workspaceId,
    user: { ...user, scheduled, ...(channel === undefined ? {} : { channel }) }
  };
  const runtimeModel =
    runner === 'mar-agent' && typeof model === 'string' ? { modelId: model } : {};
  const parentSessionId =
    body.action === 'start'
      ? caller.type === 'execution'
        ? caller.sessionId
        : body.parentSessionId
      : undefined;
  if (body.action === 'start')
    return await sessionInputs.startSession(
      executionContext,
      {
        runner: body.runner,
        cwd: object(context.workspace).path as string,
        content: body.content,
        clientMessageId: body.clientMessageId,
        ...(typeof model === 'string' ? { modelId: model } : {}),
        ...(body.effort === undefined ? {} : { effort: body.effort }),
        ...(body.title === undefined ? {} : { customTitle: body.title }),
        ...(parentSessionId === undefined ? {} : { parentSessionId })
      },
      origin
    );
  if (body.action === 'send')
    return await sessionInputs.submitMessage(
      { ...executionContext, sessionId: sessionId as string },
      {
        content: body.content,
        clientMessageId: body.clientMessageId,
        deliveryIntent: body.deliveryIntent,
        ...runtimeModel
      },
      origin
    );
  return await sessionInputs.executeCommand(
    { ...executionContext, sessionId: sessionId as string },
    {
      commandId: 'goal',
      input: '/goal ' + body.content,
      ...runtimeModel
    },
    origin
  );
}

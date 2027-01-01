import { NodeRequestError } from './node-request-error.js';
import { confirmedStart, dispatchWithReceipt, type ReceiptRequest } from './work-dispatch.js';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  runnerNameSchema,
  clientMessageIdSchema,
  workStartFields,
  workContentSchema,
  networkCommandSchema,
  workDeliverySchema,
  personalAgentCommandSchema,
  scheduledTargetSchema,
  scheduledTaskFields,
  scheduledTaskIdSchema,
  scheduledTaskPatchSchema,
  scheduledTaskRevisionSchema
} from '@myagentroam/protocol';
import { safeErrorCode } from './http-errors.js';
import type { MarctlServerUrlForNode, MarctlUserCredentials } from './marctl-user-credentials.js';
import type { UserNodeAuthorization } from './node-access-contracts.js';
import type { AutomationCommand, AutomationCommandScope } from './automation-commands.js';
import type { AutomationTask } from './automation-store.js';
import type { ScheduledTarget } from '@myagentroam/protocol';
import type {
  PersonalInstructionReader,
  ProcessSecretResolver,
  MarAgentModelService,
  MarAgentRuntimeModelService
} from './session-run-contracts.js';
import {
  recordSharedConversationAudit,
  sharedConversationFailureResult,
  type ConversationAuditObserver
} from './conversation-audit.js';
import { nodeModelSummary, prepareRunnerProfileContext } from './runner-profile-context.js';
import type { PreparedExecution } from '@myagentroam/protocol';
import {
  preparedSessionResources,
  prepareSessionExecutionContext
} from './session-execution-context.js';
import { runtimeModelPayload } from './run-model-payload.js';
import {
  historyPageCommandSchema,
  historyPageFields as page,
  historySearchCommandSchema,
  historyWindowCommandSchema
} from './marctl-history.js';

const id = z.string().min(1).max(512);
const message = {
  sourceSessionId: id.optional(),
  content: workContentSchema
};
export const commandSchema = z
  .discriminatedUnion('action', [
    z.strictObject({ action: z.literal('collaboration'), command: personalAgentCommandSchema }),
    z.object({ action: z.literal('network'), command: networkCommandSchema }).strict(),
    z.object({ action: z.literal('current'), sessionId: id.optional() }).strict(),
    z
      .object({
        action: z.literal('list'),
        query: z.string().max(160).optional(),
        parentSessionId: id.optional(),
        ...page
      })
      .strict(),
    z.object({ action: z.literal('show'), sessionId: id }).strict(),
    z.object({ action: z.literal('prompt.get'), sessionId: id }).strict(),
    z
      .object({
        action: z.literal('prompt.set'),
        sessionId: id,
        content: z.string().trim().min(1).max(20_000)
      })
      .strict(),
    z.object({ action: z.literal('prompt.clear'), sessionId: id }).strict(),
    z
      .object({
        action: z.literal('approval.decide'),
        sessionId: id,
        runId: id,
        approvalId: id,
        decision: z.enum(['APPROVED', 'REJECTED'])
      })
      .strict(),
    z
      .object({
        action: z.literal('rename'),
        sessionId: id,
        title: z.string().trim().min(1).max(160)
      })
      .strict(),
    z.strictObject({
      action: z.literal('schedule.list'),
      limit: page.limit.default(20),
      cursor: scheduledTaskIdSchema.optional(),
      sessionId: id.optional()
    }),
    z.strictObject({ action: z.literal('schedule.get'), taskId: scheduledTaskIdSchema }),
    z.strictObject({
      action: z.literal('schedule.runs'),
      taskId: scheduledTaskIdSchema,
      occurrencePage: z.number().refine(Number.isInteger).positive().default(1)
    }),
    z.strictObject({
      action: z.literal('schedule.create'),
      target: scheduledTargetSchema,
      ...scheduledTaskFields
    }),
    z.strictObject({
      action: z.literal('schedule.update'),
      taskId: scheduledTaskIdSchema,
      expectedRevision: scheduledTaskRevisionSchema,
      patch: scheduledTaskPatchSchema
    }),
    z.strictObject({
      action: z.literal('workspaces'),
      nodeId: id.optional(),
      query: z.string().min(1).max(256).optional()
    }),
    z.object({ action: z.literal('graph'), sessionId: id, limit: page.limit }).strict(),
    historyPageCommandSchema,
    z.strictObject({
      action: z.literal('history.start'),
      runner: runnerNameSchema,
      clientMessageId: clientMessageIdSchema
    }),
    historySearchCommandSchema,
    historyWindowCommandSchema,
    z
      .object({
        action: z.literal('start'),
        runner: runnerNameSchema,
        ...message,
        clientMessageId: clientMessageIdSchema,
        ...workStartFields,
        parentSessionId: id.optional()
      })
      .strict(),
    z
      .object({
        action: z.literal('send'),
        sessionId: id,
        ...message,
        clientMessageId: clientMessageIdSchema,
        deliveryIntent: workDeliverySchema
      })
      .strict(),
    z.object({ action: z.literal('stop'), sessionId: id, runId: id.optional() }).strict(),
    z
      .object({
        action: z.literal('config'),
        sessionId: id,
        modelId: z
          .string()
          .min(1)
          .max(120)
          .refine((value) => value.trim().length > 0)
          .optional(),
        effort: z.string().max(120).optional()
      })
      .strict(),
    z.object({ action: z.literal('goal.get'), sessionId: id }).strict(),
    z
      .object({
        action: z.literal('goal.set'),
        sessionId: id,
        content: z
          .string()
          .trim()
          .min(1)
          .max(20_000)
          .refine((value) => value !== '--clear')
      })
      .strict(),
    z.object({ action: z.literal('goal.clear'), sessionId: id }).strict(),
    z
      .object({
        action: z.literal('watch'),
        sessionId: id,
        workbenchConnectionId: id,
        watchId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
        mode: z.enum(['initial', 'renew', 'stop'])
      })
      .strict()
  ])
  .refine(
    (value) =>
      (value.action !== 'start' && value.action !== 'send') ||
      ('content' in value && value.content.trim().length > 0)
  )
  .refine(
    (value) =>
      value.action !== 'config' || value.modelId !== undefined || value.effort !== undefined
  )
  .refine(
    (value) =>
      value.action !== 'history.window' ||
      (value.messageRef === undefined
        ? value.segmentId !== undefined && value.itemId !== undefined
        : value.segmentId === undefined && value.itemId === undefined),
    { message: 'Use a message reference or both Segment and Item IDs.' }
  );

export const explicitTarget = z.strictObject({ nodeId: id, workspaceId: id });
export interface WorkspaceSessionOptions {
  readonly canUseWorkspace?: (
    userId: number,
    nodeId: string,
    workspaceId: string
  ) => Promise<boolean>;
  readonly automation?: (
    scope: AutomationCommandScope,
    command: AutomationCommand,
    resolveTarget: (
      target: ScheduledTarget
    ) => Promise<Pick<AutomationTask, 'runner' | 'sessionId' | 'newSession'>>
  ) => Promise<unknown>;
  readonly marctlServerUrlForNode?: MarctlServerUrlForNode;
  readonly audits?: ConversationAuditObserver;
  readonly personalInstructions?: PersonalInstructionReader;
  readonly marAgentModels?: MarAgentModelService;
  readonly marAgentRuntimeModels?: MarAgentRuntimeModelService;
  readonly ownsWorkbenchConnection?: (sessionHash: string, connectionId: string) => boolean;
}

export type SessionBody = z.infer<typeof commandSchema>;
type ManagedBody = Extract<
  SessionBody,
  { action: 'show' | 'graph' | 'config' | 'rename' | `prompt.${string}` | `schedule.${string}` }
>;
export function isManagedCommand(body: SessionBody): body is ManagedBody {
  return (
    ['show', 'graph', 'config', 'rename'].includes(body.action) ||
    body.action.startsWith('prompt.') ||
    body.action.startsWith('schedule.')
  );
}
// Only the implicit execution path can resolve a source session on this Node.
export async function manageWorkspace(
  input: Pick<WorkspaceSessionOptions, 'automation' | 'marAgentModels'>,
  scope: { nodeId: string; workspaceId: string },
  userId: number,
  body: ManagedBody,
  call: (operation: string, data: Record<string, unknown>) => Promise<unknown>,
  sourceId?: string
) {
  if (
    body.action === 'schedule.list' ||
    body.action === 'schedule.get' ||
    body.action === 'schedule.runs' ||
    body.action === 'schedule.create' ||
    body.action === 'schedule.update'
  ) {
    if (input.automation === undefined) throw Error('CAPABILITY_VERSION_UNSUPPORTED');
    const resolveSession = async (sessionId: string) => {
      const parsed = z
        .object({
          session: z.object({
            externalSessionId: z.literal(sessionId),
            workspaceId: z.literal(scope.workspaceId),
            runner: runnerNameSchema
          })
        })
        .safeParse(await call('session.get', { sessionId }));
      if (!parsed.success) throw new Error('SESSION_NOT_FOUND');
      return { id: sessionId, runner: parsed.data.session.runner };
    };
    // The command service owns Workspace authorization. This lookup only binds
    // execution credentials to their live Node Execution, even for Server-owned reads.
    const sourceSession = sourceId ? await resolveSession(sourceId) : undefined;
    const command: AutomationCommand =
      body.action === 'schedule.list'
        ? { ...body, action: 'list' }
        : body.action === 'schedule.get'
          ? { ...body, action: 'get' }
          : body.action === 'schedule.runs'
            ? { action: 'runs', taskId: body.taskId, page: body.occurrencePage }
            : body.action === 'schedule.create'
              ? { ...body, action: 'create' }
              : { ...body, action: 'update' };
    return await input.automation({ ...scope, userId: userId }, command, async (target) => {
      if (target.kind === 'newSession') {
        const { kind: _, ...newSession } = target;
        return { sessionId: null, runner: newSession.runner, newSession };
      }
      const current =
        sourceSession?.id === target.sessionId
          ? sourceSession
          : await resolveSession(target.sessionId);
      return { sessionId: current.id, runner: current.runner, newSession: null };
    });
  }
  const result = object(
    await call('session.get', {
      sessionId: body.sessionId,
      ...(body.action === 'show' ? { view: 'marctl' } : {})
    })
  );
  if (body.action === 'show') {
    if (result.view !== 'marctl') throw new Error('NODE_RESPONSE_INVALID');
    if (result.workspaceId !== scope.workspaceId) throw Error('RESOURCE_ACCESS_DENIED');
    return { session: object(result.session) };
  }
  const session = object(result.session);
  if (session.workspaceId !== scope.workspaceId || session.id !== body.sessionId)
    throw Error('RESOURCE_ACCESS_DENIED');
  const sessionId = body.sessionId;
  if (
    body.action === 'prompt.get' ||
    body.action === 'prompt.set' ||
    body.action === 'prompt.clear'
  ) {
    const capabilities = object(session?.runtime).capabilities;
    if (!Array.isArray(capabilities) || !capabilities.includes('session.prompt'))
      throw Error('NODE_OPERATION_UNSUPPORTED');
    const saved =
      body.action === 'prompt.get'
        ? session
        : object(
            object(
              await call('session.metadata.update', {
                sessionId,
                sessionPrompt: body.action === 'prompt.clear' ? null : body.content
              })
            ).session
          );
    return { sessionId, sessionPrompt: saved?.sessionPrompt ?? null };
  }
  if (body.action === 'rename')
    return await call('session.metadata.update', { sessionId, customTitle: body.title });
  if (body.action === 'config') {
    const models =
      session?.runner === 'mar-agent' && body.modelId !== undefined
        ? ((await input.marAgentModels?.listForUser?.(userId)) ?? [])
        : undefined;
    return await call('session.config.update', {
      sessionId,
      ...(body.modelId === undefined ? {} : { modelId: body.modelId }),
      ...(body.effort === undefined ? {} : { effort: body.effort }),
      ...(models === undefined ? {} : { marAgentModels: models.map(nodeModelSummary) })
    });
  }
  if (body.action === 'graph')
    return await call('session.graph', { sessionId, limit: body.limit ?? 100 });
}
export type SessionDependencies = WorkspaceSessionOptions & {
  readonly credentials: MarctlUserCredentials;
  readonly publicOrigin: string | undefined;
  readonly searchBackendAvailable?: () => boolean;

  readonly requestNode: (
    nodeId: string,
    operation: string,
    data: Record<string, unknown>,
    user: UserNodeAuthorization,
    timeoutMs?: number,
    signal?: AbortSignal
  ) => Promise<unknown>;
  readonly secrets: ProcessSecretResolver;
};
export class SessionRejection extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly options?: { details?: string; message?: string }
  ) {
    super(code);
  }
}
type Scope = { nodeId: string; workspaceId: string };
// Match the same authenticated source across runs, not the transient credential or
// the triggering message. The target never needs the source's conversation IDs.
export function startSource(
  node: string,
  workspace: string | undefined,
  session: string | undefined,
  revision: number
) {
  return createHash('sha256')
    .update(JSON.stringify([node, workspace, session || null, revision]))
    .digest('hex');
}
export type Actor = {
  startSource?: string;
  user: UserNodeAuthorization;
  caller: import('./marctl-user-credentials.js').MarctlCredentialSource;
  scheduled: boolean;
  channel?: boolean | undefined;
  explicit: boolean;
  scope: Scope;
};
export function nodeCaller(input: SessionDependencies, { user, explicit, scope }: Actor) {
  return async (
    operation: string,
    data: Record<string, unknown> = {},
    timeoutMs?: number,
    signal?: AbortSignal,
    preparedExecution?: PreparedExecution
  ) => {
    const nodeData = {
      ...data,
      workspaceId: scope.workspaceId,
      ...([
        'session.cli.context',
        'session.get',
        'session.list',
        'session.graph',
        'session.runs',
        'session.goal.get',
        'session.turns.list',
        'workspace.queue.get'
      ].includes(operation)
        ? { registeredOnly: true }
        : {})
    };
    const authorization = {
      ...user,
      ...(explicit ? { marctlCaller: { type: 'workspace' as const } } : {}),
      workspaceId: scope.workspaceId,
      ...(preparedExecution === undefined ? {} : { preparedExecution })
    };
    return timeoutMs === undefined
      ? input.requestNode(scope.nodeId, operation, nodeData, authorization)
      : signal === undefined
        ? input.requestNode(scope.nodeId, operation, nodeData, authorization, timeoutMs)
        : input.requestNode(scope.nodeId, operation, nodeData, authorization, timeoutMs, signal);
  };
}
/** A configured runner default takes precedence over the profile's preferred model. */
export function defaultModel(profiles: Record<string, unknown>, runner: string) {
  const find = (entries: unknown) =>
    Array.isArray(entries)
      ? entries.find((item) => isObject(item) && item.runner === runner)
      : undefined;
  const defaults = find(profiles.defaults);
  const profile = find(profiles.profiles);
  const preferred = Array.isArray(profile?.models)
    ? profile.models.find((item: unknown) => isObject(item) && item.isDefault === true)
    : undefined;
  return defaults?.modelId ?? preferred?.id;
}

export async function runNetwork(
  input: SessionDependencies,
  actor: Actor,
  body: Extract<SessionBody, { action: 'network' }>,
  call: ReturnType<typeof nodeCaller>,
  signal?: AbortSignal,
  origin?: import('@myagentroam/protocol').WorkOrigin,
  receiptRequest?: ReceiptRequest
) {
  const { user, explicit, scope, caller, scheduled, channel } = actor;
  const { operation, input: arguments_ } = body.command;
  const networkInput: Record<string, unknown> = { ...arguments_ };
  if (
    explicit &&
    operation === 'start' &&
    (!arguments_.runner || arguments_.parentSessionId || arguments_.relation === 'child')
  )
    throw new SessionRejection(400, 'MARCTL_SESSION_INPUT_INVALID');
  const peerStart = operation === 'start' && arguments_.relation === 'peer';
  if (operation === 'start') {
    if (peerStart && arguments_.parentSessionId !== undefined)
      throw new SessionRejection(400, 'MARCTL_SESSION_INPUT_INVALID', {
        details: 'A peer session cannot have a parent.'
      });
    if (
      caller.type === 'terminal' &&
      arguments_.relation === 'child' &&
      arguments_.parentSessionId === undefined
    )
      throw new SessionRejection(400, 'MARCTL_SESSION_INPUT_INVALID', {
        details: 'A terminal must specify a parent to create a child session.'
      });
  }
  if (peerStart) delete networkInput.relation;
  const messageInput = operation === 'start' || operation === 'send' ? arguments_ : undefined;
  const hasMessage = messageInput !== undefined && !!messageInput.content?.trim();
  if (
    (operation === 'start' || (operation === 'send' && hasMessage)) &&
    networkInput.clientMessageId === undefined
  )
    networkInput.clientMessageId = randomUUID();
  const requiresExecutionResources =
    operation === 'start' ||
    (operation === 'send' &&
      (hasMessage || (isObject(arguments_.goal) && 'objective' in arguments_.goal)));
  const standalone = explicit || caller.type === 'terminal';
  let prepared: PreparedExecution | undefined;
  if (
    requiresExecutionResources &&
    (operation === 'start' || operation === 'send') &&
    (standalone ||
      (caller.type === 'execution' &&
        (operation !== 'start' ||
          !arguments_.parentSessionId ||
          arguments_.parentSessionId === caller.sessionId)))
  ) {
    const sessionId =
      operation === 'send'
        ? arguments_.agentId
        : !explicit && caller.type === 'execution'
          ? caller.sessionId
          : arguments_.parentSessionId;
    let runner: unknown = operation === 'start' ? arguments_.runner : undefined;
    let model: unknown = operation === 'start' ? arguments_.modelId : undefined;
    if (sessionId !== undefined) {
      const session = object(object(await call('session.get', { sessionId })).session);
      if (session.workspaceId !== scope.workspaceId)
        throw new SessionRejection(403, 'RESOURCE_ACCESS_DENIED');
      if (session.id !== undefined && session.id !== sessionId)
        throw Error('NODE_RESPONSE_INVALID');
      runner ??= session.runner;
      if (operation === 'send') model = session.modelId;
    }
    if (typeof runner !== 'string') throw new SessionRejection(400, 'RUNNER_REQUIRED');
    const target = { userId: user.userId, ...scope };
    const profile =
      standalone || runner === 'mar-agent'
        ? await prepareRunnerProfileContext({
            ...target,
            secrets: input.secrets,
            ...(input.marAgentModels ? { models: input.marAgentModels } : {})
          })
        : {};
    if (explicit && operation === 'start') {
      const workspace = object(object(await call('session.cli.context')).workspace);
      if (
        workspace.id !== scope.workspaceId ||
        typeof workspace.path !== 'string' ||
        !workspace.path
      )
        throw Error('NODE_RESPONSE_INVALID');
    }
    if (runner === 'mar-agent' || (explicit && operation === 'start')) {
      const profiles = object(
        await call('runner.profiles.list', { ...profile, waitForRefresh: true })
      );
      if (explicit && operation === 'start') {
        if (!Array.isArray(profiles.profiles)) throw Error('NODE_RESPONSE_INVALID');
        if (!profiles.profiles.some((item) => isObject(item) && item.runner === runner))
          throw Error('RUNNER_UNAVAILABLE');
      }
      model ??= defaultModel(profiles, runner);
    }
    if (runner === 'mar-agent' && typeof model !== 'string')
      throw new SessionRejection(400, 'MODEL_ID_REQUIRED');
    if (operation === 'start' && typeof model === 'string') networkInput.modelId = model;
    const runtimeModel =
      runner === 'mar-agent' && typeof model === 'string'
        ? {
            ...(operation === 'send' ? { sessionId: arguments_.agentId } : {}),
            selectedModelId: model,
            ...(input.marAgentModels ? { marAgentModels: input.marAgentModels } : {}),
            ...(input.marAgentRuntimeModels
              ? { marAgentRuntimeModels: input.marAgentRuntimeModels }
              : {})
          }
        : undefined;
    const search = input.searchBackendAvailable
      ? { searchBackendAvailable: input.searchBackendAvailable() }
      : {};
    if (standalone) {
      prepared = preparedSessionResources({
        ...profile,
        ...(await prepareSessionExecutionContext({
          user: { ...user, scheduled, ...(channel === undefined ? {} : { channel }) },
          ...scope,
          serverUrl: (await input.marctlServerUrlForNode?.(scope.nodeId)) ?? input.publicOrigin,
          ...search,
          credentials: input.credentials,
          instructions: input.personalInstructions,
          secrets: input.secrets,
          ...(runtimeModel ? { model: runtimeModel } : {})
        }))
      });
    } else if (runtimeModel) {
      // A local Execution inherits its environment and credentials from the live actor.
      prepared = preparedSessionResources({
        ...(await runtimeModelPayload({ ...target, ...runtimeModel })),
        ...search
      });
    }
  }
  if (operation === 'start' && actor.startSource && prepared)
    prepared = {
      ...prepared,
      dispatchHints: { ...prepared.dispatchHints, startSource: actor.startSource }
    };
  const receipt =
    operation === 'start'
      ? { inputMode: 'NEW_SESSION' as const }
      : operation === 'send'
        ? {
            sessionId: arguments_.agentId,
            inputMode: arguments_.deliveryIntent ?? ('SEND' as const)
          }
        : undefined;
  const dispatch = async (binding?: import('@myagentroam/protocol').DelegatedWork['binding']) => {
    try {
      const requestedWait = operation === 'wait' ? (arguments_.waitMs ?? 30_000) : undefined;
      const effectiveWait =
        requestedWait === undefined || requestedWait === 0
          ? requestedWait
          : Math.max(10_000, requestedWait);
      const timeoutMs = effectiveWait === undefined ? undefined : effectiveWait + 5_000;
      const result = await call(
        'agent.network',
        { action: peerStart ? 'start-peer' : operation, input: networkInput },
        timeoutMs,
        signal,
        origin && hasMessage && prepared
          ? {
              ...prepared,
              dispatchHints: {
                ...prepared.dispatchHints,
                delegatedWork: { origin, ...(binding ? { binding } : {}) }
              }
            }
          : prepared
      );
      const started =
        explicit && operation === 'start'
          ? confirmedStart(result, networkInput.clientMessageId)
          : undefined;
      if (hasMessage && receipt) {
        const outer = object(result);
        const messageResult =
          operation === 'send' && isObject(outer.message) ? outer.message : undefined;
        const nested =
          operation === 'start' && isObject(outer.start)
            ? outer.start
            : messageResult && isObject(messageResult.result)
              ? messageResult.result
              : {};
        const accepted = operation === 'start' || messageResult?.status === 'accepted';
        await recordSharedConversationAudit({
          audits: input.audits,
          eventType: accepted
            ? 'shared_conversation_input_accepted'
            : 'shared_conversation_input_rejected',
          actorUserId: user.userId,
          nodeId: scope.nodeId,
          workspaceId: scope.workspaceId,
          clientMessageId: networkInput.clientMessageId as string,
          ...(accepted
            ? { userMessage: messageInput.content ?? '', nodeResult: nested }
            : {
                errorCode:
                  typeof messageResult?.code === 'string'
                    ? messageResult.code
                    : 'AGENT_SEND_FAILED',
                result: 'FAILED' as const
              }),
          fallbackReceipt: {
            ...receipt,
            ...(operation === 'start' && typeof outer.agentId === 'string'
              ? { sessionId: outer.agentId }
              : {})
          }
        });
      }
      return { result, started };
    } catch (cause) {
      // Preparation failures never enter this dispatch boundary. Preserve explicit Node refusals.
      const error =
        cause instanceof NodeRequestError && (receipt || operation === 'stop')
          ? cause.unconfirmedWrite(
              hasMessage ? 'MESSAGE_INPUT_NOT_CONFIRMED' : 'REMOTE_OPERATION_OUTCOME_UNKNOWN'
            )
          : cause;
      if (hasMessage && receipt) {
        const errorCode = safeErrorCode(error);
        await recordSharedConversationAudit({
          audits: input.audits,
          eventType: 'shared_conversation_input_rejected',
          actorUserId: user.userId,
          nodeId: scope.nodeId,
          workspaceId: scope.workspaceId,
          clientMessageId: networkInput.clientMessageId as string,
          errorCode,
          result: sharedConversationFailureResult(errorCode),
          fallbackReceipt: receipt
        });
      }
      throw error;
    }
  };
  return receiptRequest ? dispatchWithReceipt(receiptRequest, dispatch) : (await dispatch()).result;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function object(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw new Error('NODE_RESPONSE_INVALID');
  return value;
}

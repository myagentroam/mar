import type { FastifyInstance, FastifyReply } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  runnerNameSchema,
  personalAgentCommandSchema,
  type PersonalAgentCommand,
  scheduledTargetSchema,
  scheduledTaskFields,
  scheduledTaskIdSchema,
  scheduledTaskPatchSchema,
  scheduledTaskRevisionSchema
} from '@myagentroam/protocol';
import { isAllowedOrigin } from './auth.js';
import { safeErrorCode, sendError } from './http-errors.js';
import { databaseError } from './domain-errors.js';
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
import { SessionInputService, type SessionExecutionOrigin } from './session-input-service.js';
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
  historySearchCommandSchema,
  historyWindowCommandSchema,
  relayHistorySearch,
  relayHistoryWindow
} from './marctl-history.js';

const id = z.string().min(1).max(512);
const page = {
  cursor: z.string().max(4096).optional(),
  limit: z.number().int().min(1).max(100).optional()
};
const message = {
  sourceSessionId: id.optional(),
  content: z.string().max(100_000)
};
const goal = z
  .union([
    z.object({ objective: z.string().trim().min(1).max(20_000) }).strict(),
    z.object({ clear: z.literal(true) }).strict(),
    z.null()
  ])
  .optional();
const networkCommand = z.discriminatedUnion('operation', [
  z
    .object({
      operation: z.literal('start'),
      input: z
        .object({
          content: z.string().max(100_000).optional(),
          clientMessageId: id.optional(),
          runner: runnerNameSchema.optional(),
          modelId: id.optional(),
          effort: z.string().max(120).optional(),
          title: z.string().min(1).max(160).optional(),
          relation: z.enum(['child', 'peer']).optional(),
          parentSessionId: id.optional(),
          goal
        })
        .strict()
    })
    .strict(),
  z
    .object({
      operation: z.literal('send'),
      input: z
        .object({
          agentId: id,
          content: z.string().max(100_000).optional(),
          clientMessageId: id.optional(),
          deliveryIntent: z.enum(['SEND', 'QUEUE', 'REPLACE_CURRENT']).optional(),
          approval: z
            .object({ approvalId: id, decision: z.enum(['approve', 'reject']) })
            .strict()
            .optional(),
          goal
        })
        .strict()
    })
    .strict(),
  z
    .object({
      operation: z.literal('stop'),
      input: z.object({ agentId: id }).strict()
    })
    .strict(),
  z
    .object({
      operation: z.literal('wait'),
      input: z
        .object({
          agentId: id.optional(),
          agentIds: z.array(id).min(1).max(8).optional(),
          mode: z.enum(['any', 'all']).optional(),
          waitFor: z.enum(['message', 'completion']).optional(),
          waitMs: z.number().int().min(0).max(300_000).optional()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      operation: z.literal('list'),
      input: z
        .object({
          scope: z.enum(['tree', 'active']).optional(),
          query: z.string().max(160).optional(),
          limit: z.number().int().min(1).max(100).optional()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      operation: z.literal('view'),
      input: z
        .object({
          agentId: id,
          includeHistory: z.boolean().optional(),
          ...page
        })
        .strict()
    })
    .strict()
]);
const commandSchema = z
  .discriminatedUnion('action', [
    z.strictObject({ action: z.literal('collaboration'), command: personalAgentCommandSchema }),
    z.object({ action: z.literal('network'), command: networkCommand }).strict(),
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
    z.object({ action: z.literal('history'), sessionId: id, ...page }).strict(),
    historySearchCommandSchema,
    historyWindowCommandSchema,
    z
      .object({
        action: z.literal('start'),
        runner: runnerNameSchema,
        ...message,
        clientMessageId: id,
        modelId: id.optional(),
        effort: z.string().max(120).optional(),
        parentSessionId: id.optional(),
        title: z.string().min(1).max(160).optional()
      })
      .strict(),
    z
      .object({
        action: z.literal('send'),
        sessionId: id,
        ...message,
        clientMessageId: id,
        deliveryIntent: z.enum(['SEND', 'QUEUE', 'REPLACE_CURRENT'])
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

import { listWorkResources, type WorkDirectory } from './work-directory.js';
const explicitTarget = z.strictObject({ nodeId: id, workspaceId: id });
export interface MarctlSessionDependencies {
  readonly collaboration?: (
    source: { nodeId: string; workspaceId: string; sessionId?: string; userId: number },
    command: PersonalAgentCommand
  ) => Promise<unknown>;
  readonly workDirectory?: WorkDirectory;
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

type SessionBody = z.infer<typeof commandSchema>;
type ManagedBody = Extract<
  SessionBody,
  { action: 'show' | 'graph' | 'config' | 'rename' | `prompt.${string}` | `schedule.${string}` }
>;
function isManagedCommand(body: SessionBody): body is ManagedBody {
  return (
    ['show', 'graph', 'config', 'rename'].includes(body.action) ||
    body.action.startsWith('prompt.') ||
    body.action.startsWith('schedule.')
  );
}
// Only the implicit execution path can resolve a source session on this Node.
async function manageWorkspace(
  input: Pick<MarctlSessionDependencies, 'automation' | 'marAgentModels'>,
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
type SessionDependencies = MarctlSessionDependencies & {
  readonly app: FastifyInstance;
  readonly credentials: MarctlUserCredentials;
  readonly publicOrigin: string | undefined;
  readonly searchBackendAvailable?: () => boolean;
  readonly authorizedNode: (user: UserNodeAuthorization, nodeId: string) => Promise<boolean>;
  readonly requestNode: (
    nodeId: string,
    operation: string,
    data: Record<string, unknown>,
    user: UserNodeAuthorization,
    timeoutMs?: number,
    signal?: AbortSignal
  ) => Promise<unknown>;
  readonly secrets: ProcessSecretResolver;
  readonly onError?: (reply: FastifyReply, error: unknown) => FastifyReply;
};
class SessionRejection extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly options?: { details: string }
  ) {
    super(code);
  }
}
type Scope = { nodeId: string; workspaceId: string };
type Actor = {
  user: UserNodeAuthorization;
  caller: import('./marctl-user-credentials.js').MarctlCredentialSource;
  scheduled: boolean;
  channel?: boolean | undefined;
  explicit: boolean;
  scope: Scope;
};
function nodeCaller(input: SessionDependencies, { user, explicit, scope }: Actor) {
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
async function runNetwork(
  input: SessionDependencies,
  actor: Actor,
  body: Extract<SessionBody, { action: 'network' }>,
  call: ReturnType<typeof nodeCaller>,
  signal?: AbortSignal,
  origin?: import('@myagentroam/protocol').WorkOrigin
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
  const resources: Record<string, unknown> = {};
  let executionResources: Record<string, unknown> | undefined;
  if ((explicit || caller.type === 'terminal') && requiresExecutionResources) {
    const profileContext = await prepareRunnerProfileContext({
      userId: user.userId,
      nodeId: scope.nodeId,
      workspaceId: scope.workspaceId,
      secrets: input.secrets,
      ...(input.marAgentModels === undefined ? {} : { models: input.marAgentModels })
    });
    Object.assign(resources, profileContext);
    if (requiresExecutionResources) {
      let runner: unknown = operation === 'start' ? arguments_.runner : undefined;
      let model: unknown = operation === 'start' ? arguments_.modelId : undefined;
      const sessionId = operation === 'send' ? arguments_.agentId : arguments_.parentSessionId;
      if (sessionId !== undefined) {
        const session = object(object(await call('session.get', { sessionId })).session);
        if (session.workspaceId !== scope.workspaceId)
          throw new SessionRejection(403, 'RESOURCE_ACCESS_DENIED');
        runner ??= session.runner;
        if (operation === 'send') model = session.modelId;
      }
      if (operation === 'start' && runner === undefined)
        throw new SessionRejection(400, 'RUNNER_REQUIRED');
      if (runner === 'mar-agent') {
        const profiles = object(
          await call('runner.profiles.list', {
            ...profileContext,
            waitForRefresh: true
          })
        );
        if (typeof model !== 'string') {
          const defaults = Array.isArray(profiles.defaults)
            ? profiles.defaults.find((value) => isObject(value) && value.runner === runner)
            : undefined;
          const profile = Array.isArray(profiles.profiles)
            ? profiles.profiles.find((value) => isObject(value) && value.runner === runner)
            : undefined;
          const models = isObject(profile) && Array.isArray(profile.models) ? profile.models : [];
          const preferred = models.find((value) => isObject(value) && value.isDefault === true);
          model =
            (isObject(defaults) ? defaults.modelId : undefined) ??
            (isObject(preferred) ? preferred.id : undefined);
        }
      }
      if (runner === 'mar-agent' && typeof model !== 'string')
        throw new SessionRejection(400, 'MODEL_ID_REQUIRED');
      if (operation === 'start' && typeof model === 'string') networkInput.modelId = model;
      Object.assign(
        resources,
        await prepareSessionExecutionContext({
          user: { ...user, scheduled, ...(channel === undefined ? {} : { channel }) },
          nodeId: scope.nodeId,
          workspaceId: scope.workspaceId,
          serverUrl: (await input.marctlServerUrlForNode?.(scope.nodeId)) ?? input.publicOrigin,
          ...(input.searchBackendAvailable === undefined
            ? {}
            : { searchBackendAvailable: input.searchBackendAvailable() }),
          credentials: input.credentials,
          instructions: input.personalInstructions,
          secrets: input.secrets
        })
      );
      if (runner === 'mar-agent' && typeof model === 'string')
        Object.assign(
          resources,
          await runtimeModelPayload({
            userId: user.userId,
            nodeId: scope.nodeId,
            workspaceId: scope.workspaceId,
            ...(operation === 'send' ? { sessionId: arguments_.agentId } : {}),
            selectedModelId: model,
            ...(input.marAgentModels === undefined ? {} : { marAgentModels: input.marAgentModels }),
            ...(input.marAgentRuntimeModels === undefined
              ? {}
              : { marAgentRuntimeModels: input.marAgentRuntimeModels })
          })
        );
    }
  } else if (
    !explicit &&
    caller.type === 'execution' &&
    requiresExecutionResources &&
    (operation !== 'start' ||
      arguments_.parentSessionId === undefined ||
      arguments_.parentSessionId === caller.sessionId)
  ) {
    const sessionId = operation === 'start' ? caller.sessionId : arguments_.agentId;
    const session = object(object(await call('session.get', { sessionId })).session);
    if (session.workspaceId !== scope.workspaceId)
      throw new SessionRejection(403, 'RESOURCE_ACCESS_DENIED');
    // Provision for the authorized target; Node rechecks identity and Run ownership.
    const runner = operation === 'start' ? (arguments_.runner ?? session.runner) : session.runner;
    let model: unknown = operation === 'start' ? arguments_.modelId : session.modelId;
    if (runner === 'mar-agent') {
      const profileContext = await prepareRunnerProfileContext({
        userId: user.userId,
        nodeId: scope.nodeId,
        workspaceId: scope.workspaceId,
        secrets: input.secrets,
        ...(input.marAgentModels === undefined ? {} : { models: input.marAgentModels })
      });
      const profiles = object(
        await call('runner.profiles.list', { ...profileContext, waitForRefresh: true })
      );
      if (typeof model !== 'string') {
        const defaults = Array.isArray(profiles.defaults)
          ? profiles.defaults.find((value) => isObject(value) && value.runner === runner)
          : undefined;
        const profile = Array.isArray(profiles.profiles)
          ? profiles.profiles.find((value) => isObject(value) && value.runner === runner)
          : undefined;
        const models = isObject(profile) && Array.isArray(profile.models) ? profile.models : [];
        const preferred = models.find((value) => isObject(value) && value.isDefault === true);
        model =
          (isObject(defaults) ? defaults.modelId : undefined) ??
          (isObject(preferred) ? preferred.id : undefined);
      }
    }
    if (runner === 'mar-agent' && typeof model !== 'string')
      throw new SessionRejection(400, 'MODEL_ID_REQUIRED');
    if (runner === 'mar-agent' && typeof model === 'string') {
      if (operation === 'start') networkInput.modelId = model;
      executionResources = {
        ...(await runtimeModelPayload({
          userId: user.userId,
          nodeId: scope.nodeId,
          workspaceId: scope.workspaceId,
          ...(operation === 'send' ? { sessionId: arguments_.agentId } : {}),
          selectedModelId: model,
          ...(input.marAgentModels === undefined ? {} : { marAgentModels: input.marAgentModels }),
          ...(input.marAgentRuntimeModels === undefined
            ? {}
            : { marAgentRuntimeModels: input.marAgentRuntimeModels })
        })),
        ...(input.searchBackendAvailable === undefined
          ? {}
          : { searchBackendAvailable: input.searchBackendAvailable() })
      };
    }
  }
  const receipt =
    operation === 'start'
      ? { inputMode: 'NEW_SESSION' as const }
      : operation === 'send'
        ? {
            sessionId: arguments_.agentId,
            inputMode: arguments_.deliveryIntent ?? ('SEND' as const)
          }
        : undefined;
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
      executionResources !== undefined
        ? preparedSessionResources(executionResources)
        : (explicit || caller.type === 'terminal') && requiresExecutionResources
          ? {
              ...preparedSessionResources(resources),
              ...(origin && hasMessage ? { dispatchHints: { delegatedWork: { origin } } } : {})
            }
          : undefined
    );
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
                typeof messageResult?.code === 'string' ? messageResult.code : 'AGENT_SEND_FAILED',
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
    return result;
  } catch (error) {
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
}

/** The relay has no HTTP credentials or implicit selectors. Only validated session operations cross it. */
export type RelaySession = (
  user: UserNodeAuthorization,
  scope: Scope,
  value: unknown,
  origin: import('@myagentroam/protocol').WorkOrigin
) => Promise<unknown>;
export function registerMarctlSessionRoutes(input: SessionDependencies): RelaySession {
  const sessionInputs = new SessionInputService({
    ...input,
    userCredentials: input.credentials,
    nodeControl: {
      requestNode: (nodeId, operation, data, user) =>
        input.requestNode(nodeId, operation, data as Record<string, unknown>, user)
    }
  });
  input.app.post(
    '/api/marctl/sessions',
    { bodyLimit: 15 * 1024 * 1024 },
    async (request, reply) => {
      reply.header('cache-control', 'private, no-store');
      if (request.headers.origin !== undefined && !isAllowedOrigin(request, input.publicOrigin))
        return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
      try {
        const authenticated = await input.credentials.authenticateContext(
          request.headers.authorization
        );
        if (authenticated === undefined) return sendError(reply, 401, 'UNAUTHENTICATED');
        const { workspaceTarget: requestedTarget, ...payload } = isObject(request.body)
          ? request.body
          : {};
        const command = commandSchema.safeParse(payload);
        if (!command.success)
          return sendError(reply, 400, 'MARCTL_SESSION_INPUT_INVALID', {
            details: command.error.issues
              .slice(0, 4)
              .map(
                (issue) =>
                  `${issue.path.join('.') || 'command'}: ${issue.code === 'unrecognized_keys' ? 'Unexpected fields; use only documented options.' : issue.message}`
              )
              .join(' ')
              .slice(0, 2000)
          });
        const { scope: source, scheduled, channel } = authenticated;
        const caller = authenticated.source;
        if (caller.type === 'delegation')
          return sendError(reply, 403, 'MARCTL_EXECUTION_CREDENTIAL_REQUIRED');
        if (!source) return sendError(reply, 403, 'MARCTL_SESSION_CONTEXT_REQUIRED');
        const user = {
          ...authenticated.user,
          marctlCaller: caller,
          marctlExpiresAt: authenticated.expiresAt
        };
        let scope = source;
        const explicit = requestedTarget !== undefined;
        if (
          command.data.action === 'workspaces' ||
          command.data.action === 'collaboration' ||
          explicit
        ) {
          if (scheduled || channel) return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
          if (caller.type === 'execution')
            await input.requestNode(
              source.nodeId,
              'session.cli.context',
              { workspaceId: source.workspaceId },
              { ...user, workspaceId: source.workspaceId }
            );
          if (command.data.action === 'collaboration') {
            if (explicit || !input.collaboration)
              return sendError(reply, 400, 'MARCTL_SESSION_INPUT_INVALID');
            const op = command.data.command;
            // Internal or legacy input commands are not an alternative entry to Agent Network.
            if (
              [
                'receipt.check',
                'terminal',
                'computer',
                'session',
                'approval.decide',
                'goal.set',
                'goal.clear'
              ].includes(op.action) ||
              ((op.action === 'start' || op.action === 'send') && !op.wake)
            )
              return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
            if (
              caller.type === 'execution' &&
              'workspaceId' in op &&
              op.nodeId === source.nodeId &&
              op.workspaceId === source.workspaceId &&
              ['start', 'send', 'stop', 'question.answer'].includes(op.action)
            )
              return sendError(reply, 403, 'MARCTL_AGENT_NETWORK_REQUIRED');
            if (
              caller.type !== 'execution' &&
              (['subscribe', 'subscriptions', 'unsubscribe'].includes(op.action) ||
                ('wake' in op && op.wake))
            )
              return sendError(reply, 403, 'MARCTL_EXECUTION_CREDENTIAL_REQUIRED');
            if (
              'workspaceId' in op &&
              !(await input.canUseWorkspace?.(user.userId, op.nodeId, op.workspaceId))
            )
              return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
            return reply.send(
              await input.collaboration(
                {
                  ...source,
                  userId: user.userId,
                  ...(caller.type === 'execution' ? { sessionId: caller.sessionId } : {})
                },
                op
              )
            );
          }
          if (command.data.action === 'workspaces') {
            if (explicit || !input.workDirectory)
              return sendError(reply, 400, 'MARCTL_SESSION_INPUT_INVALID');
            return reply.send(
              await listWorkResources(input.workDirectory, user.userId, command.data)
            );
          }
          const target = explicitTarget.safeParse(requestedTarget);
          if (
            !target.success ||
            (!isManagedCommand(command.data) &&
              ![
                'network',
                'history',
                'history.window',
                'search',
                'goal.get',
                'goal.clear',
                'goal.set',
                'approval.decide'
              ].includes(command.data.action))
          )
            return sendError(reply, 400, 'MARCTL_SESSION_INPUT_INVALID');
          // Only the source Node sees the Execution identity. The target checks its own scope.
          scope = target.data;
          if (
            caller.type === 'execution' &&
            scope.nodeId === source.nodeId &&
            scope.workspaceId === source.workspaceId
          )
            return sendError(reply, 403, 'MARCTL_AGENT_NETWORK_REQUIRED', {
              details:
                'Use the implicit Workspace address to preserve the current execution identity.'
            });
          if (
            !command.data.action.startsWith('schedule.') &&
            !(await input.canUseWorkspace?.(user.userId, scope.nodeId, scope.workspaceId))
          )
            return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
        }
        const actor = { user, explicit, scope, caller, scheduled, channel };
        const call = nodeCaller(input, actor);
        const originalBody = command.data;
        // Normalize Goal aliases before preparing resources for the shared network path.
        const body: typeof command.data =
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
          return sendError(reply, 409, 'MARCTL_AGENT_NETWORK_REQUIRED');
        if (
          !explicit &&
          !body.action.startsWith('schedule.') &&
          !(await input.authorizedNode(user, scope.nodeId))
        )
          return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
        if (isManagedCommand(body)) {
          if (!explicit && !body.action.startsWith('schedule.')) await call('session.cli.context');
          try {
            return reply.send(
              await manageWorkspace(
                input,
                scope,
                user.userId,
                body,
                call,
                !explicit && caller.type === 'execution' ? caller.sessionId : undefined
              )
            );
          } catch (error) {
            const code = safeErrorCode(error);
            if (code === 'RESOURCE_ACCESS_DENIED') return sendError(reply, 403, code);
            if (code === 'CAPABILITY_VERSION_UNSUPPORTED') return sendError(reply, 409, code);
            throw error;
          }
        }

        if (body.action === 'network') {
          const operation = body.command.operation;
          const controller = operation === 'wait' ? new AbortController() : undefined;
          const onDisconnect = () => {
            if (!reply.raw.writableFinished) controller?.abort();
          };
          if (controller) {
            request.raw.once('aborted', onDisconnect);
            reply.raw.once('close', onDisconnect);
          }
          try {
            return reply.send(await runNetwork(input, actor, body, call, controller?.signal));
          } finally {
            if (controller) {
              request.raw.removeListener('aborted', onDisconnect);
              reply.raw.removeListener('close', onDisconnect);
            }
          }
        }
        if (body.action === 'search') {
          const result = await relayHistorySearch(
            body,
            { ...user, caller, workspaceId: scope.workspaceId },
            call
          );
          reply.header('cache-control', 'private, no-store');
          return reply.send(result);
        }
        const context = object(
          await call(
            'session.cli.context',
            body.action === 'current' && caller.type === 'execution'
              ? { sessionId: caller.sessionId }
              : {}
          )
        );
        if (body.action === 'current')
          return reply.send({ nodeId: scope.nodeId, workspaceId: scope.workspaceId, ...context });
        if (body.action === 'list') {
          const result = object(
            await call('session.list', {
              view: 'marctl',
              cursor: body.cursor,
              limit: body.limit ?? 20,
              ...(body.query === undefined ? {} : { query: body.query }),
              ...(body.parentSessionId === undefined
                ? {}
                : { parentSessionId: body.parentSessionId })
            })
          );
          if (result.view !== 'marctl') throw new Error('NODE_RESPONSE_INVALID');
          return reply.send({ sessions: result.sessions, nextCursor: result.nextCursor });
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
            return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
        }
        const sessionId = session?.id;
        if (body.action === 'approval.decide') {
          const capabilities = object(session?.runtime).capabilities;
          if (!Array.isArray(capabilities) || !capabilities.includes('approval.respond'))
            return sendError(reply, 400, 'NODE_OPERATION_UNSUPPORTED');
          const runs = object(await call('session.runs', { sessionId })).runs;
          const run = Array.isArray(runs)
            ? runs.find(
                (value) =>
                  isObject(value) && value.id === body.runId && value.sessionId === sessionId
              )
            : undefined;
          if (!isObject(run)) return sendError(reply, 404, 'RUN_NOT_FOUND');
          const approval = object(
            object(
              await call('run.approval.decide', {
                runId: body.runId,
                approvalId: body.approvalId,
                decision: body.decision
              })
            ).approval
          );
          return reply.send({
            sessionId,
            runId: body.runId,
            approvalId: approval.id,
            decision: approval.status
          });
        }
        if (body.action === 'history.window') {
          if (typeof sessionId !== 'string') throw new Error('NODE_RESPONSE_INVALID');
          const result = await relayHistoryWindow(body, sessionId, call);
          reply.header('cache-control', 'private, no-store');
          return reply.send(result);
        }
        if (body.action === 'history')
          return reply.send(
            await call('session.turns.list', {
              sessionId,
              unit: 'SEGMENT',
              cursor: body.cursor,
              limit: body.limit ?? 10
            })
          );
        if (body.action === 'goal.get')
          return reply.send(await call('session.goal.get', { sessionId }));
        if (body.action === 'goal.clear')
          return reply.send(
            await call('session.command.execute', {
              sessionId,
              commandId: 'goal',
              input: '/goal --clear'
            })
          );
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
            return sendError(reply, 404, 'RUN_NOT_FOUND');
          if (!['RUNNING', 'CANCELLING'].includes(String(run.status)))
            return sendError(reply, 409, 'RUN_STATE_CONFLICT', {
              message: 'The specified Run is no longer active.'
            });
          return reply.send(await call('run.cancel', { runId: run.id }));
        }
        if (body.action === 'watch') {
          if (
            input.ownsWorkbenchConnection?.(user.sessionHash, body.workbenchConnectionId) !== true
          )
            return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
          return reply.send(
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
          const defaults = Array.isArray(profiles.defaults)
            ? profiles.defaults.find((value) => isObject(value) && value.runner === runner)
            : undefined;
          const profile = Array.isArray(profiles.profiles)
            ? profiles.profiles.find((value) => isObject(value) && value.runner === runner)
            : undefined;
          const models = isObject(profile) && Array.isArray(profile.models) ? profile.models : [];
          const preferred = models.find((value) => isObject(value) && value.isDefault === true);
          model =
            body.modelId ??
            (isObject(defaults) ? defaults.modelId : undefined) ??
            (isObject(preferred) ? preferred.id : undefined);
        }
        if (runner === 'mar-agent' && typeof model !== 'string')
          return sendError(reply, 400, 'MODEL_ID_REQUIRED');
        const claimedSource = 'sourceSessionId' in body ? body.sourceSessionId : undefined;
        if (
          caller.type === 'execution' &&
          claimedSource !== undefined &&
          claimedSource !== caller.sessionId
        )
          return sendError(reply, 403, 'MARCTL_EXECUTION_SOURCE_MISMATCH');
        if (
          caller.type === 'execution' &&
          body.action === 'start' &&
          body.parentSessionId !== undefined &&
          body.parentSessionId !== caller.sessionId
        )
          return sendError(reply, 403, 'MARCTL_EXECUTION_SOURCE_MISMATCH');
        const sourceSessionId = caller.type === 'execution' ? caller.sessionId : undefined;
        const sourceSession =
          sourceSessionId === undefined
            ? undefined
            : sourceSessionId === sessionId
              ? session
              : object(object(await call('session.get', { sessionId: sourceSessionId })).session);
        if (sourceSession !== undefined && sourceSession.workspaceId !== scope.workspaceId)
          return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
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
          return reply.send(
            await sessionInputs.startSession(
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
            )
          );
        if (body.action === 'send')
          return reply.send(
            await sessionInputs.submitMessage(
              { ...executionContext, sessionId: sessionId as string },
              {
                content: body.content,
                clientMessageId: body.clientMessageId,
                deliveryIntent: body.deliveryIntent,
                ...runtimeModel
              },
              origin
            )
          );
        return reply.send(
          await sessionInputs.executeCommand(
            { ...executionContext, sessionId: sessionId as string },
            {
              commandId: 'goal',
              input: '/goal ' + body.content,
              ...runtimeModel
            },
            origin
          )
        );
      } catch (error) {
        if (error instanceof SessionRejection)
          return sendError(reply, error.status, error.code, error.options);
        return (input.onError ?? databaseError)(reply, error);
      }
    }
  );
  return async (user, scope, value, origin) => {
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
      channel: true,
      scheduled: false
    };
    const call = nodeCaller(input, actor);
    if (isManagedCommand(body)) return manageWorkspace(input, scope, user.userId, body, call);
    if (body.action === 'network') {
      if (body.command.operation === 'send' && body.command.input.approval)
        throw Error('RESOURCE_ACCESS_DENIED');
      return runNetwork(input, actor, body, call, undefined, origin);
    }
    if (body.action === 'goal.get') return call('session.goal.get', { sessionId: body.sessionId });
    if (body.action === 'goal.set' || body.action === 'goal.clear')
      return runNetwork(
        input,
        actor,
        {
          action: 'network',
          command: {
            operation: 'send',
            input: {
              agentId: body.sessionId,
              goal: body.action === 'goal.set' ? { objective: body.content } : { clear: true }
            }
          }
        },
        call
      );
    if (body.action === 'search')
      return relayHistorySearch(
        body,
        { ...user, caller: { type: 'delegation' }, workspaceId: scope.workspaceId },
        call
      );
    if (body.action === 'history.window') return relayHistoryWindow(body, body.sessionId, call);
    if (body.action === 'history')
      return call('session.turns.list', {
        sessionId: body.sessionId,
        unit: 'SEGMENT',
        cursor: body.cursor,
        limit: body.limit ?? 10
      });
    throw Error('MARCTL_SESSION_INPUT_INVALID');
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function object(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw new Error('NODE_RESPONSE_INVALID');
  return value;
}

import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  automationPatchSchema,
  conversationAutomationScope,
  isConversationAutomationScope,
  automationWriteSchema,
  MANAGEMENT_DEFAULT_LIMIT,
  scheduledNewSessionSchema,
  scheduledPreviewFields,
  scheduledTargetSchema,
  scheduledTaskRevisionSchema,
  scheduledTaskStateSchema,
  scheduledTimesAfter,
  suggestedScheduleDate,
  type ScheduledTarget
} from '@myagentroam/protocol';
import { isAllowedOrigin } from './auth.js';
import { auditAutomationChange } from './automation-commands.js';
import type { AuditObserver } from './audit.js';
import type { AutomationScope, AutomationStore } from './automation-store.js';
import { registerAutomationWebhookRoutes } from './automation-webhook-routes.js';
import { sendError } from './http-errors.js';
import { managementPageQuery, ManagementQueryError } from './management-pagination.js';
import { protectedAdmin, validCsrf, type CurrentUserSession } from './session.js';
import type { SessionRunStore } from './session-run-contracts.js';

const identifier = z.string().min(1).max(128);
const taskId = z.guid();
const scope = z.object({ nodeId: identifier, workspaceId: identifier });
const filters = scope.partial().extend({
  source: z.enum(['work', 'chat']).optional(),
  mine: z.enum(['true', 'false']).optional(),
  sessionId: z.string().min(1).max(512).optional(),
  q: z.string().trim().max(160).optional(),
  state: scheduledTaskStateSchema.optional(),
  taskId: taskId.optional()
});
const create = scope
  .extend({
    ...automationWriteSchema.omit({ webhookEnabled: true, webhookContextEnabled: true }).shape,
    target: scheduledTargetSchema
  })
  .strict();
const revision = scope.extend({ expectedRevision: scheduledTaskRevisionSchema });
const update = revision.extend({ patch: automationPatchSchema }).strict();
const proposal = scope.extend({ accept: z.boolean() }).strict();
const preview = scope.extend(scheduledPreviewFields).strict();

interface Workspace extends AutomationScope {
  readonly nodeName: string;
  readonly workspaceName: string;
}

interface Options {
  readonly app: FastifyInstance;
  readonly database: SessionRunStore;
  readonly publicOrigin: string | undefined;
  readonly store: Pick<
    AutomationStore,
    | 'get'
    | 'taskPage'
    | 'sessionIndicators'
    | 'historyPage'
    | 'historyDetail'
    | 'create'
    | 'update'
    | 'remove'
    | 'proposals'
    | 'resolveProposal'
  >;
  readonly directory: (userId: number) => Promise<{
    nodes: readonly {
      id: string;
      name: string;
      connected: boolean;
      supported: boolean;
      newSessionSupported: boolean;
      hourlySupported: boolean;
      webhookSupported: boolean;
      webhookContextSupported?: boolean;
    }[];
    workspaces: readonly Workspace[];
  }>;
  readonly canUse: (userId: number, scope: AutomationScope) => Promise<boolean>;
  readonly requireEditableNode: (nodeId: string) => void;
  readonly conversations?: {
    nodes(userId: number): Promise<string[]>;
    supported(nodeId: string): boolean;
    authorize(actor: CurrentUserSession, nodeId: string, id: string): Promise<string>;
  };
  readonly resolveSession: (
    actor: CurrentUserSession,
    scope: AutomationScope,
    sessionId: string
  ) => Promise<unknown>;
  readonly timezone: (scope: AutomationScope) => string;
  readonly fenceAdmissions: (
    scope: AutomationScope,
    taskId: string,
    revision: number
  ) => Promise<void>;
  readonly changed: (scope: AutomationScope) => void;
  readonly audits?: AuditObserver;
  readonly databaseError: (reply: FastifyReply, error: unknown) => FastifyReply;
  readonly webhooks: Pick<
    Parameters<typeof registerAutomationWebhookRoutes>[0],
    'store' | 'deliver'
  >;
  readonly now?: () => number;
}

/** Owns the HTTP contract, not task state or execution. Only target selection needs a Node RPC. */
export function registerAutomationRoutes(options: Options): void {
  const { app, database, publicOrigin, store, now = Date.now } = options;
  const requireScope = async (actor: CurrentUserSession, address: AutomationScope) => {
    if (isConversationAutomationScope(address.workspaceId)) {
      if (
        !options.conversations ||
        address.workspaceId !== conversationAutomationScope(actor.userId)
      )
        throw new Error('SCHEDULE_NOT_FOUND');
      return;
    }
    if (!(await options.canUse(actor.userId, address))) throw new Error('SCHEDULE_NOT_FOUND');
  };
  const current = async (address: AutomationScope, id: string) => {
    const task = await store.get(address, id);
    if (task === undefined) throw new Error('SCHEDULE_NOT_FOUND');
    return task;
  };
  const error = (reply: FastifyReply, cause: unknown) =>
    cause instanceof z.ZodError || cause instanceof ManagementQueryError
      ? sendError(reply, 400, 'SCHEDULE_INVALID')
      : options.databaseError(reply, cause);
  const targetBinding = async (
    actor: CurrentUserSession,
    address: AutomationScope,
    target: ScheduledTarget
  ) => {
    if (isConversationAutomationScope(address.workspaceId)) {
      if (target.kind !== 'existing' || !options.conversations?.supported(address.nodeId))
        throw new Error('CAPABILITY_UNAVAILABLE');
      const templateId = await options.conversations.authorize(
        actor,
        address.nodeId,
        target.sessionId
      );
      return {
        sessionId: target.sessionId,
        runner: 'mar-agent' as const,
        newSession: null,
        conversation: { id: target.sessionId, templateId }
      };
    }
    if (target.kind === 'newSession') {
      const { kind: _, ...newSession } = target;
      return { sessionId: null, runner: newSession.runner, newSession };
    }
    const result = z
      .object({
        session: z.object({
          externalSessionId: z.string(),
          workspaceId: identifier,
          runner: scheduledNewSessionSchema.shape.runner
        })
      })
      .safeParse(await options.resolveSession(actor, address, target.sessionId));
    if (
      !result.success ||
      result.data.session.workspaceId !== address.workspaceId ||
      result.data.session.externalSessionId !== target.sessionId
    )
      throw new Error('SESSION_NOT_FOUND');
    return { sessionId: target.sessionId, runner: result.data.session.runner, newSession: null };
  };

  registerAutomationWebhookRoutes({
    app,
    database,
    publicOrigin,
    databaseError: options.databaseError,
    ...(options.audits === undefined ? {} : { audits: options.audits }),
    now,
    ...options.webhooks,
    ownerScope: async (actor, nodeId, workspaceId, id) => {
      const address = { nodeId, workspaceId };
      await requireScope(actor, address);
      const task = await store.get(address, id);
      if (task?.ownerUserId !== actor.userId) return;
      if (task.conversation) {
        if (!task.sessionId || !options.conversations) return;
        await options.conversations.authorize(actor, nodeId, task.sessionId);
      }
      return {
        ...address,
        taskId: id,
        ownerUserId: actor.userId,
        generation: task.webhookGeneration
      };
    }
  });

  app.post('/api/automations/session-indicators', async (request, reply) => {
    if (!isAllowedOrigin(request, publicOrigin)) return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
    const actor = protectedAdmin(database, request, reply);
    if (actor === undefined) return;
    if (!validCsrf(request, actor)) return sendError(reply, 403, 'CSRF_INVALID');
    reply.header('cache-control', 'private, no-store');
    try {
      const { sessionIds, ...address } = scope
        .extend({
          sessionIds: z.array(z.string().min(1).max(512)).max(100)
        })
        .strict()
        .parse(request.body);
      await requireScope(actor, address);
      return reply.send(await store.sessionIndicators(address, sessionIds));
    } catch (cause) {
      return error(reply, cause);
    }
  });

  for (const listsRuns of [false, true])
    app.get(listsRuns ? '/api/automation-runs' : '/api/automations', async (request, reply) => {
      const actor = protectedAdmin(database, request, reply);
      if (actor === undefined) return;
      reply.header('cache-control', 'private, no-store');
      try {
        const raw = z.record(z.string(), z.unknown()).parse(request.query);
        if (raw.cursor !== undefined) throw new Error('SCHEDULE_INVALID');
        const query = filters.parse(raw);
        const page = managementPageQuery(raw) ?? { page: 1, limit: MANAGEMENT_DEFAULT_LIMIT };
        if (
          (query.sessionId !== undefined || query.taskId !== undefined) &&
          (query.nodeId === undefined || query.workspaceId === undefined)
        )
          throw new Error('SCHEDULE_INVALID');
        const directory =
          query.source === 'chat' ||
          (query.workspaceId && isConversationAutomationScope(query.workspaceId))
            ? { nodes: [], workspaces: [] }
            : await options.directory(actor.userId);
        const hostedKey = conversationAutomationScope(actor.userId);
        const hosted = options.conversations;
        const scopedChat = query.workspaceId === hostedKey && query.nodeId && query.sessionId;
        const chatNodes =
          hosted &&
          query.source !== 'work' &&
          (!query.workspaceId || query.workspaceId === hostedKey)
            ? await hosted.nodes(actor.userId)
            : [];
        // Listing and pausing owned tasks is independent of the live target. Save performs admission.
        const canCreateConversation = !!(
          scopedChat &&
          query.nodeId &&
          hosted?.supported(query.nodeId)
        );
        const chatScopes = chatNodes.map((nodeId) => ({
          nodeId,
          workspaceId: hostedKey,
          nodeName: '',
          workspaceName: ''
        }));
        const workspaces = [...directory.workspaces, ...chatScopes].filter(
          (entry) =>
            (query.nodeId === undefined || entry.nodeId === query.nodeId) &&
            (query.workspaceId === undefined || entry.workspaceId === query.workspaceId)
        );
        const labels = new Map(
          workspaces.map((entry) => [`${entry.nodeId}\0${entry.workspaceId}`, entry])
        );
        const connectedNodes = new Set(
          directory.nodes.filter((node) => node.connected).map((node) => node.id)
        );
        const presentation = (value: AutomationScope) =>
          labels.get(`${value.nodeId}\0${value.workspaceId}`)!;
        const conditions = {
          ...((
            listsRuns
              ? query.mine !== 'true'
              : query.mine === 'false' || query.sessionId !== undefined
          )
            ? {}
            : { ownerUserId: actor.userId }),
          ...(query.sessionId === undefined ? {} : { sessionId: query.sessionId })
        };
        if (listsRuns) {
          if (query.taskId !== undefined) {
            if (workspaces.length === 0) throw new Error('SCHEDULE_NOT_FOUND');
            await current({ nodeId: query.nodeId!, workspaceId: query.workspaceId! }, query.taskId);
          }
          const result = await store.historyPage(
            workspaces,
            {
              ...conditions,
              ...(query.taskId === undefined ? {} : { taskId: query.taskId })
            },
            page
          );
          return reply.send({
            ...result,
            unavailableNodeIds: [],
            workspaces: directory.workspaces,
            items: result.items.map((item) => ({ ...item, ...presentation(item) }))
          });
        }
        const result = await store.taskPage(
          workspaces,
          {
            ...conditions,
            ...(query.q ? { q: query.q } : {}),
            ...(query.state === undefined ? {} : { state: query.state })
          },
          page
        );
        const items = await Promise.all(
          result.items.map(async (item) => ({
            ...item,
            ...presentation(item),
            offline:
              item.workspaceId === hostedKey
                ? !hosted?.supported(item.nodeId)
                : !connectedNodes.has(item.nodeId),
            mine: item.ownerUserId === actor.userId,
            ownerName: (await database.userDisplayName(item.ownerUserId)) ?? null
          }))
        );
        return reply.send({
          ...result,
          items,
          ...(scopedChat ? { canCreateConversation } : {}),
          nodes: directory.nodes,
          workspaces: directory.workspaces,
          unavailableNodeIds: []
        });
      } catch (cause) {
        return error(reply, cause);
      }
    });

  for (const run of [false, true])
    app.get(run ? '/api/automation-runs/:id' : '/api/automations/:id', async (request, reply) => {
      const actor = protectedAdmin(database, request, reply);
      if (actor === undefined) return;
      reply.header('cache-control', 'private, no-store');
      try {
        const address = scope.parse(request.query);
        const { id } = z.object({ id: taskId }).parse(request.params);
        await requireScope(actor, address);
        if (run) {
          const item = await store.historyDetail(address, id);
          if (item === undefined) throw new Error('SCHEDULE_NOT_FOUND');
          return reply.send(item);
        }
        const task = await current(address, id);
        const proposals = (await store.proposals(address, id)).map(
          ({ id, baseRevision, patch }) => ({
            id,
            baseRevision,
            name: patch.name ?? null,
            objective: patch.objective ?? null,
            triggers: patch.triggers ?? null
          })
        );
        return reply.send({
          task,
          proposals,
          canResolveProposals: true,
          mine: task.ownerUserId === actor.userId,
          ownerName: (await database.userDisplayName(task.ownerUserId)) ?? null
        });
      } catch (cause) {
        return error(reply, cause);
      }
    });

  for (const [operation, method, url] of [
    ['create', 'POST', '/api/automations'],
    ['update', 'PUT', '/api/automations/:id'],
    ['remove', 'DELETE', '/api/automations/:id'],
    ['resolve', 'POST', '/api/automations/:id/proposals/:proposalId/resolve'],
    ['preview', 'POST', '/api/automations/preview']
  ] as const)
    app.route({
      method,
      url,
      async handler(request, reply) {
        if (!isAllowedOrigin(request, publicOrigin))
          return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
        const actor = protectedAdmin(database, request, reply);
        if (actor === undefined) return;
        if (!validCsrf(request, actor)) return sendError(reply, 403, 'CSRF_INVALID');
        try {
          const address = scope.parse(request.body);
          await requireScope(actor, address);
          const audit = (id: string, action: Parameters<typeof auditAutomationChange>[4]) =>
            auditAutomationChange(options.audits, actor.userId, address, id, action, request.id);
          if (operation === 'preview') {
            const input = preview.parse(request.body);
            const timezone =
              input.taskId === undefined
                ? options.timezone(address)
                : (await current(address, taskId.parse(input.taskId))).timezone;
            const at = now();
            return reply.send({
              timezone,
              times: input.triggers ? scheduledTimesAfter(input.triggers, timezone, at, 5) : [],
              ...(input.suggestTime === undefined
                ? {}
                : { suggestedDate: suggestedScheduleDate(input.suggestTime, timezone, at) })
            });
          }
          if (operation === 'create') {
            const {
              nodeId,
              workspaceId,
              target,
              enabled = true,
              notifyOnTerminal = false,
              graceMinutes = 0,
              ...input
            } = create.parse(request.body);
            options.requireEditableNode(nodeId);
            const binding = await targetBinding(actor, address, target);
            const task = await store.create({
              nodeId,
              workspaceId,
              ...input,
              ...binding,
              enabled,
              notifyOnTerminal,
              graceMinutes,
              ownerUserId: actor.userId,
              timezone: options.timezone(address)
            });
            audit(task.id, 'create');
            options.changed(address);
            return reply.send({ task });
          }
          const { id } = z.object({ id: taskId }).parse(request.params);
          if (operation === 'remove') {
            const { expectedRevision } = revision.strict().parse(request.body);
            await options.fenceAdmissions(address, id, expectedRevision);
            const result = await store.remove(address, id, expectedRevision);
            audit(id, 'remove');
            options.changed(address);
            return reply.send(result);
          }
          if (operation === 'resolve') {
            const { proposalId } = z.object({ proposalId: taskId }).parse(request.params);
            const { accept } = proposal.parse(request.body);
            const existing = await current(address, id);
            if (accept) await options.fenceAdmissions(address, id, existing.revision);
            const task = await store.resolveProposal(
              address,
              id,
              existing.revision,
              proposalId,
              actor.userId,
              accept
            );
            audit(id, 'resolveProposal');
            options.changed(address);
            return reply.send({ task });
          }
          const {
            expectedRevision,
            patch: { target, ...patch }
          } = update.parse(request.body);
          const existing = await current(address, id);
          if (
            (patch.webhookEnabled !== undefined || patch.webhookContextEnabled !== undefined) &&
            existing.ownerUserId !== actor.userId
          )
            throw new Error('SCHEDULE_NOT_FOUND');
          const hosted = existing.conversation;
          if (!hosted) options.requireEditableNode(address.nodeId);
          if (
            hosted &&
            target &&
            (target.kind !== 'existing' || target.sessionId !== existing.sessionId)
          )
            throw new Error('SCHEDULE_INVALID');
          const configuringHook =
            patch.webhookEnabled === true || patch.webhookContextEnabled === true;
          if (hosted && !existing.sessionId && (configuringHook || patch.enabled))
            throw new Error('SCHEDULE_NOT_FOUND');
          const binding =
            hosted &&
            ((patch.enabled ?? existing.enabled) || configuringHook) &&
            existing.sessionId !== null
              ? await targetBinding(actor, address, {
                  kind: 'existing',
                  sessionId: existing.sessionId
                })
              : target === undefined ||
                  (target.kind === 'existing' && target.sessionId === existing.sessionId)
                ? {}
                : await targetBinding(actor, address, target);
          await options.fenceAdmissions(address, id, expectedRevision);
          const task = await store.update(address, id, expectedRevision, {
            ...(patch.name === undefined ? {} : { name: patch.name }),
            ...(patch.objective === undefined ? {} : { objective: patch.objective }),
            ...(patch.triggers === undefined ? {} : { triggers: patch.triggers }),
            ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
            ...(patch.graceMinutes === undefined ? {} : { graceMinutes: patch.graceMinutes }),
            ...(patch.notifyOnTerminal === undefined
              ? {}
              : { notifyOnTerminal: patch.notifyOnTerminal }),
            ...(patch.webhookContextEnabled === undefined
              ? {}
              : { webhookContextEnabled: patch.webhookContextEnabled }),
            ...(patch.webhookEnabled === undefined ? {} : { webhookEnabled: patch.webhookEnabled }),
            ...binding,
            ownerUserId: actor.userId
          });
          audit(id, 'update');
          options.changed(address);
          return reply.send({ task });
        } catch (cause) {
          return error(reply, cause);
        }
      }
    });
}

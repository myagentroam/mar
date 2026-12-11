import { z } from 'zod';
import {
  automationRunsBeforeSchema,
  scheduledTaskFields,
  scheduledTaskPatchSchema,
  scheduledTargetSchema,
  type AutomationToolRequest,
  type ScheduledTarget
} from '@myagentroam/protocol';
import type { AutomationScope, AutomationStore, AutomationTask } from './automation-store.js';
import { emitAudit, type AuditObserver } from './audit.js';

const id = z.string().min(1).max(512);
const taskId = z.string().uuid();
export const automationCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('list'),
    limit: z.number().int().min(1).max(100).default(20),
    cursor: taskId.optional(),
    sessionId: id.optional()
  }),
  z.strictObject({ action: z.literal('get'), taskId }),
  z.strictObject({
    action: z.literal('runs'),
    taskId,
    page: z.number().int().positive().safe().default(1),
    before: automationRunsBeforeSchema.optional(),
    limit: z.number().int().min(1).max(30).optional()
  }),
  z.strictObject({
    action: z.literal('create'),
    target: scheduledTargetSchema,
    ...scheduledTaskFields
  }),
  z.strictObject({
    action: z.literal('update'),
    taskId,
    expectedRevision: z.number().int().positive().safe(),
    patch: scheduledTaskPatchSchema
  })
]);
export type AutomationCommand = z.input<typeof automationCommandSchema>;

export interface AutomationCommandScope extends AutomationScope {
  readonly userId: number;
  readonly session?: { readonly id: string; readonly runner: AutomationTask['runner'] };
}

/** Record only committed actions. Keep scheduling audit codes stable across the authority move. */
export function auditAutomationChange(
  observer: AuditObserver | undefined,
  actorUserId: number,
  { nodeId, workspaceId }: AutomationScope,
  id: string,
  operation: 'create' | 'update' | 'propose' | 'remove' | 'resolveProposal',
  requestId?: string
): void {
  if (observer === undefined) return;
  emitAudit(observer, {
    eventType: `schedule.task.${operation}`,
    actorUserId,
    nodeId,
    workspaceId,
    targetType: 'AUTOMATION_TASK',
    targetId: id,
    result: 'SUCCESS',
    ...(requestId === undefined ? {} : { requestId })
  });
}

function receipt(task: AutomationTask) {
  return { taskId: task.id, revision: task.revision, nextRunAt: task.nextRunAt };
}

function summary(task: AutomationTask) {
  return {
    ...receipt(task),
    name: task.name,
    state: !task.enabled
      ? 'PAUSED'
      : task.nextRunAt === null && !task.webhookEnabled
        ? 'COMPLETE'
        : 'SCHEDULED'
  };
}

/** Handles scoped CLI/Agent commands. Authentication and live Session resolution stay with callers. */
export class AutomationCommands {
  constructor(
    private readonly options: {
      readonly store: AutomationStore;
      readonly canUse: (scope: AutomationCommandScope) => Promise<boolean>;
      readonly timezone: (scope: AutomationScope) => string;
      readonly changed: (scope: AutomationScope) => void;
      readonly audits?: AuditObserver;
      readonly fence: (scope: AutomationScope, id: string, revision: number) => Promise<void>;
    }
  ) {}

  async invokeTool(
    nodeId: string,
    { workspaceId, sessionId, runner, userId, command }: AutomationToolRequest
  ) {
    const scope = { nodeId, workspaceId, userId, session: { id: sessionId, runner } };
    const input: AutomationCommand =
      command.action === 'create'
        ? { ...command, target: { kind: 'existing', sessionId } }
        : command.action === 'runs'
          ? { ...command, limit: command.limit ?? 10 }
          : command;
    return this.execute(scope, input, async () => ({ sessionId, runner, newSession: null }));
  }

  async execute(
    scope: AutomationCommandScope,
    raw: unknown,
    resolveTarget: (
      target: ScheduledTarget
    ) => Promise<Pick<AutomationTask, 'runner' | 'sessionId' | 'newSession'>>
  ): Promise<unknown> {
    const input = automationCommandSchema.parse(raw);
    if (!(await this.options.canUse(scope))) throw new Error('WORKSPACE_ACCESS_DENIED');
    const { store } = this.options;
    const fixed = scope.session?.id;
    if (input.action === 'list') {
      if (fixed !== undefined && input.sessionId !== undefined && input.sessionId !== fixed)
        throw new Error('SCHEDULE_NOT_FOUND');
      const { tasks, nextCursor } = await store.listById(
        scope,
        input.limit,
        fixed ?? input.sessionId,
        input.cursor
      );
      return fixed === undefined
        ? { tasks: tasks.map(summary), nextCursor }
        : { items: tasks.map(summary), ...(nextCursor === null ? {} : { nextCursor }) };
    }
    if (input.action === 'create') {
      if (
        fixed !== undefined &&
        (input.target.kind !== 'existing' || input.target.sessionId !== fixed)
      )
        throw new Error('SCHEDULE_NOT_FOUND');
      const binding = await resolveTarget(input.target);
      const task = await store.create({
        nodeId: scope.nodeId,
        workspaceId: scope.workspaceId,
        ownerUserId: scope.userId,
        ...binding,
        name: input.name,
        objective: input.objective,
        triggers: input.triggers,
        enabled: true,
        graceMinutes: 0,
        notifyOnTerminal: false,
        timezone: this.options.timezone(scope)
      });
      auditAutomationChange(this.options.audits, scope.userId, scope, task.id, 'create');
      this.options.changed(scope);
      return { ...receipt(task), timezone: task.timezone };
    }
    const task = await store.get(scope, input.taskId);
    if (task === undefined || (fixed !== undefined && task.sessionId !== fixed))
      throw new Error('SCHEDULE_NOT_FOUND');
    if (input.action === 'get') {
      const detail = {
        ...summary(task),
        objective: task.objective,
        triggers: task.triggers,
        timezone: task.timezone
      };
      return fixed === undefined ? { task: detail } : detail;
    }
    if (input.action === 'runs') {
      const result = await store.historyPage(
        [scope],
        {
          taskId: task.id,
          ...(fixed === undefined ? {} : { sessionId: fixed }),
          ...(input.before === undefined ? {} : { before: input.before })
        },
        { page: input.page, limit: input.limit ?? 20 }
      );
      const occurrences = result.items.map(({ dueAt, state, startedAt, endedAt, reason, run }) => ({
        dueAt,
        state,
        ...(startedAt === null ? {} : { startedAt }),
        ...(endedAt === null ? {} : { endedAt }),
        ...(reason === null ? {} : { reason }),
        ...(run === null ? {} : { runId: run.runId })
      }));
      if (fixed !== undefined) {
        const last = result.items.at(-1);
        return {
          items: occurrences,
          ...(result.hasMore && last !== undefined
            ? { nextBefore: { dueAt: last.dueAt, occurrenceId: last.occurrenceId } }
            : {})
        };
      }
      return { occurrencePage: result.page, occurrenceTotal: result.total, occurrences };
    }
    const patch = {
      ...(input.patch.name === undefined ? {} : { name: input.patch.name }),
      ...(input.patch.objective === undefined ? {} : { objective: input.patch.objective }),
      ...(input.patch.triggers === undefined ? {} : { triggers: input.patch.triggers })
    };
    if (task.ownerUserId !== scope.userId) {
      const proposal = await store.propose(
        scope,
        task.id,
        input.expectedRevision,
        scope.userId,
        patch
      );
      auditAutomationChange(this.options.audits, scope.userId, scope, task.id, 'propose');
      this.options.changed(scope);
      return proposal;
    }
    await this.options.fence(scope, task.id, input.expectedRevision);
    const updated = await store.update(scope, task.id, input.expectedRevision, patch);
    auditAutomationChange(this.options.audits, scope.userId, scope, task.id, 'update');
    this.options.changed(scope);
    return receipt(updated);
  }
}

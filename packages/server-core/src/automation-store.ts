import { lockConversationTarget } from './conversation-automation-store.js';
import { randomUUID } from 'node:crypto';
import {
  assertScheduleTimezone,
  conversationAutomationScope,
  isConversationAutomationScope,
  scheduledTaskPatchSchema,
  scheduledRulesKey,
  scheduledTimesAfter,
  type AutomationDispatch,
  type AutomationWebhookDelivery,
  type AutomationFenceResult,
  type AutomationRunsBefore,
  type AutomationTerminalNotification,
  type ManagementPageQuery,
  type ScheduledNewSession,
  type ScheduledTaskState,
  type ScheduledTrigger
} from '@myagentroam/protocol';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import {
  lockMysqlNode,
  lockMysqlUsers,
  lockMysqlWorkspace,
  withMysqlTransaction
} from './mysql-reference-store.js';
import { readManagementPage } from './management-pagination.js';
import type { AutomationWebhookScope } from './automation-webhook-store.js';

const timedTriggerKey = (dueAt: number) => `t:${dueAt}`;
const availableNodes = (busyNodes: readonly string[]) =>
  busyNodes.length ? ` AND task.node_id NOT IN (${busyNodes.map(() => '?').join(',')})` : '';

/** Preview only. Removing a task still checks its admission fence under lock. */
export async function assertUserAutomationsSettled(connection: PoolConnection, userId: number) {
  const [pending] = await connection.execute<RowDataPacket[]>(
    `SELECT r.id FROM workspace_automations t JOIN workspace_automation_runs r ON r.task_id=t.id
     WHERE t.owner_user_id=? AND r.admission_pending=1 LIMIT 1`,
    [userId]
  );
  if (pending.length) throw new Error('SCHEDULE_ADMISSION_IN_PROGRESS');
}

async function assertNoPendingAdmission(connection: PoolConnection, id: string): Promise<void> {
  const [admitting] = await connection.execute<RowDataPacket[]>(
    'SELECT id FROM workspace_automation_runs WHERE task_id=? AND admission_pending=1 LIMIT 1 FOR UPDATE',
    [id]
  );
  if (admitting.length !== 0) throw new Error('SCHEDULE_ADMISSION_IN_PROGRESS');
}

async function deleteAutomation(connection: PoolConnection, id: string): Promise<void> {
  await connection.execute('DELETE FROM automation_webhook_secrets WHERE task_id=?', [id]);
  await connection.execute('DELETE FROM workspace_automation_deliveries WHERE task_id=?', [id]);
  await connection.execute('DELETE FROM workspace_automation_runs WHERE task_id=?', [id]);
  await connection.execute('DELETE FROM workspace_automation_proposals WHERE task_id=?', [id]);
  await connection.execute('DELETE FROM workspace_automations WHERE id=?', [id]);
}

/** Suspend future work, retaining the admission fence for already submitted runs. */
export async function pauseUserAutomations(
  connection: PoolConnection,
  userId: number,
  now: number
) {
  const [tasks] = await connection.execute<RowDataPacket[]>(
    'SELECT id,node_id FROM workspace_automations WHERE owner_user_id=? AND enabled=1 ORDER BY id FOR UPDATE',
    [userId]
  );
  if (!tasks.length) return [];
  const ids = tasks.map((t) => String(t['id']));
  await connection.query(
    'UPDATE workspace_automations SET enabled=0,next_run_at=NULL,revision=revision+1,updated_at=? WHERE id IN (?)',
    [now, ids]
  );
  await connection.query(
    "DELETE FROM workspace_automation_runs WHERE task_id IN (?) AND webhook_channel IS NOT NULL AND status='CLAIMED' AND admission_pending=0",
    [ids]
  );
  await connection.query(
    "UPDATE workspace_automation_runs SET status='SKIPPED',code='SCHEDULE_TASK_CHANGED' WHERE task_id IN (?) AND status IN ('CLAIMED','WAITING') AND admission_pending=0",
    [ids]
  );
  await connection.query('DELETE FROM workspace_automation_proposals WHERE task_id IN (?)', [ids]);
  return [...new Set(tasks.map((t) => String(t['node_id'])))];
}

/** Resource deletion holds the corresponding user or Workspace lock before entering here. */
export async function removeResourceAutomations(
  connection: PoolConnection,
  scope: { nodeId: string; workspaceId?: string } | { ownerUserId: number }
): Promise<void> {
  const [where, values] =
    'ownerUserId' in scope
      ? ['owner_user_id=?', [scope.ownerUserId]]
      : scope.workspaceId === undefined
        ? ['node_id=?', [scope.nodeId]]
        : ['node_id=? AND workspace_id=?', [scope.nodeId, scope.workspaceId]];
  const [tasks] = await connection.execute<(RowDataPacket & { id: string })[]>(
    `SELECT id FROM workspace_automations WHERE ${where} ORDER BY id FOR UPDATE`,
    values
  );
  for (const { id } of tasks) {
    await assertNoPendingAdmission(connection, id);
    await deleteAutomation(connection, id);
  }
  if ('ownerUserId' in scope)
    await connection.execute(
      'DELETE FROM workspace_automation_proposals WHERE proposed_by_user_id=?',
      [scope.ownerUserId]
    );
  else {
    await connection.execute(
      `DELETE FROM workspace_automation_removed_sessions WHERE ${where}`,
      values
    );
    await connection.execute(
      `DELETE FROM workspace_automation_session_pins WHERE ${where}`,
      values
    );
  }
}

export interface AutomationScope {
  readonly nodeId: string;
  readonly workspaceId: string;
}

export interface AutomationSessionPin extends AutomationScope {
  readonly sessionId: string;
  readonly receiptId: string;
}

async function recordSessionPin(connection: PoolConnection, task: AutomationTask): Promise<void> {
  if (task.conversation || !task.enabled || task.nextRunAt === null || task.sessionId === null)
    return;
  await connection.execute(
    `INSERT INTO workspace_automation_session_pins (node_id,workspace_id,session_id,receipt_id,retry_at)
     VALUES (?,?,?,?,0) AS pin ON DUPLICATE KEY UPDATE receipt_id=pin.receipt_id,retry_at=0`,
    [task.nodeId, task.workspaceId, task.sessionId, randomUUID()]
  );
}

export interface AutomationConfiguration {
  /** The fixed-target index holds a Conversation ID, never its private SDK Session. */
  readonly conversation?: { readonly id: string; readonly templateId: string };
  readonly webhookContextEnabled?: boolean;
  readonly name: string;
  readonly objective: string;
  readonly timezone: string;
  readonly triggers: readonly ScheduledTrigger[];
  readonly runner: ScheduledNewSession['runner'];
  readonly newSession: ScheduledNewSession | null;
  readonly graceMinutes: number;
  readonly notifyOnTerminal: boolean;
}

export interface AutomationTask extends AutomationScope, AutomationConfiguration {
  readonly id: string;
  readonly ownerUserId: number;
  readonly sessionId: string | null;
  readonly enabled: boolean;
  readonly webhookEnabled: boolean;
  readonly webhookGeneration: number;
  readonly revision: number;
  readonly nextRunAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

type TaskRow = RowDataPacket & {
  id: string;
  node_id: string;
  workspace_id: string;
  owner_user_id: number;
  session_id: string | null;
  configuration: AutomationConfiguration | string;
  enabled: number;
  webhook_enabled: number;
  webhook_generation: number;
  revision: number;
  next_run_at: number | null;
  created_at: number;
  updated_at: number;
};
type WaitingRow = TaskRow & {
  occurrence_id: string;
  occurrence_due_at: number;
  occurrence_expires_at: number;
  matched_triggers: number[] | string;
};
type HistoryRow = RowDataPacket & {
  id: string;
  task_id: string;
  due_at: number;
  status: string;
  code: string | null;
  webhook_channel: AutomationWebhookDelivery['channel'] | null;
  snapshot:
    | ({ name: string; sessionId: string | null } & Pick<AutomationDispatch, 'webhookContext'>)
    | string;
  session_id: string | null;
  run_id: string | null;
  started_at: number | null;
  ended_at: number | null;
  node_id: string;
  workspace_id: string;
};

interface AutomationListFilter {
  readonly ownerUserId?: number;
  readonly sessionId?: string;
}

const newSession = "JSON_TYPE(JSON_EXTRACT(task.configuration,'$.newSession'))='OBJECT'";
const caseFilter = {
  scheduled: 'task.enabled=1 AND (task.next_run_at IS NOT NULL OR task.webhook_enabled=1)',
  paused: `task.enabled=0 AND (task.session_id IS NOT NULL OR ${newSession})`,
  finished: 'task.enabled=1 AND task.next_run_at IS NULL AND task.webhook_enabled=0',
  unbound: `task.session_id IS NULL AND NOT (${newSession})`
} satisfies Record<ScheduledTaskState, string>;

function selection(scopes: readonly AutomationScope[], ownerUserId?: number) {
  const where = [`(task.node_id,task.workspace_id) IN (${scopes.map(() => '(?,?)').join(',')})`];
  const params: (string | number)[] = scopes.flatMap((scope) => [scope.nodeId, scope.workspaceId]);
  if (ownerUserId !== undefined) {
    where.push('task.owner_user_id=?');
    params.push(ownerUserId);
  }
  return { where, params };
}

const emptyPage = (limit: number) => ({
  items: [],
  page: 1,
  pageSize: limit,
  total: 0,
  hasMore: false
});
const parseSnapshot = (row: HistoryRow) =>
  typeof row.snapshot === 'string'
    ? (JSON.parse(row.snapshot) as Exclude<HistoryRow['snapshot'], string>)
    : row.snapshot;

function summarizeRun(row: HistoryRow, snapshot = parseSnapshot(row)) {
  return {
    occurrenceId: row.id,
    taskId: row.task_id,
    nodeId: row.node_id,
    workspaceId: row.workspace_id,
    dueAt: Number(row.due_at),
    state: row.status === 'SUBMITTED' && row.run_id === null ? 'QUEUED' : row.status,
    reason: row.code,
    name: snapshot.name,
    ...(row.webhook_channel === null ? {} : { webhookChannel: row.webhook_channel }),
    startedAt: row.started_at === null ? null : Number(row.started_at),
    endedAt: row.ended_at === null ? null : Number(row.ended_at),
    run:
      row.run_id === null || row.session_id === null
        ? null
        : { runId: row.run_id, sessionId: row.session_id }
  };
}

type CreateTask = AutomationScope &
  AutomationConfiguration &
  Pick<AutomationTask, 'ownerUserId' | 'sessionId' | 'enabled'>;
type TaskPatch = Partial<
  AutomationConfiguration &
    Pick<AutomationTask, 'ownerUserId' | 'sessionId' | 'enabled' | 'webhookEnabled'>
>;

export interface AutomationClaim {
  readonly id: string;
  readonly task: AutomationTask;
  readonly dueAt: number;
  readonly expiresAt: number | null;
  readonly matchedTriggers: readonly number[];
  readonly delivery?: AutomationWebhookDelivery;
}

// History and dispatch must use the same opt-in decision from the claimed revision.
export function claimedWebhookContext({
  task,
  delivery
}: Pick<AutomationClaim, 'task' | 'delivery'>): Pick<AutomationDispatch, 'webhookContext'> {
  return delivery && task.webhookContextEnabled
    ? { webhookContext: { provider: delivery.channel, target: delivery.target } }
    : {};
}

export type AutomationSubmissionReceipt =
  | { readonly runId: string; readonly sessionId?: string }
  | { readonly queueItemId: string; readonly sessionId?: string };

export type AutomationRunFact = {
  readonly sessionId?: string | undefined;
  readonly runId: string;
} & (
  | { readonly kind: 'started'; readonly at: number }
  | {
      readonly kind: 'finished';
      readonly state: 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
      readonly at: number;
      readonly code?: string | undefined;
    }
);

type QueueRemovalFact = {
  readonly kind: 'queueRemoved';
  readonly queueItemId: string;
  readonly at: number;
};
const openRun = `(status IN ('SUBMITTING','SUBMITTED') OR
  (status='FAILED' AND code IN ('SCHEDULE_SUBMISSION_OUTCOME_UNKNOWN','SCHEDULE_RESTART_OUTCOME_UNKNOWN')))`;

type ProposalPatch = Partial<Pick<AutomationConfiguration, 'name' | 'objective' | 'triggers'>>;
type ProposalRow = RowDataPacket & {
  id: string;
  proposed_by_user_id: number;
  base_revision: number;
  patch: ProposalPatch | string;
  created_at: number;
};
const pendingProposalsLimit = 50;

const scopeCondition = 'id=? AND node_id=? AND workspace_id=?';
const address = ({ nodeId, workspaceId }: AutomationScope, id: string) => [id, nodeId, workspaceId];

async function assertLiveBinding(
  connection: PoolConnection,
  scope: AutomationScope,
  sessionId: string | null
): Promise<void> {
  if (sessionId === null) return;
  // The caller holds a shared Workspace lock; removal takes it exclusively before marking the ID.
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT session_id FROM workspace_automation_removed_sessions
     WHERE node_id=? AND workspace_id=? AND session_id=? FOR SHARE`,
    [scope.nodeId, scope.workspaceId, sessionId]
  );
  if (rows.length !== 0) throw new Error('SESSION_NOT_FOUND');
}

function configuration(input: AutomationConfiguration): AutomationConfiguration {
  const {
    name,
    objective,
    timezone,
    triggers,
    runner,
    newSession,
    graceMinutes,
    webhookContextEnabled = false,
    notifyOnTerminal
  } = input;
  return {
    ...(input.conversation ? { conversation: input.conversation } : {}),
    name,
    objective,
    timezone,
    triggers,
    runner,
    newSession,
    graceMinutes,
    webhookContextEnabled,
    notifyOnTerminal
  };
}

function fromRow(row: TaskRow): AutomationTask {
  return {
    ...(typeof row.configuration === 'string'
      ? (JSON.parse(row.configuration) as AutomationConfiguration)
      : row.configuration),
    id: row.id,
    nodeId: row.node_id,
    workspaceId: row.workspace_id,
    ownerUserId: Number(row.owner_user_id),
    sessionId: row.session_id,
    enabled: Boolean(row.enabled),
    webhookEnabled: Boolean(row.webhook_enabled),
    webhookGeneration: Number(row.webhook_generation),
    revision: Number(row.revision),
    nextRunAt: row.next_run_at === null ? null : Number(row.next_run_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  };
}

function requireNext(
  { triggers, timezone }: AutomationConfiguration,
  now: number,
  webhook: boolean
) {
  const next = scheduledTimesAfter(triggers, timezone, now, 1)[0]?.dueAt ?? null;
  if (next === null && !webhook) throw new Error('SCHEDULE_NEXT_TIME_UNAVAILABLE');
  return next;
}

/** Owns Server task revisions, trigger claims and the durable submission boundary. No Node RPCs. */
export class AutomationStore {
  constructor(
    private readonly pool: Pool,
    private readonly now = Date.now
  ) {}

  async sessionIndicators(scope: AutomationScope, ids: readonly string[]) {
    if (ids.length === 0) return { sessionIds: [], automationSessionIds: [] };
    const [rows] = await this.pool.execute<
      (RowDataPacket & { session_id: string; has_upcoming: number })[]
    >(
      `SELECT session_id, MAX(enabled=1 AND next_run_at IS NOT NULL) AS has_upcoming
       FROM workspace_automations
       WHERE node_id=? AND workspace_id=? AND session_id IN (${ids.map(() => '?').join(',')})
       GROUP BY session_id`,
      [scope.nodeId, scope.workspaceId, ...ids]
    );
    // The existing scheduled subset protects pinning; the badge indicates any binding.
    return {
      sessionIds: rows.filter((row) => row.has_upcoming === 1).map((row) => row.session_id),
      automationSessionIds: rows.map((row) => row.session_id)
    };
  }

  async dueSessionPins(now: number): Promise<AutomationSessionPin[]> {
    const [rows] = await this.pool.execute<(RowDataPacket & AutomationSessionPin)[]>(
      `SELECT node_id AS nodeId,workspace_id AS workspaceId,session_id AS sessionId,receipt_id AS receiptId
       FROM workspace_automation_session_pins WHERE retry_at<=? ORDER BY retry_at,receipt_id LIMIT 32`,
      [now]
    );
    return rows;
  }

  async nextSessionPinAt(): Promise<number | null> {
    const [rows] = await this.pool.execute<(RowDataPacket & { retry_at: number })[]>(
      'SELECT retry_at FROM workspace_automation_session_pins ORDER BY retry_at LIMIT 1'
    );
    return rows[0] === undefined ? null : Number(rows[0].retry_at);
  }

  async settleSessionPin(pin: AutomationSessionPin, retryAt?: number): Promise<void> {
    const key = [pin.nodeId, pin.workspaceId, pin.sessionId, pin.receiptId];
    const where = 'node_id=? AND workspace_id=? AND session_id=? AND receipt_id=?';
    await (retryAt === undefined
      ? this.pool.execute(`DELETE FROM workspace_automation_session_pins WHERE ${where}`, key)
      : this.pool.execute(
          `UPDATE workspace_automation_session_pins SET retry_at=? WHERE ${where}`,
          [retryAt, ...key]
        ));
  }

  checkSessionPin(scope: AutomationScope, sessionId: string, receiptId?: string): Promise<boolean> {
    if (receiptId !== undefined) {
      // A manual unpin can withdraw pending pin work before a delayed request reaches Node.
      return this.pool
        .execute<RowDataPacket[]>(
          `SELECT receipt_id FROM workspace_automation_session_pins
         WHERE node_id=? AND workspace_id=? AND session_id=? AND receipt_id=?`,
          [scope.nodeId, scope.workspaceId, sessionId, receiptId]
        )
        .then(([rows]) => rows.length !== 0);
    }
    return withMysqlTransaction(this.pool, async (connection) => {
      const key = [scope.nodeId, scope.workspaceId, sessionId];
      // Serialize even when no task exists: an enable after this check must leave a pin receipt.
      const [workspaces] = await connection.execute<RowDataPacket[]>(
        'SELECT workspace_id FROM workspaces WHERE workspace_id=? AND node_id=? FOR UPDATE',
        [scope.workspaceId, scope.nodeId]
      );
      if (workspaces.length === 0) return true;
      const [rows] = await connection.execute<RowDataPacket[]>(
        `SELECT id FROM workspace_automations WHERE node_id=? AND workspace_id=? AND session_id=?
         AND enabled=1 AND next_run_at IS NOT NULL LIMIT 1 FOR UPDATE`,
        key
      );
      if (rows.length !== 0) return false;
      await connection.execute(
        'DELETE FROM workspace_automation_session_pins WHERE node_id=? AND workspace_id=? AND session_id=?',
        key
      );
      return true;
    });
  }

  async #find(
    connection: Pick<PoolConnection, 'execute'>,
    scope: AutomationScope,
    id: string,
    lock = false
  ) {
    const [rows] = await connection.execute<TaskRow[]>(
      `SELECT * FROM workspace_automations WHERE ${scopeCondition}${lock ? ' FOR UPDATE' : ''}`,
      address(scope, id)
    );
    return rows[0] === undefined ? undefined : fromRow(rows[0]);
  }

  get(scope: AutomationScope, id: string) {
    return this.#find(this.pool, scope, id);
  }

  async withoutScheduledConversations(nodeId: string, ids: string[]) {
    if (!ids.length) return [];
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT session_id FROM workspace_automations task
      WHERE node_id=? AND session_id IN (?) AND configuration->'$.conversation' IS NOT NULL AND enabled=1
      AND (webhook_enabled=1 OR next_run_at IS NOT NULL OR EXISTS (SELECT 1 FROM workspace_automation_runs r WHERE r.task_id=task.id AND r.revision=task.revision AND r.status IN ('CLAIMED','WAITING','SUBMITTING')))`,
      [nodeId, ids]
    );
    const retained = new Set(rows.map((row) => row.session_id));
    return ids.filter((id) => !retained.has(id));
  }

  async conversationNodes(userId: number) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT DISTINCT node_id FROM workspace_automations WHERE owner_user_id=? AND workspace_id=?',
      [userId, conversationAutomationScope(userId)]
    );
    return rows.map((row) => String(row['node_id']));
  }

  async registeredWorkspaces(nodeId: string): Promise<{ id: string; displayName?: string }[]> {
    const [rows] = await this.pool.execute<
      (RowDataPacket & { workspace_id: string; display_name: string | null })[]
    >('SELECT workspace_id,display_name FROM workspaces WHERE node_id=? ORDER BY workspace_id', [
      nodeId
    ]);
    return rows.map(({ workspace_id, display_name }) => ({
      id: workspace_id,
      ...(display_name === null ? {} : { displayName: display_name })
    }));
  }

  async listById(scope: AutomationScope, limit: number, sessionId?: string, after?: string) {
    const where = ['node_id=?', 'workspace_id=?'];
    const params: (string | number)[] = [scope.nodeId, scope.workspaceId];
    if (sessionId !== undefined) {
      where.push('session_id=?');
      params.push(sessionId);
    }
    if (after !== undefined) {
      where.push('id>?');
      params.push(after);
    }
    // mysql2 binds JS numbers as doubles in execute(), which MySQL rejects for LIMIT.
    const [rows] = await this.pool.query<TaskRow[]>(
      `SELECT * FROM workspace_automations WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`,
      [...params, limit + 1]
    );
    const tasks = rows.slice(0, limit).map(fromRow);
    return { tasks, nextCursor: rows.length > limit ? tasks.at(-1)!.id : null };
  }

  /** Callers supply only currently authorized scopes; filter before count and pagination. */
  async taskPage(
    scopes: readonly AutomationScope[],
    filter: AutomationListFilter & { state?: ScheduledTaskState; q?: string },
    query: ManagementPageQuery
  ) {
    if (scopes.length === 0) return emptyPage(query.limit);
    const { where, params } = selection(scopes, filter.ownerUserId);
    if (filter.sessionId !== undefined) {
      where.push('task.session_id=?');
      params.push(filter.sessionId);
    }
    if (filter.q) {
      where.push("INSTR(LOWER(task.configuration->>'$.name'), LOWER(?)) > 0");
      params.push(filter.q);
    }
    if (filter.state !== undefined) where.push(caseFilter[filter.state]);
    const source = `FROM workspace_automations task WHERE ${where.join(' AND ')}`;
    // Only hosted scopes use directory titles. Match the directory's binary keys exactly.
    const title = scopes.some((scope) => isConversationAutomationScope(scope.workspaceId))
      ? `, (SELECT d.title FROM conversation_directory d
          WHERE d.user_id=task.owner_user_id AND d.node_id=task.node_id COLLATE utf8mb4_0900_bin
            AND d.conversation_id=task.session_id COLLATE utf8mb4_0900_bin
            AND task.configuration->'$.conversation' IS NOT NULL) AS conversation_title`
      : '';
    const { rows, ...page } = await readManagementPage(this.pool, query, {
      countSql: `SELECT COUNT(*) AS total ${source}`,
      rowsSql: `SELECT task.*${title} ${source} ORDER BY task.node_id,task.workspace_id,task.id`,
      params
    });
    const items = (rows as TaskRow[]).map((row) => {
      const {
        id,
        nodeId,
        workspaceId,
        ownerUserId,
        name,
        runner,
        sessionId,
        newSession,
        enabled,
        webhookEnabled,
        nextRunAt,
        objective,
        conversation
      } = fromRow(row);
      return {
        id,
        nodeId,
        workspaceId,
        ownerUserId,
        name,
        runner,
        sessionId,
        enabled,
        webhookEnabled,
        nextRunAt,
        ...(conversation ? { sessionTitle: row['conversation_title'] as string | null } : {}),
        objectivePreview: objective.slice(0, 180),
        targetKind:
          sessionId !== null
            ? conversation
              ? ('conversation' as const)
              : ('existing' as const)
            : newSession !== null
              ? ('newSession' as const)
              : ('unbound' as const)
      };
    });
    return { ...page, items };
  }

  async historyPage(
    scopes: readonly AutomationScope[],
    filter: AutomationListFilter & { taskId?: string; before?: AutomationRunsBefore },
    query: ManagementPageQuery
  ) {
    if (scopes.length === 0) return emptyPage(query.limit);
    const { where, params } = selection(scopes, filter.ownerUserId);
    if (filter.taskId !== undefined) {
      where.push('task.id=?');
      params.push(filter.taskId);
    }
    if (typeof filter.before === 'number') {
      where.push('occurrence.due_at<?');
      params.push(filter.before);
    } else if (filter.before !== undefined) {
      where.push('(occurrence.due_at<? OR (occurrence.due_at=? AND occurrence.id<?))');
      params.push(filter.before.dueAt, filter.before.dueAt, filter.before.occurrenceId);
    }
    if (filter.sessionId !== undefined) {
      where.push(
        "JSON_UNQUOTE(JSON_EXTRACT(occurrence.snapshot,'$.sessionId')) COLLATE utf8mb4_bin=?"
      );
      params.push(filter.sessionId);
    }
    const source = `FROM workspace_automation_runs occurrence JOIN workspace_automations task
      ON task.id=occurrence.task_id WHERE ${where.join(' AND ')}`;
    const { rows, ...page } = await readManagementPage(this.pool, query, {
      countSql: `SELECT COUNT(*) AS total ${source}`,
      rowsSql: `SELECT occurrence.*,task.node_id,task.workspace_id ${source}
        ORDER BY occurrence.due_at DESC,task.node_id,occurrence.id DESC`,
      params
    });
    return { ...page, items: (rows as HistoryRow[]).map((row) => summarizeRun(row)) };
  }

  async historyDetail(scope: AutomationScope, id: string) {
    const [rows] = await this.pool.execute<HistoryRow[]>(
      `SELECT occurrence.*,task.node_id,task.workspace_id FROM workspace_automation_runs occurrence
       JOIN workspace_automations task ON task.id=occurrence.task_id
       WHERE occurrence.id=? AND task.node_id=? AND task.workspace_id=?`,
      address(scope, id)
    );
    if (rows[0] === undefined) return undefined;
    const snapshot = parseSnapshot(rows[0]);
    return { ...summarizeRun(rows[0], snapshot), snapshot };
  }

  /** Resolves an explicit Node notification against retained, committed history. */
  async terminalNotificationTarget(scope: AutomationScope, event: AutomationTerminalNotification) {
    const [rows] = await this.pool.execute<(HistoryRow & TaskRow)[]>(
      `SELECT task.*, occurrence.session_id AS execution_session_id, occurrence.ended_at
       FROM workspace_automation_runs occurrence JOIN workspace_automations task ON task.id=occurrence.task_id
       WHERE occurrence.id=? AND task.node_id=? AND task.workspace_id=? AND occurrence.run_id=?
       AND occurrence.status=? AND occurrence.ended_at IS NOT NULL`,
      [
        ...address(scope, event.executionId),
        event.runId,
        event.outcome === 'INTERRUPTED' ? 'CANCELLED' : event.outcome
      ]
    );
    const row = rows[0];
    if (row === undefined) return;
    const task = fromRow(row);
    if (!task.notifyOnTerminal) return;
    const session = event.session;
    return {
      kind: 'SCHEDULE_TERMINAL' as const,
      notificationId: `automation-terminal:${event.executionId}`,
      runId: event.runId,
      outcome: event.outcome,
      occurredAt: Number(row.ended_at),
      userId: task.ownerUserId,
      workspaceId: scope.workspaceId,
      ...(session !== undefined && session.id === row['execution_session_id']
        ? {
            targetType: 'WORKSPACE_SESSION',
            sessionId: session.id,
            sessionTitle: session.title,
            sessionGroup: session.group
          }
        : {
            targetType: 'SCHEDULED_TASK',
            taskId: task.id,
            taskName: task.name,
            reference: { kind: 'occurrence', id: event.executionId }
          })
    };
  }

  /** The proposal must still belong to this task and Workspace when Node requests an alert. */
  async proposalNotificationTarget(scope: AutomationScope, taskId: string, proposalId: string) {
    const [rows] = await this.pool.execute<(TaskRow & { proposal_created_at: number })[]>(
      `SELECT task.*, proposal.created_at AS proposal_created_at
       FROM workspace_automation_proposals proposal JOIN workspace_automations task ON task.id=proposal.task_id
       WHERE proposal.id=? AND task.id=? AND task.node_id=? AND task.workspace_id=?`,
      [proposalId, ...address(scope, taskId)]
    );
    const row = rows[0];
    if (row === undefined) return;
    const task = fromRow(row);
    return {
      kind: 'SCHEDULE_PROPOSAL',
      targetType: 'SCHEDULED_TASK',
      notificationId: `automation-proposal:${proposalId}`,
      runId: proposalId,
      occurredAt: Number(row.proposal_created_at),
      userId: task.ownerUserId,
      workspaceId: task.workspaceId,
      taskId,
      taskName: task.name,
      reference: { kind: 'proposal', id: proposalId }
    };
  }

  async create(input: CreateTask): Promise<AutomationTask> {
    assertScheduleTimezone(input.timezone);
    const now = this.now();
    const task: AutomationTask = {
      ...input,
      webhookContextEnabled: input.webhookContextEnabled ?? false,
      id: randomUUID(),
      webhookEnabled: false,
      webhookGeneration: 1,
      revision: 1,
      nextRunAt: input.enabled ? requireNext(input, now, false) : null,
      createdAt: now,
      updatedAt: now
    };
    return withMysqlTransaction(this.pool, async (connection) => {
      await lockMysqlUsers(connection, [task.ownerUserId]);
      await lockMysqlNode(connection, task.nodeId);
      if (task.conversation) {
        if (
          task.workspaceId !== conversationAutomationScope(task.ownerUserId) ||
          task.sessionId !== task.conversation.id ||
          task.newSession
        )
          throw new Error('SCHEDULE_INVALID');
        await lockConversationTarget(
          connection,
          task.ownerUserId,
          task.nodeId,
          task.conversation.id,
          task.conversation.templateId
        );
      } else {
        await lockMysqlWorkspace(connection, task.workspaceId, task.nodeId);
        await assertLiveBinding(connection, task, task.sessionId);
      }
      await connection.execute(
        `INSERT INTO workspace_automations (id,node_id,workspace_id,owner_user_id,session_id,
         configuration,enabled,webhook_enabled,webhook_generation,revision,next_run_at,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,0,1,1,?,?,?)`,
        [
          ...address(task, task.id),
          task.ownerUserId,
          task.sessionId,
          JSON.stringify(configuration(task)),
          Number(task.enabled),
          task.nextRunAt,
          now,
          now
        ]
      );
      await recordSessionPin(connection, task);
      return task;
    });
  }

  update(scope: AutomationScope, id: string, revision: number, patch: TaskPatch) {
    return this.#writeTask(
      scope,
      id,
      revision,
      (connection, previous) => this.#updateTask(connection, previous, patch),
      patch.ownerUserId,
      true,
      patch
    );
  }

  async #updateTask(
    connection: PoolConnection,
    previous: AutomationTask,
    patch: TaskPatch
  ): Promise<AutomationTask> {
    const { id, revision } = previous;
    const now = this.now();
    const next = { ...previous, ...patch, updatedAt: now, revision: revision + 1 };
    const ownerChanged = next.ownerUserId !== previous.ownerUserId;
    if (
      previous.conversation &&
      (ownerChanged ||
        next.newSession ||
        next.sessionId !== previous.sessionId ||
        next.conversation?.id !== previous.conversation.id)
    )
      throw new Error('SCHEDULE_INVALID');
    if (ownerChanged) {
      next.webhookGeneration += 1;
      next.webhookEnabled = false;
      next.webhookContextEnabled = false;
    }
    const removedWebhook = previous.webhookEnabled && !next.webhookEnabled;
    const rescheduled =
      !previous.enabled ||
      next.timezone !== previous.timezone ||
      (patch.triggers !== undefined &&
        scheduledRulesKey(next.triggers) !== scheduledRulesKey(previous.triggers));
    next.nextRunAt = !next.enabled
      ? null
      : rescheduled
        ? requireNext(next, now, next.webhookEnabled || removedWebhook)
        : previous.nextRunAt;
    if (removedWebhook && next.nextRunAt === null) next.enabled = false;
    if (next.enabled && next.sessionId === null && next.newSession === null)
      throw new Error('SCHEDULE_TARGET_REQUIRED');
    if (
      next.enabled &&
      !next.webhookEnabled &&
      next.nextRunAt === null &&
      next.triggers.length === 0
    )
      throw new Error('SCHEDULE_NEXT_TIME_UNAVAILABLE');

    // Resuming without a timed occurrence relies on a usable Webhook even when the patch
    // leaves the Webhook flag unchanged. Revocation itself still only affects new verification.
    const reliesOnWebhookToResume = !previous.enabled && next.enabled && next.nextRunAt === null;
    if (next.webhookEnabled && (patch.webhookEnabled === true || reliesOnWebhookToResume)) {
      const [secrets] = await connection.execute<RowDataPacket[]>(
        `SELECT id FROM automation_webhook_secrets WHERE task_id=? AND node_id=? AND workspace_id=?
           AND owner_user_id=? AND generation=? LIMIT 1 FOR SHARE`,
        [...address(next, id), next.ownerUserId, next.webhookGeneration]
      );
      if (secrets.length === 0) throw new Error('AUTOMATION_WEBHOOK_SECRET_REQUIRED');
    }
    if (ownerChanged) await this.#deleteSecrets(connection, previous);
    await connection.execute(
      `UPDATE workspace_automations SET owner_user_id=?,session_id=?,configuration=?,enabled=?,webhook_enabled=?,
         webhook_generation=?,revision=?,next_run_at=?,updated_at=? WHERE id=?`,
      [
        next.ownerUserId,
        next.sessionId,
        JSON.stringify(configuration(next)),
        Number(next.enabled),
        Number(next.webhookEnabled),
        next.webhookGeneration,
        next.revision,
        next.nextRunAt,
        now,
        id
      ]
    );
    const [skipped] = await connection.execute<ResultSetHeader>(
      `UPDATE workspace_automation_runs SET status='SKIPPED',code='SCHEDULE_TASK_CHANGED'
         WHERE task_id=? AND webhook_channel IS NULL AND status IN ('CLAIMED','WAITING')`,
      [id]
    );
    if (skipped.affectedRows !== 0) await this.#pruneTerminal(connection, id);
    await connection.execute(
      `DELETE FROM workspace_automation_runs WHERE task_id=? AND webhook_channel IS NOT NULL AND status='CLAIMED'`,
      [id]
    );
    await connection.execute('DELETE FROM workspace_automation_proposals WHERE task_id=?', [id]);
    if (previous.nextRunAt === null || previous.sessionId !== next.sessionId)
      await recordSessionPin(connection, next);
    return next;
  }

  propose(
    scope: AutomationScope,
    id: string,
    revision: number,
    actorUserId: number,
    patch: ProposalPatch
  ) {
    const validated = scheduledTaskPatchSchema.parse(patch);
    return this.#writeTask(
      scope,
      id,
      revision,
      async (connection, task) => {
        if (actorUserId === task.ownerUserId) throw new Error('SCHEDULE_PROPOSAL_INVALID');
        const [count] = await connection.execute<(RowDataPacket & { total: number })[]>(
          'SELECT COUNT(*) AS total FROM workspace_automation_proposals WHERE task_id=?',
          [id]
        );
        if (Number(count[0]!.total) >= pendingProposalsLimit)
          throw new Error('SCHEDULE_PROPOSAL_LIMIT');
        const proposalId = randomUUID();
        await connection.execute(
          `INSERT INTO workspace_automation_proposals (id,task_id,proposed_by_user_id,base_revision,patch,created_at)
         VALUES (?,?,?,?,?,?)`,
          [proposalId, id, actorUserId, revision, JSON.stringify(validated), this.now()]
        );
        return { proposalId, baseRevision: revision, status: 'PENDING' } as const;
      },
      actorUserId,
      false
    );
  }

  async proposals(scope: AutomationScope, id: string) {
    const [rows] = await this.pool.execute<ProposalRow[]>(
      `SELECT proposal.* FROM workspace_automation_proposals proposal JOIN workspace_automations task
       ON proposal.task_id=task.id WHERE task.id=? AND task.node_id=? AND task.workspace_id=?
       ORDER BY proposal.created_at DESC,proposal.id DESC`,
      address(scope, id)
    );
    return rows.map((proposal) => ({
      id: proposal.id,
      proposedByUserId: Number(proposal.proposed_by_user_id),
      baseRevision: Number(proposal.base_revision),
      patch:
        typeof proposal.patch === 'string'
          ? (JSON.parse(proposal.patch) as ProposalPatch)
          : proposal.patch,
      createdAt: Number(proposal.created_at)
    }));
  }

  resolveProposal(
    scope: AutomationScope,
    id: string,
    revision: number,
    proposalId: string,
    actorUserId: number,
    accept: boolean
  ) {
    return this.#writeTask(
      scope,
      id,
      revision,
      async (connection, task) => {
        const [rows] = await connection.execute<ProposalRow[]>(
          'SELECT * FROM workspace_automation_proposals WHERE task_id=? AND id=? FOR UPDATE',
          [id, proposalId]
        );
        const proposal = rows[0];
        if (proposal === undefined) throw new Error('SCHEDULE_PROPOSAL_NOT_FOUND');
        if (Number(proposal.base_revision) !== task.revision)
          throw new Error('SCHEDULE_REVISION_CONFLICT');
        if (accept) {
          const patch =
            typeof proposal.patch === 'string'
              ? (JSON.parse(proposal.patch) as ProposalPatch)
              : proposal.patch;
          return this.#updateTask(connection, task, { ...patch, ownerUserId: actorUserId });
        }
        await connection.execute(
          'DELETE FROM workspace_automation_proposals WHERE id=? AND task_id=?',
          [proposalId, id]
        );
        return task;
      },
      actorUserId,
      accept
    );
  }

  remove(scope: AutomationScope, id: string, revision: number) {
    return this.#writeTask(scope, id, revision, async (connection) => {
      await deleteAutomation(connection, id);
      return { removed: true } as const;
    });
  }

  /** Node has removed the target under Session mutation admission. Keep admitted history. */
  async unbindRemovedSession(scope: AutomationScope, sessionId: string): Promise<boolean> {
    return withMysqlTransaction(this.pool, async (connection) => {
      // A receipt may outlive Workspace registration. Only write while that scope exists.
      const [nodes] = await connection.execute<RowDataPacket[]>(
        'SELECT id FROM nodes WHERE id=? FOR SHARE',
        [scope.nodeId]
      );
      if (nodes.length === 0) return false;
      const [workspaces] = await connection.execute<RowDataPacket[]>(
        'SELECT workspace_id FROM workspaces WHERE workspace_id=? AND node_id=? FOR UPDATE',
        [scope.workspaceId, scope.nodeId]
      );
      if (workspaces.length === 0) return false;
      await connection.execute(
        `INSERT INTO workspace_automation_removed_sessions (node_id,workspace_id,session_id) VALUES (?,?,?)
         ON DUPLICATE KEY UPDATE session_id=session_id`,
        [scope.nodeId, scope.workspaceId, sessionId]
      );
      const [rows] = await connection.execute<TaskRow[]>(
        'SELECT * FROM workspace_automations WHERE node_id=? AND workspace_id=? AND session_id=? ORDER BY id FOR UPDATE',
        [scope.nodeId, scope.workspaceId, sessionId]
      );
      for (const row of rows)
        await this.#updateTask(connection, fromRow(row), {
          sessionId: null,
          enabled: false,
          webhookEnabled: false
        });
      await connection.execute(
        'DELETE FROM workspace_automation_session_pins WHERE node_id=? AND workspace_id=? AND session_id=?',
        [scope.nodeId, scope.workspaceId, sessionId]
      );
      return rows.length !== 0;
    });
  }

  async pendingAdmissions(scope: AutomationScope, id: string, revision: number): Promise<string[]> {
    const task = await this.get(scope, id);
    if (task === undefined) throw new Error('SCHEDULE_NOT_FOUND');
    if (task.revision !== revision) throw new Error('SCHEDULE_REVISION_CONFLICT');
    const [rows] = await this.pool.execute<(RowDataPacket & { id: string })[]>(
      `SELECT id FROM workspace_automation_runs WHERE task_id=? AND admission_pending=1
       AND status='FAILED' ORDER BY id LIMIT 32`,
      [id]
    );
    return rows.map((row) => row.id);
  }

  async settleAdmissionFence(
    scope: AutomationScope,
    taskId: string,
    result: AutomationFenceResult
  ) {
    if (result.state === 'QUEUED' || result.state === 'SUBMITTED') {
      const { sessionId } = result;
      await this.#acceptReceipt(scope, taskId, result.executionId, {
        ...(result.state === 'QUEUED'
          ? { queueItemId: result.queueItemId }
          : { runId: result.runId }),
        ...(sessionId === undefined ? {} : { sessionId })
      });
      return;
    }
    await withMysqlTransaction(this.pool, async (connection) => {
      if ((await this.#find(connection, scope, taskId, true)) === undefined) return;
      if (result.state === 'FENCED') {
        // Only this proof permits redelivery: Node prevented admission for the old execution ID.
        await connection.execute(
          `DELETE delivery FROM workspace_automation_deliveries delivery
           JOIN workspace_automation_runs occurrence ON delivery.task_id=occurrence.task_id
             AND delivery.channel=occurrence.webhook_channel AND delivery.delivery_id=occurrence.delivery_id
           WHERE occurrence.id=? AND occurrence.task_id=? AND occurrence.admission_pending=1`,
          [result.executionId, taskId]
        );
      }
      const [settled] = await connection.execute<ResultSetHeader>(
        `UPDATE workspace_automation_runs SET admission_pending=0,status=?,code=?
         WHERE id=? AND task_id=? AND admission_pending=1`,
        [
          result.state === 'FENCED' ? 'CANCELLED' : 'FAILED',
          result.state === 'FENCED'
            ? 'SCHEDULE_TASK_CHANGED'
            : 'SCHEDULE_SUBMISSION_OUTCOME_UNKNOWN',
          result.executionId,
          taskId
        ]
      );
      if (settled.affectedRows === 1) await this.#pruneTerminal(connection, taskId);
    });
  }

  #writeTask<T>(
    scope: AutomationScope,
    id: string,
    revision: number,
    action: (connection: PoolConnection, task: AutomationTask) => Promise<T>,
    ownerUserId?: number,
    changesDispatch = true,
    binding?: Pick<TaskPatch, 'sessionId' | 'conversation'>
  ) {
    return withMysqlTransaction(this.pool, async (connection) => {
      await lockMysqlUsers(connection, [ownerUserId]);
      if (changesDispatch) {
        try {
          await lockMysqlNode(connection, scope.nodeId);
          if (!isConversationAutomationScope(scope.workspaceId))
            await lockMysqlWorkspace(connection, scope.workspaceId, scope.nodeId);
        } catch (error) {
          if (
            error instanceof Error &&
            ['NODE_NOT_FOUND', 'WORKSPACE_NOT_FOUND'].includes(error.message)
          )
            throw new Error('SCHEDULE_NOT_FOUND');
          throw error;
        }
      }
      // Resume and Webhook edits must serialize with template changes in the same order as creation.
      if (binding?.conversation) {
        if (
          ownerUserId === undefined ||
          scope.workspaceId !== conversationAutomationScope(ownerUserId)
        )
          throw new Error('SCHEDULE_INVALID');
        const { id, templateId } = binding.conversation;
        await lockConversationTarget(connection, ownerUserId, scope.nodeId, id, templateId);
      } else if (binding?.sessionId != null && !isConversationAutomationScope(scope.workspaceId)) {
        await assertLiveBinding(connection, scope, binding.sessionId);
      }
      const task = await this.#find(connection, scope, id, true);
      if (task === undefined) throw new Error('SCHEDULE_NOT_FOUND');
      if (task.revision !== revision) throw new Error('SCHEDULE_REVISION_CONFLICT');
      // The Node may already hold a permit. Never report a successful mutation
      // while that admission is still in flight; an offline task without a permit
      // needs no Node request at all.
      if (changesDispatch) await assertNoPendingAdmission(connection, id);
      return action(connection, task);
    });
  }

  #deleteSecrets(connection: PoolConnection, task: AutomationTask) {
    return connection.execute(
      'DELETE FROM automation_webhook_secrets WHERE task_id=? AND node_id=? AND workspace_id=?',
      address(task, task.id)
    );
  }

  async due(
    at: number,
    limit: number,
    busyNodes: readonly string[] = []
  ): Promise<AutomationTask[]> {
    const [rows] = await this.pool.query<TaskRow[]>(
      `SELECT task.* FROM workspace_automations task
       WHERE next_run_at<=? AND enabled=1${availableNodes(busyNodes)}
       ORDER BY next_run_at,id LIMIT ?`,
      [at, ...busyNodes, limit]
    );
    return rows.map(fromRow);
  }

  async nextWake(busyNodes: readonly string[] = []): Promise<number | null> {
    const available = availableNodes(busyNodes);
    const [rows] = await this.pool.execute<(RowDataPacket & { wake_at: number | null })[]>(
      `SELECT MIN(deadline) AS wake_at FROM (
         SELECT MIN(next_run_at) AS deadline FROM workspace_automations task WHERE enabled=1${available}
         UNION ALL
         SELECT MIN(occurrence.expires_at) AS deadline FROM workspace_automation_runs occurrence
         JOIN workspace_automations task ON task.id=occurrence.task_id AND task.revision=occurrence.revision
         WHERE occurrence.status='WAITING'${available}
       ) AS deadlines`,
      [...busyNodes, ...busyNodes]
    );
    return rows[0]?.wake_at == null ? null : Number(rows[0].wake_at);
  }

  async waiting(busyNodes: readonly string[] = []): Promise<AutomationClaim[]> {
    const [rows] = await this.pool.execute<WaitingRow[]>(
      `SELECT task.*, occurrence.id AS occurrence_id, occurrence.due_at AS occurrence_due_at,
       occurrence.expires_at AS occurrence_expires_at,
       JSON_EXTRACT(occurrence.snapshot, '$.matchedTriggers') AS matched_triggers
       FROM workspace_automation_runs occurrence JOIN workspace_automations task ON task.id=occurrence.task_id
       WHERE occurrence.status='WAITING' AND task.revision=occurrence.revision${availableNodes(busyNodes)}
       ORDER BY occurrence.due_at,task.id`,
      [...busyNodes]
    );
    return rows.map((row) => ({
      id: row.occurrence_id,
      task: fromRow(row),
      dueAt: Number(row.occurrence_due_at),
      expiresAt: Number(row.occurrence_expires_at),
      matchedTriggers:
        typeof row.matched_triggers === 'string'
          ? (JSON.parse(row.matched_triggers) as number[])
          : row.matched_triggers
    }));
  }

  claimTimed(scope: AutomationScope, id: string, revision: number, dueAt: number) {
    return withMysqlTransaction(this.pool, async (connection) => {
      const task = await this.#find(connection, scope, id, true);
      const now = this.now();
      if (!task?.enabled || task.revision !== revision || task.nextRunAt !== dueAt || dueAt > now)
        return undefined;
      const { triggers, timezone } = task;
      const recurring = scheduledTimesAfter(
        triggers.filter((item) => item.kind !== 'once'),
        timezone,
        now,
        1
      )[0]?.dueAt;
      const finite = scheduledTimesAfter(
        triggers.filter((item) => item.kind === 'once'),
        timezone,
        dueAt,
        1
      )[0]?.dueAt;
      const next = Math.min(recurring ?? Infinity, finite ?? Infinity);
      const match = scheduledTimesAfter(triggers, timezone, dueAt - 1, 1)[0];
      const matchedTriggers = match?.dueAt === dueAt ? match.matchedTriggers : [];
      const expiresAt = matchedTriggers.some((index) => triggers[index]?.kind === 'once')
        ? dueAt + task.graceMinutes * 60_000
        : null;
      await connection.execute(
        'UPDATE workspace_automations SET next_run_at=?,updated_at=? WHERE id=?',
        [Number.isFinite(next) ? next : null, now, id]
      );
      const [prior] = await connection.execute<RowDataPacket[]>(
        'SELECT id FROM workspace_automation_runs WHERE task_id=? AND trigger_key=?',
        [id, timedTriggerKey(dueAt)]
      );
      if (prior.length !== 0) return undefined;
      return this.#record(connection, { task, dueAt, expiresAt, matchedTriggers });
    });
  }

  claimWebhook(scope: AutomationWebhookScope, delivery: AutomationWebhookDelivery) {
    return withMysqlTransaction(this.pool, async (connection) => {
      const task = await this.#find(connection, scope, scope.taskId, true);
      if (
        !task?.enabled ||
        !task.webhookEnabled ||
        task.ownerUserId !== scope.ownerUserId ||
        task.webhookGeneration !== scope.generation
      )
        throw Object.assign(new Error('AUTOMATION_WEBHOOK_DISABLED'), {
          code: 'AUTOMATION_WEBHOOK_DISABLED'
        });
      if (delivery.verificationOnly) return 'verified' as const;
      const [seen] = await connection.execute<(RowDataPacket & { accepted: number })[]>(
        'SELECT accepted FROM workspace_automation_deliveries WHERE task_id=? AND channel=? AND delivery_id=?',
        [task.id, delivery.channel, delivery.deliveryId]
      );
      if (seen[0] !== undefined)
        return seen[0].accepted ? ('duplicate' as const) : ('pending' as const);
      const [pending] = await connection.execute<RowDataPacket[]>(
        `SELECT 1 FROM workspace_automation_runs WHERE task_id=? AND webhook_channel=? AND delivery_id=?
         AND status='CLAIMED' LIMIT 1`,
        [task.id, delivery.channel, delivery.deliveryId]
      );
      if (pending.length !== 0) return 'pending' as const;
      return this.#record(connection, {
        task,
        dueAt: this.now(),
        expiresAt: null,
        matchedTriggers: [],
        delivery
      });
    });
  }

  async #record(
    connection: PoolConnection,
    occurrence: Omit<AutomationClaim, 'id'>
  ): Promise<AutomationClaim> {
    const { task, dueAt, expiresAt, delivery, matchedTriggers } = occurrence;
    const id = randomUUID();
    const snapshot = {
      name: task.name,
      objective: task.objective,
      revision: task.revision,
      sessionId: task.sessionId,
      ownerUserId: task.ownerUserId,
      timezone: task.timezone,
      matchedTriggers,
      target: task.newSession,
      ...claimedWebhookContext(occurrence)
    };
    await connection.execute(
      `INSERT INTO workspace_automation_runs (id,task_id,revision,due_at,trigger_key,expires_at,webhook_channel,delivery_id,snapshot,status)
       VALUES (?,?,?,?,?,?,?,?,?,'CLAIMED')`,
      [
        id,
        task.id,
        task.revision,
        dueAt,
        delivery === undefined ? timedTriggerKey(dueAt) : `w:${id}`,
        expiresAt,
        delivery?.channel ?? null,
        delivery?.deliveryId ?? null,
        JSON.stringify(snapshot)
      ]
    );
    return { ...occurrence, id };
  }

  async beginSubmission(occurrence: AutomationClaim): Promise<boolean> {
    const { task: expected, id, delivery } = occurrence;
    return withMysqlTransaction(this.pool, async (connection) => {
      const task = await this.#find(connection, expected, expected.id, true);
      if (!task?.enabled || task.revision !== expected.revision) return false;
      const [result] = await connection.execute<ResultSetHeader>(
        `UPDATE workspace_automation_runs SET status='SUBMITTING',admission_pending=1 WHERE id=? AND task_id=? AND revision=?
         AND status IN ('CLAIMED','WAITING')`,
        [id, task.id, task.revision]
      );
      if (result.affectedRows !== 1) return false;
      // Terminal history may be pruned; an admitted delivery must still never run twice.
      if (delivery !== undefined)
        await connection.execute(
          'INSERT INTO workspace_automation_deliveries (task_id,channel,delivery_id) VALUES (?,?,?)',
          [task.id, delivery.channel, delivery.deliveryId]
        );
      return true;
    });
  }

  accepted(occurrence: AutomationClaim, receipt: AutomationSubmissionReceipt) {
    const { id, task } = occurrence;
    return this.#acceptReceipt(task, task.id, id, receipt);
  }

  #acceptReceipt(
    scope: AutomationScope,
    taskId: string,
    id: string,
    receipt: AutomationSubmissionReceipt
  ) {
    return withMysqlTransaction(this.pool, async (connection) => {
      if ((await this.#find(connection, scope, taskId, true)) === undefined) return;
      const [updated] = await connection.execute<ResultSetHeader>(
        `UPDATE workspace_automation_runs SET status='SUBMITTED',admission_pending=0,code=NULL,run_id=?,queue_item_id=?,session_id=?
         WHERE id=? AND task_id=? AND admission_pending=1`,
        [
          'runId' in receipt ? receipt.runId : null,
          'queueItemId' in receipt ? receipt.queueItemId : null,
          receipt.sessionId ?? null,
          id,
          taskId
        ]
      );
      if (updated.affectedRows === 1) await this.#acceptDelivery(connection, id);
    });
  }

  /** Apply only facts from the authenticated Node that owns this execution. */
  async receiveRunFact(
    scope: AutomationScope,
    executionId: string,
    fact: AutomationRunFact | QueueRemovalFact
  ) {
    const [rows] = await this.pool.execute<(RowDataPacket & { task_id: string })[]>(
      'SELECT task_id FROM workspace_automation_runs WHERE id=?',
      [executionId]
    );
    const taskId = rows[0]?.task_id;
    if (taskId === undefined) return false;
    return withMysqlTransaction(this.pool, async (connection) => {
      const task = await this.#find(connection, scope, taskId, true);
      if (task === undefined) return false;
      const [result] =
        fact.kind === 'queueRemoved'
          ? await connection.execute<ResultSetHeader>(
              `UPDATE workspace_automation_runs SET status='CANCELLED',admission_pending=0,code=NULL,queue_item_id=?
               WHERE id=? AND task_id=? AND run_id IS NULL
                 AND (queue_item_id IS NULL OR queue_item_id=?) AND ${openRun}`,
              [fact.queueItemId, executionId, taskId, fact.queueItemId]
            )
          : fact.kind === 'started'
            ? await connection.execute<ResultSetHeader>(
                // Control handlers may commit out of order. A late start can only enrich its Run.
                `UPDATE workspace_automation_runs SET
                   status=IF(${openRun},'SUBMITTED',status),code=IF(status='SUBMITTED',NULL,code),admission_pending=0,
                   run_id=?,session_id=COALESCE(session_id,?),started_at=COALESCE(started_at,?)
                 WHERE id=? AND task_id=? AND
                   ((${openRun} AND run_id IS NULL) OR run_id=?)`,
                [fact.runId, fact.sessionId ?? null, fact.at, executionId, taskId, fact.runId]
              )
            : await connection.execute<ResultSetHeader>(
                `UPDATE workspace_automation_runs SET status=?,admission_pending=0,code=?,run_id=?,
                   session_id=COALESCE(?,session_id),ended_at=?
                 WHERE id=? AND task_id=? AND ${openRun} AND (run_id IS NULL OR run_id=?)`,
                [
                  fact.state,
                  fact.code ?? null,
                  fact.runId,
                  fact.sessionId ?? null,
                  fact.at,
                  executionId,
                  taskId,
                  fact.runId
                ]
              );
      if (result.affectedRows !== 1) return false;
      await this.#acceptDelivery(connection, executionId);
      if (fact.kind !== 'started') await this.#pruneTerminal(connection, taskId);
      return true;
    });
  }

  #acceptDelivery(connection: PoolConnection, executionId: string) {
    return connection.execute(
      `UPDATE workspace_automation_deliveries delivery JOIN workspace_automation_runs occurrence
       ON delivery.task_id=occurrence.task_id AND delivery.channel=occurrence.webhook_channel
       AND delivery.delivery_id=occurrence.delivery_id SET delivery.accepted=1 WHERE occurrence.id=?`,
      [executionId]
    );
  }

  async #pruneTerminal(connection: PoolConnection, taskId: string) {
    // Unknown submissions stay eligible for reconciliation until their admission is settled.
    await connection.execute(
      `DELETE occurrence FROM workspace_automation_runs occurrence JOIN (
         SELECT id FROM workspace_automation_runs WHERE task_id=?
         AND admission_pending=0 AND status IN ('SUCCEEDED','SKIPPED','FAILED','CANCELLED') ORDER BY due_at DESC,id DESC
         LIMIT 18446744073709551615 OFFSET 100
       ) AS discarded ON discarded.id=occurrence.id`,
      [taskId]
    );
  }

  async releaseWebhook(occurrence: AutomationClaim): Promise<void> {
    await this.pool.execute(
      `DELETE FROM workspace_automation_runs WHERE id=? AND task_id=? AND webhook_channel IS NOT NULL AND status='CLAIMED'`,
      [occurrence.id, occurrence.task.id]
    );
  }

  async defer(occurrence: AutomationClaim, code: string): Promise<void> {
    const { task: expected, id } = occurrence;
    await withMysqlTransaction(this.pool, async (connection) => {
      const task = await this.#find(connection, expected, expected.id, true);
      if (!task?.enabled || task.revision !== expected.revision) return;
      await connection.execute(
        `UPDATE workspace_automation_runs SET status='WAITING',code=? WHERE id=? AND task_id=?
         AND expires_at>due_at AND status IN ('CLAIMED','WAITING')`,
        [code, id, task.id]
      );
    });
  }

  async closeUnaccepted(occurrence: AutomationClaim, status: 'SKIPPED' | 'FAILED', code: string) {
    const { id, task } = occurrence;
    await withMysqlTransaction(this.pool, async (connection) => {
      const current = await this.#find(connection, task, task.id, true);
      if (!current) return;
      const [result] = await connection.execute<ResultSetHeader>(
        `UPDATE workspace_automation_runs SET status=?,code=? WHERE id=? AND task_id=?
         AND status IN ('CLAIMED','WAITING','SUBMITTING')`,
        [status, code, id, task.id]
      );
      if (result.affectedRows !== 1) return;
      if (
        current.conversation &&
        current.revision === task.revision &&
        [
          'CONVERSATION_TEMPLATE_NOT_AUTHORIZED',
          'CONVERSATION_TEMPLATE_NOT_PUBLISHED',
          'CONVERSATION_TEMPLATE_NOT_FOUND'
        ].includes(code)
      ) {
        // Retire every outstanding catch-up on this revision, as for an owner pause.
        await this.#updateTask(connection, current, { enabled: false });
      }
      await this.#pruneTerminal(connection, task.id);
    });
  }

  recoverInterrupted() {
    return withMysqlTransaction(this.pool, async (connection) => {
      await connection.execute(
        "DELETE FROM workspace_automation_runs WHERE status='CLAIMED' AND webhook_channel IS NOT NULL"
      );
      await connection.execute(
        `UPDATE workspace_automation_runs SET status='WAITING'
         WHERE status='CLAIMED' AND expires_at>due_at`
      );
      // Startup runs before dispatch begins. Only tasks gaining terminal history need pruning.
      const [skippedTasks] = await connection.execute<(RowDataPacket & { task_id: string })[]>(
        "SELECT DISTINCT task_id FROM workspace_automation_runs WHERE status='CLAIMED'"
      );
      await connection.execute(
        `UPDATE workspace_automation_runs SET status='SKIPPED',code='SCHEDULE_SERVER_RESTARTED'
         WHERE status='CLAIMED'`
      );
      for (const { task_id } of skippedTasks) await this.#pruneTerminal(connection, task_id);
      await connection.execute(
        `UPDATE workspace_automation_runs SET status='FAILED',code='SCHEDULE_RESTART_OUTCOME_UNKNOWN'
         WHERE status='SUBMITTING'`
      );
    });
  }
}

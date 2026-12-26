import { workEvent, type WorkEvent, type AssistantBinding } from './personal-agent-notification.js';
import {
  withMysqlTransaction,
  lockMysqlUsers,
  lockMysqlNode,
  lockMysqlWorkspace
} from './mysql-reference-store.js';
import type { UserLocale } from './auth-contracts.js';
import { readMysqlUserLocale, writeMysqlUserLocale } from './mysql-authentication.js';
import { createHash, randomUUID } from 'node:crypto';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { NotificationStore, NotificationDeliveryContext } from './notification-contracts.js';
import type { NodeRequestAuthorization } from './node-access-contracts.js';
import { workbenchNotificationMessages } from './i18n/workbench-notifications.js';
import {
  NOTIFICATION_TARGET_READ_ID_LIMIT,
  agentNotificationLabelSchema,
  isPublicErrorCode,
  scheduledTaskNotificationPayloadSchema,
  serverNotificationSchema,
  type NotificationTarget as StoredWorkbenchNotificationTarget,
  type ServerNotification as StoredWorkbenchNotification
} from '@myagentroam/protocol';

export type { UserLocale } from './auth-contracts.js';
export type {
  NotificationTarget as StoredWorkbenchNotificationTarget,
  ServerNotification as StoredWorkbenchNotification
} from '@myagentroam/protocol';

const PREVIEW_DELAY_MS = 15_000;
const TTL_MS = 24 * 60 * 60_000;
const CLEANUP_INTERVAL_MS = 5 * 60_000;

export type { NotificationDeliveryContext } from './notification-contracts.js';

/** Persists authorized Workbench notifications and dispatches new ones after commit. */
export class WorkbenchNotificationService {
  private lastCleanupAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly database: NotificationStore,
    private readonly authorizeNodeRequest: NodeRequestAuthorization,
    private readonly push: (userId: number, message: object) => void,
    private readonly now: () => number = Date.now,
    private readonly authorizeConversationTarget?: (
      userId: number,
      nodeId: string,
      templateId: string
    ) => Promise<boolean>,
    private readonly onCreated?: (
      userId: number,
      notification: StoredWorkbenchNotification,
      authorize: () => Promise<boolean>,
      context: NotificationDeliveryContext
    ) => void,
    private readonly conversationTitle?: (
      userId: number,
      nodeId: string,
      conversationId: string,
      templateId: string
    ) => Promise<string | undefined>,
    private readonly onWorkEvent?: (event: WorkEvent, target: AssistantBinding) => void
  ) {}

  async consume(nodeId: string, value: unknown): Promise<boolean> {
    return this.persist(nodeId, value, false);
  }

  /** Only the Server's automation projector may pass a resolved Run or proposal here. */
  async consumeAutomation(nodeId: string, value: unknown): Promise<boolean> {
    return this.persist(nodeId, value, true);
  }

  private async persist(nodeId: string, value: unknown, automation: boolean): Promise<boolean> {
    const payload = parsePayload(value, automation);
    if (payload === undefined) return false;
    const authorize = async () =>
      payload.targetType === 'CONVERSATION'
        ? ((await this.authorizeConversationTarget?.(payload.userId, nodeId, payload.templateId)) ??
          false)
        : this.authorizeNodeRequest(
            payload.userId,
            nodeId,
            automation ? 'automation.notification.receive' : 'workbench.event.receive',
            value,
            payload.workspaceId
          );
    if (!(await authorize())) return false;
    const conversationTitle =
      payload.targetType === 'CONVERSATION'
        ? await this.conversationTitle?.(
            payload.userId,
            nodeId,
            payload.conversationId,
            payload.templateId
          )
        : undefined;
    if (payload.targetType === 'CONVERSATION' && !conversationTitle) return false;
    const timestamp = this.now();
    const createdAt = Math.min(payload.occurredAt, timestamp);
    if (createdAt + TTL_MS <= timestamp) return true;
    await this.cleanup();
    const locale = await this.locale(payload.userId);
    const agent = payload.kind === 'AGENT_MESSAGE';
    const outcome = 'outcome' in payload ? payload.outcome : undefined;
    const presentation = agent
      ? { kind: 'agent' as const, title: 'MyAgentRoam', detail: '' }
      : present(
          payload.kind,
          outcome,
          locale,
          payload.targetType,
          'goalError' in payload ? payload.goalError : undefined
        );
    const message = agent
      ? payload.agentMessage!
      : notificationMessage(presentation.kind, presentation.title, presentation.detail, locale);
    const id = randomUUID();
    const [result] = await withMysqlTransaction(this.database.raw, async (connection) => {
      await lockMysqlUsers(connection, [payload.userId]);
      if (payload.targetType === 'SCHEDULED_TASK') {
        await lockMysqlNode(connection, nodeId);
        await lockMysqlWorkspace(connection, payload.workspaceId, nodeId);
        return connection.execute<ResultSetHeader>(
          `INSERT INTO workbench_notifications
           (id,user_id,source_id,source_key,kind,title,message,node_id,target_type,workspace_id,
            task_id,task_reference,session_title,run_id,created_at,expires_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON DUPLICATE KEY UPDATE source_key=VALUES(source_key)`,
          [
            id,
            payload.userId,
            payload.notificationId,
            sha256(payload.notificationId),
            presentation.kind,
            notificationTitle(
              await this.workspaceTitle(connection, nodeId, payload.workspaceId),
              payload.taskName,
              locale
            ),
            message,
            nodeId,
            payload.targetType,
            payload.workspaceId,
            payload.taskId,
            JSON.stringify(payload.reference),
            payload.taskName,
            payload.runId,
            createdAt,
            createdAt + TTL_MS
          ]
        );
      }
      return payload.targetType === 'WORKSPACE_SESSION'
        ? await connection.execute<ResultSetHeader>(
            `INSERT INTO workbench_notifications
             (id,user_id,source_id,source_key,kind,title,message,node_id,workspace_id,session_id,
              session_title,run_id,created_at,expires_at,session_group,notification_label)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
             ON DUPLICATE KEY UPDATE source_key=VALUES(source_key)`,
            [
              id,
              payload.userId,
              payload.notificationId,
              sha256(payload.notificationId),
              presentation.kind,
              agent
                ? payload.agentTitle?.trim() || presentation.title
                : notificationTitle(
                    await this.workspaceTitle(connection, nodeId, payload.workspaceId),
                    payload.sessionTitle,
                    locale
                  ),
              message,
              nodeId,
              payload.workspaceId,
              payload.sessionId,
              payload.sessionTitle,
              payload.runId,
              createdAt,
              createdAt + TTL_MS,
              payload.sessionGroup ?? null,
              payload.label ?? null
            ]
          )
        : await connection.execute<ResultSetHeader>(
            `INSERT INTO workbench_notifications
             (id,user_id,source_id,source_key,kind,title,message,node_id,target_type,workspace_id,
              session_id,session_title,conversation_id,run_id,created_at,expires_at,notification_label)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
             ON DUPLICATE KEY UPDATE source_key=VALUES(source_key)`,
            [
              id,
              payload.userId,
              payload.notificationId,
              sha256(payload.notificationId),
              presentation.kind,
              agent
                ? payload.agentTitle?.trim() || presentation.title
                : truncateText(conversationTitle!, 160),
              message,
              nodeId,
              'HOSTED_CONVERSATION',
              null,
              null,
              conversationTitle!,
              payload.conversationId,
              payload.runId,
              createdAt,
              createdAt + TTL_MS,
              payload.label ?? null
            ]
          );
    });
    if (result.affectedRows !== 1) return true;
    const { notification, target } = await this.committed(payload.userId, id);
    if (
      notification !== undefined &&
      (payload.targetType !== 'SCHEDULED_TASK' || (await authorize()))
    ) {
      const attention =
        payload.targetType === 'SCHEDULED_TASK' ||
        payload.attentionId === undefined ||
        (notification.kind !== 'approval' && notification.kind !== 'user-input')
          ? undefined
          : payload.targetType === 'CONVERSATION'
            ? {
                kind: 'approval' as const,
                id: payload.attentionId,
                runId: payload.runId,
                conversationId: payload.conversationId,
                userId: payload.userId
              }
            : {
                kind: notification.kind,
                id: payload.attentionId,
                runId: payload.runId,
                workspaceId: payload.workspaceId,
                sessionId: payload.sessionId,
                userId: payload.userId
              };
      const context: NotificationDeliveryContext = {
        runId: payload.runId,
        ...(payload.targetType === 'CONVERSATION' ? { templateId: payload.templateId } : {}),
        ...(attention === undefined ? {} : { attention }),
        ...(notification.kind === 'approval' &&
        payload.targetType === 'WORKSPACE_SESSION' &&
        payload.attentionExpiresAt !== undefined
          ? { attentionExpiresAt: payload.attentionExpiresAt }
          : {}),
        ...(payload.targetType === 'WORKSPACE_SESSION' && payload.sessionGroupKnown
          ? { sessionGroup: payload.sessionGroup }
          : {})
      };
      // Inbox retention is not the approval timeout. Leave time for manual intervention.
      const deadline = this.now() + PREVIEW_DELAY_MS;
      const event = workEvent(payload.userId, notification, context);
      const previewDeadline =
        this.onCreated !== undefined &&
        target &&
        event?.attention &&
        !notification.read &&
        (notification.kind !== 'approval' ||
          (context.attentionExpiresAt !== undefined && context.attentionExpiresAt > deadline))
          ? Math.min(deadline, notification.expiresAt)
          : undefined;
      if (previewDeadline !== undefined)
        this.push(payload.userId, {
          type: 'notification.preview',
          notificationId: notification.id,
          disposition: 'deferred',
          deadline: previewDeadline,
          expiresAt: notification.expiresAt
        });
      this.push(payload.userId, { type: 'notification.created', notification });
      this.onCreated?.(payload.userId, notification, authorize, {
        ...context,
        ...(previewDeadline === undefined ? {} : { previewDeadline })
      });
      if (event && target) this.onWorkEvent?.(event, target);
    }
    return true;
  }

  /** Submission depends on the committed row, not its current visibility in the list. */
  async hasCommittedAgentNotification(userId: number, sourceId: string): Promise<boolean> {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      "SELECT 1 FROM workbench_notifications WHERE user_id=? AND source_key=? AND kind='agent'",
      [userId, sha256(sourceId)]
    );
    return rows.length !== 0;
  }

  async reclassify(change: import('@myagentroam/protocol').SessionGroupChanged): Promise<void> {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      "SELECT DISTINCT user_id FROM workbench_notifications WHERE node_id=? AND workspace_id=? AND session_id=? AND target_type='WORKSPACE_SESSION' AND deleted_at IS NULL AND expires_at>?",
      [change.nodeId, change.workspaceId, change.sessionId, this.now()]
    );
    for (const row of rows) {
      const userId = Number(row['user_id']);
      if (
        !(await this.authorizeNodeRequest(
          userId,
          change.nodeId,
          'workbench.event.receive',
          change,
          change.workspaceId
        ))
      )
        continue;
      await this.database.raw.execute(
        "UPDATE workbench_notifications SET session_group=? WHERE user_id=? AND node_id=? AND workspace_id=? AND session_id=? AND target_type='WORKSPACE_SESSION' AND deleted_at IS NULL AND expires_at>?",
        [
          change.sessionGroup,
          userId,
          change.nodeId,
          change.workspaceId,
          change.sessionId,
          this.now()
        ]
      );
      this.push(userId, { type: 'notification.updated' });
    }
  }

  async resolveExternalDelivery(userId: number, id: string) {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      'SELECT * FROM workbench_notifications WHERE id=? AND user_id=? AND deleted_at IS NULL AND read_at IS NULL AND expires_at>?',
      [id, userId, this.now()]
    );
    const row = rows[0];
    if (
      row === undefined ||
      row.deleted_at != null ||
      row.read_at != null ||
      Number(row.expires_at) <= this.now()
    )
      return undefined;
    const [users] = await this.database.raw.execute<RowDataPacket[]>(
      'SELECT username FROM users WHERE id=? AND enabled=TRUE AND must_change_password=FALSE',
      [userId]
    );
    const notification = mapRow(row);
    if (
      typeof users[0]?.username !== 'string' ||
      !(await this.canReadTaskTarget(userId, notification))
    )
      return undefined;
    return {
      account: users[0].username,
      locale: await this.locale(userId),
      notification
    };
  }

  async list(userId: number): Promise<readonly StoredWorkbenchNotification[]> {
    await this.cleanup();
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      `SELECT * FROM workbench_notifications
       WHERE user_id=? AND deleted_at IS NULL AND expires_at>?
       ORDER BY created_at DESC,id DESC`,
      [userId, this.now()]
    );
    const entries = rows.map(mapRow);
    const grants = new Map<string, Promise<boolean>>();
    const allowed = await Promise.all(
      entries.map((entry) => {
        const target = entry.target;
        if (target.targetType !== 'SCHEDULED_TASK') return true;
        const scope = JSON.stringify([target.nodeId, target.workspaceId]);
        const pending = grants.get(scope) ?? this.canReadTaskTarget(userId, entry);
        grants.set(scope, pending);
        return pending;
      })
    );
    return entries.filter((_, index) => allowed[index]);
  }

  private async canReadTaskTarget(
    userId: number,
    notification: StoredWorkbenchNotification
  ): Promise<boolean> {
    const target = notification.target;
    return (
      target.targetType !== 'SCHEDULED_TASK' ||
      this.authorizeNodeRequest(
        userId,
        target.nodeId,
        'automation.notification.receive',
        { workspaceId: target.workspaceId, taskId: target.taskId },
        target.workspaceId
      )
    );
  }

  private async workspaceTitle(
    connection: PoolConnection,
    nodeId: string,
    workspaceId: string
  ): Promise<string> {
    const [rows] = await connection.execute<RowDataPacket[]>(
      'SELECT display_name FROM workspaces WHERE workspace_id=? AND node_id=?',
      [workspaceId, nodeId]
    );
    return String(rows[0]?.['display_name'] ?? workspaceId);
  }

  async markRead(userId: number, id: string): Promise<void> {
    const timestamp = this.now();
    const [result] = await this.database.raw.execute<ResultSetHeader>(
      `UPDATE workbench_notifications SET read_at=?
       WHERE id=? AND user_id=? AND read_at IS NULL AND deleted_at IS NULL AND expires_at>?`,
      [timestamp, id, userId, timestamp]
    );
    if (result.affectedRows > 0)
      this.push(userId, { type: 'notification.read', id, readAt: timestamp });
  }

  async markSessionRead(userId: number, nodeId: string, workspaceId: string, sessionId: string) {
    const timestamp = this.now();
    const [result] = await this.database.raw.execute<ResultSetHeader>(
      `UPDATE workbench_notifications SET read_at=?
       WHERE user_id=? AND node_id=? AND target_type='WORKSPACE_SESSION'
         AND workspace_id=? AND session_id=?
         AND read_at IS NULL AND deleted_at IS NULL AND expires_at>?`,
      [timestamp, userId, nodeId, workspaceId, sessionId, timestamp]
    );
    if (result.affectedRows > 0) {
      const [rows] = await this.database.raw.execute<RowDataPacket[]>(
        `SELECT id FROM workbench_notifications
         WHERE user_id=? AND node_id=? AND target_type='WORKSPACE_SESSION'
           AND workspace_id=? AND session_id=? AND read_at=?
           AND deleted_at IS NULL AND expires_at>?
         LIMIT ${NOTIFICATION_TARGET_READ_ID_LIMIT + 1}`,
        [userId, nodeId, workspaceId, sessionId, timestamp, timestamp]
      );
      if (rows.length > NOTIFICATION_TARGET_READ_ID_LIMIT) {
        this.push(userId, { type: 'notification.updated' });
        return;
      }
      this.push(userId, {
        type: 'notification.session-read',
        nodeId,
        workspaceId,
        sessionId,
        notificationIds: rows.map((row) => String(row.id)),
        readAt: timestamp
      });
    }
  }

  async markConversationRead(userId: number, nodeId: string, conversationId: string) {
    const timestamp = this.now();
    const [result] = await this.database.raw.execute<ResultSetHeader>(
      `UPDATE workbench_notifications SET read_at=?
       WHERE user_id=? AND node_id=? AND target_type='HOSTED_CONVERSATION'
         AND conversation_id=? AND read_at IS NULL AND deleted_at IS NULL AND expires_at>?`,
      [timestamp, userId, nodeId, conversationId, timestamp]
    );
    if (result.affectedRows > 0) {
      const [rows] = await this.database.raw.execute<RowDataPacket[]>(
        `SELECT id FROM workbench_notifications
         WHERE user_id=? AND node_id=? AND target_type='HOSTED_CONVERSATION'
           AND conversation_id=? AND read_at=? AND deleted_at IS NULL AND expires_at>?
         LIMIT ${NOTIFICATION_TARGET_READ_ID_LIMIT + 1}`,
        [userId, nodeId, conversationId, timestamp, timestamp]
      );
      if (rows.length > NOTIFICATION_TARGET_READ_ID_LIMIT) {
        this.push(userId, { type: 'notification.updated' });
        return;
      }
      this.push(userId, {
        type: 'notification.conversation-read',
        nodeId,
        conversationId,
        notificationIds: rows.map((row) => String(row.id)),
        readAt: timestamp
      });
    }
  }

  async markAllRead(userId: number): Promise<void> {
    const timestamp = this.now();
    const [result] = await this.database.raw.execute<ResultSetHeader>(
      `UPDATE workbench_notifications SET read_at=?
       WHERE user_id=? AND read_at IS NULL AND deleted_at IS NULL AND expires_at>?`,
      [timestamp, userId, timestamp]
    );
    if (result.affectedRows > 0)
      this.push(userId, { type: 'notification.all-read', readAt: timestamp });
  }

  async remove(userId: number, id: string): Promise<void> {
    const timestamp = this.now();
    const [result] = await this.database.raw.execute<ResultSetHeader>(
      `UPDATE workbench_notifications SET deleted_at=?
       WHERE id=? AND user_id=? AND deleted_at IS NULL AND expires_at>?`,
      [timestamp, id, userId, timestamp]
    );
    if (result.affectedRows > 0) this.push(userId, { type: 'notification.deleted', id });
  }

  async locale(userId: number): Promise<UserLocale> {
    return readMysqlUserLocale(this.database.raw, userId);
  }

  async setLocale(userId: number, locale: UserLocale): Promise<void> {
    await writeMysqlUserLocale(this.database.raw, userId, locale, this.now);
  }

  /** Snapshot the opt-in alongside the committed notice, before either consumer runs. */
  private async committed(userId: number, id: string) {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      `SELECT n.*,p.node_id AS pa_node,p.conversation_id AS pa_chat,p.revision,p.auto_revision
       FROM workbench_notifications n LEFT JOIN personal_agents p ON p.user_id=n.user_id AND p.auto_handle=TRUE
       WHERE n.id=? AND n.user_id=?`,
      [id, userId]
    );
    const row = rows[0];
    return {
      notification: row && mapRow(row),
      target:
        row?.pa_node && row.pa_chat
          ? {
              nodeId: String(row.pa_node),
              conversationId: String(row.pa_chat),
              revision: Number(row.revision),
              autoRevision: Number(row.auto_revision)
            }
          : undefined
    };
  }

  private async cleanup(): Promise<void> {
    const timestamp = this.now();
    if (timestamp - this.lastCleanupAt < CLEANUP_INTERVAL_MS) return;
    await this.database.raw.execute('DELETE FROM workbench_notifications WHERE expires_at<=?', [
      timestamp
    ]);
    this.lastCleanupAt = timestamp;
  }
}

function mapRow(row: RowDataPacket): StoredWorkbenchNotification {
  const target: StoredWorkbenchNotificationTarget =
    row['target_type'] === 'HOSTED_CONVERSATION'
      ? {
          targetType: 'CONVERSATION',
          nodeId: String(row['node_id']),
          conversationId: String(row['conversation_id']),
          conversationName: String(row['session_title'])
        }
      : row['target_type'] === 'SCHEDULED_TASK'
        ? {
            targetType: 'SCHEDULED_TASK',
            nodeId: String(row['node_id']),
            workspaceId: String(row['workspace_id']),
            taskId: String(row['task_id']),
            taskName: String(row['session_title']),
            reference: row['task_reference']
          }
        : {
            targetType: 'WORKSPACE_SESSION',
            nodeId: String(row['node_id']),
            workspaceId: String(row['workspace_id']),
            sessionId: String(row['session_id']),
            sessionName: String(row['session_title']),
            sessionGroup: row['session_group'] ?? 'MAIN'
          };
  return serverNotificationSchema.parse({
    id: String(row['id']),
    kind: row['kind'],
    title: String(row['title']),
    message: String(row['message']),
    ...(row['notification_label'] === null || row['notification_label'] === undefined
      ? {}
      : { label: row['notification_label'] }),
    createdAt: Number(row['created_at']),
    updatedAt: Number(row['created_at']),
    expiresAt: Number(row['expires_at']),
    read: row['read_at'] !== null,
    target
  });
}

function parsePayload(value: unknown, automation: boolean) {
  if (!record(value)) return undefined;
  const kind = value.kind;
  if (typeof kind !== 'string') return undefined;
  // The generic Node event is not proof of a committed automation occurrence or proposal.
  if (automation) {
    if (kind !== 'SCHEDULE_TERMINAL' && kind !== 'SCHEDULE_PROPOSAL') return undefined;
    if (kind === 'SCHEDULE_PROPOSAL' && value.targetType !== 'SCHEDULED_TASK') return undefined;
  } else if (value.targetType === 'SCHEDULED_TASK' || kind.startsWith('SCHEDULE_')) {
    return undefined;
  }
  if (value.targetType === 'SCHEDULED_TASK') {
    const parsed = scheduledTaskNotificationPayloadSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  }
  const outcome = value.outcome;
  if (
    !Number.isSafeInteger(value.userId) ||
    !bounded(value.notificationId, 512) ||
    !bounded(value.runId, 128) ||
    !Number.isSafeInteger(value.occurredAt) ||
    (value.occurredAt as number) < 0 ||
    ![
      'RUN_TERMINAL',
      'GOAL_PREPARATION_FAILED',
      'APPROVAL_REQUIRED',
      'PLAN_READY',
      'USER_INPUT_REQUIRED',
      'SCHEDULE_TERMINAL',
      'AGENT_MESSAGE'
    ].includes(kind) ||
    (kind === 'RUN_TERMINAL' || kind === 'SCHEDULE_TERMINAL'
      ? !['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED'].includes(String(outcome))
      : outcome !== undefined)
  )
    return undefined;
  let goalError: string | undefined;
  if (kind === 'GOAL_PREPARATION_FAILED') {
    if (value.targetType !== 'CONVERSATION' || !isPublicErrorCode(value.errorCode))
      return undefined;
    goalError = value.errorCode;
  }
  const parsedLabel =
    value.label === undefined ? undefined : agentNotificationLabelSchema.safeParse(value.label);
  if (
    value.label !== undefined &&
    (kind !== 'AGENT_MESSAGE' || parsedLabel === undefined || !parsedLabel.success)
  )
    return undefined;
  if (
    kind === 'AGENT_MESSAGE' &&
    (!bounded(value.message, 4000) ||
      (value.title !== undefined &&
        (typeof value.title !== 'string' ||
          value.title.length > 160 ||
          /[\r\n]/u.test(value.title))))
  )
    return undefined;
  const base = {
    userId: value.userId as number,
    notificationId: value.notificationId as string,
    runId: value.runId as string,
    occurredAt: value.occurredAt as number,
    kind: kind as
      | 'RUN_TERMINAL'
      | 'GOAL_PREPARATION_FAILED'
      | 'APPROVAL_REQUIRED'
      | 'PLAN_READY'
      | 'USER_INPUT_REQUIRED'
      | 'SCHEDULE_TERMINAL'
      | 'AGENT_MESSAGE',
    agentMessage: kind === 'AGENT_MESSAGE' ? (value.message as string) : undefined,
    agentTitle: kind === 'AGENT_MESSAGE' ? (value.title as string | undefined) : undefined,
    ...(parsedLabel?.success ? { label: parsedLabel.data } : {}),
    outcome: typeof outcome === 'string' ? outcome : undefined
  };
  if (value.targetType === 'CONVERSATION') {
    if (
      (kind !== 'RUN_TERMINAL' &&
        kind !== 'GOAL_PREPARATION_FAILED' &&
        kind !== 'AGENT_MESSAGE' &&
        kind !== 'APPROVAL_REQUIRED') ||
      !bounded(value.templateId, 128) ||
      !bounded(value.conversationId, 160)
    )
      return undefined;
    return {
      ...base,
      targetType: 'CONVERSATION' as const,
      goalError,
      attentionId: bounded(value.attentionId, 256) ? value.attentionId : undefined,
      templateId: value.templateId,
      conversationId: value.conversationId
    };
  }
  if (value.targetType !== undefined && value.targetType !== 'WORKSPACE_SESSION') return undefined;
  if (
    !bounded(value.workspaceId, 128) ||
    (value.sessionGroup !== undefined &&
      value.sessionGroup !== 'MAIN' &&
      value.sessionGroup !== 'CHILD') ||
    !bounded(value.sessionId, 128) ||
    !bounded(value.sessionTitle, 160)
  )
    return undefined;
  return {
    ...base,
    targetType: 'WORKSPACE_SESSION' as const,
    attentionId: bounded(value.attentionId, 256) ? value.attentionId : undefined,
    attentionExpiresAt:
      typeof value.attentionExpiresAt === 'number' && Number.isSafeInteger(value.attentionExpiresAt)
        ? value.attentionExpiresAt
        : undefined,
    sessionGroupKnown: value.sessionGroup === 'MAIN' || value.sessionGroup === 'CHILD',
    workspaceId: value.workspaceId,
    sessionGroup: value.sessionGroup === 'CHILD' ? ('CHILD' as const) : ('MAIN' as const),
    sessionId: value.sessionId,
    sessionTitle: value.sessionTitle
  };
}

function present(
  kind: string,
  outcome: string | undefined,
  locale: UserLocale,
  targetType: StoredWorkbenchNotificationTarget['targetType'],
  goalError?: string
) {
  const messages = workbenchNotificationMessages[locale];
  if (goalError)
    return {
      kind: 'run' as const,
      title: messages.goal.stopped,
      detail: messages.goal.reason(goalError)
    };
  if (kind === 'APPROVAL_REQUIRED') return { kind: 'approval' as const, ...messages.approval };
  if (kind === 'PLAN_READY') return { kind: 'plan' as const, ...messages.plan };
  if (kind === 'USER_INPUT_REQUIRED') return { kind: 'user-input' as const, ...messages.userInput };
  if (targetType === 'SCHEDULED_TASK') {
    const title =
      kind === 'SCHEDULE_PROPOSAL'
        ? messages.schedule.proposal.title
        : outcome === 'FAILED'
          ? messages.schedule.failed.title
          : outcome === 'SUCCEEDED'
            ? messages.schedule.completed
            : outcome === 'CANCELLED'
              ? messages.run.cancelled
              : messages.run.interrupted;
    return { kind: 'schedule' as const, title, detail: messages.schedule.taskDetail };
  }
  const title =
    outcome === 'SUCCEEDED'
      ? messages.run.succeeded
      : outcome === 'FAILED'
        ? messages.run.failed
        : outcome === 'CANCELLED'
          ? messages.run.cancelled
          : messages.run.interrupted;
  return {
    kind: 'run' as const,
    title,
    detail:
      targetType === 'CONVERSATION' ? messages.run.conversationDetail : messages.run.sessionDetail
  };
}

function notificationMessage(
  kind: StoredWorkbenchNotification['kind'],
  title: string,
  detail: string,
  locale: UserLocale
): string {
  if (kind === 'run')
    return `${title}${workbenchNotificationMessages[locale].run.separator}${detail}`;
  return `${title}, ${detail}`;
}

function notificationTitle(
  workspaceTitle: string,
  sessionTitle: string,
  locale: UserLocale
): string {
  const separator = workbenchNotificationMessages[locale].titleSeparator;
  const truncatedTitle = truncateText(sessionTitle, 160);
  const workspaceLimit = 160 - truncatedTitle.length - separator.length;
  if (workspaceLimit <= 0) return truncatedTitle;
  return `${truncateText(workspaceTitle, workspaceLimit)}${separator}${truncatedTitle}`;
}

function truncateText(value: string, maximum: number): string {
  return Array.from(value).slice(0, maximum).join('');
}

function bounded(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

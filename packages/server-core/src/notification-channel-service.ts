import { createHash } from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import {
  scopedNotificationRequestSchema,
  notificationChannelsResultSchema,
  type ScopedNotificationRequest,
  type NotificationChannelsResult
} from '@myagentroam/protocol';
import type { NotificationStore } from './notification-contracts.js';
import type { NodeRequestAuthorization } from './node-access-contracts.js';
import type { WorkbenchNotificationService } from './workbench-notification-service.js';
import { withMysqlTransaction } from './mysql-reference-store.js';
import type { NodeEnvelope, NotificationChannelsResponse } from '@myagentroam/protocol';

const errors: Readonly<Record<string, string>> = {
  NOTIFICATION_INPUT_INVALID: 'The notification title or message is invalid.',
  NOTIFICATION_ACCESS_DENIED:
    'The notification execution is no longer authorized for this user and target.',
  NOTIFICATION_CALL_CONFLICT: 'This notification call ID is already bound to different input.',
  NOTIFICATION_RATE_LIMITED: 'This execution has reached its notification call limit.',
  NOTIFICATION_UNAVAILABLE: 'The Server notification channel service is unavailable.',
  NOTIFICATION_SUBMISSION_UNCERTAIN:
    'Notification submission could not be confirmed. Do not retry with a new call ID.'
};

export async function resolveNotificationChannels(input: {
  readonly nodeId: string;
  readonly envelope: NodeEnvelope;
  readonly isCurrentConnection: () => boolean;
  readonly service: Pick<NotificationChannelService, 'send'> | undefined;
  readonly respond: (result: NotificationChannelsResponse) => void;
}): Promise<void> {
  let submission: NotificationChannelsResult;
  try {
    if (!input.isCurrentConnection()) throw new Error('NOTIFICATION_ACCESS_DENIED');
    if (input.service === undefined) throw new Error('NOTIFICATION_UNAVAILABLE');
    submission = await input.service.send(
      input.nodeId,
      input.envelope.payload,
      input.isCurrentConnection
    );
  } catch (error) {
    const code =
      error instanceof Error && Object.hasOwn(errors, error.message)
        ? error.message
        : 'NOTIFICATION_SUBMISSION_UNCERTAIN';
    input.respond({ error: { code, message: errors[code]! } });
    return;
  }
  input.respond(submission);
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Owns admission, the workbench submission receipt and replay. Transport outcomes belong to the channels. */
export class NotificationChannelService {
  constructor(
    private readonly input: {
      readonly database: NotificationStore;
      readonly authorize: NodeRequestAuthorization;
      readonly notifications: Pick<
        WorkbenchNotificationService,
        'consume' | 'hasCommittedAgentNotification'
      >;
      readonly now?: () => number;
    }
  ) {}

  async send(
    nodeId: string,
    value: unknown,
    isCurrent: () => boolean
  ): Promise<NotificationChannelsResult> {
    const parsed = scopedNotificationRequestSchema.safeParse(value);
    if (!parsed.success) throw new Error('NOTIFICATION_INPUT_INVALID');
    const request = parsed.data;
    const authorized = async () => {
      if (!isCurrent()) return false;
      // Chat authority is the directory owner + template check in WorkbenchNotificationService.
      if ('conversationId' in request) return true;
      const allowed = await this.input.authorize(
        request.userId,
        nodeId,
        'session.message',
        { workspaceId: request.workspaceId, sessionId: request.sessionId },
        request.workspaceId
      );
      return allowed && isCurrent();
    };
    if (!(await authorized())) throw new Error('NOTIFICATION_ACCESS_DENIED');
    const key = digest(['notification-v1', nodeId, request.executionId, request.callId]);
    // Session display snapshots and timestamps are not model input.
    const hash = digest([
      request.userId,
      ...('conversationId' in request
        ? ['CONVERSATION', request.conversationId, request.templateId]
        : [request.workspaceId, request.sessionId]),
      request.source,
      request.title ?? '',
      request.message,
      ...(request.label === undefined ? [] : [request.label])
    ]);
    const replay = await this.reserve(nodeId, request, key, hash, isCurrent);
    if (replay !== undefined) return replay;

    if (!(await authorized())) throw new Error('NOTIFICATION_ACCESS_DENIED');
    const sourceId = `agent:${nodeId}:${request.executionId}:${request.callId}`;
    const consumed = await this.input.notifications.consume(nodeId, {
      ...request,
      notificationId: sourceId,
      runId: request.executionId,
      targetType: 'conversationId' in request ? 'CONVERSATION' : 'WORKSPACE_SESSION'
    });
    if (!consumed) throw new Error('NOTIFICATION_ACCESS_DENIED');
    if (!(await this.input.notifications.hasCommittedAgentNotification(request.userId, sourceId)))
      throw new Error('NOTIFICATION_SUBMISSION_UNCERTAIN');
    const receipt: NotificationChannelsResult = { callId: request.callId, submitted: true };
    await this.input.database.raw.execute(
      'UPDATE mail_deliveries SET notification_result=? WHERE source_key=? AND payload_hash=?',
      [JSON.stringify(receipt), key, hash]
    );

    return receipt;
  }

  private async reserve(
    nodeId: string,
    request: ScopedNotificationRequest,
    key: string,
    hash: string,
    isCurrent: () => boolean
  ): Promise<NotificationChannelsResult | undefined> {
    return withMysqlTransaction(this.input.database.raw, async (connection) => {
      const [users] = await connection.execute<RowDataPacket[]>(
        'SELECT enabled FROM users WHERE id=? FOR UPDATE',
        [request.userId]
      );
      if (users[0]?.['enabled'] !== 1 || !isCurrent())
        throw new Error('NOTIFICATION_ACCESS_DENIED');
      const timestamp = (this.input.now ?? Date.now)();
      await connection.execute(
        'DELETE FROM mail_deliveries WHERE user_id=? AND notification_result IS NOT NULL AND created_at<?',
        [request.userId, timestamp - 7 * 24 * 60 * 60_000]
      );
      const [rows] = await connection.execute<RowDataPacket[]>(
        'SELECT payload_hash,notification_result FROM mail_deliveries WHERE source_key=? FOR UPDATE',
        [key]
      );
      if (rows[0] !== undefined) {
        if (rows[0]['payload_hash'] !== hash) throw new Error('NOTIFICATION_CALL_CONFLICT');
        const raw = rows[0]['notification_result'];
        const receipt = notificationChannelsResultSchema.safeParse(
          typeof raw === 'string' ? JSON.parse(raw) : raw
        );
        if (!receipt.success) throw new Error('NOTIFICATION_SUBMISSION_UNCERTAIN');
        return receipt.data;
      }
      const [counts] = await connection.execute<RowDataPacket[]>(
        'SELECT COUNT(*) AS total FROM mail_deliveries WHERE user_id=? AND execution_id=? AND notification_result IS NOT NULL',
        [request.userId, request.executionId]
      );
      if (Number(counts[0]?.['total'] ?? 0) >= 50) throw new Error('NOTIFICATION_RATE_LIMITED');
      await connection.execute(
        `INSERT INTO mail_deliveries
        (source_key,payload_hash,user_id,node_id,execution_id,call_id,status,created_at,notification_result)
        VALUES (?,?,?,?,?,?,'UNKNOWN',?,?)`,
        [
          key,
          hash,
          request.userId,
          nodeId,
          request.executionId,
          request.callId,
          timestamp,
          JSON.stringify({ callId: request.callId })
        ]
      );
      return undefined;
    });
  }
}

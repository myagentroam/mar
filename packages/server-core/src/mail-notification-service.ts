import { createHash } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { ServerNotification } from '@myagentroam/protocol';
import { type MailSmtpService, validMailAddress } from './mail-smtp-service.js';
import type { MailTemplateService } from './mail-template-service.js';
import { lockMysqlUsers, withMysqlTransaction } from './mysql-reference-store.js';

/** Owns SMTP notification rendering, account recipient resolution and the mail delivery ledger. */
export class MailNotificationService {
  constructor(
    private readonly database: { readonly raw: Pool },
    private readonly smtp: Pick<MailSmtpService, 'send'>,
    private readonly templates: MailTemplateService,
    private readonly publicOrigin?: string
  ) {}

  async send(
    userId: number,
    runId: string,
    notification: ServerNotification,
    authorize: () => Promise<boolean>
  ): Promise<boolean> {
    const { target } = notification;
    if (target.targetType === 'SCHEDULED_TASK') return false;
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      'SELECT username,nickname,email,locale FROM users WHERE id=? AND enabled=TRUE AND must_change_password=FALSE',
      [userId]
    );
    const user = rows[0];
    if (user === undefined || !validMailAddress(user.email))
      throw new Error('MAIL_RECIPIENT_NOT_CONFIGURED');
    let workspaceName: string;
    if (target.targetType === 'CONVERSATION') workspaceName = target.conversationName;
    else {
      const [workspaces] = await this.database.raw.execute<RowDataPacket[]>(
        'SELECT display_name FROM workspaces WHERE workspace_id=? AND node_id=?',
        [target.workspaceId, target.nodeId]
      );
      if (workspaces.length !== 1) return false;
      workspaceName = String(workspaces[0]!.display_name);
    }
    const url =
      this.publicOrigin === undefined ? undefined : new URL('/console', this.publicOrigin);
    if (url !== undefined) {
      url.searchParams.set('notification', notification.id);
      url.searchParams.set('notificationAccount', String(user.username));
    }
    const rendered = await this.templates.render(
      user.locale === 'en-US' ? 'notification-en-US' : 'notification-zh-CN',
      'NOTIFICATION',
      {
        email: user.email,
        title: notification.title.replace(/[\r\n]+/gu, ' '),
        userName: String(user.nickname ?? user.username),
        workspaceName,
        message: url === undefined ? notification.message : `${notification.message}\n\n${url.href}`
      }
    );
    // The notification ID is the replay key. Do not infer ownership of an upsert from affectedRows:
    // MySQL can report 1 for a no-op duplicate when CLIENT_FOUND_ROWS is enabled.
    const key = createHash('sha256').update(`notification:${notification.id}`).digest('hex');
    const email = user.email;
    let reserved = false;
    try {
      await this.smtp.send({ to: email, ...rendered }, async () => {
        reserved = await withMysqlTransaction(this.database.raw, async (connection) => {
          await lockMysqlUsers(connection, [userId], true);
          const [counts] = await connection.execute<RowDataPacket[]>(
            'SELECT COUNT(*) AS total FROM mail_deliveries WHERE user_id=? AND execution_id=? AND node_id=? AND notification_result IS NULL',
            [userId, runId, target.nodeId]
          );
          if (Number(counts[0]?.total ?? 0) >= 50) throw new Error('MAIL_RATE_LIMITED');
          await connection.execute(
            `INSERT INTO mail_deliveries
             (source_key,payload_hash,user_id,node_id,execution_id,call_id,status,created_at)
             VALUES (?,?,?,?,?,?,'UNKNOWN',?)`,
            [key, key, userId, target.nodeId, runId, notification.id, Date.now()]
          );
          return true;
        });
        // Lock contention can outlast eligibility. Check after claiming, without holding a DB
        // lock across the live Node query, and keep only claims that can reach SMTP.
        let eligible = false;
        try {
          if (!(await authorize())) return false;
          const [current] = await this.database.raw.execute<RowDataPacket[]>(
            'SELECT email FROM users WHERE id=? AND enabled=TRUE AND must_change_password=FALSE',
            [userId]
          );
          if (current[0]?.email !== email) throw new Error('MAIL_RECIPIENT_CHANGED');
          eligible = true;
          return true;
        } finally {
          if (!eligible)
            await this.database.raw.execute(
              "DELETE FROM mail_deliveries WHERE source_key=? AND status='UNKNOWN'",
              [key]
            );
        }
      });
    } catch (error) {
      if (error instanceof Error) {
        if (error.message === 'MAIL_ACCESS_DENIED') return false;
        if (!reserved && 'code' in error && error.code === 'ER_DUP_ENTRY') return false;
      }
      throw error;
    }
    await this.database.raw.execute(
      "UPDATE mail_deliveries SET status='SENT' WHERE source_key=? AND status='UNKNOWN'",
      [key]
    );
    return true;
  }
}

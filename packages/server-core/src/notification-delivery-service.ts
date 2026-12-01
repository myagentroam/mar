import type { NotificationAttentionRequest, ServerNotification } from '@myagentroam/protocol';
import type { MailNotificationService } from './mail-notification-service.js';
import type { NotificationPreferenceStore } from './notification-preferences.js';
import type { WebPushDispatcher } from './web-push-dispatcher.js';
import type {
  NotificationDeliveryContext,
  WorkbenchNotificationService
} from './workbench-notification-service.js';
import { emitAudit, type AuditObserver } from './audit.js';

/** Applies account policy to new durable notifications; SMTP and Push own their transport results. */
export class NotificationDeliveryService {
  private mailTail = Promise.resolve();
  private pendingMail = 0;
  private readonly preparations = new Set<Promise<void>>();
  private closed = false;

  constructor(
    private readonly input: {
      readonly online: (userId: number) => boolean;
      readonly preferences: Pick<NotificationPreferenceStore, 'read'>;
      readonly notifications: Pick<WorkbenchNotificationService, 'resolveExternalDelivery'>;
      readonly pending: (nodeId: string, request: NotificationAttentionRequest) => Promise<boolean>;
      readonly push: Pick<WebPushDispatcher, 'enqueue'>;
      readonly mail: Pick<MailNotificationService, 'send'>;
      readonly report: (channel: 'email' | 'push' | 'policy', code: string) => void;
      readonly audit?: AuditObserver;
    }
  ) {}

  created(
    userId: number,
    notification: ServerNotification,
    authorize: () => Promise<boolean>,
    context: NotificationDeliveryContext
  ): void {
    const { kind, target } = notification;
    const needsAttention = kind === 'approval' || kind === 'user-input';
    const mayEmail = kind === 'agent' || needsAttention;
    if (
      this.closed ||
      this.input.online(userId) ||
      (needsAttention && context.attention === undefined)
    )
      return;
    if (this.preparations.size >= 128) {
      this.input.report('policy', 'NOTIFICATION_DELIVERY_QUEUE_FULL');
      return;
    }
    const prepare = async () => {
      const preferences = await this.input.preferences.read(userId);
      if (this.closed || this.input.online(userId)) return;
      const eligible = (channel: 'email' | 'push') => async () => {
        if (
          this.closed ||
          this.input.online(userId) ||
          !(await authorize()) ||
          (channel === 'email' &&
            (await this.input.notifications.resolveExternalDelivery(userId, notification.id)) ===
              undefined) ||
          (context.attention !== undefined &&
            !(await this.input.pending(target.nodeId, context.attention)))
        )
          return false;
        // The Node check can outlast a settings change; authorize the channel after it.
        const selected = (await this.input.preferences.read(userId))[channel];
        return selected && !this.closed && !this.input.online(userId);
      };
      if (preferences.push) {
        const result = this.input.push.enqueue(
          userId,
          notification.id,
          eligible('push'),
          (result) => {
            if (result.attempted === 0 && result.status !== 'uncertain') return;
            this.audit(userId, notification, 'push', result.status, result.reason);
          }
        );
        if (result === 'queue_full') this.input.report('push', 'NOTIFICATION_DELIVERY_QUEUE_FULL');
      } else if (mayEmail && preferences.email)
        this.enqueueMail(userId, notification, () =>
          this.input.mail.send(userId, context.runId, notification, eligible('email'))
        );
    };
    const job = prepare().catch(() => this.input.report('policy', 'NOTIFICATION_DELIVERY_FAILED'));
    this.preparations.add(job);
    void job.then(() => this.preparations.delete(job));
  }

  private enqueueMail(
    userId: number,
    notification: ServerNotification,
    send: () => Promise<boolean>
  ): void {
    if (this.pendingMail >= 128) {
      this.input.report('email', 'NOTIFICATION_DELIVERY_QUEUE_FULL');
      return;
    }
    this.pendingMail++;
    this.mailTail = this.mailTail.then(async () => {
      try {
        if (!this.closed && (await send())) this.audit(userId, notification, 'email', 'accepted');
      } catch (error) {
        const code =
          error instanceof Error && /^MAIL_[A-Z_]+$/u.test(error.message)
            ? error.message
            : 'NOTIFICATION_DELIVERY_FAILED';
        this.input.report('email', code);
        this.audit(
          userId,
          notification,
          'email',
          code === 'MAIL_DELIVERY_UNCERTAIN' ? 'uncertain' : 'failed',
          code
        );
      } finally {
        this.pendingMail--;
      }
    });
  }

  private audit(
    userId: number,
    { id }: ServerNotification,
    channel: 'email' | 'push',
    outcome: string,
    errorCode?: string
  ): void {
    if (this.input.audit === undefined) return;
    // The channel result is safe metadata; never attach notification content or recipient data.
    emitAudit(this.input.audit, {
      eventType: 'notification.delivery.completed',
      actorUserId: userId,
      authenticationMethod: 'SYSTEM',
      targetType: 'NOTIFICATION',
      targetId: id,
      result: outcome === 'accepted' ? 'SUCCESS' : 'FAILED',
      ...(errorCode === undefined ? {} : { errorCode }),
      metadata: JSON.stringify({ notificationChannel: channel, notificationOutcome: outcome })
    });
  }

  stop(): void {
    this.closed = true;
  }

  async close(): Promise<void> {
    this.stop();
    await Promise.all(this.preparations);
    await this.mailTail;
  }
}

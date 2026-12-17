import type {
  NotificationAttentionRequest,
  NotificationPreview,
  ServerNotification
} from '@myagentroam/protocol';
import type { MailNotificationService } from './mail-notification-service.js';
import type { NotificationPreferenceStore } from './notification-preferences.js';
import type { WebPushDispatcher } from './web-push-dispatcher.js';
import type {
  NotificationDeliveryContext,
  WorkbenchNotificationService
} from './workbench-notification-service.js';
import { emitAudit, type AuditObserver } from './audit.js';

export type AutoHandleNotification = (
  userId: number,
  notification: ServerNotification,
  context: NotificationDeliveryContext
) => Promise<boolean>;

// Reserve only the final second of the reminder window for one pending-state check.
const ATTENTION_RECHECK_BUDGET_MS = 1_000;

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
      readonly autoHandle?: AutoHandleNotification;
      readonly preview?: (userId: number, message: NotificationPreview) => void;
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
    const { kind } = notification;
    const needsAttention = kind === 'approval' || kind === 'user-input';
    const mayEmail = kind === 'agent' || needsAttention;
    if (this.closed) return;

    const attention =
      needsAttention && isMainSessionAttention(userId, notification, context)
        ? context.attention
        : undefined;
    const urgentAgent =
      kind === 'agent' &&
      (notification.label === 'urgent' || notification.label === 'review_requested');
    if (
      (urgentAgent || (attention && context.previewDeadline === undefined)) &&
      this.input.autoHandle !== undefined
    )
      void Promise.resolve()
        .then(() => this.input.autoHandle!(userId, notification, context))
        .catch(() => this.input.report('policy', 'PERSONAL_AGENT_AUTO_HANDLE_FAILED'));

    if (attention !== undefined && context.previewDeadline !== undefined) {
      if (this.preparations.size >= 128) {
        this.input.report('policy', 'NOTIFICATION_DELIVERY_QUEUE_FULL');
        this.preview(userId, notification.id, 'show');
        if (this.input.autoHandle !== undefined)
          void Promise.resolve()
            .then(() => this.input.autoHandle!(userId, notification, context))
            .catch(() => this.input.report('policy', 'PERSONAL_AGENT_AUTO_HANDLE_FAILED'));
        return;
      }
      const job = this.deferAttention(notification, userId, context, attention)
        .then((disposition) => {
          this.preview(userId, notification.id, disposition);
          if (disposition === 'suppress') return;
          return this.prepareDelivery(userId, notification, authorize, context, mayEmail);
        })
        .catch(() => {
          this.input.report('policy', 'NOTIFICATION_DELIVERY_FAILED');
          this.preview(userId, notification.id, 'show');
          return this.prepareDelivery(userId, notification, authorize, context, mayEmail).catch(
            () => this.input.report('policy', 'NOTIFICATION_DELIVERY_FAILED')
          );
        });
      this.track(job);
      return;
    }

    if (context.previewDeadline !== undefined) this.preview(userId, notification.id, 'show');
    if (this.input.online(userId) || (needsAttention && context.attention === undefined)) return;
    if (this.preparations.size >= 128) {
      this.input.report('policy', 'NOTIFICATION_DELIVERY_QUEUE_FULL');
      return;
    }
    const job = this.prepareDelivery(userId, notification, authorize, context, mayEmail).catch(() =>
      this.input.report('policy', 'NOTIFICATION_DELIVERY_FAILED')
    );
    this.track(job);
  }

  private async deferAttention(
    notification: ServerNotification,
    userId: number,
    context: NotificationDeliveryContext,
    attention: NotificationAttentionRequest
  ): Promise<'show' | 'suppress'> {
    const deadline = context.previewDeadline!;
    const remainingAtStart = Math.max(0, deadline - Date.now());
    if (remainingAtStart === 0 || this.input.autoHandle === undefined) return 'show';

    const accepted = await settleWithinDeadline(
      Promise.resolve().then(() => this.input.autoHandle!(userId, notification, context)),
      deadline
    );
    if (accepted.kind === 'rejected')
      this.input.report('policy', 'PERSONAL_AGENT_AUTO_HANDLE_FAILED');
    if (accepted.kind !== 'value' || accepted.value !== true || this.closed) return 'show';

    const remaining = Math.max(0, deadline - Date.now());
    if (remaining === 0) return 'show';
    const probeBudget = Math.min(ATTENTION_RECHECK_BUDGET_MS, remaining);
    await delay(Math.max(0, remaining - probeBudget));
    if (this.closed) return 'show';

    const pending = await settleWithinDeadline(
      Promise.resolve().then(() => this.input.pending(notification.target.nodeId, attention)),
      deadline
    );
    if (pending.kind === 'value' && !pending.value) return 'suppress';
    if (pending.kind !== 'value' || this.closed) return 'show';

    await delay(Math.max(0, deadline - Date.now()));
    return 'show';
  }

  private async prepareDelivery(
    userId: number,
    notification: ServerNotification,
    authorize: () => Promise<boolean>,
    context: NotificationDeliveryContext,
    mayEmail: boolean
  ): Promise<void> {
    if (this.closed || this.input.online(userId)) return;
    const { target } = notification;
    const needsAttention = notification.kind === 'approval' || notification.kind === 'user-input';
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
    await prepare();
  }

  private track(job: Promise<unknown>): void {
    const tracked = job.then(
      () => undefined,
      () => this.input.report('policy', 'NOTIFICATION_DELIVERY_FAILED')
    );
    this.preparations.add(tracked);
    void tracked.then(() => this.preparations.delete(tracked));
  }

  private preview(userId: number, notificationId: string, disposition: 'show' | 'suppress'): void {
    try {
      this.input.preview?.(userId, {
        type: 'notification.preview',
        notificationId,
        disposition
      });
    } catch {
      this.input.report('policy', 'NOTIFICATION_PREVIEW_FAILED');
    }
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

function isMainSessionAttention(
  userId: number,
  notification: ServerNotification,
  context: NotificationDeliveryContext
): boolean {
  const attention = context.attention;
  const target = notification.target;
  return (
    attention !== undefined &&
    !('conversationId' in attention) &&
    target.targetType === 'WORKSPACE_SESSION' &&
    context.sessionGroup === 'MAIN' &&
    target.sessionGroup === 'MAIN' &&
    attention.userId === userId &&
    attention.kind === notification.kind &&
    attention.runId === context.runId &&
    attention.workspaceId === target.workspaceId &&
    attention.sessionId === target.sessionId
  );
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function settleWithinDeadline<T>(
  operation: Promise<T>,
  deadline: number
): Promise<
  { readonly kind: 'value'; readonly value: T } | { readonly kind: 'rejected' | 'timeout' }
> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    void operation.catch(() => undefined);
    return Promise.resolve({ kind: 'timeout' });
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ kind: 'timeout' }), remaining);
    void operation.then(
      (value) => {
        clearTimeout(timer);
        resolve({ kind: 'value', value });
      },
      () => {
        clearTimeout(timer);
        resolve({ kind: 'rejected' });
      }
    );
  });
}

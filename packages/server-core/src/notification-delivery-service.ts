import type {
  NotificationAttentionRequest,
  NotificationPreview,
  ServerNotification,
  StatusKey
} from '@myagentroam/protocol';
import type { MailNotificationService } from './mail-notification-service.js';
import type { NotificationPreferenceStore } from './notification-preferences.js';
import type { WebPushDispatcher } from './web-push-dispatcher.js';
import type {
  NotificationDeliveryContext,
  WorkbenchNotificationService
} from './workbench-notification-service.js';
import { emitAudit, type AuditObserver } from './audit.js';
import type { SystemStatusSink, SystemStatusOutcome } from './system-status/system-status-sink.js';

// Reserve only the final second of the reminder window for one pending-state check.
const ATTENTION_RECHECK_BUDGET_MS = 1_000;

/** Applies account policy to new durable notifications; SMTP and Push own their transport results. */
export class NotificationDeliveryService {
  private mailTail = Promise.resolve();
  private pendingMail = 0;
  private readonly stopping = new AbortController();
  private readonly preparations = new Set<Promise<void>>();
  private closed = false;

  constructor(
    private readonly input: {
      readonly online: (userId: number) => boolean;
      readonly preferences: Pick<NotificationPreferenceStore, 'read'>;
      readonly notifications: Pick<WorkbenchNotificationService, 'resolveExternalDelivery'>;
      readonly pending: (
        nodeId: string,
        request: NotificationAttentionRequest
      ) => Promise<boolean | undefined>;
      readonly preview?: (userId: number, message: NotificationPreview) => void;
      readonly push: Pick<WebPushDispatcher, 'enqueue'>;
      readonly mail: Pick<MailNotificationService, 'send'>;
      readonly report: (channel: 'email' | 'push' | 'policy', code: string) => void;
      readonly audit?: AuditObserver;
      readonly status?: SystemStatusSink;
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

    const { attention, previewDeadline } = context;
    if (
      attention &&
      previewDeadline !== undefined &&
      previewDeadline > Date.now() &&
      this.preparations.size < 128
    ) {
      // Recover only the preview decision. A transport error can occur after enqueue.
      const job = this.deferAttention(notification, previewDeadline, attention)
        .catch(() => {
          this.input.report('policy', 'NOTIFICATION_DELIVERY_FAILED');
          return 'show' as const;
        })
        .then((disposition) => {
          if (this.closed) return;
          this.preview(userId, notification.id, disposition);
          if (disposition === 'suppress') return;
          return this.prepareDelivery(userId, notification, authorize, context, mayEmail);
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
    this.track(this.prepareDelivery(userId, notification, authorize, context, mayEmail));
  }

  private async deferAttention(
    notification: ServerNotification,
    deadline: number,
    attention: NotificationAttentionRequest
  ): Promise<'show' | 'suppress'> {
    const signal = this.stopping.signal;
    const remaining = Math.max(0, deadline - Date.now());
    if (remaining === 0) return 'show';
    const probeBudget = Math.min(ATTENTION_RECHECK_BUDGET_MS, remaining);
    await settleWithinDeadline(undefined, deadline - probeBudget, signal);
    if (this.closed || Date.now() >= deadline) return 'show';

    const pending = await settleWithinDeadline(
      Promise.resolve().then(() => this.input.pending(notification.target.nodeId, attention)),
      deadline,
      signal
    );
    if (pending.kind === 'value' && pending.value === false) return 'suppress';
    if (pending.kind !== 'value' || this.closed) return 'show';

    await settleWithinDeadline(undefined, deadline, signal);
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
      const started = performance.now();
      const result = this.input.push.enqueue(
        userId,
        notification.id,
        eligible('push'),
        (result) => {
          this.#record(
            'push',
            result.status === 'accepted'
              ? 'success'
              : result.status === 'partial'
                ? 'partial'
                : result.status === 'uncertain'
                  ? 'unknown'
                  : result.status === 'failed'
                    ? 'failure'
                    : 'skip',
            result.status === 'partial'
              ? 'NOTIFICATION_PUSH_PARTIAL'
              : result.status === 'uncertain'
                ? 'NOTIFICATION_PUSH_UNCERTAIN'
                : result.status === 'failed'
                  ? 'NOTIFICATION_PUSH_FAILED'
                  : undefined,
            performance.now() - started
          );
          if (result.attempted === 0 && result.status !== 'uncertain') return;
          this.audit(userId, notification, 'push', result.status, result.reason);
        }
      );
      if (result === 'queue_full') {
        this.input.report('push', 'NOTIFICATION_DELIVERY_QUEUE_FULL');
        this.#record('push', 'failure', 'NOTIFICATION_QUEUE_FULL', 0);
      } else if (result === 'closed' || result === 'duplicate' || result === 'skipped_online') {
        this.#record('push', 'skip', 'NOTIFICATION_SKIPPED');
      }
    } else if (mayEmail && preferences.email)
      this.enqueueMail(userId, notification, () =>
        this.input.mail.send(userId, context.runId, notification, eligible('email'))
      );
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
      this.#record('mail', 'failure', 'NOTIFICATION_QUEUE_FULL');
      return;
    }
    this.pendingMail++;
    this.mailTail = this.mailTail.then(async () => {
      const started = performance.now();
      try {
        if (!this.closed && (await send())) {
          this.audit(userId, notification, 'email', 'accepted');
          this.#record('mail', 'success', undefined, performance.now() - started);
        } else this.#record('mail', 'skip', 'NOTIFICATION_SKIPPED', performance.now() - started);
      } catch (error) {
        const code =
          error instanceof Error && /^MAIL_[A-Z_]+$/u.test(error.message)
            ? error.message
            : 'NOTIFICATION_DELIVERY_FAILED';
        this.input.report('email', code);
        this.#record(
          'mail',
          code === 'MAIL_DELIVERY_UNCERTAIN' ? 'unknown' : 'failure',
          code === 'MAIL_DELIVERY_UNCERTAIN'
            ? 'NOTIFICATION_EMAIL_UNCERTAIN'
            : 'NOTIFICATION_EMAIL_FAILED',
          performance.now() - started
        );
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

  #record(key: StatusKey, outcome: SystemStatusOutcome, reason?: string, ms?: number): void {
    this.input.status?.record(key, outcome, reason, ms);
  }

  stop(): void {
    this.closed = true;
    this.stopping.abort();
  }

  async close(): Promise<void> {
    this.stop();
    await Promise.all(this.preparations);
    await this.mailTail;
  }
}

type PreviewResult<T> = { kind: 'value'; value: T } | { kind: 'rejected' | 'timeout' };

/** A preview wait ends on its deadline or shutdown, even if the Node never replies. */
function settleWithinDeadline<T>(
  operation: Promise<T> | undefined,
  deadline: number,
  signal: AbortSignal
): Promise<PreviewResult<T>> {
  const remaining = deadline - Date.now();
  if (signal.aborted || remaining <= 0) {
    void operation?.catch(() => undefined);
    return Promise.resolve({ kind: 'timeout' });
  }
  return new Promise((resolve) => {
    const timer = setTimeout(stop, remaining);
    function stop() {
      finish({ kind: 'timeout' });
    }
    function finish(result: PreviewResult<T>) {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve(result);
    }
    signal.addEventListener('abort', stop, { once: true });
    void operation?.then(
      (value) => finish({ kind: 'value', value }),
      () => finish({ kind: 'rejected' })
    );
  });
}

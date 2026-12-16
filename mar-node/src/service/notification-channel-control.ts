import {
  createEnvelope,
  scopedNotificationRequestSchema,
  notificationChannelsResponseSchema,
  type ScopedNotificationRequest,
  type NotificationChannelsResult,
  notificationChannelsApiVersion,
  type NodeEnvelope
} from '@myagentroam/protocol';

interface Pending {
  readonly generation: number;
  readonly resolve: (value: NotificationChannelsResult) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

export class NotificationChannelControl {
  private readonly pending = new Map<string, Pending>();
  private generation = 0;
  private connectedToServer = false;
  private closed = false;
  private channelsAvailable = false;
  private labelsAvailable = false;
  private conversationsAvailable = false;
  supportsConversation() {
    return this.supportsChannels() && this.conversationsAvailable;
  }

  supportsChannels(): boolean {
    return this.channelsAvailable && this.connectedToServer && !this.closed;
  }

  setFeatures(payload: unknown): void {
    const features = payload as
      | {
          notificationChannels?: { apiVersion?: unknown; labels?: unknown; conversation?: unknown };
        }
      | undefined;
    const channels = features?.notificationChannels;
    this.channelsAvailable = channels?.apiVersion === notificationChannelsApiVersion;
    this.conversationsAvailable = channels?.conversation === true;
    this.labelsAvailable = this.channelsAvailable && channels?.labels === true;
  }

  constructor(private readonly sendEnvelope: (envelope: NodeEnvelope) => void) {}

  connected(): void {
    this.disconnected();
    this.connectedToServer = true;
  }

  disconnected(): void {
    this.connectedToServer = false;
    this.channelsAvailable = false;
    this.conversationsAvailable = false;
    this.labelsAvailable = false;
    this.generation++;
    for (const pending of [...this.pending.values()])
      pending.reject(new Error('NOTIFICATION_SUBMISSION_UNCERTAIN'));
  }

  close(): void {
    this.closed = true;
    this.disconnected();
  }

  handle(envelope: NodeEnvelope): boolean {
    if (envelope.type !== 'notification.channels.response') return false;
    const pending = envelope.replyTo === undefined ? undefined : this.pending.get(envelope.replyTo);
    if (pending === undefined || pending.generation !== this.generation) return true;
    const result = notificationChannelsResponseSchema.safeParse(envelope.payload);
    if (!result.success) pending.reject(new Error('NOTIFICATION_RESPONSE_INVALID'));
    else if ('error' in result.data) pending.reject(new Error(result.data.error.code));
    else pending.resolve(result.data);
    return true;
  }

  notification(input: ScopedNotificationRequest): Promise<NotificationChannelsResult> {
    if (!this.supportsChannels()) return Promise.reject(new Error('NOTIFICATION_UNSUPPORTED'));
    if ('conversationId' in input && !this.supportsConversation())
      return Promise.reject(new Error('NOTIFICATION_UNSUPPORTED'));
    // Older peers still support plain submissions but strictly reject an unknown label field.
    if (input.label !== undefined && !this.labelsAvailable)
      return Promise.reject(new Error('NOTIFICATION_LABEL_UNSUPPORTED'));
    return this.requestEnvelope(
      createEnvelope('notification.channels.send', scopedNotificationRequestSchema.parse(input))
    ).then((result) => {
      if (result.callId !== input.callId) throw new Error('NOTIFICATION_RESPONSE_INVALID');
      return result;
    });
  }

  private requestEnvelope(envelope: NodeEnvelope): Promise<NotificationChannelsResult> {
    if (!this.connectedToServer || this.closed)
      return Promise.reject(new Error('NOTIFICATION_UNAVAILABLE'));
    return new Promise((resolve, reject) => {
      const settle = (action: () => void) => {
        const pending = this.pending.get(envelope.id);
        if (pending === undefined) return;
        clearTimeout(pending.timer);
        this.pending.delete(envelope.id);
        action();
      };
      const timer = setTimeout(
        () => settle(() => reject(new Error('NOTIFICATION_SUBMISSION_UNCERTAIN'))),
        30_000
      );
      timer.unref();
      this.pending.set(envelope.id, {
        generation: this.generation,
        resolve: (result) => settle(() => resolve(result)),
        reject: (error) => settle(() => reject(error)),
        timer
      });
      try {
        this.sendEnvelope(envelope);
      } catch {
        settle(() => reject(new Error('NOTIFICATION_UNAVAILABLE')));
      }
    });
  }
}

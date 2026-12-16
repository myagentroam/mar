import {
  conversationDirectoryAckSchema,
  type MemoryReady,
  type ConversationDirectoryChange
} from '@myagentroam/protocol';
import type { ConversationStore } from './conversation-store.js';

interface ConversationDirectoryOutboxOptions {
  readonly store: ConversationStore;
  readonly connected: () => boolean;
  readonly send: (type: string, payload: unknown) => string | undefined;
}

const ACK_TIMEOUT_MS = 5_000;
const ACK_RETRY_DELAY_MS = 5_000;

interface InFlightChange {
  readonly requestId: string;
  readonly change: ConversationDirectoryChange | MemoryReady;
}

/**
 * Sends one durable directory change at a time, preserving per-conversation order. A timed-out
 * conversation is briefly deferred so an unavailable Server record cannot stall other changes.
 */
export class ConversationDirectoryOutbox {
  private inFlight: InFlightChange | undefined;
  private readonly retryAfter = new Map<string, number>();
  private ackTimer: NodeJS.Timeout | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  private connectedState = false;
  private disposed = false;

  constructor(private readonly options: ConversationDirectoryOutboxOptions) {}

  connected(): void {
    if (this.disposed || !this.options.connected()) return;
    if (!this.connectedState) {
      this.connectedState = true;
      this.clearTimers();
      this.inFlight = undefined;
      this.retryAfter.clear();
    }
    this.flush();
  }

  disconnected(): void {
    this.connectedState = false;
    this.clearTimers();
    this.inFlight = undefined;
    this.retryAfter.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.disconnected();
  }

  flush(): void {
    if (
      this.disposed ||
      !this.connectedState ||
      !this.options.connected() ||
      this.inFlight !== undefined
    )
      return;
    this.clearRetryTimer();
    const changes = this.options.store.pendingDirectoryChanges();
    if (changes.length === 0) return;
    const now = Date.now();
    const change = changes.find(
      (candidate) => (this.retryAfter.get(candidate.conversationId) ?? 0) <= now
    );
    if (change === undefined) {
      const nextRetry = Math.min(
        ...changes.map((candidate) => this.retryAfter.get(candidate.conversationId) ?? 0)
      );
      this.retryTimer = setTimeout(
        () => {
          this.retryTimer = undefined;
          this.flush();
        },
        Math.max(1, nextRetry - now)
      );
      this.retryTimer.unref();
      return;
    }

    const requestId = this.options.send(
      change.kind === 'memory' ? 'conversation.memory.ready' : 'conversation.change',
      change
    );
    if (requestId === undefined) return;
    this.inFlight = { requestId, change };
    this.ackTimer = setTimeout(() => {
      if (this.inFlight?.requestId !== requestId) return;
      this.inFlight = undefined;
      this.ackTimer = undefined;
      this.retryAfter.set(change.conversationId, Date.now() + ACK_RETRY_DELAY_MS);
      this.flush();
    }, ACK_TIMEOUT_MS);
    this.ackTimer.unref();
  }

  acknowledge(payload: unknown, replyTo: string | undefined): boolean {
    const inFlight = this.inFlight;
    if (inFlight === undefined || replyTo !== inFlight.requestId) return false;
    const ack = conversationDirectoryAckSchema.safeParse(payload);
    if (
      !ack.success ||
      ack.data.conversationId !== inFlight.change.conversationId ||
      ack.data.version !== inFlight.change.version ||
      !this.options.store.acknowledgeDirectoryChange(
        ack.data.conversationId,
        ack.data.version,
        inFlight.change.kind === 'memory' ? 'memory' : 'directory'
      )
    )
      return false;
    this.clearAckTimer();
    this.inFlight = undefined;
    this.retryAfter.delete(inFlight.change.conversationId);
    this.flush();
    return true;
  }

  private clearAckTimer(): void {
    if (this.ackTimer !== undefined) clearTimeout(this.ackTimer);
    this.ackTimer = undefined;
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private clearTimers(): void {
    this.clearAckTimer();
    this.clearRetryTimer();
  }
}

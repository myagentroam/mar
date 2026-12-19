import {
  NODE_STREAM_CHUNK_BYTES as chunk,
  NODE_STREAM_WINDOW_BYTES as initial
} from './node-stream-wire.js';

const directMaximum = 4 * 1024 * 1024;
const extraBudget = 8 * 1024 * 1024;

/** One direction of a mux. Each stream keeps its initial allowance even under contention. */
export class StreamBudget {
  #available = extraBudget;
  readonly #blocked = new Set<() => void>();

  onAvailable(wake: () => void) {
    this.#blocked.add(wake);
    return () => this.#blocked.delete(wake);
  }

  get available() {
    return this.#available;
  }

  update(previous: number, next: number) {
    const exhausted = this.#available === 0;
    this.#available += Math.max(0, previous - initial) - Math.max(0, next - initial);
    if (exhausted && this.#available > 0) {
      for (const wake of this.#blocked) wake();
      this.#blocked.clear();
    }
  }
}

/** Tracks charged (not raw) bytes until the peer consumes them. Only excess uses the shared pool. */
export class StreamCredit {
  #used = 0;
  #reserved = 0;
  #budget?: StreamBudget;
  #maximum = initial;
  #adaptive?: AdaptiveWindow;

  get outstanding() {
    return this.#used - this.#reserved;
  }

  get available() {
    const limit = this.#adaptive?.limit ?? this.#maximum;
    return Math.max(
      0,
      Math.min(
        limit - this.#used,
        Math.max(0, initial - this.#used) + (this.#budget?.available ?? 0)
      )
    );
  }

  // A different stream can restore shared headroom without a WINDOW on this stream.
  onSharedCredit(wake: () => void) {
    if (this.#adaptive && this.#used < this.#adaptive.limit && this.#budget?.available === 0)
      return this.#budget.onAvailable(wake);
    return undefined;
  }

  enable(budget: StreamBudget, direction: 'send' | 'receive', maximum = directMaximum) {
    this.#budget = budget;
    this.#maximum = maximum;
    if (direction === 'send') this.#adaptive = new AdaptiveWindow(maximum);
  }

  // A single writer reserves shared capacity before awaiting the carrier. Only
  // submitted bytes may be acknowledged or start a feedback timing sample.
  reserve(bytes: number) {
    this.#reserved = bytes;
    this.#set(this.#used + bytes);
  }

  submit() {
    this.#reserved = 0;
    this.#adaptive?.sent(this.#used);
  }

  charge(bytes: number) {
    if (bytes > this.available) return false;
    this.#set(this.#used + bytes);
    return true;
  }

  refund(bytes: number) {
    if (bytes > this.outstanding) return false;
    this.#set(this.#used - bytes);
    this.#adaptive?.consumed(bytes, this.outstanding);
    return true;
  }

  release() {
    this.#reserved = 0;
    this.#set(0);
  }

  #set(next: number) {
    this.#budget?.update(this.#used, next);
    this.#used = next;
  }
}

/** Sample one cumulative consumption round at a time. The transport owns network congestion. */
class AdaptiveWindow {
  constructor(private readonly maximum: number) {}
  limit = initial;
  #baseline = Infinity;
  #sample: { start: number; remaining: number; returned: number; limited: boolean } | undefined;

  sent(used: number) {
    // Measure a full initial flight, then sample through the next newly charged frame.
    // Do not count a producer pause between independent writes as feedback delay.
    this.#sample ??= {
      start: performance.now(),
      remaining: Math.max(initial, used),
      returned: 0,
      limited: false
    };
    if (used >= this.limit) this.#sample.limited = true;
  }

  consumed(bytes: number, used: number) {
    const sample = this.#sample;
    if (!sample) return;
    sample.returned += bytes;
    sample.remaining -= bytes;
    if (sample.remaining > 0 && used !== 0) return;
    this.#sample = undefined;
    if (!sample.limited) return;
    const elapsed = Math.max(1, performance.now() - sample.start);
    // Use the fastest saturated round: letting queued traffic raise this baseline feeds
    // the extra queueing delay back into the target and hurts interactive streams.
    this.#baseline = Math.min(this.#baseline, elapsed);
    const target = ((1.25 * sample.returned) / elapsed) * this.#baseline;
    const next = target >= this.limit ? target : (3 * this.limit + target) / 4;
    this.limit = Math.max(initial, Math.min(this.maximum, Math.ceil(next / chunk) * chunk));
  }
}

import type { StreamCredit } from './node-stream-flow.js';
import { NODE_STREAM_CHUNK_BYTES as chunk } from './node-stream-wire.js';

const slice = 4 * 1024;
const fast = 3000; // Charged bytes/ms. Avoid short timer-driven writes on fast links.
const minimum = 64; // A single slice must not take more than 64 ms to recover.

/** One outbound DATA clock per peer. Streams own their payloads, reservations and
 * lifetime. The clock only holds one wake-up per blocked writer, never a frame. */
export class PeerPacer {
  readonly #first = new Map<StreamCredit, number>();
  readonly #active = new Map<StreamCredit, boolean>();
  #baseline = 0;
  #start: number | undefined;
  #bytes = 0;
  #rate = 0;
  #next = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #waiting = new Map<object, () => void>();

  get chunkSize() {
    return this.#rate ? (this.#rate > 1400 ? 2 * slice : slice) : chunk;
  }

  sent(credit: StreamCredit, bytes: number) {
    const now = performance.now();
    if (!this.#first.has(credit)) this.#first.set(credit, now);
    // A delayed carrier or timer must not accumulate an unlimited catch-up burst.
    if (this.#rate && bytes >= slice)
      this.#next = Math.max(now - 1, this.#next) + bytes / this.#rate;
  }

  release(credit: StreamCredit) {
    this.#first.delete(credit);
    if (this.#active.delete(credit) && !this.#active.size) {
      this.#start = undefined;
      this.#bytes = this.#rate = this.#next = 0;
      clearTimeout(this.#timer);
      this.#timer = undefined;
      for (const resume of this.#waiting.values()) resume();
      this.#waiting.clear();
    }
  }

  consumed(credit: StreamCredit, bytes: number) {
    // An unread sibling is not network backlog. A fully drained write is not
    // evidence of a sustained rate, even while another stream holds credit.
    if (!credit.outstanding) return this.release(credit);
    const now = performance.now();
    // The first WINDOW starts the clock; only later feedback contributes to this round.
    this.#active.set(credit, this.#start !== undefined);
    if (this.#start === undefined) {
      this.#baseline = now - this.#first.get(credit)!;
      this.#start = now;
      return;
    }
    this.#bytes += bytes;
    const elapsed = Math.max(1, now - this.#start);
    // Sparse input on another stream must not classify an idle, unread file as a slow link.
    if (this.#bytes < 2 * chunk || (elapsed < 200 && this.#bytes < 512 * 1024)) return;
    const sample = this.#bytes / elapsed;
    this.#start = now;
    this.#bytes = 0;
    // Follow the consumer's byte clock. Correct excess / missing flight by at
    // most one normal frame per sample, without a second congestion window.
    let flight = 0;
    // Outstanding credit on a paused reader must not throttle its siblings.
    for (const [stream, reported] of this.#active) {
      if (!reported) {
        this.#active.delete(stream);
        continue;
      }
      flight += stream.outstanding;
      this.#active.set(stream, false);
    }
    const target = sample * this.#baseline;
    const correction = Math.max(-chunk, Math.min(chunk, target - flight));
    this.#rate = sample >= fast ? 0 : Math.max(minimum, sample + correction / elapsed);
  }

  wait(bytes: number, writer: object): Promise<void> | undefined {
    if (!this.#rate || bytes < slice) return;
    if (!this.#waiting.size && this.#next - performance.now() < 0.5) return;
    return new Promise<void>((resolve) => {
      this.#waiting.set(writer, resolve);
      this.#schedule();
    });
  }

  wake(writer: object) {
    const resolve = this.#waiting.get(writer);
    if (!resolve) return;
    this.#waiting.delete(writer);
    if (!this.#waiting.size) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    resolve();
  }

  #schedule() {
    if (!this.#waiting.size || this.#timer !== undefined) return;
    this.#timer = setTimeout(
      () => {
        this.#timer = undefined;
        const writer = this.#waiting.keys().next();
        if (!writer.done) this.wake(writer.value);
        // The resumed writer can submit synchronously and advance the shared clock.
        queueMicrotask(() => this.#schedule());
      },
      Math.max(1, this.#next - performance.now())
    );
  }
}

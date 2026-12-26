import type { BrowserVncQuality } from './framebuffer.js';

const profiles = [
  { quality: 'high', fps: 24, scale: 1 },
  { quality: 'high', fps: 12, scale: 1 },
  { quality: 'medium', fps: 10, scale: 1 },
  { quality: 'low', fps: 6, scale: 1 },
  { quality: 'low', fps: 4, scale: 0.65 }
] as const satisfies ReadonlyArray<{ quality: BrowserVncQuality; fps: number; scale: number }>;
/** Hysteresis driven by complete updates, not by idle time or raw RTT. */
export class BrowserVncRate {
  // Direct data paths get more headroom. This is not a bandwidth estimate;
  // observed write, draw and encoding pressure still applies.
  readonly motionBudget: number;
  private level: number;
  private pressure = false;
  private headroom = 0;
  private slow = 0;
  private fast = 0;
  private cheap = 0;
  private ceiling = 0;

  get motionPressure() {
    return this.pressure;
  }

  resetMotionPressure() {
    this.pressure = false;
    this.headroom = 0;
  }

  constructor(relay: boolean) {
    this.level = relay ? 1 : 0;
    this.motionBudget = relay ? 12_000_000 : 24_000_000;
  }

  get profile() {
    return profiles[this.level]!;
  }

  limit(quality: BrowserVncQuality | 'auto'): boolean {
    const before = this.profile;
    const ceiling = quality === 'medium' ? 2 : quality === 'low' ? 3 : 0;
    if (ceiling === this.ceiling) return false;
    this.ceiling = ceiling;
    // Changing the ceiling must not override an existing congestion decision.
    this.level = Math.max(this.level, ceiling);
    this.cheap = this.fast = this.slow = 0;
    return before !== this.profile;
  }

  observe(
    writeMs: number,
    confirmedMs: number,
    superseded: boolean,
    motionBytes = 0,
    motionWorkMs?: number
  ): boolean {
    const before = this.profile;
    const motionBudget = this.motionBudget;
    const motionBps = motionBytes * 8 * before.fps;
    // Try a cheaper repeated texture before reducing cadence for the whole
    // surface. A single high RTT or a large still is not a video signal.
    if (
      motionBps > motionBudget ||
      (motionBytes >= 32_768 && (writeMs >= 100 || (superseded && confirmedMs >= 120)))
    ) {
      this.pressure = true;
      this.headroom = 0;
    } else if (this.pressure && motionBytes > 0) {
      // Normal video quality may double the payload. Avoid toggling every frame.
      this.headroom =
        motionBps <= motionBudget * 0.45 && writeMs <= 45 && confirmedMs <= 80
          ? this.headroom + 1
          : 0;
      if (this.headroom >= 4) this.resetMotionPressure();
    }
    // A resize discards the exact reference and forces a full frame. At the
    // last native cadence that can cost more than many small video deltas.
    // Only relax ACK pressure; stalls, write and CPU limits still win.
    const keepNative =
      before.fps === 6 &&
      this.pressure &&
      motionBytes > 0 &&
      motionBytes <= 48 * 1024 &&
      confirmedMs < 2_000 / before.fps;
    const slow =
      writeMs >= 100 ||
      (superseded && confirmedMs >= 200 && !keepNative) ||
      motionBps > motionBudget ||
      (motionWorkMs !== undefined && motionWorkMs * before.fps > 1_000);
    if (slow) {
      this.cheap = this.fast = 0;
      // A confirmed motion frame that takes seconds to write is already a
      // sustained signal when newer captures are waiting. Don't hold that
      // same rung for several more large writes on a constrained link.
      const slowWrite = superseded && motionBytes > 0 && writeMs >= 1_000;
      if (++this.slow >= (slowWrite ? 1 : motionBps >= motionBudget * 3 ? 2 : 3)) {
        this.level = Math.min(this.level + 1, profiles.length - 1);
        this.slow = 0;
      }
    } else {
      this.slow = 0;
      const next = profiles[Math.max(this.ceiling, this.level - 1)]!;
      const projected = motionBps * (next.fps / before.fps) * (next.scale / before.scale) ** 2;
      // Leave headroom before recovering to a faster cadence, even when the
      // current cadence fits and the network is not the bottleneck.
      if (
        writeMs <= 45 &&
        confirmedMs <= 150 &&
        projected <= motionBudget * 0.75 &&
        (motionWorkMs === undefined || motionWorkMs * next.fps <= 800)
      ) {
        this.fast++;
        // A switch from textured motion to cheap updates (e.g. CopyRect) can
        // safely recover sooner. One still/repair or light frame is not enough.
        this.cheap = projected <= motionBudget * 0.25 ? this.cheap + 1 : 0;
        if (this.fast >= 8 || this.cheap >= 4) {
          this.level = Math.max(this.ceiling, this.level - 1);
          this.cheap = this.fast = 0;
        }
      } else this.cheap = this.fast = 0;
    }
    return before !== this.profile;
  }
}

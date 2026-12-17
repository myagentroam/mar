import type { SystemStatusDelta } from '@myagentroam/protocol';

type MetricName = 'compact' | 'title';
type Outcome = 'success' | 'failure' | 'skip';
type Reason =
  | 'compact_failed'
  | 'cancelled'
  | 'generation'
  | 'invalid_title'
  | 'persistence'
  | 'condition_miss';

interface MutableMetric {
  success: number;
  failure: number;
  skip: number;
  reasons: Partial<Record<Reason, number>>;
  durationCount: number;
  totalMs: number;
  maxMs: number;
}

const COUNT_CAP = 1_000_000;
const TOTAL_MS_CAP = 1_000_000_000;
const MAX_MS_CAP = 86_400_000;
const SEND_INTERVAL_MS = 60_000;

function emptyMetric(): MutableMetric {
  return {
    success: 0,
    failure: 0,
    skip: 0,
    reasons: {},
    durationCount: 0,
    totalMs: 0,
    maxMs: 0
  };
}

function emptyMetrics() {
  return { compact: emptyMetric(), title: emptyMetric() };
}

/** Holds only bounded MAR Agent terminal counters; it never persists or blocks execution. */
export class SystemStatusReporter {
  private metrics = emptyMetrics();
  private sequence = 0;
  private enabled = false;
  private gap = false;
  private lastAttemptAt = Number.NEGATIVE_INFINITY;
  private staggerConfigured = false;

  staggerByNode(nodeId: string | undefined): void {
    if (this.staggerConfigured || nodeId === undefined) return;
    this.staggerConfigured = true;
    let hash = 0;
    for (const character of nodeId) hash = (Math.imul(hash, 31) + character.charCodeAt(0)) >>> 0;
    this.lastAttemptAt = performance.now() + (hash % SEND_INTERVAL_MS) - SEND_INTERVAL_MS;
  }

  record(metric: MetricName, outcome: Outcome, reason?: Reason, durationMs?: number): void {
    if (!this.enabled) {
      this.gap = true;
      return;
    }
    const current = this.metrics[metric];
    if (current[outcome] >= COUNT_CAP) this.gap = true;
    else current[outcome] += 1;
    if (reason !== undefined) {
      if ((current.reasons[reason] ?? 0) >= COUNT_CAP) this.gap = true;
      else current.reasons[reason] = (current.reasons[reason] ?? 0) + 1;
    }
    if (
      outcome === 'skip' ||
      durationMs === undefined ||
      !Number.isFinite(durationMs) ||
      durationMs < 0
    )
      return;
    const bounded = Math.min(MAX_MS_CAP, Math.floor(durationMs));
    if (current.durationCount >= COUNT_CAP) this.gap = true;
    else current.durationCount += 1;
    if (current.totalMs + bounded > TOTAL_MS_CAP) this.gap = true;
    current.totalMs = Math.min(TOTAL_MS_CAP, current.totalMs + bounded);
    current.maxMs = Math.max(current.maxMs, bounded);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.discard(true);
  }

  resetConnection(): void {
    const lost = this.hasData() || this.sequence > 0;
    this.enabled = false;
    this.sequence = 0;
    this.metrics = emptyMetrics();
    if (lost) this.gap = true;
  }

  flush(send: (delta: SystemStatusDelta) => boolean, now = performance.now()): boolean {
    if (!this.enabled || now - this.lastAttemptAt < SEND_INTERVAL_MS) return false;
    if (!this.hasData()) return false;
    const metrics = this.snapshot();
    this.sequence += 1;
    const delta: SystemStatusDelta = { sequence: this.sequence, gap: this.gap, metrics };
    this.discard(false);
    this.lastAttemptAt = now;
    let sent = false;
    try {
      sent = send(delta);
    } catch {
      // Reporting failures cannot escape into the heartbeat or runtime path.
    }
    this.gap = !sent;
    return sent;
  }

  private snapshot(): SystemStatusDelta['metrics'] {
    const output = {} as SystemStatusDelta['metrics'];
    for (const key of ['compact', 'title'] as const) {
      const value = this.metrics[key];
      output[key] = {
        success: value.success,
        failure: value.failure,
        skip: value.skip,
        ...(Object.keys(value.reasons).length === 0 ? {} : { reasons: { ...value.reasons } }),
        ...(value.durationCount === 0
          ? {}
          : {
              duration: {
                count: value.durationCount,
                totalMs: value.totalMs,
                maxMs: value.maxMs
              }
            })
      };
    }
    return output;
  }

  private discard(markGap: boolean): void {
    const lost = markGap && this.hasData();
    this.metrics = emptyMetrics();
    if (lost) this.gap = true;
  }

  private hasData(): boolean {
    return (
      this.metrics.compact.success +
        this.metrics.compact.failure +
        this.metrics.compact.skip +
        this.metrics.title.success +
        this.metrics.title.failure +
        this.metrics.title.skip >
      0
    );
  }
}

import type { Health, StatusKey } from '@myagentroam/protocol';
import type { SystemStatusOutcome } from './system-status-sink.js';
export const minute = 60000;
export const severity: Record<Health, number> = {
  unknown: 0,
  disabled: 1,
  limited: 2,
  normal: 3,
  degraded: 4,
  partial: 5,
  failed: 6
};
export interface SystemStatusCondition {
  state: Health;
  issue?: string;
}
export type SystemStatusGauges = Record<string, number>;

function slice() {
  return {
    success: 0,
    failure: 0,
    partial: 0,
    firstFailures: 0,
    tail: 0,
    triggered: false,
    sampledAt: undefined as number | undefined,
    startsIssue: false
  };
}

/** Signed suffixes preserve order across the rolling boundary without retaining samples. */
export class SystemStatusRequestWindow {
  private readonly completed: ReturnType<typeof slice>[] = [];
  private active = slice();
  observedAt: number | undefined;
  condition: SystemStatusCondition = { state: 'unknown' };
  constructor(private readonly ordered: boolean) {}
  add(outcome: SystemStatusOutcome, count: number, at: number) {
    if (!count || outcome === 'unknown' || outcome === 'skip') return;
    const bucket = this.active;
    bucket[outcome] += count;
    bucket.sampledAt = at;
    if (!this.ordered || outcome === 'partial') return;
    if (outcome === 'failure' && !bucket.success) bucket.firstFailures++;
    bucket.tail =
      outcome === 'failure' ? Math.min(bucket.tail, 0) - 1 : Math.max(bucket.tail, 0) + 1;
    if (bucket.tail <= -5) bucket.triggered = true;
  }
  finish() {
    const fresh = this.active;
    this.observedAt = fresh.sampledAt;
    this.completed.push(fresh);
    this.active = slice();
    if (this.completed.length > 15) this.completed.shift();
    let ok = 0,
      bad = 0,
      partial = 0,
      streak = 0,
      triggered = fresh.triggered;
    for (const item of this.completed) {
      ok += item.success;
      bad += item.failure;
      partial += item.partial;
      if (!item.tail) continue;
      if (item === fresh && item.firstFailures > 0 && item.firstFailures - Math.min(0, streak) >= 5)
        triggered = true;
      if (item.tail === item.success + item.failure) streak = Math.max(0, streak) + item.tail;
      else if (-item.tail === item.success + item.failure) streak = Math.min(0, streak) + item.tail;
      else streak = item.tail;
      // Only later minutes can prove recovery. Keep any trailing failures for escalation.
      if (item.startsIssue) streak = Math.min(0, streak);
    }
    const n = ok + bad;
    if (n + partial === 0) {
      this.condition = { state: 'unknown' };
      return;
    }
    const previousIssue = this.condition.issue;
    if (triggered || (!this.ordered && fresh.failure > 0 && n >= 20 && ok === 0)) {
      this.condition = { state: 'failed', issue: 'errors' };
    } else if (fresh.failure + fresh.success > 0 && n >= 20 && bad / n >= 0.05) {
      if (this.condition.state !== 'failed')
        this.condition = { state: 'degraded', issue: 'errors' };
    } else if (fresh.partial && !this.condition.issue)
      this.condition = { state: 'partial', issue: 'partial' };
    else if (
      !this.condition.issue ||
      (fresh.success > 0 &&
        (this.ordered ? streak >= 3 : n >= 20) &&
        (n >= 20 ? bad / n < 0.05 : bad === 0) &&
        !partial)
    ) {
      this.condition = { state: n >= 20 ? 'normal' : 'limited' };
    }
    fresh.startsIssue = !!this.condition.issue && this.condition.issue !== previousIssue;
  }
}

export function evaluateProgress(
  key: StatusKey,
  g: SystemStatusGauges,
  now: number
): SystemStatusCondition | undefined {
  const overdue = (field: string, ms: number) => !!g[field] && now - g[field] >= ms;
  if (key === 'memory') {
    if (g.enabled === 0) return { state: 'disabled' };
    if (g.enabled !== 1) return;
    if (g.configured === 0) return { state: 'degraded', issue: 'unconfigured' };
    if ((g.scanFailures ?? 0) >= 3) return { state: 'failed', issue: 'scanFailed' };
    if (overdue('tickAt', 90000) || overdue('stageAt', g.inferring ? 120000 : 90000))
      return { state: 'degraded', issue: 'stalled' };
    if ((g.overdueScans ?? 0) >= 2) return { state: 'degraded', issue: 'backlog' };
  }
  if (key === 'automation') {
    if (overdue('wakeAt', 120000) || overdue('scanStartedAt', 120000))
      return { state: 'degraded', issue: 'delayed' };
    if (overdue('fullSince', 120000)) return { state: 'degraded', issue: 'saturated' };
  }
}

/** A quiet worker can be ready without producing any business outcomes. */
export function workerHealth(
  key: 'memory' | 'automation',
  g: SystemStatusGauges,
  now: number
): Health {
  const progress = evaluateProgress(key, g, now);
  if (progress) return progress.state;
  if (key === 'memory') {
    if (g.scanFailures) return 'degraded';
    return g.enabled === 1 && g.configured === 1 && g.tickAt && g.scanAt ? 'normal' : 'unknown';
  }
  if (g.running === 0) return 'failed';
  if (g.retrying) return 'degraded';
  return g.running === 1 ? 'normal' : 'unknown';
}

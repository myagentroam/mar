import { retainedStartDay, dayOf, dayStart, dayAtOffset } from './system-status-calendar.js';
import {
  statusKeys,
  type StatusDay,
  type StatusKey,
  type StatusIncident,
  type StatusTotals,
  type SystemStatusDelta
} from '@myagentroam/protocol';
import {
  minute,
  evaluateProgress,
  SystemStatusRequestWindow,
  severity,
  type SystemStatusCondition,
  type SystemStatusGauges
} from './system-status-health.js';
import type { SystemStatusOutcome, SystemStatusSink } from './system-status-sink.js';
export type SystemStatusDaySnapshot = StatusDay & { key: StatusKey };
export const emptyTotals = (): StatusTotals => ({
  success: 0,
  failure: 0,
  skip: 0,
  unknown: 0,
  partial: 0,
  timed: 0,
  totalMs: 0,
  maxMs: 0
});
export function emptyDay(day: string, gap = true): StatusDay {
  return { ...emptyTotals(), day, state: 'unknown', gap, reasons: {} };
}
const floor = (at: number) => Math.floor(at / minute) * minute;

/** In-memory owner of the live window, current day and pending changes. No database calls. */
export class SystemStatusMetrics implements SystemStatusSink {
  readonly incidents: StatusIncident[] = [];
  private readonly open = new Map<StatusKey, StatusIncident>();
  private readonly windows = new Map<StatusKey, SystemStatusRequestWindow>();
  private resetWindows() {
    this.windows.clear();
    for (const key of statusKeys)
      this.windows.set(key, new SystemStatusRequestWindow(key !== 'compact' && key !== 'title'));
  }
  private readonly values = new Map<StatusKey, SystemStatusGauges>();
  private readonly conditions = new Map<StatusKey, SystemStatusCondition>();
  private readonly buckets = new Map<string, Map<StatusKey, SystemStatusDaySnapshot>>();
  private readonly dirty = new Set<SystemStatusDaySnapshot>();
  private cursor: number;
  private day: string;
  private at: number;
  private gap: boolean;
  constructor(
    now: number,
    recovered: SystemStatusDaySnapshot[] = [],
    events: StatusIncident[] = [],
    checkpoint: number | null = null
  ) {
    this.at = now;
    this.cursor = floor(now);
    // A restart leaves the tail of the checkpoint day unobserved, even at midnight.
    if (checkpoint !== null && checkpoint < now && dayOf(checkpoint) !== dayOf(now)) {
      this.day = dayOf(checkpoint);
      this.gap = true;
      for (const row of recovered)
        if (row.day === this.day) Object.assign(this.bucket(row.key), row, { gap: true });
    }
    this.day = dayOf(now);
    this.gap = now !== dayStart(this.day) && checkpoint !== now;
    for (const row of recovered)
      if (row.day === this.day) {
        Object.assign(this.bucket(row.key), row, { gap: this.gap || row.gap });
      }
    for (const item of events) {
      if (item.end === undefined) item.interrupted = true;
      this.incidents.push(item);
    }
    this.resetWindows();
  }
  private bucket(key: StatusKey, day = this.day) {
    let date = this.buckets.get(day);
    if (!date) {
      date = new Map();
      this.buckets.set(day, date);
    }
    let row = date.get(key);
    if (!row) {
      row = { ...emptyDay(day, day === this.day && this.gap), key };
      date.set(key, row);
    }
    this.dirty.add(row);
    return row;
  }
  days() {
    return Array.from(this.buckets.values()).flatMap((m) => [...m.values()]);
  }
  takeDirty() {
    const rows = Array.from(this.dirty, (row) => ({ ...row, reasons: { ...row.reasons } }));
    this.dirty.clear();
    return rows;
  }
  retry(rows: SystemStatusDaySnapshot[]) {
    for (const { day, key } of rows) {
      const row = this.buckets.get(day)?.get(key);
      if (row) this.dirty.add(row);
    }
  }
  current(key: StatusKey): SystemStatusCondition {
    return this.conditions.get(key) ?? { state: 'unknown' };
  }
  gauges(key: StatusKey) {
    const output = { ...this.values.get(key) };
    if (!output.backlog) delete output.oldestMs;
    return output;
  }
  gauge(key: StatusKey, values: SystemStatusGauges) {
    const g = this.values.get(key) ?? {};
    if (key === 'memory') {
      if (
        values.enabled !== undefined &&
        (g.enabled !== values.enabled || values.tickAt !== undefined)
      ) {
        this.values.set(key, { ...values, tickAt: values.tickAt || this.at });
        this.windows.set(key, new SystemStatusRequestWindow(true));
        this.update(key, evaluateProgress(key, values, this.at) ?? { state: 'unknown' }, this.at);
        return;
      }
      if (values.scanAt && values.scanAt !== g.scanAt)
        g.overdueScans = (values.oldestMs ?? 0) > 900000 ? (g.overdueScans ?? 0) + 1 : 0;
    }
    this.values.set(key, Object.assign(g, values));
  }
  record(key: StatusKey, outcome: SystemStatusOutcome, reason?: string, ms?: number) {
    const row = this.bucket(key);
    this.add(row, outcome, 1);
    if (reason) row.reasons[reason] = (row.reasons[reason] ?? 0) + 1;
    if (ms !== undefined && Number.isFinite(ms) && ms >= 0) {
      row.timed++;
      row.totalMs += Math.round(ms);
      row.maxMs = Math.max(row.maxMs, Math.round(ms));
    }
  }
  private add(row: SystemStatusDaySnapshot, outcome: SystemStatusOutcome, n: number) {
    if (!n) return;
    row[outcome] += n;
    if (outcome === 'success') row.lastSuccess = this.at;
    if (outcome === 'failure') {
      row.lastFailure = this.at;
      if (severity[row.state] < severity.degraded) row.state = 'degraded';
    }
    if (row.key !== 'workbench') this.windows.get(row.key)?.add(outcome, n, this.at);
  }
  gapForNode() {
    for (const key of ['compact', 'title'] as const) this.bucket(key).gap = true;
  }
  delta(delta: SystemStatusDelta) {
    for (const key of ['compact', 'title'] as const) {
      const value = delta.metrics[key];
      const row = this.bucket(key);
      row.gap ||= delta.gap;
      for (const outcome of ['success', 'failure', 'skip'] as const)
        this.add(row, outcome, value[outcome]);
      for (const [reason, n] of Object.entries(value.reasons ?? {}))
        if (n) row.reasons[reason] = (row.reasons[reason] ?? 0) + n;
      const d = value.duration;
      if (d) {
        row.timed += d.count;
        row.totalMs += d.totalMs;
        row.maxMs = Math.max(row.maxMs, d.maxMs);
      }
    }
  }
  /** Return the last reliable observation only when a suspension breaks continuity. */
  advance(at: number): number | undefined {
    if (at <= this.at) return;
    const previous = this.at;
    this.at = at;
    if (at < this.cursor + minute) return;
    // A suspended process cannot attest to uninterrupted monitoring. Do not replay idle days.
    if (at - previous >= 17 * minute) {
      for (const [key, event] of this.open) {
        event.interrupted = true;
        this.open.delete(key);
      }
      this.conditions.clear();
      this.resetWindows();
      this.cursor = floor(at);
      this.switchDay(true);
      return previous;
    }
    while (this.cursor + minute <= at) {
      this.cursor += minute;
      for (const [key, window] of this.windows) {
        window.finish();
        const state =
          evaluateProgress(key, this.values.get(key) ?? {}, this.cursor) ?? window.condition;
        this.update(key, state, this.cursor, window.observedAt);
      }
      if (dayOf(this.cursor) !== this.day) this.switchDay(false);
    }
  }
  private switchDay(gap: boolean) {
    // A pause spanning midnight also leaves the previous day's tail unobserved.
    if (gap) {
      for (const row of this.buckets.get(this.day)?.values() ?? []) {
        row.gap = true;
        this.dirty.add(row);
      }
    }
    this.day = dayOf(this.cursor);
    this.gap = gap;
    const previousDay = dayAtOffset(this.day, -1);
    const retainedStart = retainedStartDay(this.day);
    for (const [date, bucket] of this.buckets) {
      if (date >= previousDay) continue;
      // Don't evict a pending gap or retry before the store can snapshot it.
      if (date >= retainedStart && [...bucket.values()].some((row) => this.dirty.has(row)))
        continue;
      for (const row of bucket.values()) this.dirty.delete(row);
      this.buckets.delete(date);
    }
  }
  private update(
    key: StatusKey,
    next: SystemStatusCondition,
    evaluatedAt: number,
    sampledAt?: number
  ) {
    this.conditions.set(key, next);
    const requestIssue = next.issue === 'errors' || next.issue === 'partial';
    // Requests belong to the completed minute. Progress thresholds describe the
    // instant of evaluation, which can already be the next local day.
    const progress = next.state === 'disabled' || (next.issue && !requestIssue);
    const evidenceAt = progress ? evaluatedAt : sampledAt;
    if (evidenceAt !== undefined) {
      const day = dayOf(evidenceAt);
      const row = this.buckets.get(day)?.get(key);
      if (severity[next.state] > severity[row?.state ?? 'unknown'])
        this.bucket(key, day).state = next.state;
    }
    let event = this.open.get(key);
    const requestEvent = event?.reason === 'errors' || event?.reason === 'partial';
    if (event && next.issue !== event.reason) {
      if ((next.state === 'unknown' && requestEvent) || next.state === 'disabled' || next.issue)
        event.interrupted = true;
      else event.end = requestEvent ? (sampledAt ?? evaluatedAt) : evaluatedAt;
      this.open.delete(key);
      event = undefined;
    }
    if (!next.issue) return;
    // An idle rolling window is not a new observation of the fault.
    if (evidenceAt === undefined) return;
    if (!event) {
      const reason = next.issue;
      const recent = this.incidents.find(
        (e) =>
          e.key === key &&
          e.reason === reason &&
          !e.interrupted &&
          Math.floor(e.last / (5 * minute)) === Math.floor(evidenceAt / (5 * minute))
      );
      if (recent) {
        event = recent;
        event.count++;
        delete event.end;
      } else {
        event = { key, reason, start: evidenceAt, last: evidenceAt, peak: next.state, count: 1 };
        this.incidents.unshift(event);
        if (this.incidents.length > 500) {
          const index = this.incidents.findLastIndex((e) => e.end !== undefined || !!e.interrupted);
          if (index >= 0) this.incidents.splice(index, 1);
        }
      }
      this.open.set(key, event);
    }
    if (severity[next.state] > severity[event.peak]) event.peak = next.state;
    event.last = evidenceAt;
  }
}

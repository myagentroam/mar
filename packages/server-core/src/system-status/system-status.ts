import {
  statusKeys,
  type StatusKey,
  type StatusTotals,
  type StatusSummary,
  type StatusDetail,
  type NodeStatusPage,
  type Health,
  type SystemStatusDelta
} from '@myagentroam/protocol';
import type { Pool } from 'mysql2/promise';
import { SystemStatusStore } from './system-status-store.js';
import { dayOf, dayStart, dayAtOffset } from './system-status-calendar.js';
import { minute } from './system-status-health.js';
import {
  emptyDay,
  emptyTotals,
  SystemStatusMetrics,
  type SystemStatusDaySnapshot
} from './system-status-metrics.js';
import type {
  SystemStatusNodeSink,
  SystemStatusOutcome,
  SystemStatusSink
} from './system-status-sink.js';
export type { SystemStatusSink } from './system-status-sink.js';
export { registerSystemStatusRoutes } from './system-status-routes.js';

function merge(total: StatusTotals, day: StatusTotals) {
  total.success += day.success;
  total.failure += day.failure;
  total.partial += day.partial;
  total.unknown += day.unknown;
  total.skip += day.skip;
  total.timed += day.timed;
  total.totalMs += day.totalMs;
  total.maxMs = Math.max(total.maxMs, day.maxMs);
}

/** One per Server. Collection never waits on storage. Reads overlay absolute daily snapshots. */
export class SystemStatus implements SystemStatusSink, SystemStatusNodeSink {
  private metrics: SystemStatusMetrics | undefined;
  private timer?: NodeJS.Timeout;
  private writing: Promise<void> | undefined;
  private stopping = false;
  private lastFlush = 0;
  private readonly reporting = new Set<string>();
  private readonly store: SystemStatusStore;
  private writeFailed = false;
  constructor(
    pool: Pool,
    private readonly now: () => number = Date.now
  ) {
    this.store = new SystemStatusStore(pool);
  }
  async start() {
    const now = this.now();
    const { days, incidents, checkpoint } = await this.store.recover(now);
    this.metrics = new SystemStatusMetrics(now, days, incidents, checkpoint);
    this.lastFlush = now;
    this.timer = setInterval(() => {
      this.observe((_, at) => {
        if (at - this.lastFlush >= 5 * minute && !this.writing) void this.flush(at);
      });
    }, minute);
    this.timer.unref();
  }
  get enabled() {
    return !!this.metrics && !this.stopping;
  }
  private active(at: number) {
    if (!this.enabled) return;
    const interruptedAt = this.metrics?.advance(at);
    if (interruptedAt !== undefined) this.store.interrupt(interruptedAt, at);
    return this.metrics;
  }
  // Isolate observer failures at the single production boundary, never in business catch paths.
  private observe(sample: (metrics: SystemStatusMetrics, at: number) => void) {
    try {
      const at = this.now();
      const metrics = this.active(at);
      if (metrics) sample(metrics, at);
    } catch {
      clearInterval(this.timer);
      this.metrics = undefined;
      this.reporting.clear();
    }
  }
  record(key: StatusKey, outcome: SystemStatusOutcome, reason?: string, ms?: number) {
    this.observe((m) => m.record(key, outcome, reason, ms));
  }
  gauge(key: StatusKey, values: Record<string, number>) {
    this.observe((m) => m.gauge(key, values));
  }
  delta(value: SystemStatusDelta) {
    this.observe((m) => m.delta(value));
  }
  support(id: string, confirmed: boolean) {
    if (confirmed) this.reporting.add(id);
    else this.reporting.delete(id);
  }
  connected(id: string, online: boolean) {
    this.observe((m, at) => {
      if (this.reporting.delete(id)) m.gapForNode();
      this.store.transition(id, online, at);
    });
  }
  revoke(id: string) {
    this.observe((_, at) => this.store.setEnabled(id, false, at));
  }
  remove(id: string) {
    this.observe(() => this.store.remove(id));
  }
  private flush(at: number) {
    const metrics = this.metrics;
    if (!metrics) return;
    this.lastFlush = at;
    const rows = metrics.takeDirty();
    const events = metrics.incidents.map((e) => ({ ...e }));
    this.writing = this.store
      .flush(at, rows, events)
      .then(
        () => {
          this.writeFailed = false;
        },
        () => {
          this.writeFailed = true;
          metrics.retry(rows);
        }
      )
      .finally(() => {
        this.writing = undefined;
      });
    return this.writing;
  }
  private stoppedAt = 0;
  stop() {
    if (this.stopping) return;
    this.stoppedAt = this.now();
    this.active(this.stoppedAt);
    this.stopping = true;
    clearInterval(this.timer);
  }
  async close() {
    this.stop();
    // Never start a second write after the shutdown budget or race it against an older snapshot.
    let expired = false;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve();
      }, 2000);
      timer.unref();
    });
    try {
      await Promise.race([deadline, this.writing]);
      if (!expired) await Promise.race([deadline, this.flush(this.stoppedAt)]);
    } finally {
      clearTimeout(timer);
    }
  }
  private async read(days: number, key?: StatusKey) {
    const at = this.now();
    const today = dayOf(at);
    const dates = Array.from({ length: days }, (_, i) => dayAtOffset(today, i - days + 1));
    const startDay = dates[0]!;
    const cutoff = dayStart(startDay);
    let available = this.enabled && !this.writeFailed;
    // Live evidence and its cutoff are captured together, before historical I/O.
    const metrics = this.active(at);
    const counts = this.store.counts();
    const reporting = this.reporting.size;
    const conditions = new Map(
      statusKeys.map((k) => [k, metrics?.current(k) ?? { state: 'unknown' as const }])
    );
    const gauges = key ? (metrics?.gauges(key) ?? {}) : {};
    const rows = new Map<string, SystemStatusDaySnapshot>();
    for (const row of metrics?.days() ?? [])
      if (!key || key === row.key)
        rows.set(row.key + row.day, { ...row, reasons: { ...row.reasons } });
    const incidents = (metrics?.incidents ?? [])
      .filter((e) => (!key || e.key === key) && e.last >= cutoff)
      .sort((a, b) => b.last - a.last)
      .slice(0, 20)
      .map((e) => ({ ...e }));
    if (metrics)
      try {
        for (const row of await this.store.history(startDay, key))
          if (row.day < today && !rows.has(row.key + row.day)) rows.set(row.key + row.day, row);
      } catch (error) {
        // Only the summary has an explicit partial-history indicator. Detail
        // failures must reach the caller so the row remains retryable.
        if (key !== undefined) throw error;
        available = false;
      }
    return {
      asOf: at,
      dates,
      rows,
      enabled: !!metrics,
      conditions,
      gauges,
      incidents,
      startDay,
      available,
      counts,
      reporting
    };
  }
  async summary(days: number): Promise<StatusSummary> {
    const {
      asOf,
      dates,
      rows,
      enabled,
      conditions,
      incidents,
      startDay,
      available,
      counts,
      reporting
    } = await this.read(days);
    return {
      asOf,
      startDay,
      timeZone: this.store.timeZone,
      days,
      enabled,
      historyAvailable: available,
      ...counts,
      reporting,
      incidents,
      rows: statusKeys.map((key) => {
        const totals = emptyTotals();
        const states: Health[] = [];
        const gaps = [];
        for (const date of dates) {
          const row = rows.get(key + date);
          if (row) merge(totals, row);
          states.push(row?.state ?? 'unknown');
          gaps.push(row?.gap ?? true);
        }
        return {
          key,
          ...totals,
          ...conditions.get(key)!,
          states,
          gaps
        };
      })
    };
  }
  async detail(days: number, key: StatusKey): Promise<StatusDetail> {
    const { asOf, dates, rows, gauges, incidents } = await this.read(days, key);
    return {
      asOf,
      key,
      incidents,
      gauges,
      days: dates.map((date) => rows.get(key + date) ?? emptyDay(date))
    };
  }
  page(days: number, page: number): Promise<NodeStatusPage> {
    const at = this.now();
    this.active(at);
    return this.store.page(days, page, at);
  }
}

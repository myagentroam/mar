import {
  statusChecks,
  type Health,
  type StatusCheck,
  type AvailabilityKey,
  type AvailabilityDay,
  type AvailabilityEvent,
  type AvailabilityReport,
  type AvailabilitySeries
} from '@myagentroam/protocol';
import { dayOf, dayStart, retainedStartDay } from './system-status-calendar.js';
import { minute, severity } from './system-status-health.js';
export type CoreDay = Omit<AvailabilityDay, 'gap'> & {
  key: AvailabilityKey;
  day: string;
  disabledMs: number;
};
const keys: readonly AvailabilityKey[] = ['overall', ...statusChecks];
const recent = (event: AvailabilityEvent) =>
  event.interrupted ? event.last : (event.end ?? Infinity);
const known = (s: Health) => s === 'normal' || severity[s] > severity.normal;
function overallHealth(checks: Record<StatusCheck, Health>): Health {
  const active = statusChecks.map((key) => checks[key]).filter((s) => s !== 'disabled');
  const worst = active.reduce<Health>((a, b) => (severity[a] > severity[b] ? a : b), 'unknown');
  return severity[worst] > severity.normal || active.every(known) ? worst : 'unknown';
}
// Match the persisted identity: simultaneous transitions have no measurable interval between them.
function beginIncident(events: AvailabilityEvent[], key: StatusCheck, at: number, peak: Health) {
  const prior = events.findIndex((e) => e.start === at && e.key === key);
  if (prior >= 0) {
    const [previous] = events.splice(prior, 1);
    if (severity[previous!.peak] > severity[peak]) peak = previous!.peak;
  }
  const event = { key, start: at, last: at, peak };
  events.unshift(event);
  return event;
}
/** Single owner of observed intervals. Do not bridge process boundaries or missed ticks. */
export class CoreAvailability {
  private at?: number;
  private previous?: Record<AvailabilityKey, Health>;
  private readonly since = new Map<AvailabilityKey, number>();
  private readonly rows = new Map<string, CoreDay>();
  private readonly dirty = new Set<string>();
  private readonly open = new Map<StatusCheck, AvailabilityEvent>();
  readonly events: AvailabilityEvent[];
  constructor(rows: CoreDay[] = [], events: AvailabilityEvent[] = []) {
    for (const row of rows) this.rows.set(row.key + row.day, row);
    this.events = events.map((e) => (e.end === undefined ? { ...e, interrupted: true } : e));
  }
  sample(at: number, checks: Record<StatusCheck, Health>) {
    const last = this.at;
    if (last !== undefined && at < last) return;
    const states = { ...checks, overall: overallHealth(checks) };
    if (last !== undefined && at - last > 2 * minute) {
      this.since.clear();
      for (const event of this.open.values()) event.interrupted = true;
      this.open.clear();
    } else if (last !== undefined && this.previous) {
      for (let start = last; start < at;) {
        const day = dayOf(start),
          end = Math.min(at, dayStart(day, 1));
        for (const key of keys) this.add(key, day, this.previous[key], end - start);
        start = end;
      }
    }
    // A later successful check confirms recovery, but cannot extend the measured interval.
    for (const event of this.events) {
      if (event.interrupted && event.end === undefined && states[event.key] === 'normal')
        event.end = at;
    }
    const today = dayOf(at);
    if (last !== undefined && dayOf(last) !== today) {
      const first = retainedStartDay(today);
      for (const [id, row] of this.rows)
        if (row.day < first) {
          this.rows.delete(id);
          this.dirty.delete(id);
        }
    }
    for (const key of keys) {
      const state = states[key];
      // Preserve disabled and fault observations even if the next interval is missing.
      if (state === 'disabled' || severity[state] > severity.normal) this.add(key, today, state, 0);
      if (state !== 'normal') this.since.delete(key);
      else if (!this.since.has(key)) this.since.set(key, at);
      if (key !== 'overall') this.track(key, state, at);
    }
    this.previous = states;
    this.at = at;
  }
  private add(key: AvailabilityKey, day: string, state: Health, ms: number) {
    if (!known(state) && state !== 'disabled') return;
    const id = key + day;
    const row = this.rows.get(id) ?? {
      key,
      day,
      state,
      healthyMs: 0,
      observedMs: 0,
      disabledMs: 0
    };
    // Disabled time proves coverage but is never part of the availability denominator.
    if (state === 'disabled') row.disabledMs += ms;
    else row.observedMs += ms;
    if (state === 'normal') row.healthyMs += ms;
    if (severity[state] > severity[row.state]) row.state = state;
    this.rows.set(id, row);
    this.dirty.add(id);
  }
  private track(key: StatusCheck, state: Health, at: number) {
    const event = this.open.get(key);
    if (!known(state) || state === 'normal') {
      if (event) {
        if (state === 'normal') event.end = at;
        else {
          event.last = at;
          event.interrupted = true;
        }
        this.open.delete(key);
      }
      return;
    }
    if (event) {
      event.last = at;
      if (severity[state] > severity[event.peak]) event.peak = state;
      return;
    }
    this.open.set(key, beginIncident(this.events, key, at, state));
    if (this.events.length > 100)
      this.events.splice(
        this.events.findLastIndex((e) => e.interrupted || e.end !== undefined),
        1
      );
  }
  takeDirty() {
    const rows = Array.from(this.dirty, (id) => ({ ...this.rows.get(id)! }));
    this.dirty.clear();
    return rows;
  }
  retry(rows: CoreDay[]) {
    for (const row of rows) {
      const id = row.key + row.day;
      if (this.rows.has(id)) this.dirty.add(id);
    }
  }
  /** Freeze interval totals before I/O. The query itself supplies the final storage observation. */
  snapshot(dates: string[], checks: Record<StatusCheck, Health>) {
    const cutoff = dayStart(dates[0]!);
    const at = this.at!;
    const availability = this.report(dates);
    const coreEvents = this.events.filter((e) => recent(e) >= cutoff).map((e) => ({ ...e }));
    return (available: boolean) => {
      if ((checks.storage === 'normal') !== available) {
        if (available) {
          availability.storage.healthySince = at;
          if (overallHealth({ ...checks, storage: 'normal' }) === 'normal')
            availability.overall.healthySince = at;
          for (const event of coreEvents) {
            if (event.key === 'storage' && event.end === undefined) event.end = at;
          }
        } else {
          delete availability.storage.healthySince;
          delete availability.overall.healthySince;
          for (const key of ['overall', 'storage'] as const) {
            const today = availability[key].days.at(-1);
            if (today) today.state = 'failed';
          }
          beginIncident(coreEvents, 'storage', at, 'failed');
        }
      }
      return {
        availability,
        coreEvents: coreEvents
          .sort((a, b) => recent(b) - recent(a) || b.start - a.start)
          .slice(0, 20),
        checks: { ...checks, storage: available ? ('normal' as const) : ('failed' as const) }
      };
    };
  }
  report(dates: string[]): AvailabilityReport {
    const at = this.at!;
    const currentDay = dayOf(at);
    const spans = dates.map((day) => Math.min(at, dayStart(day, 1)) - dayStart(day));
    const series = (key: AvailabilityKey): AvailabilitySeries => {
      let healthyMs = 0,
        observedMs = 0;
      const days = dates.map((day, i) => {
        const row = this.rows.get(key + day);
        const healthy = row?.healthyMs ?? 0,
          observed = row?.observedMs ?? 0;
        healthyMs += healthy;
        observedMs += observed;
        return {
          state:
            day === currentDay &&
            this.previous &&
            severity[this.previous[key]] > severity[row?.state ?? 'unknown']
              ? this.previous[key]
              : (row?.state ?? 'unknown'),
          healthyMs: healthy,
          observedMs: observed,
          gap: observed + (row?.disabledMs ?? 0) < spans[i]!
        };
      });
      const since = this.since.get(key);
      return {
        healthyMs,
        observedMs,
        days,
        ...(since !== undefined ? { healthySince: since } : {})
      };
    };
    return Object.fromEntries(keys.map((k) => [k, series(k)])) as AvailabilityReport;
  }
}

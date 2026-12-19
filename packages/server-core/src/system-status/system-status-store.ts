import type { CoreDay } from './core-availability.js';
import type { AvailabilityEvent, StatusCheck } from '@myagentroam/protocol';
import type { SystemStatusNodeSink } from './system-status-sink.js';
import {
  RETENTION_DAYS,
  retainedStartDay,
  dayOf,
  dayStart,
  dayAtOffset,
  statusTimeZone
} from './system-status-calendar.js';
import type {
  Health,
  NodeStatusDay,
  NodeStatusPage,
  StatusIncident,
  StatusKey
} from '@myagentroam/protocol';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import {
  materializePresenceDay,
  settlePresenceInterval,
  type NodePresenceState,
  type NodePresenceTotals
} from './system-status-presence.js';

import type { SystemStatusDaySnapshot } from './system-status-metrics.js';

interface DayRow extends RowDataPacket {
  component: string;
  node_id: string;
  status_day: string;
  success: number | string;
  failure: number | string;
  skip: number | string;
  unknown: number | string;
  partial: number | string;
  timed: number | string;
  total_ms: number | string;
  max_ms: number | string;
  state: Health;
  gap: number;
  reasons: Record<string, number> | string;
  last_success: number | string | null;
  last_failure: number | string | null;
  online_ms: number | string;
  observed_ms: number | string;
  disconnects: number | string;
}

interface IncidentRow extends RowDataPacket {
  incident_id: string;
  component: string;
  reason: string;
  started_at: number | string;
  last_seen_at: number | string;
  peak: Health;
  occurrences: number | string;
  ended_at: number | string | null;
  interrupted: number;
}

interface PresenceRow extends RowDataPacket {
  node_id: string;
  enabled: number;
  online: number;
  changed_at: number | string;
  observed_at: number | string;
}

interface CheckpointRow extends RowDataPacket {
  snapshot_at: number | string;
}

interface NodeRow extends RowDataPacket {
  id: string;
  display_name: string | null;
  hosting_state?: string;
}

const MAX_INCIDENTS = 500;
const MAX_CLEANUP_ROWS = 500;
const WRITE_BATCH_SIZE = 100;
const GLOBAL_NODE_ID = '';

function* batches<T>(items: readonly T[], size = WRITE_BATCH_SIZE): Generator<T[]> {
  for (let offset = 0; offset < items.length; offset += size)
    yield items.slice(offset, offset + size);
}

function number(value: number | string | null): number | undefined {
  if (value === null) return undefined;
  const converted = Number(value);
  return Number.isFinite(converted) ? converted : undefined;
}

function asNumber(value: number | string | null): number {
  return Number(value ?? 0);
}

function parseReasons(value: DayRow['reasons']): Record<string, number> {
  const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const result: Record<string, number> = {};
  for (const [key, count] of Object.entries(parsed))
    if (Number.isSafeInteger(count) && count >= 0) result[key] = count;
  return result;
}

function decodeDay(row: DayRow): SystemStatusDaySnapshot {
  return {
    key: row.component as StatusKey,
    day: row.status_day,
    success: asNumber(row.success),
    failure: asNumber(row.failure),
    skip: asNumber(row.skip),
    unknown: asNumber(row.unknown),
    partial: asNumber(row.partial),
    timed: asNumber(row.timed),
    totalMs: asNumber(row.total_ms),
    maxMs: asNumber(row.max_ms),
    state: row.state,
    gap: Boolean(row.gap),
    reasons: parseReasons(row.reasons),
    ...(number(row.last_success) === undefined ? {} : { lastSuccess: number(row.last_success)! }),
    ...(number(row.last_failure) === undefined ? {} : { lastFailure: number(row.last_failure)! })
  };
}

type StoredIncident = Omit<StatusIncident, 'key'> & { key: string };
function decodeIncident(row: IncidentRow): StoredIncident {
  return {
    key: row.component as StatusKey,
    reason: row.reason,
    start: asNumber(row.started_at),
    last: asNumber(row.last_seen_at),
    peak: row.peak,
    count: asNumber(row.occurrences),
    ...(number(row.ended_at) === undefined ? {} : { end: number(row.ended_at)! }),
    ...(row.interrupted ? { interrupted: true } : {})
  };
}

function incidentId(incident: StoredIncident): string {
  return `${incident.key}:${incident.reason}:${incident.start}`.slice(0, 191);
}

function statusDayId(day: SystemStatusDaySnapshot): string {
  return `${day.key}\n${day.day}`;
}

function serializeDay(day: SystemStatusDaySnapshot): string {
  return JSON.stringify(day);
}

function serializeIncident(incident: StoredIncident): string {
  return JSON.stringify(incident);
}

function serializePresence(state: NodePresenceState): string {
  return JSON.stringify({
    id: state.id,
    enabled: state.enabled,
    online: state.online,
    changedAt: state.changedAt,
    intervalAt: state.intervalAt
  });
}

function closeCompletedDays(
  state: NodePresenceState,
  retainedFrom: number,
  midnight: number,
  totals: Map<string, NodePresenceTotals>
): NodePresenceState {
  const snapshot = { ...state };
  if (snapshot.intervalAt < midnight) {
    // The interval splitter owns civil-day boundaries. Only materialize retained days.
    snapshot.intervalAt = Math.max(snapshot.intervalAt, retainedFrom);
    settlePresenceInterval(snapshot.id, snapshot, midnight, totals);
    snapshot.intervalAt = midnight;
  }
  return snapshot;
}

/**
 * Owns the bounded MySQL history and its recovery checkpoint. It persists only
 * aggregate snapshots supplied by the status coordinator and node connection
 * intervals; it never classifies business outcomes or stores raw event data.
 */
export class SystemStatusStore {
  readonly timeZone = statusTimeZone();
  private readonly pool: Pool;
  private readonly persistedDays = new Map<string, string>();
  private readonly daySnapshots = new Map<string, SystemStatusDaySnapshot>();
  private readonly persistedIncidents = new Map<string, string>();
  // Persisted metadata identifies hosts, never their current readiness.
  private readonly hosts = new Map<string, 'pending' | 'unavailable' | 'existing' | 'ready'>();
  private readonly presence = new Map<string, NodePresenceState>();
  private readonly nodeDays = new Map<string, NodePresenceTotals>();
  private readonly persistedNodeDays = new Map<string, string>();
  private readonly persistedPresence = new Map<string, string>();
  private readonly dirtyPresence = new Set<string>();
  private readonly dirtyNodeDays = new Set<string>();
  private readonly disabledNodes = new Set<string>();
  private readonly deletedNodes = new Set<string>();
  private currentTime: number | null = null;
  private lastPresenceDay: string | null = null;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async recover(now: number): Promise<{
    days: SystemStatusDaySnapshot[];
    incidents: StatusIncident[];
    coreDays: CoreDay[];
    coreEvents: AvailabilityEvent[];
    checkpoint: number | null;
  }> {
    this.currentTime = now;
    this.lastPresenceDay = dayOf(now);
    const [checkpointRows] = await this.pool.query<CheckpointRow[]>(
      'SELECT snapshot_at FROM system_status_checkpoint WHERE checkpoint_id=1 AND time_zone=?',
      [this.timeZone]
    );
    // Expired checkpoints cannot contribute to either service or node recovery.
    const currentDay = this.lastPresenceDay;
    const saved = number(checkpointRows[0]?.snapshot_at ?? null);
    const checkpoint =
      saved !== undefined && dayOf(saved) >= retainedStartDay(currentDay) ? saved : null;
    const recoveryDays = new Set([currentDay]);
    if (checkpoint !== null) recoveryDays.add(dayOf(checkpoint));
    const dayPlaceholders = [...recoveryDays].map(() => '?').join(',');
    const [dayRows] = await this.pool.query<DayRow[]>(
      `SELECT * FROM system_status_days WHERE time_zone=? AND status_day IN (${dayPlaceholders}) ORDER BY status_day,component,node_id`,
      [this.timeZone, ...recoveryDays]
    );
    const [incidentRows] = await this.pool.query<IncidentRow[]>(
      'SELECT * FROM system_status_incidents ORDER BY started_at DESC,incident_id DESC LIMIT ?',
      [MAX_INCIDENTS]
    );
    const [presenceRows] = await this.pool.query<PresenceRow[]>(
      'SELECT node_id,enabled,online,changed_at,observed_at FROM system_status_nodes'
    );
    const [enabledNodes] = await this.pool.query<NodeRow[]>(
      "SELECT id, JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.conversationHosting.state')) AS hosting_state FROM nodes WHERE disabled=0"
    );

    this.daySnapshots.clear();
    this.persistedDays.clear();
    this.nodeDays.clear();
    this.persistedNodeDays.clear();
    this.dirtyNodeDays.clear();
    this.dirtyPresence.clear();
    this.disabledNodes.clear();
    this.deletedNodes.clear();
    for (const row of dayRows) {
      if (row.component.startsWith('core:')) continue;
      if (row.node_id !== GLOBAL_NODE_ID) {
        const nodeDay: NodePresenceTotals = {
          nodeId: row.node_id,
          day: row.status_day,
          onlineMs: asNumber(row.online_ms),
          observedMs: asNumber(row.observed_ms),
          disconnects: asNumber(row.disconnects),
          gap: Boolean(row.gap)
        };
        const key = `${row.node_id}\n${row.status_day}`;
        this.nodeDays.set(key, nodeDay);
        this.persistedNodeDays.set(key, JSON.stringify(nodeDay));
      } else {
        const day = decodeDay(row);
        this.daySnapshots.set(statusDayId(day), day);
        this.persistedDays.set(statusDayId(day), serializeDay(day));
      }
    }
    this.persistedIncidents.clear();
    const incidents: StatusIncident[] = [];
    const coreEvents: AvailabilityEvent[] = [];
    for (const row of incidentRows) {
      const incident = decodeIncident(row);
      this.persistedIncidents.set(incidentId(incident), serializeIncident(incident));
      if (incident.key.startsWith('core:')) {
        const { start, last, end, interrupted, peak } = incident;
        coreEvents.push({
          key: incident.key.slice(5) as StatusCheck,
          start,
          last,
          peak,
          ...(end !== undefined ? { end } : {}),
          ...(interrupted ? { interrupted } : {})
        });
      } else incidents.push(incident as StatusIncident);
    }
    const [coreRows] = await this.pool.query<DayRow[]>(
      "SELECT component,status_day,state,online_ms,observed_ms,total_ms FROM system_status_days WHERE component LIKE 'core:%' AND time_zone=? AND status_day BETWEEN ? AND ?",
      [this.timeZone, retainedStartDay(currentDay), currentDay]
    );
    const coreDays = coreRows.map((row) => ({
      key: row.component.slice(5) as CoreDay['key'],
      day: row.status_day,
      state: row.state,
      healthyMs: asNumber(row.online_ms),
      disabledMs: asNumber(row.total_ms),
      observedMs: asNumber(row.observed_ms)
    }));
    const enabledNodeIds = new Set(enabledNodes.map((node) => node.id));
    this.hosts.clear();
    this.presence.clear();
    this.persistedPresence.clear();
    for (const row of presenceRows) {
      const state: NodePresenceState = {
        id: row.node_id,
        enabled: Boolean(row.enabled),
        online: Boolean(row.online),
        changedAt: asNumber(row.changed_at),
        intervalAt: asNumber(row.observed_at),
        version: 0
      };
      this.persistedPresence.set(row.node_id, serializePresence(state));
      if (state.enabled && enabledNodeIds.has(row.node_id)) this.presence.set(row.node_id, state);
    }
    // The last successful checkpoint is the end of provable monitoring. Any
    // downtime after it is unknown; enabled nodes begin a new offline interval.
    for (const node of enabledNodes) {
      if (node.hosting_state === 'AVAILABLE' || node.hosting_state === 'UNAVAILABLE')
        this.hosts.set(node.id, 'pending');
      const existing = this.presence.get(node.id);
      if (existing && checkpoint !== null && checkpoint > existing.intervalAt)
        this.settle(existing, checkpoint);
      const state: NodePresenceState = {
        id: node.id,
        enabled: true,
        online: false,
        changedAt: now,
        intervalAt: now,
        version: 0
      };
      this.presence.set(node.id, state);
      this.dirtyPresence.add(node.id);
    }

    return {
      days: [...this.daySnapshots.values()],
      incidents,
      coreDays,
      coreEvents,
      checkpoint
    };
  }

  /** Input rows and incidents are detached by the snapshot owner before this write. */
  async flush(
    now: number,
    dayInput: SystemStatusDaySnapshot[],
    incidentInput: StatusIncident[],
    coreDays: CoreDay[] = [],
    coreEvents: AvailabilityEvent[] = []
  ): Promise<void> {
    this.currentTime = now;
    const today = dayOf(now);
    const previousDay = dayAtOffset(today, -1);
    const retainedStart = retainedStartDay(today);
    // Apply one write window to both service and node snapshots, including retries.
    const inWindow = (day: string) => day >= retainedStart && day <= today;
    for (const day of dayInput) {
      if (!inWindow(day.day)) continue;
      const id = statusDayId(day);
      this.daySnapshots.set(id, day);
    }
    const closesDay = this.lastPresenceDay !== null && today > this.lastPresenceDay;
    const nodeDaySnapshot = closesDay
      ? new Map([...this.nodeDays].map(([key, value]) => [key, { ...value }]))
      : new Map(
          [...this.dirtyNodeDays].flatMap((key) => {
            const day = this.nodeDays.get(key);
            return day ? [[key, { ...day }] as const] : [];
          })
        );
    const retainedFrom = dayStart(retainedStart);
    const midnight = dayStart(today);
    const presenceSnapshots = closesDay
      ? [...this.presence.values()].map((state) =>
          closeCompletedDays(state, retainedFrom, midnight, nodeDaySnapshot)
        )
      : [...this.dirtyPresence].flatMap((id) => {
          const state = this.presence.get(id);
          return state ? [{ ...state }] : [];
        });
    if (closesDay)
      for (const [key, day] of nodeDaySnapshot)
        if (
          this.nodeDays.get(key)?.onlineMs !== day.onlineMs ||
          this.nodeDays.get(key)?.observedMs !== day.observedMs ||
          this.nodeDays.get(key)?.disconnects !== day.disconnects ||
          this.nodeDays.get(key)?.gap !== day.gap
        )
          this.dirtyNodeDays.add(key);

    const dayWrites = [...this.daySnapshots.values()].filter(
      (day) => inWindow(day.day) && this.persistedDays.get(statusDayId(day)) !== serializeDay(day)
    );
    const nodeDayWrites = [...this.dirtyNodeDays].flatMap((key) => {
      const day = nodeDaySnapshot.get(key);
      return day && inWindow(day.day) && this.persistedNodeDays.get(key) !== JSON.stringify(day)
        ? [day]
        : [];
    });
    const allEvents: StoredIncident[] = [
      ...incidentInput,
      ...coreEvents.map((e) => ({ ...e, key: 'core:' + e.key, count: 1, reason: 'availability' }))
    ];
    // Keep ongoing faults even when other components fill the recent-event budget.
    const open = (e: StoredIncident) => Number(e.end === undefined && !e.interrupted);
    allEvents.sort((a, b) => open(b) - open(a) || b.start - a.start);
    const incidentMap = new Map(
      allEvents.slice(0, MAX_INCIDENTS).map((incident) => [incidentId(incident), incident])
    );
    const incidentsChanged =
      incidentMap.size !== this.persistedIncidents.size ||
      [...incidentMap].some(
        ([id, incident]) => this.persistedIncidents.get(id) !== serializeIncident(incident)
      );
    const presenceWrites = presenceSnapshots.filter(
      (state) => this.persistedPresence.get(state.id) !== serializePresence(state)
    );
    const presenceVersions = new Map(presenceSnapshots.map((state) => [state.id, state.version]));
    const deletions = [...this.deletedNodes];
    const presenceDeletions = [...new Set([...this.disabledNodes, ...this.deletedNodes])];

    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      for (const batch of batches(dayWrites)) {
        const values = batch.flatMap((day) => [
          day.key,
          GLOBAL_NODE_ID,
          this.timeZone,
          day.day,
          day.success,
          day.failure,
          day.skip,
          day.unknown,
          day.partial,
          day.timed,
          day.totalMs,
          day.maxMs,
          day.state,
          Number(day.gap),
          JSON.stringify(day.reasons),
          day.lastSuccess ?? null,
          day.lastFailure ?? null
        ]);
        const placeholders = batch.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',');
        await connection.execute(
          `INSERT INTO system_status_days
           (component,node_id,time_zone,status_day,success,failure,skip,unknown,partial,timed,total_ms,max_ms,state,gap,reasons,last_success,last_failure)
           VALUES ${placeholders}
           ON DUPLICATE KEY UPDATE success=VALUES(success),failure=VALUES(failure),skip=VALUES(skip),
           unknown=VALUES(unknown),partial=VALUES(partial),timed=VALUES(timed),total_ms=VALUES(total_ms),
           max_ms=VALUES(max_ms),state=VALUES(state),gap=VALUES(gap),reasons=VALUES(reasons),
           last_success=VALUES(last_success),last_failure=VALUES(last_failure)`,
          values
        );
      }
      for (const batch of batches(coreDays.filter((d) => inWindow(d.day)))) {
        const values = batch.flatMap((d) => [
          'core:' + d.key,
          this.timeZone,
          d.day,
          d.state,
          d.healthyMs,
          d.observedMs,
          d.disabledMs
        ]);
        await connection.execute(
          `INSERT INTO system_status_days(component,time_zone,status_day,state,online_ms,observed_ms,total_ms,reasons)
        VALUES ${batch.map(() => '(?,?,?,?,?,?,?,JSON_OBJECT())').join(',')}
        ON DUPLICATE KEY UPDATE state=VALUES(state),online_ms=VALUES(online_ms),observed_ms=VALUES(observed_ms),total_ms=VALUES(total_ms)`,
          values
        );
      }
      for (const batch of batches(nodeDayWrites)) {
        const values = batch.flatMap((day) => [
          day.nodeId,
          this.timeZone,
          day.day,
          Number(day.gap),
          JSON.stringify({}),
          day.onlineMs,
          day.observedMs,
          day.disconnects
        ]);
        const placeholders = batch.map(() => "('node',?,?,?,'unknown',?,?, ?,?,?)").join(',');
        await connection.execute(
          `INSERT INTO system_status_days
           (component,node_id,time_zone,status_day,state,gap,reasons,online_ms,observed_ms,disconnects)
           VALUES ${placeholders}
           ON DUPLICATE KEY UPDATE gap=VALUES(gap),online_ms=VALUES(online_ms),
           observed_ms=VALUES(observed_ms),disconnects=VALUES(disconnects)`,
          values
        );
      }

      // Incidents are a bounded absolute snapshot. Delete stale rows before
      // inserting changes so result-unknown retries remain idempotent.
      if (incidentsChanged) {
        const incidentIds = [...incidentMap.keys()];
        if (incidentIds.length) {
          const placeholders = incidentIds.map(() => '?').join(',');
          await connection.execute(
            `DELETE FROM system_status_incidents WHERE incident_id NOT IN (${placeholders})`,
            incidentIds
          );
        } else await connection.execute('DELETE FROM system_status_incidents');
        const changedIncidents = [...incidentMap].filter(
          ([id, incident]) => this.persistedIncidents.get(id) !== serializeIncident(incident)
        );
        for (const batch of batches(changedIncidents)) {
          const values = batch.flatMap(([id, incident]) => [
            id,
            incident.key,
            incident.reason,
            incident.start,
            incident.last,
            incident.peak,
            incident.count,
            incident.end ?? null,
            Number(incident.interrupted ?? false)
          ]);
          const placeholders = batch.map(() => '(?,?,?,?,?,?,?,?,?)').join(',');
          await connection.execute(
            `INSERT INTO system_status_incidents
             (incident_id,component,reason,started_at,last_seen_at,peak,occurrences,ended_at,interrupted)
             VALUES ${placeholders} ON DUPLICATE KEY UPDATE last_seen_at=VALUES(last_seen_at),
             peak=VALUES(peak),occurrences=VALUES(occurrences),ended_at=VALUES(ended_at),interrupted=VALUES(interrupted)`,
            values
          );
        }
      }
      for (const batch of batches(presenceWrites)) {
        const values = batch.flatMap((state) => [
          state.id,
          Number(state.enabled),
          Number(state.online),
          state.changedAt,
          state.intervalAt
        ]);
        const placeholders = batch.map(() => '(?,?,?,?,?)').join(',');
        await connection.execute(
          `INSERT INTO system_status_nodes (node_id,enabled,online,changed_at,observed_at)
           VALUES ${placeholders} ON DUPLICATE KEY UPDATE
           enabled=VALUES(enabled),online=VALUES(online),changed_at=VALUES(changed_at),observed_at=VALUES(observed_at)`,
          values
        );
      }
      for (const batch of batches(deletions)) {
        const placeholders = batch.map(() => '?').join(',');
        await connection.execute(
          `DELETE FROM system_status_days WHERE node_id IN (${placeholders})`,
          batch
        );
      }
      for (const batch of batches(presenceDeletions)) {
        const placeholders = batch.map(() => '?').join(',');
        await connection.execute(
          `DELETE FROM system_status_nodes WHERE node_id IN (${placeholders})`,
          batch
        );
      }
      await connection.execute(
        `INSERT INTO system_status_checkpoint (checkpoint_id,snapshot_at,time_zone) VALUES (1,?,?)
         ON DUPLICATE KEY UPDATE snapshot_at=VALUES(snapshot_at),time_zone=VALUES(time_zone)`,
        [now, this.timeZone]
      );
      await connection.execute(
        `DELETE FROM system_status_days WHERE status_day<? ORDER BY status_day LIMIT ${MAX_CLEANUP_ROWS}`,
        [retainedStart]
      );
      await connection.commit();

      for (const day of dayWrites) this.persistedDays.set(statusDayId(day), serializeDay(day));
      if (incidentsChanged) {
        this.persistedIncidents.clear();
        for (const [id, incident] of incidentMap)
          this.persistedIncidents.set(id, serializeIncident(incident));
      }
      for (const state of presenceWrites) {
        this.persistedPresence.set(state.id, serializePresence(state));
        const live = this.presence.get(state.id);
        if (live?.version === state.version) {
          live.intervalAt = state.intervalAt;
          this.dirtyPresence.delete(state.id);
        }
      }
      for (const day of nodeDayWrites) {
        const key = `${day.nodeId}\n${day.day}`;
        this.persistedNodeDays.set(key, JSON.stringify(day));
        if (this.presence.get(day.nodeId)?.version === presenceVersions.get(day.nodeId)) {
          this.nodeDays.set(key, day);
          this.dirtyNodeDays.delete(key);
        }
      }
      for (const id of deletions) {
        this.deletedNodes.delete(id);
        this.persistedPresence.delete(id);
        for (const key of this.nodeDays.keys())
          if (key.startsWith(`${id}\n`)) {
            this.nodeDays.delete(key);
            this.persistedNodeDays.delete(key);
            this.dirtyNodeDays.delete(key);
          }
      }
      for (const id of presenceDeletions) {
        this.disabledNodes.delete(id);
        if (!this.presence.has(id)) this.dirtyPresence.delete(id);
        this.persistedPresence.delete(id);
      }
      for (const [id, day] of this.daySnapshots)
        if (day.day < previousDay) {
          this.daySnapshots.delete(id);
          this.persistedDays.delete(id);
        }
      if (closesDay)
        for (const [key, day] of this.nodeDays)
          if (day.day < previousDay) {
            this.nodeDays.delete(key);
            this.persistedNodeDays.delete(key);
            this.dirtyNodeDays.delete(key);
          }
      this.lastPresenceDay = today;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async history(startDay: string, key?: StatusKey): Promise<SystemStatusDaySnapshot[]> {
    const minDay = this.currentTime === null ? startDay : retainedStartDay(dayOf(this.currentTime));
    const boundedStart = startDay < minDay ? minDay : startDay;
    const [rows] = await this.pool.query<DayRow[]>(
      `SELECT * FROM system_status_days WHERE node_id='' AND component NOT LIKE 'core:%' AND time_zone=? AND status_day>=?${key === undefined ? '' : ' AND component=?'} ORDER BY status_day,component LIMIT ?`,
      key === undefined
        ? [this.timeZone, boundedStart, 32 * RETENTION_DAYS]
        : [this.timeZone, boundedStart, key, RETENTION_DAYS]
    );
    return rows.map(decodeDay);
  }

  private settle(state: NodePresenceState, until: number, disconnected = false) {
    for (const key of settlePresenceInterval(state.id, state, until, this.nodeDays, disconnected))
      this.dirtyNodeDays.add(key);
  }

  /** Leave the unobserved range empty without inventing a disconnect or reconnect. */
  interrupt(lastObserved: number, resumedAt: number): void {
    this.currentTime = resumedAt;
    for (const state of this.presence.values()) {
      this.settle(state, lastObserved);
      state.intervalAt = resumedAt;
      state.version++;
      this.dirtyPresence.add(state.id);
    }
  }

  transition(nodeId: string, online: boolean, atMs: number): void {
    this.currentTime = atMs;
    if (this.hosts.has(nodeId)) this.hosts.set(nodeId, 'pending');
    const existing = this.presence.get(nodeId);
    if (!existing && !online) return;
    const state = existing ?? {
      id: nodeId,
      enabled: true,
      online: false,
      changedAt: atMs,
      intervalAt: atMs,
      version: 0
    };
    if (state.online === online && state.enabled) return;
    const transitionAt = Math.max(state.intervalAt, atMs);
    this.settle(state, transitionAt, state.online && !online);
    state.intervalAt = transitionAt;
    state.changedAt = transitionAt;
    state.enabled = true;
    state.online = online;
    state.version++;
    this.presence.set(nodeId, state);
    this.dirtyPresence.add(nodeId);
    this.disabledNodes.delete(nodeId);
    this.deletedNodes.delete(nodeId);
  }

  async page(days: number, page: number, now: number): Promise<NodeStatusPage> {
    this.currentTime = now;
    const count = Math.min(RETENTION_DAYS, Math.max(1, Math.trunc(days)));
    const pageNumber = Math.max(1, Math.trunc(page));
    const startDay = dayAtOffset(dayOf(now), -(count - 1));
    const states = [...this.presence.values()]
      .filter((state) => state.enabled)
      .sort((left, right) => left.id.localeCompare(right.id));
    const offset = (pageNumber - 1) * 20;
    // Freeze only this page before I/O: a transition mutates both state and settled totals.
    const selected = states.slice(offset, offset + 20).map((state) => ({ ...state }));
    // The captured live interval owns its start day and all later days. A
    // concurrent flush may publish that same interval before the SELECT returns.
    const liveFrom = new Map(selected.map((state) => [state.id, dayOf(state.intervalAt)]));
    const ids = [...liveFrom.keys()];
    const savedDays = new Map<string, NodePresenceTotals>();
    for (const [key, row] of this.nodeDays)
      if (liveFrom.has(row.nodeId) && row.day >= startDay) savedDays.set(key, { ...row });
    if (ids.length && count > 1) {
      const [rows] = await this.pool.query<DayRow[]>(
        `SELECT * FROM system_status_days WHERE time_zone=? AND component='node' AND node_id IN (${ids.map(() => '?').join(',')}) AND status_day BETWEEN ? AND ? ORDER BY node_id,status_day`,
        [this.timeZone, ...ids, startDay, dayAtOffset(dayOf(now), -1)]
      );
      for (const row of rows)
        if (
          row.status_day < liveFrom.get(row.node_id)! &&
          !savedDays.has(`${row.node_id}\n${row.status_day}`)
        )
          savedDays.set(`${row.node_id}\n${row.status_day}`, {
            nodeId: row.node_id,
            day: row.status_day,
            onlineMs: asNumber(row.online_ms),
            observedMs: asNumber(row.observed_ms),
            disconnects: asNumber(row.disconnects),
            gap: Boolean(row.gap)
          });
    }
    // Registration owns display names. Resolve only this page, never cache names on reads.
    const [nodes] = ids.length
      ? await this.pool.query<NodeRow[]>(
          `SELECT id,display_name FROM nodes WHERE id IN (${ids.map(() => '?').join(',')})`,
          ids
        )
      : [[]];
    const names = new Map(nodes.map((node) => [node.id, node.display_name]));
    const items = selected.map((state) => {
      const history: NodeStatusDay[] = [];
      for (let index = 0; index < count; index++) {
        const day = dayAtOffset(startDay, index);
        const key = `${state.id}\n${day}`;
        const saved = savedDays.get(key);
        const row = materializePresenceDay(state.id, day, state, saved, now);
        history.push({
          day,
          onlineMs: row.onlineMs,
          observedMs: row.observedMs,
          disconnects: row.disconnects,
          gap: row.gap
        });
      }
      return {
        id: state.id,
        name: names.get(state.id) ?? state.id,
        online: state.online,
        changedAt: state.changedAt,
        days: history
      };
    });
    return { asOf: now, page: pageNumber, total: states.length, items };
  }

  counts(): { online: number; nodes: number } {
    let online = 0;
    let nodes = 0;
    for (const state of this.presence.values()) {
      if (!state.enabled) continue;
      nodes++;
      if (state.online) online++;
    }
    return { online, nodes };
  }

  hosting(nodeId: string, capability: Parameters<SystemStatusNodeSink['hosting']>[1]) {
    if (!this.presence.get(nodeId)?.online) return;
    if (!capability) {
      if (this.hosts.has(nodeId)) this.hosts.set(nodeId, 'pending');
      return;
    }
    if (capability.state === 'DISABLED') this.hosts.delete(nodeId);
    else
      this.hosts.set(
        nodeId,
        capability.state === 'UNAVAILABLE'
          ? 'unavailable'
          : capability.acceptsNewConversations
            ? 'ready'
            : 'existing'
      );
  }
  conversationHealth() {
    let online = 0,
      available = 0,
      accepting = 0,
      pending = 0;
    for (const [id, mode] of this.hosts) {
      if (!this.presence.get(id)?.online) continue;
      online++;
      if (mode === 'pending') pending++;
      if (mode === 'ready' || mode === 'existing') available++;
      if (mode === 'ready') accepting++;
    }
    const total = this.hosts.size;
    const state: Health = !total
      ? 'disabled'
      : accepting
        ? 'normal'
        : available
          ? 'partial'
          : pending
            ? 'unknown'
            : 'failed';
    return { state, counts: { total, online, available, accepting } };
  }
  remove(nodeId: string): void {
    this.hosts.delete(nodeId);
    this.presence.delete(nodeId);
    this.dirtyPresence.delete(nodeId);
    this.disabledNodes.delete(nodeId);
    this.deletedNodes.add(nodeId);
  }

  setEnabled(nodeId: string, enabled: boolean, atMs: number): void {
    this.currentTime = atMs;
    const state = this.presence.get(nodeId);
    if (!state && !enabled) return;
    const current = state ?? {
      id: nodeId,
      enabled: false,
      online: false,
      changedAt: atMs,
      intervalAt: atMs,
      version: 0
    };
    if (current.enabled === enabled) return;
    const transitionAt = Math.max(current.intervalAt, atMs);
    this.settle(current, transitionAt, current.online && !enabled);
    current.intervalAt = transitionAt;
    current.changedAt = transitionAt;
    current.enabled = enabled;
    current.online = false;
    current.version++;
    if (enabled) {
      this.presence.set(nodeId, current);
      this.dirtyPresence.add(nodeId);
      this.disabledNodes.delete(nodeId);
    } else {
      this.presence.delete(nodeId);
      this.dirtyPresence.delete(nodeId);
      this.hosts.delete(nodeId);
      this.disabledNodes.add(nodeId);
    }
  }
}

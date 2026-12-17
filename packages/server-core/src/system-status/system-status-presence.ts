import { dayOf, dayStart } from './system-status-calendar.js';
import type { NodeStatusDay } from '@myagentroam/protocol';

export interface NodePresenceState {
  readonly id: string;
  name: string | null;
  enabled: boolean;
  online: boolean;
  changedAt: number;
  intervalAt: number;
  version: number;
}

export interface NodePresenceTotals extends NodeStatusDay {
  readonly nodeId: string;
}

/**
 * Split one enabled observation interval at Server midnight. Disabled periods are
 * intentionally omitted from the denominator; all ranges are half-open.
 */
export function settlePresenceInterval(
  nodeId: string,
  state: NodePresenceState,
  until: number,
  totals: Map<string, NodePresenceTotals>,
  disconnect = false
): string[] {
  if (!state.enabled || until < state.intervalAt) return [];
  const touched: string[] = [];
  let cursor = state.intervalAt;
  while (cursor < until) {
    const day = dayOf(cursor);
    const endOfDay = dayStart(day, 1);
    const segmentEnd = Math.min(until, endOfDay);
    const key = `${nodeId}\n${day}`;
    const row = totals.get(key) ?? {
      nodeId,
      day,
      onlineMs: 0,
      observedMs: 0,
      disconnects: 0,
      gap: false
    };
    row.observedMs += segmentEnd - cursor;
    if (state.online) row.onlineMs += segmentEnd - cursor;
    if (segmentEnd === endOfDay) row.gap = row.observedMs < endOfDay - dayStart(day);
    totals.set(key, row);
    touched.push(key);
    cursor = segmentEnd;
  }
  if (disconnect) {
    const day = dayOf(until);
    const key = `${nodeId}\n${day}`;
    const row = totals.get(key) ?? {
      nodeId,
      day,
      onlineMs: 0,
      observedMs: 0,
      disconnects: 0,
      gap: false
    };
    row.disconnects++;
    totals.set(key, row);
    touched.push(key);
  }
  return touched;
}

export function materializePresenceDay(
  nodeId: string,
  day: string,
  state: NodePresenceState,
  saved: NodePresenceTotals | undefined,
  asOf: number
): NodePresenceTotals {
  const result: NodePresenceTotals = saved
    ? { ...saved }
    : { nodeId, day, onlineMs: 0, observedMs: 0, disconnects: 0, gap: false };
  const expectedStart = dayStart(day);
  const expectedEnd = Math.min(asOf, dayStart(day, 1));
  if (state.enabled && asOf > state.intervalAt) {
    const start = Math.max(state.intervalAt, expectedStart);
    const end = expectedEnd;
    if (end > start) {
      result.observedMs += end - start;
      if (state.online) result.onlineMs += end - start;
    }
  }
  result.gap =
    result.gap || (expectedEnd > expectedStart && result.observedMs < expectedEnd - expectedStart);
  return result;
}

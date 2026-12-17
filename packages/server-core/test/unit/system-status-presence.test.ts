import { describe, expect, it, vi } from 'vitest';
import {
  materializePresenceDay,
  settlePresenceInterval,
  type NodePresenceState,
  type NodePresenceTotals
} from '../../src/system-status/system-status-presence.js';

describe('system status node presence intervals', () => {
  it('splits known intervals at server midnight and counts a disconnect once', () => {
    const state: NodePresenceState = {
      id: 'node-1',
      name: 'Node 1',
      enabled: true,
      online: true,
      changedAt: Date.parse('2026-12-17T23:55:00.000'),
      intervalAt: Date.parse('2026-12-17T23:55:00.000'),
      version: 0
    };
    const totals = new Map<string, NodePresenceTotals>();

    settlePresenceInterval('node-1', state, Date.parse('2026-12-18T00:05:00.000'), totals, true);

    expect(totals.get('node-1\n2026-12-17')).toMatchObject({
      onlineMs: 5 * 60_000,
      observedMs: 5 * 60_000,
      disconnects: 0,
      gap: true
    });
    expect(totals.get('node-1\n2026-12-18')).toMatchObject({
      onlineMs: 5 * 60_000,
      observedMs: 5 * 60_000,
      disconnects: 1,
      gap: false
    });
  });

  it('clears a closed-day gap when the observed-time denominator is complete', () => {
    const state: NodePresenceState = {
      id: 'node-1',
      name: 'Node 1',
      enabled: true,
      online: true,
      changedAt: Date.parse('2026-12-17T00:00:00.000'),
      intervalAt: Date.parse('2026-12-17T00:00:00.000'),
      version: 0
    };
    const totals = new Map<string, NodePresenceTotals>();

    settlePresenceInterval('node-1', state, Date.parse('2026-12-18T00:00:00.000'), totals, true);

    expect(totals.get('node-1\n2026-12-17')).toMatchObject({
      onlineMs: 86_400_000,
      observedMs: 86_400_000,
      disconnects: 0,
      gap: false
    });
    expect(totals.get('node-1\n2026-12-18')?.disconnects).toBe(1);
  });

  it('marks time before monitoring began as a gap, not offline observation', () => {
    const state: NodePresenceState = {
      id: 'node-1',
      name: null,
      enabled: true,
      online: false,
      changedAt: Date.parse('2026-12-17T12:00:00.000'),
      intervalAt: Date.parse('2026-12-17T12:00:00.000'),
      version: 0
    };

    const day = materializePresenceDay(
      'node-1',
      '2026-12-17',
      state,
      undefined,
      Date.parse('2026-12-17T12:05:00.000')
    );

    expect(day).toMatchObject({ observedMs: 5 * 60_000, onlineMs: 0, gap: true });
  });

  it('marks an unobserved portion even when the active interval starts after the query time', () => {
    const start = Date.parse('2026-12-17T13:00:00.000');
    const day = materializePresenceDay(
      'node-1',
      '2026-12-17',
      {
        id: 'node-1',
        name: null,
        enabled: true,
        online: false,
        changedAt: start,
        intervalAt: start,
        version: 0
      },
      undefined,
      Date.parse('2026-12-17T12:05:00.000')
    );

    expect(day).toMatchObject({ observedMs: 0, onlineMs: 0, gap: true });
  });
});

it.each([
  ['2026-03-08', 23],
  ['2026-11-01', 25]
] as const)('measures the full New York day on %s without assuming 24 hours', (day, hours) => {
  vi.stubEnv('TZ', 'America/New_York');
  try {
    const start = Date.parse(day + 'T00:00:00');
    const end = start + hours * 3600000;
    const state = {
      id: 'n',
      name: null,
      enabled: true,
      online: true,
      changedAt: start,
      intervalAt: start,
      version: 0
    };
    const totals = new Map<string, NodePresenceTotals>();
    settlePresenceInterval('n', state, end, totals);
    expect(totals.size).toBe(1);
    for (const row of [
      totals.values().next().value,
      materializePresenceDay('n', day, state, undefined, end)
    ])
      expect(row).toMatchObject({
        day,
        observedMs: hours * 3600000,
        onlineMs: hours * 3600000,
        gap: false
      });
  } finally {
    vi.unstubAllEnvs();
  }
});

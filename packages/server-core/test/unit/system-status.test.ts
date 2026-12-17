import { describe, it, expect } from 'vitest';
import { SystemStatusMetrics } from '../../src/system-status/system-status-metrics.js';
const minute = 60_000;
const start = new Date(2026, 11, 16, 23, 59).getTime();
describe('completed minute status windows', () => {
  it('keeps a failure streak across days and requires new evidence for recovery', () => {
    const m = new SystemStatusMetrics(start);
    for (let i = 0; i < 4; i++) m.record('api', 'failure', 'http5xx', 5);
    m.advance(start + minute);
    m.record('api', 'failure');
    m.advance(start + 2 * minute);
    expect(m.current('api').state).toBe('failed');
    expect(m.days().map((d) => d.failure)).toEqual([4, 1]);
    m.advance(start + 18 * minute);
    expect(m.current('api').state).toBe('unknown');
    expect(m.incidents[0]).toMatchObject({ interrupted: true });
  });
  it('counts volume rather than averaging intervals and does not repeat old incidents', () => {
    const m = new SystemStatusMetrics(start);
    for (let i = 0; i < 5; i++) m.record('login', 'failure');
    m.advance(start + minute);
    for (let i = 0; i < 100; i++) m.record('login', 'success');
    m.advance(start + 3 * minute);
    expect(m.current('login').state).toBe('normal');
    expect(m.incidents).toHaveLength(1);
    expect(m.incidents[0]?.end).toBe(start + minute);
  });
  it('does not infer a stalled scan while a healthy inference is in flight', () => {
    const m = new SystemStatusMetrics(start);
    m.gauge('memory', { enabled: 1, tickAt: start, stageAt: start, inferring: 1 });
    m.advance(start + minute);
    expect(m.current('memory').issue).toBeUndefined();
    m.advance(start + 2 * minute);
    expect(m.current('memory').issue).toBe('stalled');
    m.gauge('memory', { enabled: 0 });
    m.advance(start + 3 * minute);
    expect(m.current('memory').state).toBe('disabled');
  });
});

describe('status evidence boundaries', () => {
  it('does not join sparse failures beyond the rolling window', () => {
    const m = new SystemStatusMetrics(start);
    for (let i = 0; i < 5; i++) {
      m.advance(start + i * 4 * minute);
      m.record('api', 'failure');
    }
    m.advance(start + 17 * minute);
    expect(m.current('api').state).toBe('limited');
    expect(m.incidents).toHaveLength(0);
  });
  it('separates unordered Node counts, skipped calls and current delivery faults', () => {
    const m = new SystemStatusMetrics(start);
    const empty = { success: 0, failure: 0, skip: 0 };
    m.delta({
      sequence: 1,
      gap: true,
      metrics: {
        title: { ...empty, failure: 5, reasons: { generation: 5 } },
        compact: { ...empty, skip: 50 }
      }
    });
    m.advance(start + minute);
    expect(m.current('title').state).toBe('limited');
    expect(m.current('compact').state).toBe('unknown');
    m.delta({
      sequence: 2,
      gap: false,
      metrics: { title: { ...empty, failure: 15 }, compact: empty }
    });
    m.advance(start + 2 * minute);
    expect(m.current('title').state).toBe('failed');
    expect(m.days().find((x) => x.key === 'title')).toMatchObject({
      gap: true,
      reasons: { generation: 5 }
    });
  });
  it('reports prolonged queue age only after independent scans, and clears on a healthy scan', () => {
    const m = new SystemStatusMetrics(start);
    m.gauge('memory', { enabled: 1 });
    for (const n of [0, 1, 2]) {
      const t = start + n * minute;
      m.gauge('memory', { scanAt: t, tickAt: t, oldestMs: n === 2 ? 0 : 16 * minute });
      m.advance(t + minute);
      expect(m.current('memory').issue).toBe(n === 1 ? 'backlog' : undefined);
    }
    expect(m.incidents[0]?.end).toBe(start + 3 * minute);
  });
  it('marks full automation lanes separately from an overdue timer', () => {
    const m = new SystemStatusMetrics(start);
    m.gauge('automation', { fullSince: start });
    m.advance(start + 2 * minute);
    expect(m.current('automation').issue).toBe('saturated');
    m.gauge('automation', { fullSince: 0, wakeAt: start });
    m.advance(start + 3 * minute);
    expect(m.current('automation').issue).toBe('delayed');
  });
  it('keeps writes that race the checkpoint and retries with absolute snapshots', () => {
    const m = new SystemStatusMetrics(start);
    m.record('api', 'success');
    const snapshot = m.takeDirty();
    m.record('api', 'failure', 'http5xx');
    m.retry(snapshot);
    expect(snapshot[0]).toMatchObject({ success: 1, failure: 0, reasons: {} });
    expect(m.takeDirty()[0]).toMatchObject({ success: 1, failure: 1, reasons: { http5xx: 1 } });
  });
});

it('does not reopen a completed server day or double-count on clock rollback', () => {
  const m = new SystemStatusMetrics(start);
  m.record('api', 'success');
  m.advance(start + minute);
  m.record('api', 'success');
  m.advance(start - 1);
  m.record('api', 'success');
  m.advance(start + minute);
  expect(m.days().map((d) => [d.day, d.success])).toEqual([
    ['2026-12-16', 1],
    ['2026-12-17', 2]
  ]);
});

it('retains the last observed error time at midnight without painting an idle day from yesterday', () => {
  const m = new SystemStatusMetrics(start);
  for (let i = 0; i < 5; i++) m.record('api', 'failure');
  m.advance(start + 2 * minute);
  expect(m.current('api').state).toBe('failed');
  expect(m.incidents[0]).toMatchObject({ start, last: start });
  expect(m.days().filter((r) => r.key === 'api')).toHaveLength(1);
});

it('does not paint skipped activity as healthy using a previous day window', () => {
  const m = new SystemStatusMetrics(start);
  for (let i = 0; i < 20; i++) m.record('mail', 'success');
  m.advance(start + minute);
  m.record('mail', 'skip');
  m.advance(start + 2 * minute);
  expect(m.current('mail').state).toBe('normal');
  expect(m.days().at(-1)).toMatchObject({ skip: 1, state: 'unknown' });
});

it('marks both sides of a monitoring interruption across local midnight', () => {
  const before = new Date(2026, 11, 16, 23, 50).getTime();
  const m = new SystemStatusMetrics(before, [], [], before);
  m.record('api', 'success');
  m.takeDirty();
  m.advance(before + 20 * minute);
  m.record('api', 'success');
  expect(m.takeDirty().map((row) => [row.day, row.gap, row.success])).toEqual([
    ['2026-12-16', true, 1],
    ['2026-12-17', true, 1]
  ]);
});

it('preserves the unobserved tail through a multi-day pause and a failed checkpoint', () => {
  const m = new SystemStatusMetrics(start, [], [], start);
  m.record('api', 'success');
  m.takeDirty();
  m.advance(new Date(2026, 11, 18, 1).getTime());
  const pending = m.takeDirty();
  expect(pending).toMatchObject([{ day: '2026-12-16', success: 1, gap: true }]);
  m.retry(pending);
  m.advance(new Date(2026, 11, 19, 1).getTime());
  expect(m.takeDirty()).toEqual(pending);
  m.retry(pending);
  m.advance(new Date(2027, 2, 16).getTime());
  expect(m.takeDirty()).toEqual([]);
  expect(m.days()).toEqual([]);
});

it('requires three successes after the completed minute that first signals degradation', () => {
  const m = new SystemStatusMetrics(start);
  m.record('api', 'failure');
  m.advance(start + minute);
  for (let i = 0; i < 19; i++) m.record('api', 'success');
  m.advance(start + 2 * minute);
  expect(m.current('api').state).toBe('degraded');
  for (let i = 1; i <= 3; i++) {
    m.record('api', 'success');
    m.advance(start + (2 + i) * minute);
    expect(m.current('api').state).toBe(i < 3 ? 'degraded' : 'normal');
    expect(m.incidents[0]?.end).toBe(i < 3 ? undefined : start + 4 * minute);
  }
});

it('keeps trailing failures from the opening minute when a degradation escalates', () => {
  const m = new SystemStatusMetrics(start);
  for (let i = 0; i < 19; i++) m.record('api', 'success');
  m.record('api', 'failure');
  m.advance(start + minute);
  expect(m.current('api').state).toBe('degraded');
  for (let i = 0; i < 4; i++) m.record('api', 'failure');
  m.advance(start + 2 * minute);
  expect(m.current('api').state).toBe('failed');
  expect(m.incidents).toMatchObject([{ peak: 'failed', start }]);
});

it('links a midnight settlement to the actual pre-midnight request evidence', () => {
  const m = new SystemStatusMetrics(start);
  const sample = start + minute - 250;
  m.advance(sample);
  for (let i = 0; i < 5; i++) m.record('api', 'failure');
  m.advance(start + minute);
  expect(m.days()).toMatchObject([{ day: '2026-12-16', failure: 5, state: 'failed' }]);
  expect(m.incidents).toMatchObject([{ start: sample, last: sample }]);
});

it('attributes a progress threshold reached at midnight to the same day as its incident', () => {
  const m = new SystemStatusMetrics(start);
  m.gauge('automation', { fullSince: start - minute });
  m.advance(start + minute);
  expect(m.incidents).toMatchObject([{ start: start + minute, reason: 'saturated' }]);
  expect(m.days()).toMatchObject([{ day: '2026-12-17', state: 'degraded', gap: false }]);
});

it('timestamps live configuration changes at observation rather than the minute floor', () => {
  const m = new SystemStatusMetrics(start);
  m.advance(start + 23000);
  m.gauge('memory', { enabled: 1, configured: 0 });
  expect(m.incidents).toMatchObject([{ start: start + 23000, last: start + 23000 }]);
  m.advance(start + 41000);
  m.gauge('memory', { enabled: 1, configured: 1, tickAt: start + 41000 });
  expect(m.incidents[0]?.end).toBe(start + 41000);
});

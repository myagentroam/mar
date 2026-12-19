import { expect, it } from 'vitest';
import { CoreAvailability } from '../../src/system-status/core-availability.js';
import { dayOf } from '../../src/system-status/system-status-calendar.js';
const ready = {
  server: 'normal',
  storage: 'normal',
  hosting: 'normal',
  memory: 'disabled',
  automation: 'normal'
} as const;
const t = new Date(2026, 11, 19).getTime();
it('times the union of overlapping failures without traffic and restarts each healthy streak independently', () => {
  const c = new CoreAvailability();
  c.sample(t, ready);
  c.sample(t + 10000, { ...ready, hosting: 'failed' });
  c.sample(t + 20000, { ...ready, hosting: 'failed', storage: 'failed' });
  c.sample(t + 30000, { ...ready, storage: 'failed' });
  c.sample(t + 40000, ready);
  c.sample(t + 50000, ready);
  const h = c.report([dayOf(t)]);
  expect(h.overall).toMatchObject({ healthyMs: 20000, observedMs: 50000, healthySince: t + 40000 });
  expect(h.hosting.healthySince).toBe(t + 30000);
  expect(h.server.healthySince).toBe(t);
  expect(h.memory.observedMs).toBe(0);
  expect(c.events).toContainEqual(
    expect.objectContaining({ key: 'hosting', start: t + 10000, end: t + 30000 })
  );
});
it('splits at local midnight and excludes pauses, disabled and unknown time', () => {
  const c = new CoreAvailability();
  c.sample(t - 30000, ready);
  c.sample(t + 30000, ready);
  c.sample(t + 230000, ready);
  c.sample(t + 240000, { ...ready, hosting: 'unknown' });
  c.sample(t + 250000, ready);
  const h = c.report([dayOf(t - 1), dayOf(t)]);
  expect(h.overall.days.map((d) => d.observedMs)).toEqual([30000, 40000]);
  expect(h.overall.days.every((d) => d.gap)).toBe(true);
  expect(h.overall.healthySince).toBe(t + 250000);
  expect(h.server.healthySince).toBe(t + 230000);
});
it('recovers absolute totals but not live streaks or unobserved recoveries', () => {
  const c = new CoreAvailability();
  c.sample(t, ready);
  c.sample(t + 10000, { ...ready, hosting: 'failed' });
  c.sample(t + 20000, { ...ready, hosting: 'failed' });
  const rows = c.takeDirty();
  c.retry(rows);
  const next = new CoreAvailability(c.takeDirty(), c.events);
  next.sample(t + 30000, ready);
  next.sample(t + 40000, ready);
  expect(next.events[0]?.interrupted).toBe(true);
  expect(next.report([dayOf(t)]).overall).toMatchObject({
    healthyMs: 20000,
    observedMs: 30000,
    healthySince: t + 30000
  });
});

it('shows a current failure immediately without inventing elapsed time', () => {
  const c = new CoreAvailability();
  c.sample(t, ready);
  c.sample(t + 10000, { ...ready, storage: 'failed' });
  const h = c.report([dayOf(t)]);
  expect(h.overall.days[0]).toMatchObject({ state: 'failed', observedMs: 10000, healthyMs: 10000 });
  expect(h.storage.healthySince).toBeUndefined();
});

it('keeps an observed failure across a sampling gap without adding unobserved time', () => {
  const c = new CoreAvailability();
  c.sample(t, ready);
  c.sample(t + 10000, { ...ready, automation: 'failed' });
  c.sample(t + 200000, ready);
  expect(c.report([dayOf(t)]).automation.days[0]).toMatchObject({
    state: 'failed',
    observedMs: 10000,
    healthyMs: 10000,
    gap: true
  });
  expect(c.takeDirty().find((d) => d.key === 'overall')?.state).toBe('failed');
});
it('keeps ongoing incidents visible even after more than twenty recent recoveries', () => {
  const c = new CoreAvailability();
  const failed = { ...ready, hosting: 'failed' } as const;
  for (let i = 0; i < 50; i++)
    c.sample(t + i * 1000, { ...failed, automation: i % 2 ? 'normal' : 'failed' });
  const result = c.snapshot([dayOf(t)], failed)(true);
  expect(result.coreEvents.length).toBeLessThanOrEqual(20);
  expect(result.coreEvents.some((e) => e.key === 'hosting')).toBe(true);
});

it('keeps the latest incident for a repeated service transition at the same timestamp', () => {
  const c = new CoreAvailability();
  c.sample(t, { ...ready, hosting: 'failed' });
  c.sample(t, { ...ready, hosting: 'unknown' });
  c.sample(t, { ...ready, hosting: 'partial' });
  c.sample(t + 1000, { ...ready, hosting: 'partial' });
  expect(c.events).toEqual([{ key: 'hosting', start: t, last: t + 1000, peak: 'failed' }]);
});

it('distinguishes a disabled service across midnight from a day without observations', () => {
  const c = new CoreAvailability();
  const tomorrow = new Date(2026, 11, 20).getTime();
  for (let at = t; at <= tomorrow + 60000; at += 60000) c.sample(at, ready);
  const dates = [dayOf(t - 1), dayOf(t), dayOf(tomorrow)];
  const report = c.report(dates);
  expect(report.memory.days).toMatchObject([
    { state: 'unknown', gap: true },
    { state: 'disabled', gap: false, observedMs: 0, healthyMs: 0 },
    { state: 'disabled', gap: false, observedMs: 0, healthyMs: 0 }
  ]);
  expect(report.overall).toMatchObject({
    healthyMs: tomorrow + 60000 - t,
    observedMs: tomorrow + 60000 - t
  });
  expect(c.events).toEqual([]);
  const restored = new CoreAvailability(c.takeDirty());
  restored.sample(tomorrow + 90000, ready);
  expect(restored.report(dates).memory.days.slice(1)).toMatchObject([
    { state: 'disabled', gap: false },
    { state: 'disabled', gap: true }
  ]);
});

it('counts disabled intervals as coverage only and preserves unknown time and real faults', () => {
  const c = new CoreAvailability();
  c.sample(t, ready);
  c.sample(t + 10000, { ...ready, memory: 'normal' });
  c.sample(t + 20000, { ...ready, memory: 'failed' });
  c.sample(t + 25000, ready);
  c.sample(t + 30000, { ...ready, memory: 'unknown' });
  const day = () => c.report([dayOf(t)]).memory.days[0];
  expect(day()).toEqual({ state: 'failed', gap: false, healthyMs: 10000, observedMs: 15000 });
  c.sample(t + 35000, ready);
  expect(day()).toEqual({ state: 'failed', gap: true, healthyMs: 10000, observedMs: 15000 });
});

it('retains a single disabled observation before a missed midnight without filling the gap', () => {
  const c = new CoreAvailability();
  c.sample(t - 60000, ready);
  c.sample(t + 120000, ready);
  expect(c.report([dayOf(t - 1)]).memory.days[0]).toEqual({
    state: 'disabled',
    observedMs: 0,
    healthyMs: 0,
    gap: true
  });
});

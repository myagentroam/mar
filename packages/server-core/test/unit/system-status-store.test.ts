import { SystemStatus } from '../../src/system-status/system-status.js';
import { SystemStatusMetrics } from '../../src/system-status/system-status-metrics.js';
import type { Pool } from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import { SystemStatusStore } from '../../src/system-status/system-status-store.js';

function fixture() {
  const writes: { sql: string; values?: readonly unknown[] }[] = [];
  const query = vi.fn(async (sql: string): Promise<[object[], unknown[]]> => {
    if (sql.includes('FROM nodes')) return [[{ id: 'node-1', display_name: 'Builder' }], []];
    return [[], []];
  });
  const execute = vi.fn(async (sql: string, values?: readonly unknown[]) => {
    writes.push({ sql, ...(values === undefined ? {} : { values }) });
    return [{ affectedRows: 1 }, []];
  });
  const connection = {
    query,
    execute,
    beginTransaction: vi.fn(async () => undefined),
    commit: vi.fn(async () => undefined),
    rollback: vi.fn(async () => undefined),
    release: vi.fn()
  };
  const pool = {
    query,
    getConnection: vi.fn(async () => connection)
  } as unknown as Pool;
  return { pool, writes, connection, query };
}

describe('SystemStatusStore', () => {
  it('recovers enabled nodes offline and persists interval snapshots with a checkpoint', async () => {
    const { pool, writes, connection } = fixture();
    const store = new SystemStatusStore(pool);
    const now = Date.parse('2026-12-17T23:55:00.000');

    const recovered = await store.recover(now);
    expect(recovered.checkpoint).toBeNull();
    expect(store.counts()).toEqual({ online: 0, nodes: 1 });

    store.transition('node-1', true, now + 60_000);
    expect(store.counts()).toEqual({ online: 1, nodes: 1 });
    await store.flush(now + 5 * 60_000, [], []);

    expect(connection.beginTransaction).toHaveBeenCalledOnce();
    expect(connection.commit).toHaveBeenCalledOnce();
    expect(
      writes.some(
        ({ sql, values }) =>
          sql.includes('INSERT INTO system_status_days') && values?.includes('2026-12-17')
      )
    ).toBe(true);
    expect(
      writes.some(
        ({ sql, values }) =>
          sql.includes('system_status_checkpoint') && values?.includes(now + 5 * 60_000)
      )
    ).toBe(true);

    const page = await store.page(2, 1, now + 5 * 60_000);
    expect(page.items[0]).toMatchObject({ id: 'node-1', online: true, name: 'Builder' });
    expect(page.items[0]?.days[0]).toMatchObject({
      onlineMs: 4 * 60_000,
      observedMs: 5 * 60_000,
      gap: true
    });
  });

  it('releases the transaction connection and rolls back failed snapshot writes', async () => {
    const { pool, connection } = fixture();
    vi.mocked(connection.execute).mockRejectedValueOnce(new Error('write failed'));
    const store = new SystemStatusStore(pool);
    await store.recover(Date.parse('2026-12-17T00:00:00.000'));

    await expect(store.flush(Date.parse('2026-12-17T00:05:00.000'), [], [])).rejects.toThrow(
      'write failed'
    );

    expect(connection.rollback).toHaveBeenCalledOnce();
    expect(connection.release).toHaveBeenCalledOnce();
  });

  it('does not re-enable a node when its disabled connection later disconnects', async () => {
    const { pool } = fixture();
    const store = new SystemStatusStore(pool);
    const now = Date.parse('2026-12-17T12:00:00.000');
    await store.recover(now);

    store.transition('node-1', true, now + 1_000);
    store.setEnabled('node-1', false, now + 2_000);
    store.transition('node-1', false, now + 3_000);

    expect(store.counts()).toEqual({ online: 0, nodes: 0 });
  });
});

it('isolates a broken observer without throwing or committing a partial checkpoint', async () => {
  const { pool, connection } = fixture();
  const status = new SystemStatus(pool);
  await status.start();
  const observer = vi.spyOn(SystemStatusMetrics.prototype, 'record').mockImplementationOnce(() => {
    throw new Error('observer failure');
  });
  try {
    expect(() => status.record('api', 'success')).not.toThrow();
    expect(status.enabled).toBe(false);
    status.record('api', 'failure');
    expect(observer).toHaveBeenCalledOnce();
  } finally {
    observer.mockRestore();
    await status.close();
  }
  expect(connection.commit).not.toHaveBeenCalled();
});

it('does not wait indefinitely for a blocked diagnostic checkpoint on shutdown', async () => {
  vi.useFakeTimers();
  try {
    const { pool, connection } = fixture();
    const status = new SystemStatus(pool);
    await status.start();
    const blocked = Promise.withResolvers<undefined>();
    connection.commit.mockReturnValueOnce(blocked.promise);
    await vi.advanceTimersByTimeAsync(300000);
    expect(connection.commit).toHaveBeenCalledOnce();
    const closing = status.close();
    await vi.advanceTimersByTimeAsync(2000);
    await closing;
    blocked.resolve(undefined);
    await vi.advanceTimersByTimeAsync(10);
    expect(connection.commit).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
it('does not settle a live interval twice when a transition races midnight commit', async () => {
  const { pool, connection } = fixture();
  const store = new SystemStatusStore(pool);
  const midnight = new Date(2026, 11, 17).getTime();
  await store.recover(midnight - 60000);
  store.transition('node-1', true, midnight - 60000);
  const blocked = Promise.withResolvers<undefined>();
  connection.commit.mockReturnValueOnce(blocked.promise);
  const writing = store.flush(midnight, [], []);
  await vi.waitFor(() => expect(connection.commit).toHaveBeenCalledOnce());
  store.transition('node-1', false, midnight + 10000);
  blocked.resolve(undefined);
  await writing;
  await store.flush(midnight + 20000, [], []);
  expect((await store.page(2, 1, midnight + 20000)).items[0]?.days).toMatchObject([
    { onlineMs: 60000, observedMs: 60000 },
    { onlineMs: 10000, observedMs: 20000, disconnects: 1 }
  ]);
});

it('writes only the checkpoint and bounded cleanup for unchanged intervals', async () => {
  const { pool, writes } = fixture();
  const store = new SystemStatusStore(pool);
  const start = new Date(2026, 11, 17).getTime();
  await store.recover(start);
  store.transition('node-1', true, start);
  await store.flush(start + 300000, [], []);
  writes.length = 0;
  await store.flush(start + 600000, [], []);
  expect(writes.map((w) => w.sql)).toEqual([
    expect.stringContaining('INSERT INTO system_status_checkpoint'),
    expect.stringMatching(/DELETE FROM system_status_days .*LIMIT 500/)
  ]);
});

it('keeps the node and its intervals at the same cutoff during a page read', async () => {
  const { pool } = fixture();
  const store = new SystemStatusStore(pool);
  const at = new Date(2026, 11, 17).getTime();
  await store.recover(at);
  store.transition('node-1', true, at);
  store.transition('node-1', false, at + 1000);
  const read = store.page(7, 1, at + 2000);
  store.transition('node-1', true, at + 3000);
  const node = (await read).items[0]!;
  expect(node).toMatchObject({ online: false, changedAt: at + 1000 });
  expect(node.days.at(-1)).toMatchObject({ observedMs: 2000, onlineMs: 1000 });
});
it('marks a partial checkpoint day after restarting across midnight without losing its totals', async () => {
  const midnight = new Date(2026, 11, 17).getTime();
  const m = new SystemStatusMetrics(midnight - 86400000);
  m.record('api', 'success');
  const recovered = new SystemStatusMetrics(midnight + 60000, m.days(), [], midnight - 60000);
  expect(recovered.takeDirty()).toContainEqual(
    expect.objectContaining({ key: 'api', day: '2026-12-16', success: 1, gap: true })
  );
});
it('does not mix counts from the next server day into a summary awaiting history', async () => {
  const { pool } = fixture();
  let clock = new Date(2026, 11, 17).getTime() - 1;
  const status = new SystemStatus(pool, () => clock);
  await status.start();
  try {
    status.record('api', 'success');
    const request = status.summary(7);
    clock++;
    status.record('api', 'failure');
    const summary = await request;
    expect(summary.asOf).toBe(clock - 1);
    expect(summary.rows.find((r) => r.key === 'api')).toMatchObject({ success: 1, failure: 0 });
  } finally {
    await status.close();
  }
});

it('sorts incidents by last observation even when an older incident is still ongoing', async () => {
  const { pool } = fixture();
  let clock = new Date(2026, 11, 17).getTime();
  const status = new SystemStatus(pool, () => clock);
  await status.start();
  try {
    status.gauge('automation', { fullSince: clock - 180000 });
    clock += 60000;
    status.gauge('memory', { enabled: 1, configured: 0 });
    status.gauge('memory', { enabled: 0 });
    clock += 60000;
    expect((await status.summary(7)).incidents.map((x) => x.key)).toEqual(['automation', 'memory']);
  } finally {
    await status.close();
  }
});

it('buckets requests by Shanghai midnight, not UTC or browser time', async () => {
  vi.stubEnv('TZ', 'Asia/Shanghai');
  const { pool } = fixture();
  let now = Date.parse('2026-12-17T15:59:59.999Z');
  const status = new SystemStatus(pool, () => now);
  try {
    await status.start();
    status.record('api', 'success');
    now++;
    status.record('api', 'failure');
    expect(await status.summary(7)).toMatchObject({
      timeZone: 'Asia/Shanghai',
      startDay: '2026-12-12'
    });
    expect((await status.detail(7, 'api')).days.slice(-2)).toMatchObject([
      { day: '2026-12-17', success: 1, failure: 0 },
      { day: '2026-12-18', success: 0, failure: 1, gap: false }
    ]);
  } finally {
    await status.close();
    vi.unstubAllEnvs();
  }
});

it.each([
  ['2026-03-08', 23],
  ['2026-11-01', 25]
] as const)(
  'keeps one calendar entry per local date and closes node intervals on %s',
  async (day, hours) => {
    vi.stubEnv('TZ', 'America/New_York');
    const { pool } = fixture();
    const start = Date.parse(day + 'T00:00:00');
    const end = start + hours * 3600000;
    const store = new SystemStatusStore(pool);
    let now = end - 1;
    const status = new SystemStatus(pool, () => now);
    try {
      await store.recover(start);
      store.transition('node-1', true, start);
      await store.flush(end, [], []);
      const node = (await store.page(7, 1, end)).items[0]!;
      expect(node.days.at(-2)).toMatchObject({
        day,
        observedMs: hours * 3600000,
        onlineMs: hours * 3600000,
        gap: false
      });
      await status.start();
      status.record('api', 'success');
      now = end;
      status.record('api', 'failure');
      const detail = await status.detail(7, 'api');
      expect(new Set(detail.days.map((d) => d.day)).size).toBe(7);
      expect(detail.days.at(-2)).toMatchObject({ day, success: 1 });
      expect(detail.days.at(-1)).toMatchObject({ failure: 1, gap: false });
    } finally {
      await status.close();
      vi.unstubAllEnvs();
    }
  }
);

it('does not add the live tail twice when a midnight checkpoint commits during a page read', async () => {
  const { pool, query } = fixture();
  const store = new SystemStatusStore(pool);
  const midnight = new Date(2026, 11, 17).getTime();
  await store.recover(midnight - 60000);
  store.transition('node-1', true, midnight - 60000);
  const committed = Promise.withResolvers<void>();
  query.mockImplementationOnce(async () => {
    await committed.promise;
    return [
      [
        {
          node_id: 'node-1',
          status_day: '2026-12-16',
          online_ms: 60000,
          observed_ms: 60000,
          disconnects: 0,
          gap: 1
        }
      ],
      []
    ];
  });
  const page = store.page(7, 1, midnight + 1000);
  await store.flush(midnight + 1000, [], []);
  committed.resolve();
  expect((await page).items[0]?.days.slice(-2)).toMatchObject([
    { onlineMs: 60000, observedMs: 60000 },
    { onlineMs: 1000, observedMs: 1000 }
  ]);
});

it('keeps the summary usable but does not cache an unavailable detail as empty history', async () => {
  const { pool, query } = fixture();
  const status = new SystemStatus(pool);
  await status.start();
  try {
    status.record('api', 'success');
    const outage = new Error('history unavailable');
    query.mockRejectedValueOnce(outage).mockRejectedValueOnce(outage);
    const summary = await status.summary(7);
    expect(summary.historyAvailable).toBe(false);
    expect(summary.checks?.storage).toBe('failed');
    expect(summary.rows.find((row) => row.key === 'api')?.success).toBe(1);
    await expect(status.detail(7, 'api')).rejects.toBe(outage);
    expect((await status.detail(7, 'api')).days.at(-1)?.success).toBe(1);
  } finally {
    await status.close();
  }
});

it('does not rewrite an expired node interval on restart after a long outage', async () => {
  const { pool, query, writes } = fixture();
  const store = new SystemStatusStore(pool);
  const now = new Date(2026, 11, 17, 12).getTime();
  const checkpoint = new Date(2026, 8, 18, 12).getTime();
  query
    .mockResolvedValueOnce([[{ snapshot_at: checkpoint }], []])
    .mockResolvedValueOnce([[], []])
    .mockResolvedValueOnce([[], []])
    .mockResolvedValueOnce([
      [
        {
          node_id: 'node-1',
          display_name: 'Builder',
          enabled: 1,
          online: 1,
          changed_at: checkpoint - 60000,
          observed_at: checkpoint - 60000
        }
      ],
      []
    ]);
  expect((await store.recover(now)).checkpoint).toBeNull();
  await store.flush(now, [], []);
  expect(writes.filter(({ sql }) => sql.includes('INSERT INTO system_status_days'))).toEqual([]);
  expect((await store.page(1, 1, now + 1000)).items[0]?.days[0]).toMatchObject({
    onlineMs: 0,
    observedMs: 1000,
    gap: true
  });
});

it('only writes the retained part of node intervals after a long checkpoint outage', async () => {
  const { pool, writes } = fixture();
  const store = new SystemStatusStore(pool);
  const start = new Date(2026, 8, 18, 12).getTime();
  await store.recover(start);
  store.transition('node-1', true, start);
  await store.flush(new Date(2026, 11, 17, 12).getTime(), [], []);
  const values = writes
    .filter(({ sql }) => sql.includes('INSERT INTO system_status_days'))
    .flatMap(({ values }) => values ?? []);
  expect(values).not.toContain('2026-09-18');
  expect(values).toContain('2026-09-19');
  expect(values).toContain('2026-12-16');
});

it('excludes already settled expired totals while keeping a concurrent disconnect', async () => {
  const { pool, writes } = fixture();
  const store = new SystemStatusStore(pool);
  const start = new Date(2026, 8, 18, 12).getTime();
  const now = new Date(2026, 11, 17, 12).getTime();
  await store.recover(start);
  store.transition('node-1', true, start);
  store.transition('node-1', false, start + 1000);
  store.transition('node-1', true, start + 2000);
  const flushing = store.flush(now, [], []);
  store.transition('node-1', false, now + 1000);
  await flushing;
  expect(writes.some(({ values }) => values?.includes('2026-09-18'))).toBe(false);
  writes.length = 0;
  await store.flush(now + 2000, [], []);
  const values = writes
    .filter(({ sql }) => sql.includes('INSERT INTO system_status_days'))
    .flatMap(({ values }) => values ?? []);
  expect(values).not.toContain('2026-12-14');
  expect(values).toContain('2026-12-17');
});

it('excludes a suspended server from online and offline time starting at the last exact observation', async () => {
  const { pool } = fixture();
  const minute = 60000;
  const start = new Date(2026, 11, 17).getTime();
  let now = start;
  const status = new SystemStatus(pool, () => now);
  await status.start();
  try {
    status.connected('node-1', true);
    now += minute + 123;
    status.record('api', 'success');
    now += 20 * minute;
    status.connected('node-1', false);
    expect((await status.page(7, 1)).items[0]?.days.at(-1)).toMatchObject({
      onlineMs: minute + 123,
      observedMs: minute + 123,
      gap: true,
      disconnects: 1
    });
    expect((await status.detail(7, 'api')).days.at(-1)?.gap).toBe(true);
    now += minute;
    await status.summary(7);
    now += 20 * minute;
    expect((await status.page(7, 1)).items[0]?.days.at(-1)).toMatchObject({
      onlineMs: minute + 123,
      observedMs: 2 * minute + 123,
      gap: true,
      disconnects: 1
    });
  } finally {
    await status.close();
  }
});

it('excludes a pause across midnight on a node-only read and resumes the same connection', async () => {
  const { pool } = fixture();
  const minute = 60000;
  let now = new Date(2026, 11, 16, 23, 50).getTime();
  const status = new SystemStatus(pool, () => now);
  await status.start();
  try {
    status.connected('node-1', true);
    now += minute;
    await status.page(7, 1);
    now += 20 * minute;
    await status.page(7, 1);
    now += 2 * minute;
    expect((await status.page(7, 1)).items[0]?.days.slice(-2)).toMatchObject([
      { onlineMs: minute, observedMs: minute, gap: true, disconnects: 0 },
      { onlineMs: 2 * minute, observedMs: 2 * minute, gap: true, disconnects: 0 }
    ]);
  } finally {
    await status.close();
  }
});

it('reads current names in one query limited to the selected node page', async () => {
  const { pool, query } = fixture();
  const store = new SystemStatusStore(pool);
  const now = Date.now();
  await store.recover(now);
  for (let i = 10; i <= 30; i++) store.transition('node-' + i, true, now);
  query.mockClear();
  query.mockResolvedValueOnce([
    [
      { id: 'node-1', display_name: 'Renamed' },
      { id: 'node-10', display_name: 'New' }
    ],
    []
  ]);
  const page = await store.page(1, 1, now);
  expect(page.items.slice(0, 2).map((item) => item.name)).toEqual(['Renamed', 'New']);
  expect(query).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('FROM nodes'),
    page.items.map((item) => item.id)
  );
  expect(page.items).toHaveLength(20);
  query.mockClear();
  expect((await store.page(1, 3, now)).items).toEqual([]);
  expect(query).not.toHaveBeenCalled();
});

it('checks live services without traffic and distinguishes idle, missing and stalled workers', async () => {
  const { pool } = fixture();
  let now = Date.now();
  const status = new SystemStatus(pool, () => now);
  await status.start();
  try {
    expect((await status.summary(7)).checks).toMatchObject({
      hosting: 'disabled',
      memory: 'unknown',
      automation: 'unknown'
    });
    status.connected('node-1', true);
    expect((await status.summary(7)).checks?.hosting).toBe('disabled');
    status.hosting('node-1', { state: 'AVAILABLE', acceptsNewConversations: true });
    status.gauge('memory', { enabled: 1, configured: 1, tickAt: now, scanAt: now });
    status.gauge('automation', { running: 1, wakeAt: 0, scanStartedAt: 0 });
    const snapshot = await status.summary(30);
    expect(snapshot.checks).toEqual({
      server: 'normal',
      storage: 'normal',
      hosting: 'normal',
      memory: 'normal',
      automation: 'normal'
    });
    expect(snapshot.rows.every((row) => row.state === 'unknown')).toBe(true);
    status.gauge('automation', { wakeAt: now });
    now += 120000;
    expect((await status.summary(90)).checks).toMatchObject({
      memory: 'degraded',
      automation: 'degraded'
    });
    status.gauge('memory', { enabled: 0 });
    status.gauge('automation', { running: 0, wakeAt: 0 });
    expect((await status.summary(7)).checks).toMatchObject({
      memory: 'disabled',
      automation: 'failed'
    });
  } finally {
    await status.close();
  }
});

it('counts only conversation hosts and never trusts a previous connection for availability', async () => {
  const { pool } = fixture();
  const status = new SystemStatus(pool);
  await status.start();
  try {
    status.connected('personal', true);
    status.connected('node-1', true);
    status.hosting('node-1', { state: 'AVAILABLE', acceptsNewConversations: true });
    status.connected('personal', false);
    expect((await status.summary(7)).checks?.hosting).toBe('normal');
    status.connected('personal', true);
    status.connected('node-1', false);
    expect(await status.summary(7)).toMatchObject({
      checks: { hosting: 'failed' },
      hosting: { total: 1, online: 0, available: 0, accepting: 0 }
    });
    status.connected('node-1', true);
    expect((await status.summary(7)).checks?.hosting).toBe('unknown');
    status.hosting('node-1', undefined);
    expect((await status.summary(7)).checks?.hosting).toBe('unknown');
    status.hosting('node-1', { state: 'UNAVAILABLE', acceptsNewConversations: false });
    expect((await status.summary(7)).checks?.hosting).toBe('failed');
    status.hosting('node-1', { state: 'AVAILABLE', acceptsNewConversations: false });
    expect((await status.summary(7)).checks?.hosting).toBe('partial');
    status.hosting('node-1', { state: 'DISABLED', acceptsNewConversations: false });
    expect((await status.summary(7)).checks?.hosting).toBe('disabled');
  } finally {
    await status.close();
  }
});

it('breaks database continuity on a failed read and observes short host outages between ticks', async () => {
  const { pool, query } = fixture();
  let now = Date.now();
  const status = new SystemStatus(pool, () => now);
  await status.start();
  try {
    status.connected('node-1', true);
    status.hosting('node-1', { state: 'AVAILABLE', acceptsNewConversations: true });
    await status.summary(7);
    now += 10000;
    status.connected('node-1', false);
    now += 5000;
    status.connected('node-1', true);
    status.hosting('node-1', { state: 'AVAILABLE', acceptsNewConversations: true });
    query.mockRejectedValueOnce(new Error('read failed'));
    const failed = await status.summary(7);
    expect(failed.availability?.storage.healthySince).toBeUndefined();
    expect(failed.availability?.storage.days.at(-1)?.state).toBe('failed');
    expect(failed.availability?.overall.days.at(-1)?.state).toBe('failed');
    now += 10000;
    const restored = await status.summary(7);
    expect(restored.availability?.storage.healthySince).toBe(now);
    expect(restored.availability?.hosting).toMatchObject({ healthyMs: 20000, observedMs: 25000 });
    expect(restored.coreEvents).toContainEqual(
      expect.objectContaining({
        key: 'hosting',
        start: now - 15000,
        last: now - 10000,
        interrupted: true
      })
    );
  } finally {
    await status.close();
  }
});

it('excludes capability negotiation from hosting uptime and outage duration', async () => {
  const { pool } = fixture();
  let now = new Date(2026, 11, 19, 12).getTime();
  const status = new SystemStatus(pool, () => now);
  await status.start();
  try {
    status.connected('node-1', true);
    status.hosting('node-1', { state: 'AVAILABLE', acceptsNewConversations: true });
    now += 10000;
    status.connected('node-1', false);
    now += 5000;
    status.connected('node-1', true);
    now += 30000;
    status.hosting('node-1', { state: 'AVAILABLE', acceptsNewConversations: true });
    const summary = await status.summary(7);
    expect(summary.availability?.hosting).toMatchObject({
      observedMs: 15000,
      healthyMs: 10000,
      healthySince: now
    });
    expect(summary.coreEvents?.[0]).toMatchObject({
      key: 'hosting',
      interrupted: true,
      last: now - 30000
    });
  } finally {
    await status.close();
  }
});

it('records a short scheduler retry between periodic samples without business traffic', async () => {
  const { pool } = fixture();
  let now = new Date(2026, 11, 19, 12).getTime();
  const status = new SystemStatus(pool, () => now);
  await status.start();
  try {
    status.gauge('automation', { running: 1 });
    await status.summary(7);
    now += 10000;
    status.gauge('automation', { retrying: 1 });
    now += 5000;
    status.gauge('automation', { retrying: 0 });
    now += 2000;
    const summary = await status.summary(7);
    expect(summary.availability?.automation).toMatchObject({
      healthySince: now - 2000,
      observedMs: 17000,
      healthyMs: 12000
    });
    expect(summary.coreEvents).toContainEqual(
      expect.objectContaining({ key: 'automation', start: now - 7000, end: now - 2000 })
    );
  } finally {
    await status.close();
  }
});

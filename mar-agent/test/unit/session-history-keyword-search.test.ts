import { appendFile, mkdir, mkdtemp, readdir, rm, stat, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { openJsonlSessionStore } from '../../src/session-store.js';
import { openAgentSessionCatalog } from '../../src/sdk/session-catalog.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import type { SessionRecord } from '../../src/session/record-contract.js';
import { MAX_SEGMENT_BYTES } from '../../src/session/store/jsonl/records.js';
import { acquireFileLock } from '../../src/storage/file-lock.js';

const ripgrepPath = fileURLToPath(
  new URL(
    `../../../packages/binaries/vendor/ripgrep/${process.platform}-${process.arch}/${process.platform === 'win32' ? 'rg.exe' : 'rg'}`,
    import.meta.url
  )
);

it('streams confirmed whole-file hits before a later session opens and releases pins on abort', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-history-scan-'));
  const store = await JsonlSessionStore.open(home, { ripgrepPath });
  const stop = new AbortController();
  try {
    const first = await store.createSession({ workspace: home });
    const later = await store.createSession({ workspace: home });
    const hit = await store.append(first.id, {
      type: 'turn.user',
      executionId: 'run',
      turnId: 'turn',
      payload: { prompt: 'First\u2028NEEDLE\u2029hit' }
    });
    const following = await store.append(later.id, {
      type: 'turn.user',
      executionId: 'run',
      turnId: 'turn',
      payload: { prompt: 'Second needle' }
    });
    const pins = join(home, '.mar', 'agent', 'sessions', '.read-pins');
    await mkdir(pins, { recursive: true });
    const release = await acquireFileLock(join(pins, `${later.id}.lock`));
    const accept = vi.fn(async () => {});
    const scanning = store.scanHistoryRecords!(
      [first.id, later.id],
      { query: 'needle', signal: stop.signal },
      accept
    );
    const outcome = scanning.catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(accept).toHaveBeenCalledExactlyOnceWith(hit));
      await vi.waitFor(async () =>
        expect(await readdir(pins)).toContainEqual(
          expect.stringContaining(`${later.id}.lock.pending-`)
        )
      );
      stop.abort(new Error('Cancelled'));
      expect(await outcome).toBe(stop.signal.reason);
      expect((await readdir(pins)).filter((name) => name.startsWith(`${later.id}.lock`))).toEqual([
        `${later.id}.lock`
      ]);
      expect(await readdir(join(pins, first.id))).toEqual([]);
    } finally {
      stop.abort();
      await release();
      await outcome;
    }
    accept.mockClear();
    await expect(
      store.scanHistoryRecords!(
        [first.id, later.id],
        {
          query: 'needle',
          signal: new AbortController().signal
        },
        accept
      )
    ).resolves.toEqual({ partial: false });
    expect(accept.mock.calls).toEqual([[hit], [following]]);
  } finally {
    await store.close();
    await rm(home, { recursive: true, force: true });
  }
});

it('opts into rg on JSONL without affecting normal history and only decodes candidates', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-history-keyword-'));
  const store = await JsonlSessionStore.open(home);
  try {
    const session = await store.createSession({ workspace: home });
    const query = String.raw`quote "edge" and \path.*[x]`;
    const executionId = 'execution';
    const turnId = 'turn';
    const input = { type: 'turn.user', executionId, turnId };
    const older = await store.append(session.id, {
      ...input,
      payload: { prompt: `First line\n${query}` }
    });
    for (let i = 0; i < 42; i++)
      await store.append(session.id, {
        ...input,
        payload: { prompt: 'x'.repeat(120_000), hidden: query }
      });
    await store.append(session.id, { type: 'tool.completed', payload: { text: query } });
    await store.append(session.id, { type: 'tool.completed', payload: { nested: older } });
    await store.append(session.id, {
      ...input,
      payload: { prompt: '<mar_example>other</mar_example>' }
    });
    const newer = await store.append(session.id, {
      type: 'message.completed',
      executionId,
      turnId,
      payload: {
        type: 'message.completed',
        turnId,
        executionId,
        sessionId: session.id,
        text: `Reply: ${query.toUpperCase()}`,
        eventId: 'event',
        itemId: 'reply',
        sequence: 10,
        timestamp: '2026-01-01T00:00:00.000Z'
      }
    });
    const normal = await openAgentSessionCatalog({ sessionStore: store });
    try {
      await expect(
        normal.scanHistory(
          [session.id],
          { query, signal: new AbortController().signal },
          async () => {}
        )
      ).resolves.toBeUndefined();
      expect((await normal.history(session.id, { limit: 1 })).entries).toHaveLength(1);
    } finally {
      await normal.close();
    }
    const searchable = await openJsonlSessionStore(home, { ripgrepPath });
    const catalog = await openAgentSessionCatalog({ sessionStore: searchable });
    try {
      const signal = new AbortController().signal;
      const collect = async (query: string) => {
        const ids: string[] = [];
        await expect(
          catalog.scanHistory([session.id], { query, signal }, async (_, match) => {
            ids.push(match.recordId);
          })
        ).resolves.toEqual({ partial: false });
        return ids;
      };
      const parse = vi.spyOn(JSON, 'parse');
      try {
        expect(await collect(query)).toEqual([older.recordId, newer.recordId]);
        expect(
          parse.mock.results.filter((result) => result.value?.type === 'tool.completed')
        ).toEqual([]);
      } finally {
        parse.mockRestore();
      }
      const appended = await store.append(session.id, { ...input, payload: { prompt: query } });
      expect(await collect(query)).toEqual([older.recordId, newer.recordId, appended.recordId]);
      const denseIds = await collect('x'.repeat(10));
      expect(denseIds).toHaveLength(42);
      expect(new Set(denseIds).size).toBe(42);
      expect(await collect('not-present')).toEqual([]);
      expect(await collect(`First line\n${query}`)).toEqual([]);
      const cancellation = new Error('Cancelled by caller');
      await expect(
        catalog.scanHistory(
          [session.id],
          { query, signal: AbortSignal.abort(cancellation) },
          async () => {}
        )
      ).rejects.toBe(cancellation);
      await store.clearSession(session.id);
      expect(await collect(query)).toEqual([]);
    } finally {
      await catalog.close();
      await searchable.close();
    }
  } finally {
    await store.close();
    await rm(home, { recursive: true, force: true });
  }
});

it('rejects a missing rg and skips invalid candidates, including an in-flight tail', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-history-keyword-tail-'));
  const store = await JsonlSessionStore.open(home, { ripgrepPath });
  const missing = await JsonlSessionStore.open(home, { ripgrepPath: join(home, 'missing-rg') });
  try {
    const session = await store.createSession({ workspace: home });
    const input = { query: 'needle', signal: new AbortController().signal };
    const accept = vi.fn(async (_record: SessionRecord) => {});
    const record = await store.append(session.id, {
      type: 'turn.user',
      turnId: 'turn',
      executionId: 'execution',
      payload: { prompt: input.query }
    });
    await expect(missing.readPage(session.id, { limit: 1 })).resolves.toMatchObject({
      records: [record]
    });
    await expect(missing.scanHistoryRecords!([session.id], input, accept)).rejects.toThrow(
      'MAR_AGENT_SESSION_SEARCH_FAILED'
    );

    const root = join(home, '.mar', 'agent', 'sessions', session.id, 'v2');
    const path = join(root, (await readdir(root))[0]!, 'events-000001.jsonl');
    const { size } = await stat(path);
    await appendFile(path, JSON.stringify(record).slice(0, -2));
    const empty = await store.createSession({ workspace: home });
    const later = await store.createSession({ workspace: home });
    const laterHit = await store.append(later.id, {
      type: 'turn.user',
      turnId: 'later',
      executionId: 'execution',
      payload: { prompt: input.query }
    });
    const scan = () =>
      store.scanHistoryRecords!([session.id, 'missing', empty.id, later.id], input, accept);
    // Missing Sessions affect coverage but do not hide valid candidates in later Sessions.
    await expect(scan()).resolves.toEqual({ partial: true });
    expect(accept.mock.calls).toEqual([[record], [laterHit]]);
    accept.mockClear();
    await appendFile(path, '\n');
    await expect(scan()).resolves.toEqual({ partial: true });
    expect(accept.mock.calls).toEqual([[record], [laterHit]]);
    accept.mockClear();
    await truncate(path, size);
    await appendFile(path, JSON.stringify({ schemaVersion: 2, ...record }));
    await expect(scan()).resolves.toEqual({ partial: true });
    expect(accept.mock.calls).toEqual([[record], [laterHit]]);
    await truncate(path, size);
  } finally {
    await missing.close();
    await store.close();
    await rm(home, { recursive: true, force: true });
  }
});

it('reads rotated segments once and selects only the readable generation after rollback', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-history-keyword-rotation-'));
  const store = await JsonlSessionStore.open(home, { ripgrepPath });
  try {
    const session = await store.createSession({ workspace: home });
    const input = { query: 'needle', signal: new AbortController().signal };
    const append = (turnId: string) =>
      store.append(session.id, {
        type: 'turn.user',
        turnId,
        executionId: turnId,
        payload: { prompt: input.query }
      });
    const older = await append('turn-one');
    await store.append(session.id, {
      type: 'large.record',
      payload: 'x'.repeat(MAX_SEGMENT_BYTES)
    });
    const newer = await append('turn-two');
    const scan = async (id: string) => {
      const receive = vi.fn(async (_record: SessionRecord) => {});
      await expect(store.scanHistoryRecords!([id], input, receive)).resolves.toEqual({
        partial: false
      });
      return receive.mock.calls.map(([record]) => record);
    };
    expect(await scan(session.id)).toEqual([newer, older]);
    const appended = await append('turn-three');
    expect(await scan(session.id)).toEqual([newer, appended, older]);
    expect(
      await store.historyBoundaryAfter(session.id, { sequence: older.sequence, newerTurns: 1 })
    ).toBe(appended.sequence);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(
        await store.historyBoundaryAfter(session.id, { sequence: newer.sequence, newerTurns: 0 })
      ).toBe(appended.sequence);
      expect(parse.mock.results.some((result) => result.value?.type === 'large.record')).toBe(
        false
      );
    } finally {
      parse.mockRestore();
    }
    const fork = await store.forkSession(session.id, {
      title: 'Fork',
      boundaryTurnId: 'turn-one'
    });
    expect(await scan(fork.id)).toEqual([
      expect.objectContaining({ sessionId: fork.id, turnId: 'turn-one' })
    ]);
    await store.rollbackSession(session.id, { boundaryTurnId: 'turn-one' });
    expect(
      await store.historyBoundaryAfter(session.id, { sequence: newer.sequence, newerTurns: 0 })
    ).toBeUndefined();
    expect(await scan(session.id)).toEqual([older]);
  } finally {
    await store.close();
    await rm(home, { recursive: true, force: true });
  }
});

it('reuses the published index across unchanged sessions and refreshes after a later generation changes', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-history-scan-index-'));
  const store = await JsonlSessionStore.open(home, { ripgrepPath });
  try {
    const sessions = await Promise.all(
      Array.from({ length: 4 }, () => store.createSession({ workspace: home }))
    );
    const append = (id: string, turnId: string) =>
      store.append(id, {
        type: 'turn.user',
        turnId,
        executionId: turnId,
        payload: { prompt: 'needle' }
      });
    const [first, second, retained, last] = await Promise.all(
      sessions.map((session) => append(session.id, 'initial-turn'))
    );
    const removed = await append(retained!.sessionId, 'removed-turn');
    const input = { query: 'needle', signal: new AbortController().signal };
    const ids = sessions.map(({ id }) => id);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const accept = vi.fn(async (_: SessionRecord) => {});
      await expect(store.scanHistoryRecords!(ids, input, accept)).resolves.toEqual({
        partial: false
      });
      expect(
        parse.mock.results.filter((result) => Array.isArray(result.value?.sessions))
      ).toHaveLength(1);
      expect(accept.mock.calls).toEqual([[first], [second], [retained], [removed], [last]]);
    } finally {
      parse.mockRestore();
    }
    const found: SessionRecord[] = [];
    await expect(
      store.scanHistoryRecords!(ids, input, async (record) => {
        found.push(record);
        if (record.recordId !== second!.recordId) return;
        await store.rollbackSession(retained!.sessionId, { boundaryTurnId: 'initial-turn' });
      })
    ).resolves.toEqual({ partial: false });
    expect(found).toEqual([first, second, retained, last]);
  } finally {
    await store.close();
    await rm(home, { recursive: true, force: true });
  }
});

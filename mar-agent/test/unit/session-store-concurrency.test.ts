import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import { activeSessionDirectory } from '../support/jsonl-session-path.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    lstat: vi.fn(actual.lstat),
    open: vi.fn(actual.open),
    readdir: vi.fn(actual.readdir),
    readFile: vi.fn(actual.readFile),
    rename: vi.fn(actual.rename),
    rm: vi.fn(actual.rm)
  };
});

const actualFs = await vi.importActual<typeof fs>('node:fs/promises');
const homes: string[] = [];
const stores: JsonlSessionStore[] = [];

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function openStore(home: string) {
  const store = await JsonlSessionStore.open(home);
  stores.push(store);
  return store;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(fs.open).mockImplementation(actualFs.open);
  vi.mocked(fs.readdir).mockImplementation(actualFs.readdir);
  vi.mocked(fs.readFile).mockImplementation(actualFs.readFile);
  vi.mocked(fs.rename).mockImplementation(actualFs.rename);
  vi.mocked(fs.rm).mockImplementation(actualFs.rm);
  await Promise.all(stores.splice(0).map((store) => store.close()));
  await Promise.all(
    homes.splice(0).map((home) => actualFs.rm(home, { recursive: true, force: true }))
  );
});

describe('Session append and directory index concurrency', () => {
  it.each(['resume', 'create'])('skips indexed publication probes on cold %s', async (action) => {
    const home = await fs.mkdtemp(join(tmpdir(), 'mar-agent-cold-publication-'));
    homes.push(home);
    const store = await openStore(home);
    const target = await store.createSession({ workspace: home });
    const other = await store.createSession({ workspace: home });
    await store.close();

    const directory = join(home, '.mar', 'agent', 'sessions');
    const retained = join(directory, other.id, 'publication-pending');
    await fs.writeFile(retained, '1');
    const abandoned = join(directory, randomUUID());
    const unmarked = join(directory, randomUUID());
    await fs.mkdir(abandoned);
    await fs.writeFile(join(abandoned, 'publication-pending'), '1');
    await fs.mkdir(unmarked);

    const probes = vi.mocked(fs.lstat).mockClear();
    const reopened = await openStore(home);
    if (action === 'resume') {
      const release = await reopened.acquireSessionLease(target.id);
      await release();
    } else await reopened.createSession({ workspace: home });

    const paths = probes.mock.calls.map(([path]) => path);
    expect(paths).not.toContain(join(directory, other.id));
    expect(paths).not.toContain(retained);
    expect(paths).not.toContain(join(directory, target.id, 'publication-pending'));
    expect(await fs.readFile(retained, 'utf8')).toBe('1');
    expect(await fs.readdir(unmarked)).toEqual([]);
    await expect(fs.readdir(abandoned)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('recovers from a failed publication scan without closing the shared Store', async () => {
    const home = await fs.mkdtemp(join(tmpdir(), 'mar-agent-publication-scan-'));
    homes.push(home);
    const store = await openStore(home);
    const directory = join(home, '.mar', 'agent', 'sessions');
    const failure = new Error('Publication directory temporarily unavailable');
    const scans = vi.mocked(fs.readdir);
    scans.mockClear().mockRejectedValueOnce(failure);

    await expect(store.createSession({ workspace: home })).rejects.toBe(failure);
    const next = await store.createSession({ workspace: home });
    const later = await store.createSession({ workspace: home });

    expect((await store.list()).sessions.map(({ id }) => id).sort()).toEqual(
      [next.id, later.id].sort()
    );
    expect(scans.mock.calls.filter(([path]) => path === directory)).toHaveLength(2);
  });

  it('syncs and publishes the record even if the write observer throws', async () => {
    const home = await fs.mkdtemp(join(tmpdir(), 'mar-agent-write-observer-'));
    homes.push(home);
    const store = await openStore(home);
    const session = await store.createSession({ workspace: home });
    const events = join(await activeSessionDirectory(home, session.id), 'events-000001.jsonl');
    const steps: string[] = [];
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      const handle = await actualFs.open(...args);
      if (args[0] === events && args[1] === 'a') {
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementation(async () => {
          steps.push('sync');
          await sync();
        });
      }
      return handle;
    });

    const input = {
      type: 'turn.user' as const,
      payload: { prompt: 'Continue.' },
      executionId: 'e1',
      turnId: 't1'
    };
    const record = await store.append(session.id, input, {
      onWritten() {
        steps.push('observe');
        throw new Error('Observer failure');
      }
    });

    expect(steps).toEqual(['observe', 'sync']);
    expect(await store.read(session.id)).toContainEqual(record);
  });

  it.each(['cold', 'warm'])(
    'uses one locked index read plus any cold format fence on %s writer admission',
    async (kind) => {
      const home = await fs.mkdtemp(join(tmpdir(), 'mar-agent-writer-index-'));
      homes.push(home);
      const initial = await openStore(home);
      const session = await initial.createSession({ workspace: home });
      if (kind === 'cold') await initial.close();
      const store = kind === 'cold' ? await openStore(home) : initial;
      const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
      const locks: boolean[] = [];
      vi.mocked(fs.readFile).mockImplementation(async (...args) => {
        if (args[0] === indexPath) {
          const lock = join(home, '.mar', 'agent', 'sessions', session.id, 'lock');
          locks.push(
            await actualFs.stat(lock).then(
              (item) => item.isDirectory(),
              () => false
            )
          );
        }
        return actualFs.readFile(...args);
      });

      const release = await store.acquireSessionLease(session.id);
      try {
        expect(locks).toEqual(kind === 'cold' ? [true, true] : [true]);
        const record = await store.append(session.id, {
          type: 'turn.user',
          payload: { prompt: 'Continue.' },
          executionId: 'e1',
          turnId: 't1'
        });
        expect(record.sequence).toBe(2);
      } finally {
        await release();
      }
    }
  );

  it('uses the generation selected by a same-revision replacement before writer admission', async () => {
    const home = await fs.mkdtemp(join(tmpdir(), 'mar-writer-selection-'));
    homes.push(home);
    const store = await openStore(home);
    const session = await store.createSession({ workspace: home });
    const previous = await activeSessionDirectory(home, session.id);
    const path = join(home, '.mar', 'agent', 'sessions', 'index.json');
    const disk = JSON.parse(await fs.readFile(path, 'utf8'));
    const generation = randomUUID();
    const next = join(home, '.mar', 'agent', 'sessions', session.id, 'v2', generation);
    await fs.cp(previous, next, { recursive: true });
    disk.sessions[0].storage.generation = generation;
    await fs.writeFile(`${path}.tmp`, JSON.stringify(disk));
    await fs.rename(`${path}.tmp`, path);
    const segment = 'events-000001.jsonl';
    const original = await fs.readFile(join(previous, segment), 'utf8');
    const appended = await store.append(session.id, {
      type: 'turn.user',
      payload: { prompt: 'Next' }
    });
    expect(await fs.readFile(join(previous, segment), 'utf8')).toBe(original);
    expect(await fs.readFile(join(next, segment), 'utf8')).toContain(appended.recordId);
  });

  it.each([true, false])(
    'rejects an externally removed Session (directory retained: %s)',
    async (retained) => {
      const home = await fs.mkdtemp(join(tmpdir(), 'mar-writer-membership-'));
      homes.push(home);
      const store = await openStore(home);
      const session = await store.createSession({ workspace: home });
      const directory = join(home, '.mar', 'agent', 'sessions');
      const path = join(directory, 'index.json');
      const disk = JSON.parse(await fs.readFile(path, 'utf8'));
      await fs.writeFile(path, JSON.stringify({ ...disk, sessions: [] }));
      const root = join(directory, session.id);
      if (!retained) await fs.rm(root, { recursive: true });
      await expect(store.acquireSessionLease(session.id)).rejects.toMatchObject({
        code: 'MAR_AGENT_SESSION_NOT_FOUND'
      });
      if (retained) expect(await fs.readdir(root)).not.toContain('lock');
      else await expect(fs.stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  );

  it.each(['clear', 'rollback'] as const)(
    'restores current metadata when %s index commit fails after another index save',
    async (operation) => {
      const home = await fs.mkdtemp(join(tmpdir(), 'mar-agent-replacement-index-failure-'));
      homes.push(home);
      const store = await openStore(home);
      const session = await store.createSession({ workspace: home, title: 'Target' });
      await store.append(session.id, {
        type: 'turn.user',
        payload: { prompt: 'first' },
        executionId: 'e1',
        turnId: 't1'
      });
      await store.append(session.id, {
        type: 'turn.user',
        payload: { prompt: 'second' },
        executionId: 'e2',
        turnId: 't2'
      });
      const other = await openStore(home);
      const peer = await other.createSession({ workspace: home, title: 'Peer' });
      const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
      const before = JSON.parse(await actualFs.readFile(indexPath, 'utf8'));
      const beforeTarget = before.sessions.find((entry: { id: string }) => entry.id === session.id);
      const started = signal();
      const resume = signal();
      const primary = new Error('Index commit failed');
      vi.mocked(fs.open).mockImplementation(async (...args) => {
        const handle = await actualFs.open(...args);
        if (String(args[0]).endsWith('.rollback-tmp')) {
          started.resolve();
          await resume.promise;
        }
        return handle;
      });
      const pending =
        operation === 'clear'
          ? store.clearSession(session.id)
          : store.rollbackSession(session.id, { boundaryTurnId: 't1' });
      let addedId: string;
      let concurrentRevision: number;
      try {
        await started.promise;
        addedId = (await other.createSession({ workspace: home, title: 'Added' })).id;
        concurrentRevision = JSON.parse(await actualFs.readFile(indexPath, 'utf8')).revision;
        let injected = false;
        vi.mocked(fs.rename).mockImplementation(async (...args) => {
          if (!injected && args[1] === indexPath) {
            injected = true;
            throw primary;
          }
          return actualFs.rename(...args);
        });
      } finally {
        resume.resolve();
      }
      await expect(pending).rejects.toBe(primary);
      await store.close();
      await other.close();
      const after = JSON.parse(await actualFs.readFile(indexPath, 'utf8'));
      const target = after.sessions.find((entry: { id: string }) => entry.id === session.id);
      expect(target.storageTransactionId).toBe(beforeTarget.storageTransactionId);
      expect(target.nextSequence).toBe(beforeTarget.nextSequence);
      expect(after.revision).toBeGreaterThanOrEqual(concurrentRevision!);
      expect(after.sessions.some((entry: { id: string }) => entry.id === peer.id)).toBe(true);
      expect(after.sessions.some((entry: { id: string }) => entry.id === addedId!)).toBe(true);
      const reopened = await openStore(home);
      expect(
        (await reopened.read(session.id))
          .filter((record) => record.type === 'turn.user')
          .map((record) => record.turnId)
      ).toEqual(['t1', 't2']);
      expect(await reopened.getSession(addedId!)).toMatchObject({ id: addedId, title: 'Added' });
    }
  );

  it.each([
    ['clear', 'refresh'],
    ['clear', 'save'],
    ['rollback', 'refresh'],
    ['rollback', 'save']
  ] as const)(
    'publishes %s metadata after another Session index %s during staging',
    async (operation, indexAction) => {
      const home = await fs.mkdtemp(join(tmpdir(), 'mar-agent-replacement-index-'));
      homes.push(home);
      const store = await openStore(home);
      const session = await store.createSession({ workspace: home, title: 'Target' });
      await store.append(session.id, {
        type: 'turn.user',
        payload: { prompt: 'first' },
        executionId: 'e1',
        turnId: 't1'
      });
      await store.append(session.id, {
        type: 'turn.user',
        payload: { prompt: 'second' },
        executionId: 'e2',
        turnId: 't2'
      });
      const other = await openStore(home);
      const peer = await other.createSession({ workspace: home, title: 'Peer' });
      const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
      const beforeIndex = JSON.parse(await actualFs.readFile(indexPath, 'utf8'));
      const beforeTarget = beforeIndex.sessions.find(
        (entry: { id: string }) => entry.id === session.id
      );
      const started = signal();
      const resume = signal();
      vi.mocked(fs.open).mockImplementation(async (...args) => {
        const handle = await actualFs.open(...args);
        if (String(args[0]).endsWith('.rollback-tmp')) {
          started.resolve();
          await resume.promise;
        }
        return handle;
      });
      const pending =
        operation === 'clear'
          ? store.clearSession(session.id)
          : store.rollbackSession(session.id, { boundaryTurnId: 't1' });
      let addedId: string | undefined;
      try {
        await started.promise;
        if (indexAction === 'refresh') await other.getSession(peer.id);
        else addedId = (await other.createSession({ workspace: home, title: 'Added' })).id;
      } finally {
        resume.resolve();
      }
      await pending;
      const index = JSON.parse(await actualFs.readFile(indexPath, 'utf8'));
      const target = index.sessions.find((entry: { id: string }) => entry.id === session.id);
      expect(target.storageTransactionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(target.storageTransactionId).not.toBe(beforeTarget.storageTransactionId);
      expect(target.nextSequence).toBe(operation === 'clear' ? 2 : 3);
      expect(index.revision).toBeGreaterThan(beforeIndex.revision);
      expect(index.sessions.some((entry: { id: string }) => entry.id === peer.id)).toBe(true);
      if (addedId)
        expect(index.sessions.some((entry: { id: string }) => entry.id === addedId)).toBe(true);
      await store.close();
      await other.close();
      const reopened = await openStore(home);
      expect(
        (await reopened.read(session.id))
          .filter((record) => record.type === 'turn.user')
          .map((record) => record.turnId)
      ).toEqual(operation === 'clear' ? [] : ['t1']);
      expect(await reopened.getSession(peer.id)).toMatchObject({ id: peer.id, title: 'Peer' });
      if (addedId)
        expect(await reopened.getSession(addedId)).toMatchObject({ id: addedId, title: 'Added' });
    }
  );

  it('does not combine an indexed count with a concurrently replaced history', async () => {
    const home = await fs.mkdtemp(join(tmpdir(), 'mar-agent-count-replacement-'));
    homes.push(home);
    const store = await openStore(home);
    const session = await store.createSession({ workspace: home });
    await store.append(session.id, { type: 'turn.user', payload: { prompt: 'first' } });
    await store.append(session.id, { type: 'turn.user', payload: { prompt: 'second' } });
    const records = await store.read(session.id);
    await store.close();
    const reopened = await openStore(home);
    const eventsPath = join(await activeSessionDirectory(home, session.id), 'events-000001.jsonl');
    const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
    const started = signal();
    const resume = signal();
    let paused = false;
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      if (!paused && args[0] === eventsPath && args[1] === 'r') {
        paused = true;
        started.resolve();
        await resume.promise;
      }
      return actualFs.open(...args);
    });
    const pending = reopened.userTurnCount(session.id);
    await started.promise;
    try {
      // Simulate a completed history transaction published by another process.
      const replacement = [
        records[0]!,
        { ...records[1]!, type: 'model.context' },
        records[2]!,
        { ...records[2]!, sequence: 4, type: 'model.context' }
      ];
      await actualFs.writeFile(
        eventsPath,
        replacement.map((record) => JSON.stringify(record)).join('\n') + '\n'
      );
      const index = JSON.parse(await actualFs.readFile(indexPath, 'utf8'));
      const meta = index.sessions.find((entry: { id: string }) => entry.id === session.id);
      meta.storageTransactionId = 'replacement';
      meta.nextSequence = 5;
      meta.resume.userTurns = 1;
      index.revision++;
      await actualFs.writeFile(indexPath, JSON.stringify(index));
    } finally {
      resume.resolve();
    }
    await expect(pending).resolves.toBe(1);
  });

  it.each(['rollback', 'clear'] as const)(
    'holds the maintenance lease until %s file replacement settles',
    async (operation) => {
      const home = await fs.mkdtemp(join(tmpdir(), 'mar-agent-replacement-lease-'));
      homes.push(home);
      const store = await openStore(home);
      const session = await store.createSession({ workspace: home });
      await store.append(session.id, {
        type: 'turn.user',
        payload: { prompt: 'retained' },
        turnId: 'turn'
      });
      // Force a partial segment replacement rather than reusing the entire retained segment.
      await store.append(session.id, { type: 'context.gc.completed', payload: {} });
      const other = await openStore(home);
      const started = signal();
      const resume = signal();
      vi.mocked(fs.open).mockImplementation(async (...args) => {
        const handle = await actualFs.open(...args);
        if (String(args[0]).endsWith('.rollback-tmp')) {
          started.resolve();
          await resume.promise;
        }
        return handle;
      });
      const pending =
        operation === 'rollback'
          ? store.rollbackSession(session.id, { boundaryTurnId: 'turn' })
          : store.clearSession(session.id);
      let unexpectedLease: (() => Promise<void>) | undefined;
      try {
        await started.promise;
        await expect(
          other.acquireSessionLease(session.id).then((release) => {
            unexpectedLease = release;
          })
        ).rejects.toMatchObject({ code: 'MAR_AGENT_SESSION_LOCKED' });
      } finally {
        resume.resolve();
        try {
          await pending;
        } finally {
          await unexpectedLease?.();
        }
      }
      const release = await other.acquireSessionLease(session.id);
      await release();
      expect((await other.read(session.id)).map((record) => record.type)).toEqual(
        operation === 'rollback' ? ['session.created', 'turn.user'] : ['session.created']
      );
    }
  );

  it.each(['refresh', 'save'] as const)(
    'preserves repaired tail metadata across concurrent index %s',
    async (operation) => {
      const home = await fs.mkdtemp(join(tmpdir(), 'mar-agent-tail-index-'));
      homes.push(home);
      const original = await openStore(home);
      const session = await original.createSession({ workspace: home });
      const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
      const staleIndex = await fs.readFile(indexPath, 'utf8');
      const eventsPath = join(
        await activeSessionDirectory(home, session.id),
        'events-000001.jsonl'
      );
      const timestamp = '2090-01-01T00:00:00.000Z';
      await original.append(session.id, {
        type: 'session.title.updated',
        timestamp,
        payload: { title: 'Recovered title' }
      });
      await original.close();
      await fs.writeFile(indexPath, staleIndex);
      await fs.writeFile(eventsPath, (await fs.readFile(eventsPath, 'utf8')).slice(0, -1));
      const store = await openStore(home);
      const reader = await openStore(home);
      const started = signal();
      const resume = signal();
      let paused = false;
      vi.mocked(fs.open).mockImplementation(async (...args) => {
        const handle = await actualFs.open(...args);
        if (!paused && args[0] === eventsPath && args[1] === 'r+') {
          paused = true;
          started.resolve();
          await resume.promise;
        }
        return handle;
      });
      const pending = store.acquireSessionLease(session.id);
      await started.promise;
      try {
        if (operation === 'refresh') await reader.list();
        else await reader.createSession({ workspace: home, title: 'Unrelated session' });
      } finally {
        resume.resolve();
      }
      const releaseLease = await pending;
      let record;
      try {
        record = await store.append(session.id, {
          type: 'model.context',
          timestamp,
          payload: { text: 'next' }
        });
      } finally {
        await releaseLease();
      }
      expect(record.sequence).toBe(3);
      expect((await store.read(session.id)).map((entry) => entry.sequence)).toEqual([1, 2, 3]);
      const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
      expect(index.sessions.find((entry: { id: string }) => entry.id === session.id)).toMatchObject(
        {
          title: 'Recovered title',
          nextSequence: 4,
          lastActivityAt: timestamp,
          segments: [{ firstSequence: 1, lastSequence: 3, bytes: (await fs.stat(eventsPath)).size }]
        }
      );
    }
  );

  for (const phase of ['before-write', 'after-sync'] as const) {
    for (const operation of ['refresh', 'save'] as const) {
      it.each([false, true])(
        `preserves sequence and resume metadata during ${operation} ${phase} (dirty=%s)`,
        async (dirty) => {
          const home = await fs.mkdtemp(join(tmpdir(), 'mar-agent-append-index-'));
          homes.push(home);
          const store = await openStore(home);
          const session = await store.createSession({ workspace: home });
          const reader = await openStore(home);
          const releaseLease = await store.acquireSessionLease(session.id);
          if (dirty)
            await store.append(session.id, { type: 'model.context', payload: { text: 'seed' } });
          const firstSequence = dirty ? 3 : 2;
          const started = signal();
          const resume = signal();
          const eventsPath = join(
            await activeSessionDirectory(home, session.id),
            'events-000001.jsonl'
          );
          let paused = false;
          vi.mocked(fs.open).mockImplementation(async (...args) => {
            const handle = await actualFs.open(...args);
            if (!paused && args[0] === eventsPath && args[1] === 'a') {
              paused = true;
              if (phase === 'before-write') {
                started.resolve();
                await resume.promise;
              } else {
                const sync = handle.sync.bind(handle);
                vi.spyOn(handle, 'sync').mockImplementation(async () => {
                  await sync();
                  started.resolve();
                  await resume.promise;
                });
              }
            }
            return handle;
          });
          const timestamp = '2090-01-01T00:00:00.000Z';
          const pending = store.append(session.id, {
            type: 'execution.header',
            timestamp,
            payload: { modelId: 'new-model', modelName: 'New model', reasoningEffort: 'low' }
          });
          await started.promise;
          try {
            if (operation === 'refresh') await reader.list();
            else await reader.createSession({ workspace: home, title: 'Unrelated session' });
          } finally {
            resume.resolve();
          }
          const first = await pending;
          const second = await store.append(session.id, {
            type: 'usage.updated',
            timestamp,
            payload: { inputTokens: 12, outputTokens: 3 }
          });
          await releaseLease();
          expect([first.sequence, second.sequence]).toEqual([firstSequence, firstSequence + 1]);
          const records = await store.read(session.id);
          expect(records.map((record) => record.sequence)).toEqual(
            Array.from({ length: firstSequence + 1 }, (_, index) => index + 1)
          );
          await expect(reader.executionConfiguration(session.id)).resolves.toEqual({
            modelId: 'new-model',
            modelName: 'New model',
            reasoningEffort: 'low'
          });
          const index = JSON.parse(
            await fs.readFile(join(home, '.mar', 'agent', 'sessions', 'index.json'), 'utf8')
          );
          expect(
            index.sessions.find((entry: { id: string }) => entry.id === session.id)
          ).toMatchObject({
            nextSequence: firstSequence + 2,
            lastActivityAt: timestamp,
            segments: [
              {
                number: 1,
                firstSequence: 1,
                lastSequence: firstSequence + 1,
                bytes: (await fs.stat(eventsPath)).size
              }
            ]
          });
          await store.close();
          await reader.close();
          const reopened = await openStore(home);
          expect(
            (
              await reopened.append(session.id, {
                type: 'model.context',
                payload: { text: 'next' }
              })
            ).sequence
          ).toBe(firstSequence + 2);
        }
      );
    }
  }

  it('publishes the complete durable metadata before asynchronous image marker cleanup', async () => {
    const home = await fs.mkdtemp(join(tmpdir(), 'mar-agent-append-cleanup-'));
    homes.push(home);
    const store = await openStore(home);
    const session = await store.createSession({ workspace: home });
    const releaseLease = await store.acquireSessionLease(session.id);
    const images = await store.persistInputImages(session.id, [
      {
        name: 'image.png',
        mimeType: 'image/png',
        dataBase64: Buffer.from('image').toString('base64')
      }
    ]);
    const marker = join(
      await activeSessionDirectory(home, session.id),
      'resources',
      `.${images[0]!.resourceId}.pending`
    );
    const started = signal();
    const resume = signal();
    vi.mocked(fs.rm).mockImplementation(async (...args) => {
      if (args[0] === marker) {
        started.resolve();
        await resume.promise;
      }
      return actualFs.rm(...args);
    });
    const timestamp = '2090-01-01T00:00:00.000Z';
    const pending = store.append(session.id, {
      type: 'turn.user',
      timestamp,
      payload: { prompt: 'Image request', images }
    });
    await started.promise;
    try {
      await store.createSession({ workspace: home, title: 'Concurrent publication' });
      const index = JSON.parse(
        await fs.readFile(join(home, '.mar', 'agent', 'sessions', 'index.json'), 'utf8')
      );
      const eventsPath = join(
        await activeSessionDirectory(home, session.id),
        'events-000001.jsonl'
      );
      expect(index.sessions.find((entry: { id: string }) => entry.id === session.id)).toMatchObject(
        {
          nextSequence: 3,
          lastActivityAt: timestamp,
          automaticTitlePending: false,
          resume: { firstUserMessagePreview: 'Image request' },
          segments: [{ firstSequence: 1, lastSequence: 2, bytes: (await fs.stat(eventsPath)).size }]
        }
      );
    } finally {
      resume.resolve();
      await pending;
      await releaseLease();
    }
    expect(
      (await store.append(session.id, { type: 'model.context', payload: { text: 'next' } }))
        .sequence
    ).toBe(3);
    await expect(
      store.readInputImage(session.id, { sequence: 2, imageIndex: 0 })
    ).resolves.toMatchObject({
      mimeType: 'image/png',
      dataBase64: Buffer.from('image').toString('base64')
    });
  });
});

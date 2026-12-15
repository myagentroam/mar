import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonlSessionStore } from '../../src/session/store/index.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, readFile: vi.fn(actual.readFile), open: vi.fn(actual.open) };
});

const actualFs = await vi.importActual<typeof fs>('node:fs/promises');
const homes: string[] = [];
const stores: JsonlSessionStore[] = [];
const releases: Array<() => Promise<void>> = [];

async function openStore(home: string) {
  const store = await JsonlSessionStore.open(home);
  stores.push(store);
  return store;
}

async function fixture() {
  const home = await fs.mkdtemp(join(tmpdir(), 'mar-session-state-cache-'));
  homes.push(home);
  const store = await openStore(home);
  const session = await store.createSession({ workspace: home });
  const owner = {};
  const release = await store.acquireSessionLease(session.id, owner);
  releases.push(release);
  return { home, store, id: session.id, owner, release };
}

function historyReadPaths() {
  return [
    ...vi.mocked(fs.readFile).mock.calls.map(([path]) => path),
    ...vi
      .mocked(fs.open)
      .mock.calls.filter(([, flags]) => flags === 'r')
      .map(([path]) => path)
  ]
    .map(String)
    .filter((path) => path.endsWith('.jsonl'));
}

function historyReads() {
  return historyReadPaths().length;
}

function resetReads() {
  vi.mocked(fs.readFile).mockClear();
  vi.mocked(fs.open).mockClear();
}

const execution = { executionId: 'execution', turnId: 'turn' };
const set = (value: unknown) => [{ operation: 'set', key: 'value', value }];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(fs.open).mockImplementation(actualFs.open);
  for (const release of releases.splice(0).reverse()) await release();
  await Promise.all(stores.splice(0).map((store) => store.close()));
  await Promise.all(
    homes.splice(0).map((home) => actualFs.rm(home, { recursive: true, force: true }))
  );
  vi.clearAllMocks();
});

describe('Session writer state cache', () => {
  it('serializes the first restore with append and writer release', async () => {
    const { store, id, release } = await fixture();
    await store.append(id, { type: 'code.state.updated', payload: { mutations: set(0) } });
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    vi.mocked(fs.open).mockImplementationOnce(async (...args) => {
      const result = await actualFs.open(...args);
      entered.resolve();
      await proceed.promise;
      return result;
    });
    const initial = store.readCodeModeState(id);
    await entered.promise;
    const appended = store.append(id, {
      type: 'code.state.updated',
      payload: { mutations: set(1) }
    });
    const latest = store.readCodeModeState(id);
    const released = release();
    proceed.resolve();
    expect(await initial).toEqual([{ key: 'value', value: 0 }]);
    await appended;
    expect(await latest).toEqual([{ key: 'value', value: 1 }]);
    await released;
    resetReads();
    expect(await store.readCodeModeState(id)).toEqual([{ key: 'value', value: 1 }]);
    expect(historyReads()).toBe(1);
  });

  it('checks concurrent checkpoint revisions against the same committed cache', async () => {
    const { store, id, owner } = await fixture();
    await store.readExtensionCheckpoint(id, 'extension', 'key');
    resetReads();
    const outcomes = await Promise.allSettled(
      [1, 2].map((value) =>
        store.writeExtensionCheckpoint(id, 'extension', 'key', value, 0, {
          owner,
          signal: new AbortController().signal
        })
      )
    );
    expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'MAR_AGENT_EXTENSION_DATA_CONFLICT' }
    });
    expect(await store.readExtensionCheckpoint(id, 'extension', 'key')).toEqual({
      revision: 1,
      value: 1
    });
    expect(historyReads()).toBe(0);
  });

  it.each([4, 1024])(
    'does not read %i unrelated records before or after an empty state is restored',
    async (count) => {
      const { home, store, id, owner } = await fixture();
      const other = await openStore(home);
      for (let index = 0; index < count; index++)
        await store.append(id, {
          type: 'test.history',
          payload: { text: 'history'.repeat(64), index }
        });

      resetReads();
      expect(await store.readCodeModeState(id)).toEqual([]);
      expect(await store.readExtensionCheckpoint(id, 'extension', 'key')).toEqual({ revision: 0 });
      expect(historyReads()).toBe(0);
      resetReads();
      for (let value = 1; value <= 3; value++) {
        const baseline = await other.readCodeModeState(id);
        await store.commitCodeModeState(id, set({ count: value }), {
          ...execution,
          expectedState: baseline
        });
        const checkpoint = await other.readExtensionCheckpoint(id, 'extension', 'key');
        await other.writeExtensionCheckpoint(
          id,
          'extension',
          'key',
          { count: value },
          checkpoint.revision,
          { owner, signal: new AbortController().signal }
        );
        await store.append(id, { type: 'test.background', payload: { value } });
        expect(await other.readCodeModeState(id)).toEqual([
          { key: 'value', value: { count: value } }
        ]);
        expect(await store.readExtensionCheckpoint(id, 'extension', 'key')).toEqual({
          revision: value,
          value: { count: value }
        });
        expect(await store.readExtensionCheckpoint(id, 'extension', 'missing')).toEqual({
          revision: 0
        });
      }
      expect(historyReads()).toBe(0);
      await expect(
        store.writeExtensionCheckpoint(id, 'extension', 'key', 0, 0, {
          owner,
          signal: new AbortController().signal
        })
      ).rejects.toMatchObject({ code: 'MAR_AGENT_EXTENSION_DATA_CONFLICT' });
      const baseline = await store.readCodeModeState(id);
      const outcomes = await Promise.allSettled([
        store.commitCodeModeState(id, set(4), { ...execution, expectedState: baseline }),
        other.commitCodeModeState(id, set(5), { ...execution, expectedState: baseline })
      ]);
      expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(outcomes.find((result) => result.status === 'rejected')).toMatchObject({
        reason: { code: 'MAR_AGENT_CODE_STATE_CONFLICT' }
      });
      expect(historyReads()).toBe(0);
    }
  );

  it('isolates cached values from append inputs, returned records and state snapshots', async () => {
    const { store, id } = await fixture();
    await store.readCodeModeState(id);
    await store.readExtensionCheckpoint(id, 'extension', 'key');
    const codePayload = { mutations: set({ count: 1 }) };
    const codeRecord = await store.append(id, { type: 'code.state.updated', payload: codePayload });
    const checkpointPayload = {
      extensionId: 'extension',
      key: 'key',
      revision: 1,
      value: { count: 1 }
    };
    const checkpointRecord = await store.append(id, {
      type: 'extension.checkpoint.updated',
      payload: checkpointPayload
    });
    (codePayload.mutations[0]!.value as { count: number }).count = 9;
    (codeRecord.payload as typeof codePayload).mutations[0]!.value = 10;
    checkpointPayload.value.count = 9;
    (checkpointRecord.payload as typeof checkpointPayload).value = { count: 10 };
    const state = await store.readCodeModeState(id);
    (state[0]!.value as { count: number }).count = 20;
    const checkpoint = await store.readExtensionCheckpoint(id, 'extension', 'key');
    (checkpoint.value as { count: number }).count = 20;
    expect(await store.readCodeModeState(id)).toEqual([{ key: 'value', value: { count: 1 } }]);
    expect(await store.readExtensionCheckpoint(id, 'extension', 'key')).toEqual({
      revision: 1,
      value: { count: 1 }
    });
  });

  it('retains caches for a background lease and rebuilds after a different writer takes over', async () => {
    const { store, id, owner, release } = await fixture();
    await store.commitCodeModeState(id, set(1), execution);
    await store.readExtensionCheckpoint(id, 'extension', 'key');
    const retained = await store.retainSessionLease(id, owner);
    releases.push(retained);
    await release();
    resetReads();
    expect(await store.readCodeModeState(id)).toEqual([{ key: 'value', value: 1 }]);
    const takeover = await store.acquireSessionLease(id, owner);
    releases.push(takeover);
    await retained();
    await store.commitCodeModeState(id, set(2), execution);
    expect(historyReads()).toBe(0);
    await takeover();
    const foreign = await store.acquireSessionLease(id, {});
    releases.push(foreign);
    await store.append(id, { type: 'code.state.updated', payload: { mutations: set(3) } });
    await store.append(id, {
      type: 'extension.checkpoint.updated',
      payload: { extensionId: 'extension', key: 'key', revision: 1, value: 3 }
    });
    await foreign();
    const next = await store.acquireSessionLease(id, owner);
    releases.push(next);
    resetReads();
    expect(await store.readCodeModeState(id)).toEqual([{ key: 'value', value: 3 }]);
    expect(await store.readExtensionCheckpoint(id, 'extension', 'key')).toEqual({
      revision: 1,
      value: 3
    });
    expect(historyReads()).toBeGreaterThan(0);
  });

  it('coalesces read-only touches in memory across turns and checkpoints them on write or Compact', async () => {
    const { home, store, id, release, owner } = await fixture();
    const entries = Array.from({ length: 128 }, (_, i) => ({
      operation: 'set',
      key: 'k' + i,
      value: i
    }));
    await store.commitCodeModeState(id, entries, execution);
    const before = await store.readCodeModeStateSnapshot(id);
    const count = (await store.read(id)).length;
    for (let i = 0; i < 100; i++)
      await store.commitCodeModeState(id, [], {
        ...execution,
        expectedSnapshot: before,
        touches: ['k' + (i % 2)]
      });
    expect((await store.read(id)).length).toBe(count);
    await release();
    const next = await store.acquireSessionLease(id, owner);
    releases.push(next);
    const recent = await store.readCodeModeStateSnapshot(id);
    expect(recent.recency?.slice(-2)).toEqual(['k0', 'k1']);
    expect(recent.entries).toEqual(before.entries);
    await store.commitCodeModeState(
      id,
      [{ operation: 'set', key: 'extra', value: 128, evictedKey: 'k2' }],
      { ...execution, expectedSnapshot: before }
    );
    const after = await store.readCodeModeStateSnapshot(id);
    expect(after.recency?.slice(-3)).toEqual(['k0', 'k1', 'extra']);
    expect(after.entries.map((e) => e.key)).not.toContain('k2');
    await store.commitCodeModeState(id, [], {
      ...execution,
      expectedSnapshot: before,
      touches: ['k3']
    });
    expect(await store.readCodeModeStateSnapshot(id)).toEqual(after);
    await next();
    await store.close();
    const second = await openStore(home);
    const turn = await second.acquireSessionLease(id, owner);
    releases.push(turn);
    expect(await second.readCodeModeStateSnapshot(id)).toEqual(after);
    await second.commitCodeModeState(id, [], { ...execution, touches: ['k3'] });
    await turn();
    await second.compact(id, { summary: 'Persist LRU' });
    await second.close();
    const last = await openStore(home);
    expect((await last.readCodeModeStateSnapshot(id)).recency?.slice(-4)).toEqual([
      'k0',
      'k1',
      'extra',
      'k3'
    ]);
  });

  it('keeps read hints across leases and the first indexed Compact of a legacy session', async () => {
    const { home, store, id, release } = await fixture();
    await store.commitCodeModeState(
      id,
      [...set(1), { operation: 'set', key: 'other', value: 2 }],
      execution
    );
    await store.append(id, { type: 'compact.completed', payload: { summary: 'Legacy' } });
    await release();
    await store.close();
    const path = join(home, '.mar', 'agent', 'sessions', 'index.json');
    const index = JSON.parse(await actualFs.readFile(path, 'utf8'));
    const meta = index.sessions.find((item: { id: string }) => item.id === id);
    delete meta.stateFormat;
    delete meta.resume;
    await actualFs.writeFile(path, JSON.stringify(index));

    const legacy = await openStore(home);
    const end = await legacy.acquireSessionLease(id, {});
    releases.push(end);
    await legacy.commitCodeModeState(id, [], { ...execution, touches: ['value'] });
    await legacy.append(id, { type: 'code.cell.completed', payload: { status: 'completed' } });
    await end();
    expect((await legacy.readCodeModeStateSnapshot(id)).recency).toEqual(['other', 'value']);
    await legacy.compact(id, { summary: 'First indexed checkpoint' });
    await legacy.close();
    const reopened = await openStore(home);
    expect((await reopened.readCodeModeStateSnapshot(id)).recency).toEqual(['other', 'value']);
  });

  it('discards read hints on rollback even if the last state record is unchanged', async () => {
    const { store, id, release } = await fixture();
    await store.append(id, { type: 'turn.user', payload: { prompt: 'first' }, ...execution });
    await store.commitCodeModeState(
      id,
      [...set(1), { operation: 'set', key: 'other', value: 2 }],
      execution
    );
    const initial = await store.readCodeModeStateSnapshot(id);
    await store.append(id, { type: 'turn.user', payload: { prompt: 'second' }, turnId: 'second' });
    await store.commitCodeModeState(id, [], { ...execution, turnId: 'second', touches: ['value'] });
    await release();
    expect((await store.readCodeModeStateSnapshot(id)).recency).toEqual(['other', 'value']);
    await store.rollbackSession(id, { boundaryTurnId: 'turn' });
    expect(await store.readCodeModeStateSnapshot(id)).toEqual(initial);
  });

  it('drops unflushed read hints on cold reopen without losing durable values or order', async () => {
    const { home, store, id, release } = await fixture();
    await store.commitCodeModeState(
      id,
      [...set(1), { operation: 'set', key: 'other', value: 2 }],
      execution
    );
    const initial = await store.readCodeModeStateSnapshot(id);
    await store.commitCodeModeState(id, [], { ...execution, touches: ['value'] });
    expect((await store.readCodeModeStateSnapshot(id)).recency).toEqual(['other', 'value']);
    await release();
    await store.close();
    const second = await openStore(home);
    expect(await second.readCodeModeStateSnapshot(id)).toEqual(initial);
  });

  it('checks actual state rather than the number of Compacts during a cell', async () => {
    const { store, id } = await fixture();
    const before = await store.readCodeModeStateSnapshot(id);
    expect(before.entries).toEqual([]);
    await store.compact(id, { summary: 'First' });
    await store.compact(id, { summary: 'Second', automatic: true });
    await store.commitCodeModeState(id, set('current'), { ...execution, expectedSnapshot: before });
    await store.compact(id, { summary: 'Third' });
    await expect(
      store.commitCodeModeState(id, set('stale'), { ...execution, expectedSnapshot: before })
    ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_STATE_CONFLICT' });
    expect(await store.readCodeModeState(id)).toEqual([{ key: 'value', value: 'current' }]);
  });

  it('publishes the latest Todo and Extension state in Compact and loads only its segment', async () => {
    const { home, store, id, owner, release } = await fixture();
    const items = [{ id: 'todo', step: 'Finish the work', status: 'pending' }];
    await store.writeExtensionCheckpoint(id, 'example', 'done', false, 0, {
      owner,
      signal: new AbortController().signal
    });
    const queuedTodo = store.append(id, { type: 'todo.updated', payload: { items } });
    const large = 'x'.repeat(1024 * 1024);
    const padding = Array.from({ length: 16 }, () =>
      store.append(id, { type: 'test.history', payload: { large } })
    );
    const checkpoint = store.compact(id, { summary: 'Keep current task state' });
    await Promise.all([queuedTodo, ...padding]);
    expect((await checkpoint).payload).toMatchObject({
      stateBaseline: {
        version: 1,
        todo: { revision: 1, items },
        extensions: [{ extensionId: 'example', key: 'done', revision: 1, value: false }]
      }
    });
    await release();
    await store.close();
    const reopened = await openStore(home);
    resetReads();
    expect((await reopened.readExecutionState(id)).todo).toEqual({ revision: 1, items });
    expect(await reopened.readExtensionCheckpoint(id, 'example', 'done')).toEqual({
      revision: 1,
      value: false
    });
    expect(await reopened.readCodeModeState(id)).toEqual([]);
    expect(new Set(historyReadPaths().map((path) => path.split(/[\\/]/).at(-1)))).toEqual(
      new Set(['events-000002.jsonl'])
    );
  });

  it.each([false, true])(
    'compacts a pre-baseline Session and persists the current index (with state: %s)',
    async (withState) => {
      const { home, store, id, release } = await fixture();
      const items = withState ? [{ id: 'todo', step: 'Retain progress', status: 'pending' }] : [];
      const todo = { revision: Number(withState), items };
      if (withState) {
        await store.append(id, {
          type: 'turn.user',
          payload: { prompt: 'Old turn' },
          ...execution
        });
        await store.append(id, { type: 'todo.updated', payload: { items } });
        await store.append(id, {
          type: 'extension.checkpoint.updated',
          payload: { extensionId: 'example', key: 'keep', revision: 1, value: false }
        });
        await store.append(id, {
          type: 'extension.checkpoint.updated',
          payload: { extensionId: 'example', key: 'remove', revision: 1, value: true }
        });
        await store.commitCodeModeState(id, set('legacy'), execution);
      }
      const legacy = await store.append(id, {
        type: 'compact.completed',
        payload: { summary: 'Legacy checkpoint' },
        ...execution
      });
      if (withState) {
        await store.append(id, {
          type: 'extension.checkpoint.updated',
          payload: { extensionId: 'example', key: 'remove', revision: 2, deleted: true }
        });
      }
      await release();
      await store.close();
      const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
      const disk = JSON.parse(await actualFs.readFile(indexPath, 'utf8'));
      const indexed = disk.sessions.find((session: { id: string }) => session.id === id);
      delete indexed.stateFormat;
      if (withState) delete indexed.resume;
      else delete indexed.resume.state;
      await actualFs.writeFile(indexPath, JSON.stringify(disk));

      const reopened = await openStore(home);
      const releaseLegacy = await reopened.acquireSessionLease(id, {});
      releases.push(releaseLegacy);
      if (withState) {
        expect(await reopened.readCodeModeState(id)).toEqual([{ key: 'value', value: 'legacy' }]);
        expect(await reopened.readExtensionCheckpoint(id, 'example', 'keep')).toEqual({
          revision: 1,
          value: false
        });
        await expect(reopened.compact(id, { summary: '   ' })).rejects.toMatchObject({
          code: 'MAR_AGENT_TOOL_INPUT_INVALID'
        });
        expect((await reopened.readExecutionState(id)).todo).toEqual(todo);
        await reopened.append(id, {
          type: 'turn.user',
          payload: { prompt: 'New turn' },
          turnId: 'new-turn'
        });
      } else {
        expect((await reopened.readExecutionState(id)).contextRecords).toEqual([legacy]);
        const controller = new AbortController();
        const abort = new Error('Cancelled during legacy replay');
        vi.mocked(fs.open).mockImplementationOnce(async (...args) => {
          const handle = await actualFs.open(...args);
          controller.abort(abort);
          return handle;
        });
        await expect(
          reopened.compact(
            id,
            { summary: 'Discard this checkpoint' },
            { signal: controller.signal }
          )
        ).rejects.toBe(abort);
        expect(await reopened.read(id)).not.toContainEqual(
          expect.objectContaining({
            payload: expect.objectContaining({ stateBaseline: expect.anything() })
          })
        );
      }
      const compact = await reopened.compact(id, { summary: 'New checkpoint', turnId: 'new-turn' });
      expect(compact.payload).toMatchObject({
        stateBaseline: {
          version: 1,
          todo,
          extensions: withState
            ? [
                { extensionId: 'example', key: 'keep', revision: 1, value: false },
                { extensionId: 'example', key: 'remove', revision: 2, deleted: true }
              ]
            : []
        }
      });
      await releaseLegacy();
      await reopened.close();

      const restored = await openStore(home);
      const published = JSON.parse(await actualFs.readFile(indexPath, 'utf8')).sessions.find(
        (session: { id: string }) => session.id === id
      );
      expect(published).toMatchObject({
        stateFormat: 1,
        resume: {
          compactSequence: compact.sequence,
          state: { compactRecordId: compact.recordId }
        }
      });
      expect(await restored.readExecutionState(id)).toMatchObject({
        contextRecords: [compact],
        todo
      });
      expect(await restored.readCodeModeState(id)).toEqual(
        withState ? [{ key: 'value', value: 'legacy' }] : []
      );
      expect(await restored.read(id)).toContainEqual(legacy);
      if (withState) {
        expect(await restored.readExtensionCheckpoint(id, 'example', 'remove')).toEqual({
          revision: 2
        });
        const fork = await restored.forkSession(id, {
          boundaryTurnId: 'turn',
          title: 'Old prefix'
        });
        await restored.rollbackSession(id, { boundaryTurnId: 'turn' });
        for (const legacyId of [fork.id, id]) {
          expect((await restored.readExecutionState(legacyId)).todo).toEqual(todo);
          expect(await restored.readCodeModeState(legacyId)).toEqual([
            { key: 'value', value: 'legacy' }
          ]);
          expect(await restored.readExtensionCheckpoint(legacyId, 'example', 'keep')).toEqual({
            revision: 1,
            value: false
          });
          await expect(
            restored.compact(legacyId, { summary: 'Compact old prefix again' })
          ).resolves.toMatchObject({
            payload: { stateBaseline: { todo } }
          });
        }
      }
    }
  );

  it('preserves all 256 data and function slots and their access order through Compact and reopen', async () => {
    const { home, store, id, release } = await fixture();
    const entries = Array.from({ length: 128 }, (_, i) => [
      { operation: 'set' as const, key: 'k' + i, value: i },
      { operation: 'set' as const, key: 'f' + i, kind: 'function' as const, value: 'n => n + 1' }
    ]).flat();
    await store.commitCodeModeState(id, entries, execution);
    const touches = ['f127', 'k0'];
    await store.commitCodeModeState(id, [], { ...execution, touches });
    await release();
    await store.compact(id, { summary: 'Keep both types' });
    await store.close();
    const reopened = await openStore(home);
    const snapshot = await reopened.readCodeModeStateSnapshot(id);
    expect(snapshot.entries).toHaveLength(256);
    expect(snapshot.recency?.slice(-2)).toEqual(touches);
    expect(new Set(snapshot.recency).size).toBe(256);
    expect(snapshot.entries.at(-1)).toEqual({ key: 'f127', kind: 'function', value: 'n => n + 1' });
  });

  it('bounds a long Code Mode recovery window without requiring model Compact', async () => {
    const { home, store, id, release } = await fixture();
    const helper = { key: 'helper', kind: 'function', value: 'x => x + 1' };
    await store.commitCodeModeState(id, [...set(-1), { operation: 'set', ...helper }], execution);
    const large = 'x'.repeat(1024 * 1024);
    for (let index = 0; index < 16; index++)
      await store.append(id, { type: 'test.history', payload: { large } });
    for (let index = 0; index < 16; index++)
      await store.commitCodeModeState(id, set(index), execution);
    for (let index = 0; index < 16; index++)
      await store.append(id, { type: 'test.history', payload: { large } });
    await release();
    await store.close();

    const reopened = await openStore(home);
    resetReads();
    const bytesRead = Promise.withResolvers<number>();
    vi.mocked(fs.open).mockImplementationOnce(async (...args) => {
      const handle = await actualFs.open(...args);
      const read = vi.spyOn(handle, 'read');
      const close = handle.close.bind(handle);
      handle.close = async () => {
        bytesRead.resolve(
          read.mock.calls.reduce((total, [, , length]) => total + Number(length), 0)
        );
        await close();
      };
      return handle;
    });
    const snapshot = await reopened.readCodeModeStateSnapshot(id);
    expect(snapshot.entries).toEqual([{ key: 'value', value: 15 }, helper]);
    expect(snapshot.recency).toEqual(['helper', 'value']);
    expect(await bytesRead.promise).toBeLessThan(4096);
    expect(historyReadPaths().map((path) => path.split(/[\\/]/).at(-1))).toEqual([
      'events-000002.jsonl'
    ]);
  });

  it('discards both state caches when the same writer stays warm across clear', async () => {
    const { store, id, owner, release } = await fixture();
    await store.commitCodeModeState(id, set(1), execution);
    await store.writeExtensionCheckpoint(id, 'extension', 'key', 1, 0, {
      owner,
      signal: new AbortController().signal
    });
    expect(await store.readCodeModeState(id)).toEqual([{ key: 'value', value: 1 }]);
    expect(await store.readExtensionCheckpoint(id, 'extension', 'key')).toEqual({
      revision: 1,
      value: 1
    });
    releases.push(await store.retainSessionLease(id, owner));
    await release();

    const holding = await store.acquireSessionMaintenance(id, 'clear', owner);
    try {
      await store.clearSession(id, holding);
    } finally {
      await holding.release();
    }
    expect(store.hasRetainedSessionLease(id, owner)).toBe(true);
    expect(await store.readCodeModeState(id)).toEqual([]);
    expect(await store.readExtensionCheckpoint(id, 'extension', 'key')).toEqual({ revision: 0 });
  });

  it('clears from recovered metadata without reading discarded history after admission', async () => {
    const { home, store, id, release } = await fixture();
    await store.append(id, { type: 'test.history', payload: { text: 'x'.repeat(1024 * 1024) } });
    await release();
    const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
    const beforeTitle = await actualFs.readFile(indexPath);
    await store.updateTitle(id, 'Recovered title');
    await store.close();
    // Simulate a durable title update whose index flush was interrupted.
    await actualFs.writeFile(indexPath, beforeTitle);

    const reopened = await openStore(home);
    const holding = await reopened.acquireSessionMaintenance(id, 'clear');
    try {
      resetReads();
      await reopened.clearSession(id, holding);
      expect(historyReadPaths()).toEqual([]);
    } finally {
      await holding.release();
    }
    expect(await reopened.read(id)).toMatchObject([
      { type: 'session.created', sequence: 1, payload: { title: 'Recovered title' } }
    ]);
  });

  it('does not read the full segment on normal Execution admission after Compact', async () => {
    const { home, store, id, release, owner } = await fixture();
    const large = 'x'.repeat(1024 * 1024);
    await store.append(id, { type: 'test.history', payload: { large } });
    await store.compact(id, { summary: 'A small checkpoint' });
    await release();
    await store.close();

    const reopened = await openStore(home);
    resetReads();
    releases.push(await reopened.acquireSessionLease(id, owner));
    expect((await reopened.readExecutionState(id)).contextRecords).toHaveLength(1);
    expect(await reopened.readCodeModeState(id)).toEqual([]);
    expect(vi.mocked(fs.readFile).mock.calls.map(([path]) => String(path))).not.toContainEqual(
      expect.stringMatching(/\.jsonl$/u)
    );
  });

  it.each([false, true])(
    'resumes the writer after an interrupted first record in a rotated segment (legacy: %s)',
    async (legacy) => {
      const { home, store, id, owner, release } = await fixture();
      const input = { summary: 'Previous valid checkpoint' };
      const before = legacy
        ? await store.append(id, { type: 'compact.completed', payload: input })
        : await store.compact(id, input);
      await release();
      await store.close();
      const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
      const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
      const entry = index.sessions.find((entry: { id: string }) => entry.id === id);
      const { storage } = entry;
      if (legacy) {
        delete entry.stateFormat;
        delete entry.resume.state;
        await fs.writeFile(indexPath, JSON.stringify(index));
      }
      const directory = join(home, '.mar', 'agent', 'sessions', id, 'v2', storage.generation);
      const rotated = join(directory, 'events-000002.jsonl');
      await fs.writeFile(rotated, '{"sequence":');

      const reopened = await openStore(home);
      releases.push(await reopened.acquireSessionLease(id, owner));
      expect(await reopened.readCodeModeStateSnapshot(id)).toEqual({
        compactRecordId: before.recordId,
        entries: []
      });
      await reopened.commitCodeModeState(id, set('new'), execution);
      expect(await reopened.readCodeModeState(id)).toEqual([{ key: 'value', value: 'new' }]);
      expect(JSON.parse(await fs.readFile(rotated, 'utf8')).sequence).toBe(before.sequence + 1);
    }
  );

  it('recovers indexed state when a different writer rotates just after the index read', async () => {
    const { home, store, id, owner, release } = await fixture();
    const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
    await store.commitCodeModeState(id, set('before'), execution);
    await release();
    const beforeRotation = await fs.readFile(indexPath, 'utf8');
    const writer = await store.acquireSessionLease(id, owner);
    releases.push(writer);
    const large = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 16; i++)
      await store.append(id, { type: 'test.history', payload: { large } });
    await store.commitCodeModeState(id, set('after'), execution);
    await writer();
    await store.close();

    const reopened = await openStore(home);
    let returnedOldIndex = false;
    vi.mocked(fs.readFile).mockImplementation(async (...args) => {
      if (args[0] === indexPath && args[1] === 'utf8' && !returnedOldIndex) {
        returnedOldIndex = true;
        return beforeRotation;
      }
      return actualFs.readFile(...args);
    });
    expect(await reopened.readCodeModeState(id)).toEqual([{ key: 'value', value: 'after' }]);
    expect(returnedOldIndex).toBe(true);
  });

  it('does not serve indexed state from a generation with a pending storage transaction', async () => {
    const { store, id, release } = await fixture();
    await store.commitCodeModeState(id, set('old'), execution);
    await release();
    resetReads();
    await store.readCodeModeState(id);
    await fs.writeFile(join(dirname(historyReadPaths()[0]!), 'storage-transaction.json'), '{}');

    await expect(store.readCodeModeState(id)).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_CORRUPT'
    });
    await expect(store.readExtensionCheckpoint(id, 'example', 'key')).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_CORRUPT'
    });
  });

  it('fails closed on a missing locator in the new format without opening transcript segments', async () => {
    const { home, store, id, release } = await fixture();
    await store.compact(id, { summary: 'A durable baseline' });
    await release();
    await store.close();
    const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    delete index.sessions.find((entry: { id: string }) => entry.id === id).resume;
    await fs.writeFile(indexPath, JSON.stringify(index));

    const reopened = await openStore(home);
    resetReads();
    await expect(reopened.readExecutionState(id)).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_CORRUPT'
    });
    await expect(reopened.readCodeModeState(id)).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_CORRUPT'
    });
    await expect(reopened.readExtensionCheckpoint(id, 'example', 'key')).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_CORRUPT'
    });
    expect(historyReads()).toBe(0);
    await expect(
      reopened.compact(id, { summary: 'Do not bypass the missing locator' })
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_CORRUPT'
    });
  });

  it.each([false, true])(
    'recovers a durable Compact after a crash before index publication (legacy: %s)',
    async (legacy) => {
      const { home, store, id, owner, release } = await fixture();
      const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
      await store.commitCodeModeState(id, set('old'), execution);
      await store.writeExtensionCheckpoint(id, 'example', 'removed', undefined, 0, {
        owner,
        signal: new AbortController().signal
      });
      await store.append(id, { type: 'test.history', payload: { large: 'x'.repeat(1024 * 1024) } });
      await release();
      const beforeCompact = JSON.parse(await fs.readFile(indexPath, 'utf8'));
      if (legacy) {
        const indexed = beforeCompact.sessions.find((entry: { id: string }) => entry.id === id);
        delete indexed.stateFormat;
        delete indexed.resume.state;
      }
      const items = [{ id: 'active', step: 'Still active', status: 'in_progress' }];
      await store.append(id, { type: 'todo.updated', payload: { items } });
      const checkpoint = await store.compact(id, { summary: 'Recovered checkpoint' });
      await store.close();
      await fs.writeFile(indexPath, JSON.stringify(beforeCompact));

      const reopened = await openStore(home);
      resetReads();
      let requestedBytes = 0;
      vi.mocked(fs.open).mockImplementation(async (...args) => {
        const handle = await actualFs.open(...args);
        if (String(args[0]).endsWith('.jsonl') && args[1] === 'r') {
          const read = handle.read.bind(handle);
          vi.spyOn(handle, 'read').mockImplementation((...input) => {
            requestedBytes += Number(input[2]);
            return read(...input);
          });
        }
        return handle;
      });
      expect(await reopened.readCodeModeStateSnapshot(id)).toEqual({
        compactRecordId: checkpoint.recordId,
        entries: [{ key: 'value', value: 'old' }]
      });
      const recovered = await reopened.acquireSessionLease(id, owner);
      releases.push(recovered);
      if (!legacy) {
        expect(requestedBytes).toBeLessThan(4096);
        expect(vi.mocked(fs.readFile).mock.calls.map(([path]) => String(path))).not.toContainEqual(
          expect.stringMatching(/\.jsonl$/u)
        );
      }
      expect((await reopened.readExecutionState(id)).todo).toEqual({ revision: 1, items });
      expect(await reopened.readExtensionCheckpoint(id, 'example', 'removed')).toEqual({
        revision: 1
      });
      await expect(
        reopened.writeExtensionCheckpoint(id, 'example', 'removed', true, 0, {
          owner,
          signal: new AbortController().signal
        })
      ).rejects.toMatchObject({ code: 'MAR_AGENT_EXTENSION_DATA_CONFLICT' });
      await recovered();
      const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
      expect(index.sessions.find((entry: { id: string }) => entry.id === id)).toMatchObject({
        stateFormat: 1,
        resume: {
          compactSequence: checkpoint.sequence,
          state: {
            compactRecordId: checkpoint.recordId,
            positions: {
              [checkpoint.sequence]: { offset: expect.any(Number), length: expect.any(Number) }
            }
          }
        }
      });
    }
  );

  it('reads the shared checkpoint once when compacting a cold session', async () => {
    const { home, store, id, owner, release } = await fixture();
    await store.commitCodeModeState(id, set('x'.repeat(60_000)), execution);
    await store.compact(id, { summary: 'First' });
    await release();
    await store.close();

    const reopened = await openStore(home);
    releases.push(await reopened.acquireSessionLease(id, owner));
    resetReads();
    await reopened.compact(id, { summary: 'Second' });
    expect(historyReads()).toBe(1);
    expect(await reopened.readCodeModeState(id)).toEqual([
      { key: 'value', value: 'x'.repeat(60_000) }
    ]);
  });

  it('reads a lone cold domain with its checkpoint when Todo has a newer record', async () => {
    const { home, store, id, owner, release } = await fixture();
    await store.compact(id, { summary: 'First' });
    await store.append(id, { type: 'todo.updated', payload: { items: [] } });
    await store.commitCodeModeState(id, set('new'), execution);
    await release();
    await store.close();

    const reopened = await openStore(home);
    releases.push(await reopened.acquireSessionLease(id, owner));
    await reopened.readExtensionCheckpoint(id, 'extension', 'key');
    resetReads();
    await reopened.compact(id, { summary: 'Second' });
    // One open for Todo, one for the Code Mode checkpoint and its delta together.
    expect(historyReads()).toBe(2);
    expect(await reopened.readCodeModeState(id)).toEqual([{ key: 'value', value: 'new' }]);
  });

  it('merges newer records for each domain over the shared checkpoint after restart', async () => {
    const { home, store, id, owner, release } = await fixture();
    const write = { owner, signal: new AbortController().signal };
    await store.commitCodeModeState(id, set('base'), execution);
    await store.writeExtensionCheckpoint(id, 'extension', 'key', 1, 0, write);
    await store.compact(id, { summary: 'First' });
    const items = [{ id: 'next', step: 'Next step', status: 'pending' }];
    await store.append(id, { type: 'todo.updated', payload: { items } });
    await store.commitCodeModeState(id, [{ operation: 'set', key: 'extra', value: 2 }], execution);
    await store.writeExtensionCheckpoint(id, 'extension', 'key', 2, 1, write);
    await release();
    await store.close();

    const reopened = await openStore(home);
    await reopened.compact(id, { summary: 'Second', automatic: true });
    expect((await reopened.readExecutionState(id)).todo).toEqual({ revision: 1, items });
    expect(await reopened.readCodeModeState(id)).toEqual([
      { key: 'value', value: 'base' },
      { key: 'extra', value: 2 }
    ]);
    expect(await reopened.readExtensionCheckpoint(id, 'extension', 'key')).toEqual({
      revision: 2,
      value: 2
    });
  });

  it('honors the empty baseline of older checkpoints and rejects duplicate keys in new ones', async () => {
    const { store, id, release, home } = await fixture();
    await store.commitCodeModeState(id, set('before'), execution);
    const baseline = { version: 1, todo: { revision: 0, items: [] }, extensions: [] };
    await store.append(id, {
      type: 'compact.completed',
      payload: { summary: 'Older format', stateBaseline: baseline }
    });
    expect(await store.readCodeModeState(id)).toEqual([]);
    await release();
    await store.close();
    const reopened = await openStore(home);
    expect(await reopened.readCodeModeState(id)).toEqual([]);
    await reopened.append(id, {
      type: 'compact.completed',
      payload: {
        summary: 'Invalid snapshot',
        stateBaseline: { ...baseline, code: [...set(1), ...set(2)] }
      }
    });
    await expect(reopened.readCodeModeState(id)).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_CORRUPT'
    });
    expect(await reopened.readExtensionCheckpoint(id, 'example', 'key')).toEqual({ revision: 0 });
  });

  it('does not publish a Compact that would discard corrupt Code Mode state', async () => {
    const { store, id } = await fixture();
    await store.append(id, { type: 'code.state.updated', payload: { mutations: 'invalid' } });
    await expect(store.compact(id, { summary: 'Invalid' })).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_CORRUPT'
    });
    expect((await store.read(id)).some((record) => record.type === 'compact.completed')).toBe(
      false
    );
  });

  it('restores the Code Mode baseline and tail after Compact without opening older segments', async () => {
    const { home, store, id, release } = await fixture();
    await store.commitCodeModeState(id, set('old'), execution);
    const large = 'x'.repeat(1024 * 1024);
    for (let index = 0; index < 16; index++)
      await store.append(id, { type: 'test.history', payload: { large } });

    const cancelled = AbortSignal.abort();
    await expect(store.compact(id, { summary: 'Cancelled' }, { signal: cancelled })).rejects.toBe(
      cancelled.reason
    );
    expect(await store.readCodeModeState(id)).toEqual([{ key: 'value', value: 'old' }]);

    await store.compact(id, { summary: 'New window' });
    resetReads();
    expect(await store.readCodeModeState(id)).toEqual([{ key: 'value', value: 'old' }]);
    expect(historyReads()).toBe(0);
    await store.commitCodeModeState(id, set('new'), execution);
    await store.commitCodeModeState(id, set('newer'), execution);
    await release();
    await store.close();

    const reopened = await openStore(home);
    resetReads();
    expect(await reopened.readCodeModeState(id)).toEqual([{ key: 'value', value: 'newer' }]);
    expect(historyReadPaths().map((path) => path.split(/[\\/]/).at(-1))).toEqual([
      'events-000002.jsonl'
    ]);
  });

  it('keeps validation lazy, namespace-specific, and identical before and after cache initialization', async () => {
    const { store, id } = await fixture();
    const bad = {
      type: 'extension.checkpoint.updated',
      payload: { extensionId: 'a', key: 'b:c', revision: -1 }
    };
    await store.append(id, bad);
    await store.append(id, {
      type: 'code.state.updated',
      payload: { mutations: [{ operation: 'unknown' }] }
    });
    expect(await store.readExtensionCheckpoint(id, 'a:b', 'c')).toEqual({ revision: 0 });
    await expect(store.readCodeModeState(id)).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_CORRUPT'
    });
    await expect(store.readExtensionCheckpoint(id, 'a', 'b:c')).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_CORRUPT'
    });
    await store.append(id, {
      type: bad.type,
      payload: { extensionId: 'a', key: 'b:c', revision: 2, value: 'repaired' }
    });
    expect(await store.readExtensionCheckpoint(id, 'a', 'b:c')).toEqual({
      revision: 2,
      value: 'repaired'
    });
    await store.append(id, {
      type: bad.type,
      payload: { extensionId: 'a', key: 'b:c', revision: 3, deleted: true }
    });
    expect(await store.readExtensionCheckpoint(id, 'a', 'b:c')).toEqual({ revision: 3 });
    await store.append(id, bad);
    await expect(store.readExtensionCheckpoint(id, 'a', 'b:c')).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_CORRUPT'
    });
  });

  it.each(['write', 'sync', 'close'] as const)(
    'invalidates both caches after an uncertain %s failure',
    async (phase) => {
      const { store, id, owner, release } = await fixture();
      await store.commitCodeModeState(id, set(0), execution);
      await store.writeExtensionCheckpoint(id, 'extension', 'key', true, 0, {
        owner,
        signal: new AbortController().signal
      });
      await store.readCodeModeState(id);
      await store.readExtensionCheckpoint(id, 'extension', 'key');
      const failure = new Error('Injected append failure');
      vi.mocked(fs.open).mockImplementationOnce(async (...args) => {
        const handle = await actualFs.open(...args);
        if (phase === 'write') vi.spyOn(handle, 'write').mockRejectedValueOnce(failure);
        else if (phase === 'sync') {
          const sync = handle.sync.bind(handle);
          vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
            await sync();
            throw failure;
          });
        } else {
          const close = handle.close.bind(handle);
          vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
            await close();
            throw failure;
          });
        }
        return handle;
      });
      await expect(
        store.append(id, { type: 'code.state.updated', payload: { mutations: set(1) } })
      ).rejects.toBe(failure);
      resetReads();
      const expected = [{ key: 'value', value: phase === 'write' ? 0 : 1 }];
      expect(await store.readCodeModeState(id)).toEqual(expected);
      expect(await store.readExtensionCheckpoint(id, 'extension', 'key')).toEqual({
        revision: 1,
        value: true
      });
      // Both real state records must be read again; empty indexes may legitimately require no I/O.
      expect(historyReads()).toBeGreaterThanOrEqual(2);
      await release();
      const next = await store.acquireSessionLease(id, owner);
      releases.push(next);
      expect(await store.readCodeModeState(id)).toEqual(expected);
    }
  );

  it('does not fail a durable append when the cached Code Mode reducer rejects its payload', async () => {
    const { store, id } = await fixture();
    await store.readCodeModeState(id);
    await expect(
      store.append(id, {
        type: 'code.state.updated',
        payload: { mutations: [{ operation: 'unknown' }] }
      })
    ).resolves.toMatchObject({ type: 'code.state.updated' });
    await expect(store.readCodeModeState(id)).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_CORRUPT'
    });
    expect(await store.readExtensionCheckpoint(id, 'extension', 'key')).toEqual({ revision: 0 });
  });

  it('restores the retained prefix after compact, fork, rollback, clear and reopen', async () => {
    const { home, store, id, owner, release } = await fixture();
    await store.append(id, { type: 'turn.user', payload: { prompt: 'first' }, ...execution });
    await store.commitCodeModeState(id, set(1), execution);
    await store.writeExtensionCheckpoint(id, 'extension', 'key', 1, 0, {
      owner,
      signal: new AbortController().signal,
      ...execution
    });
    await store.compact(id, { summary: 'Reset conversation state', ...execution });
    resetReads();
    expect(await store.readCodeModeState(id)).toEqual([{ key: 'value', value: 1 }]);
    expect(await store.readExtensionCheckpoint(id, 'extension', 'key')).toEqual({
      revision: 1,
      value: 1
    });
    expect(historyReads()).toBe(0);
    await release();
    const fork = await store.forkSession(id, { boundaryTurnId: 'turn', title: 'State fork' });
    const forkLease = await store.acquireSessionLease(fork.id, {});
    releases.push(forkLease);
    expect(await store.readCodeModeState(fork.id)).toEqual([{ key: 'value', value: 1 }]);
    expect(await store.readExtensionCheckpoint(fork.id, 'extension', 'key')).toEqual({
      revision: 1,
      value: 1
    });
    await forkLease();
    const next = await store.acquireSessionLease(id, owner);
    releases.push(next);
    await store.append(id, { type: 'turn.user', payload: { prompt: 'second' }, turnId: 'second' });
    await store.commitCodeModeState(id, set(2), { ...execution, turnId: 'second' });
    await store.writeExtensionCheckpoint(id, 'extension', 'key', 2, 1, {
      owner,
      signal: new AbortController().signal,
      turnId: 'second'
    });
    await next();
    await store.rollbackSession(id, { boundaryTurnId: 'turn' });
    const rolledBack = await store.acquireSessionLease(id, owner);
    releases.push(rolledBack);
    expect(await store.readCodeModeState(id)).toEqual([{ key: 'value', value: 1 }]);
    expect(await store.readExtensionCheckpoint(id, 'extension', 'key')).toEqual({
      revision: 1,
      value: 1
    });
    await rolledBack();
    await store.clearSession(id);
    await store.close();
    const reopened = await openStore(home);
    const cleared = await reopened.acquireSessionLease(id, owner);
    releases.push(cleared);
    expect(await reopened.readCodeModeState(id)).toEqual([]);
    expect(await reopened.readExtensionCheckpoint(id, 'extension', 'key')).toEqual({ revision: 0 });
    await cleared();
    await reopened.delete(id);
    await expect(reopened.readCodeModeState(id)).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_NOT_FOUND'
    });
  });

  it('does not reuse state without an owned writer lease', async () => {
    const { store, id, owner, release } = await fixture();
    await store.commitCodeModeState(id, set(1), execution);
    await store.writeExtensionCheckpoint(id, 'extension', 'key', 2, 0, {
      owner,
      signal: new AbortController().signal
    });
    await release();
    const maintenance = await store.acquireSessionLease(id);
    releases.push(maintenance);
    resetReads();
    for (let index = 0; index < 2; index++) {
      expect(await store.readCodeModeState(id)).toEqual([{ key: 'value', value: 1 }]);
      expect(await store.readExtensionCheckpoint(id, 'extension', 'key')).toEqual({
        revision: 1,
        value: 2
      });
    }
    expect(historyReads()).toBe(4);
    await maintenance();
    resetReads();
    await store.readCodeModeState(id);
    await store.readExtensionCheckpoint(id, 'extension', 'key');
    expect(historyReads()).toBe(2);
  });

  it.each(['fork', 'rollback rewrite', 'rollback reuse'])(
    'reads only selected state bytes after %s',
    async (operation) => {
      const { home, store, id, owner, release } = await fixture();
      await store.append(id, { type: 'turn.user', payload: { prompt: '保留' }, turnId: 'turn' });
      await store.commitCodeModeState(id, set('保留'), execution);
      const signal = new AbortController().signal;
      await store.writeExtensionCheckpoint(id, 'extension', 'key', '保留', 0, {
        owner,
        signal,
        turnId: 'turn'
      });
      await store.append(id, {
        type: 'test.history',
        turnId: 'turn',
        payload: { body: '界'.repeat(512 * 1024) }
      });
      await store.append(id, {
        type: 'turn.user',
        payload: {
          prompt: operation === 'rollback reuse' ? 'x'.repeat(16 * 1024 * 1024) : 'later'
        },
        turnId: 'later'
      });
      await store.writeExtensionCheckpoint(id, 'extension', 'key', 'later', 1, {
        owner,
        signal,
        turnId: 'later'
      });
      await release();
      let target = id;
      if (operation === 'fork')
        target = (await store.forkSession(id, { title: 'Branch', boundaryTurnId: 'turn' })).id;
      else await store.rollbackSession(id, { boundaryTurnId: 'turn' });
      await store.close();
      const reopened = await openStore(home);

      resetReads();
      let requestedBytes = 0;
      vi.mocked(fs.open).mockImplementation(async (path, flags, mode) => {
        const handle = await actualFs.open(path, flags, mode);
        if (flags === 'r' && String(path).endsWith('.jsonl')) {
          const read = handle.read.bind(handle);
          vi.spyOn(handle, 'read').mockImplementation((buffer, offset, length, position) => {
            requestedBytes += length ?? 0;
            return read(buffer, offset, length, position);
          });
        }
        return handle;
      });
      expect(await reopened.readCodeModeState(target)).toEqual([{ key: 'value', value: '保留' }]);
      expect(await reopened.readExtensionCheckpoint(target, 'extension', 'key')).toEqual({
        revision: 1,
        value: '保留'
      });
      expect(requestedBytes).toBeGreaterThan(0);
      expect(requestedBytes).toBeLessThan(4096);
      expect(vi.mocked(fs.readFile).mock.calls.map(([path]) => String(path))).not.toContainEqual(
        expect.stringMatching(/\.jsonl$/u)
      );
    }
  );
});

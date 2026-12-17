import { mkdtemp, open, rename, readFile, rm, stat, unlink, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi, afterEach } from 'vitest';
import { openAgentSessionCatalog } from '../../src/sdk/session-catalog.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import { activeSessionDirectory } from '../support/jsonl-session-path.js';

vi.mock('node:fs/promises', { spy: true });
afterEach(() => vi.restoreAllMocks());
const policy = { maxBytes: 12_000, retainBytes: 5_000 };
async function fixture(cleanup: (action: () => Promise<void>) => void) {
  const home = await mkdtemp(join(tmpdir(), 'mar-history-prune-'));
  const store = await JsonlSessionStore.open(home);
  const { id } = await store.createSession({ workspace: home, title: 'Persistent title' });
  const catalog = await openAgentSessionCatalog({ sessionStore: store });
  cleanup(async () => {
    await catalog.close();
    await store.close();
    await rm(home, { recursive: true, force: true });
  });
  const user = (turnId: string, prompt: string, images?: unknown) =>
    store.append(id, {
      type: 'turn.user',
      turnId,
      executionId: turnId,
      payload: { prompt, images }
    });
  const prune = () => catalog.pruneSessionHistory(id, policy);
  return { store, home, id, catalog, user, prune };
}

it('does not mutate short histories, unsafe cuts or active sessions', async ({
  onTestFinished
}) => {
  const { catalog, id, user, prune, store } = await fixture(onTestFinished);
  await expect(
    catalog.pruneSessionHistory(id, { maxBytes: 10, retainBytes: 10 })
  ).rejects.toMatchObject({ code: 'MAR_AGENT_SESSION_INPUT_INVALID' });
  vi.mocked(open).mockClear();
  vi.mocked(readFile).mockClear();
  expect(await prune()).toMatchObject({ pruned: false, reason: 'below_threshold' });
  const reads = [...vi.mocked(open).mock.calls, ...vi.mocked(readFile).mock.calls].map((args) =>
    String(args[0])
  );
  expect(reads.some((file) => file.endsWith('.jsonl'))).toBe(false);
  await user('a', 'x'.repeat(15_000));
  await store.append(id, { type: 'compact.prepared', payload: { summary: 'Not installed' } });
  expect(await prune()).toMatchObject({ pruned: false, reason: 'no_eligible_boundary' });
  await store.compact(id, { summary: 'Too recent' });
  expect(await prune()).toMatchObject({ pruned: false, reason: 'no_eligible_boundary' });
  await user('b', 'y'.repeat(4000));
  const release = await store.acquireSessionLease(id);
  try {
    await expect(prune()).rejects.toMatchObject({ code: 'MAR_AGENT_SESSION_LOCKED' });
  } finally {
    await release();
  }
  expect((await catalog.history(id)).entries).toHaveLength(2);
});

it('keeps the closest recoverable checkpoint, stable identities, shared resources and counts across reopen', async ({
  onTestFinished
}) => {
  const { store, id, home, catalog, user, prune } = await fixture(onTestFinished);
  const images = await store.persistInputImages(
    id,
    ['old', 'shared'].map((name) => ({
      name: name + '.png',
      mimeType: 'image/png',
      dataBase64: Buffer.from(name).toString('base64')
    }))
  );
  await user('a', 'removed'.repeat(2500), images);
  await store.compact(id, { summary: 'Older' });
  await user('b', 'x'.repeat(4000));
  await store.commitCodeModeState(id, [{ operation: 'set', key: 'n', value: 42 }], {
    turnId: 'b',
    executionId: 'b'
  });
  const checkpoint = await store.compact(id, { summary: 'Selected' });
  const kept = await user('c', 'y'.repeat(3500), [images[1]]);
  await store.compact(id, { summary: 'Latest' });
  expect(
    await catalog.pruneSessionHistory(id, { ...policy, requiredClientMessageId: 'older' })
  ).toMatchObject({ pruned: false, reason: 'no_eligible_boundary' });
  const before = await store.getSession(id);
  const directory = await activeSessionDirectory(home, id);
  const log = join(directory, 'events-000001.jsonl');
  const size = (await stat(log)).size;
  const result = await prune();
  expect(result).toMatchObject({
    pruned: true,
    previousBytes: size,
    retainedBytes: (await stat(log)).size,
    removedResourceCount: 1
  });
  expect(await readFile(log, 'utf8')).not.toContain('removed');
  expect(await store.getSession(id)).toEqual(before);
  expect((await store.readPage(id, {})).records[1]?.recordId).toBe(checkpoint.recordId);
  expect(await catalog.history(id)).toMatchObject({
    pruned: true,
    entries: [{ historyRecordId: kept.recordId, sequence: kept.sequence }]
  });
  expect(await catalog.history(id, { limit: 1 })).not.toHaveProperty('pruned');
  expect(await prune()).toMatchObject({ pruned: false, reason: 'below_threshold' });
  await store.close();
  const cold = await JsonlSessionStore.open(home);
  try {
    expect(await cold.userTurnCount(id)).toBe(3);
    expect(await cold.readCodeModeState(id)).toEqual([{ key: 'n', value: 42 }]);
    expect(
      (await cold.readInputImage(id, { sequence: kept.sequence, imageIndex: 0 }))?.dataBase64
    ).toBe(Buffer.from('shared').toString('base64'));
    await expect(
      stat(join(directory, 'resources', images[0]!.resourceId + '.bin'))
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await cold.append(id, {
      type: 'turn.user',
      turnId: 'd',
      executionId: 'd',
      payload: { prompt: 'new' }
    });
    expect(await cold.userTurnCount(id)).toBe(4);
    await cold.rollbackSession(id, { boundaryTurnId: 'c' });
    expect(await cold.userTurnCount(id)).toBe(3);
    expect((await cold.readExecutionState(id)).contextRecords[0]?.recordId).toBe(
      checkpoint.recordId
    );
  } finally {
    await cold.close();
  }
});

it('allows pruning a new suffix after rollback to the pruned creation record', async ({
  onTestFinished
}) => {
  const { store, id, user, prune } = await fixture(onTestFinished);
  await user('first', 'a'.repeat(15000));
  await user('second', 'b');
  await store.compact(id, { summary: 'first boundary' });
  await user('third', 'c'.repeat(4000));
  expect((await prune()).pruned).toBe(true);
  await store.rollbackSession(id, { boundaryTurnId: null });
  await user('replacement', 'd'.repeat(15000));
  const checkpoint = await store.compact(id, { summary: 'new boundary' });
  await user('latest', 'e'.repeat(4000));
  expect((await prune()).pruned).toBe(true);
  expect((await store.read(id))[1]?.recordId).toBe(checkpoint.recordId);
  expect(await store.userTurnCount(id)).toBe(4);
});

it('reuses intact suffix segments and never opens discarded middle segments or resource bodies', async ({
  onTestFinished
}) => {
  const { store, home, id, prune, user } = await fixture(onTestFinished);
  const directory = await activeSessionDirectory(home, id);
  const segment = (n: number) => join(directory, `events-00000${n}.jsonl`);
  const release = await store.acquireSessionLease(id);
  try {
    await user('first', '1'.repeat(500));
    await user('second', '2'.repeat(16 * 1024 * 1024));
    await user('third', '3'.repeat(16 * 1024 * 1024));
    await store.compact(id, { summary: 'Standalone' });
    await user('fourth', '4'.repeat(4200));
  } finally {
    await release();
  }
  const original = await stat(segment(4));
  vi.mocked(open).mockClear();
  vi.mocked(readFile).mockClear();
  expect((await prune()).pruned).toBe(true);
  const reads = [...vi.mocked(open).mock.calls, ...vi.mocked(readFile).mock.calls].map((args) =>
    String(args[0])
  );
  expect(reads).not.toContain(segment(2));
  expect(reads).not.toContain(segment(3));
  expect(reads.some((path) => path.endsWith('.bin'))).toBe(false);
  expect((await stat(segment(4))).ino).toBe(original.ino);
  expect(await store.userTurnCount(id)).toBe(4);
  expect((await store.readExecutionState(id)).contextRecords.map((r) => r.type)).toEqual([
    'compact.completed',
    'turn.user'
  ]);
  await store.compact(id, { summary: 'Repeat' });
  await user('fifth', '5'.repeat(8400));
  expect((await prune()).pruned).toBe(true);
  expect(await store.userTurnCount(id)).toBe(5);
  expect((await store.read(id)).map((r) => r.type)).toEqual([
    'session.created',
    'compact.completed',
    'turn.user'
  ]);
});

it('excludes a checkpoint exactly at the byte limit but accepts one byte more budget', async ({
  onTestFinished
}) => {
  const { store, home, id, user, catalog } = await fixture(onTestFinished);
  await user('old', 'x'.repeat(15000));
  const segment = join(await activeSessionDirectory(home, id), 'events-000001.jsonl');
  const offset = (await stat(segment)).size;
  const checkpoint = await store.compact(id, { summary: 'cut' });
  await user('new', '界'.repeat(1500));
  const bytes = (await stat(segment)).size - offset;
  const options = { maxBytes: bytes, retainBytes: bytes - 1 };
  expect(await catalog.pruneSessionHistory(id, options)).toMatchObject({
    pruned: false,
    reason: 'no_eligible_boundary'
  });
  expect(await catalog.pruneSessionHistory(id, { ...options, maxBytes: bytes + 1 })).toMatchObject({
    pruned: true
  });
  expect((await store.read(id))[1]?.recordId).toBe(checkpoint.recordId);
});

it('bounds the reverse scan inside a segment even without an eligible checkpoint', async ({
  onTestFinished
}) => {
  const { store, home, id, user, prune } = await fixture(onTestFinished);
  await user('old', 'x'.repeat(2 * 1024 * 1024));
  await store.compact(id, { summary: 'Too recent' });
  const segment = join(await activeSessionDirectory(home, id), 'events-000001.jsonl');
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let bytes = 0;
  vi.mocked(open).mockImplementation(async (...args) => {
    const handle = await fs.open(...args);
    if (args[0] === segment) {
      const read = handle.read.bind(handle);
      vi.spyOn(handle, 'read').mockImplementation(async (...params) => {
        const result = await read(...params);
        bytes += result.bytesRead;
        return result;
      });
    }
    return handle;
  });
  expect(await prune()).toMatchObject({ pruned: false, reason: 'no_eligible_boundary' });
  expect(bytes).toBeGreaterThan(0);
  expect(bytes).toBeLessThanOrEqual(policy.maxBytes + 1);
});

it('refuses to publish a suffix when the locked segment ends before its indexed size', async ({
  onTestFinished
}) => {
  const { store, home, id, user, prune } = await fixture(onTestFinished);
  await user('old', 'x'.repeat(15000));
  await store.compact(id, { summary: 'cut' });
  await user('kept', 'y'.repeat(4000));
  const segment = join(await activeSessionDirectory(home, id), 'events-000001.jsonl');
  const cutoff = (await stat(segment)).size;
  await user('last', 'must survive');
  const original = await readFile(segment);
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(open).mockImplementation(async (...args) => {
    const handle = await fs.open(...args);
    if (args[0] === segment) {
      const read = handle.read.bind(handle);
      // Leave the one-byte writer admission probe intact, then drop the final row.
      const missing = original.length - cutoff;
      vi.spyOn(handle, 'read').mockImplementation(async (...params) => {
        const result = await read(...params);
        if (result.bytesRead <= 1) return result;
        return { ...result, bytesRead: Math.max(0, result.bytesRead - missing) };
      });
    }
    return handle;
  });
  await expect(prune()).rejects.toMatchObject({ code: 'MAR_AGENT_SESSION_CORRUPT' });
  expect(await readFile(segment)).toEqual(original);
});

it('recovers a committed prune after interrupted resource cleanup without restoring the prefix', async ({
  onTestFinished
}) => {
  const { store, home, id, prune, user } = await fixture(onTestFinished);
  const old = await store.persistInputImages(id, [
    { name: 'image.png', mimeType: 'image/png', dataBase64: 'YWJj' }
  ]);
  await user('old', 'x'.repeat(15000), old);
  await store.compact(id, { summary: 'keep' });
  await user('new', 'y'.repeat(4000));
  const directory = await activeSessionDirectory(home, id);
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(unlink).mockImplementation(async (path) => {
    if (String(path).endsWith('.rollback-trash')) throw new Error('cleanup fault');
    return fs.unlink(path);
  });
  await expect(prune()).rejects.toThrow('cleanup fault');
  vi.mocked(unlink).mockRestore();
  const release = await store.acquireSessionLease(id);
  await release();
  expect(await readdir(join(directory, 'resources'))).toEqual([]);
  expect((await store.read(id)).map((record) => record.type)).toEqual([
    'session.created',
    'compact.completed',
    'turn.user'
  ]);
});

it('restores staged logs and resource references when index publication fails', async ({
  onTestFinished
}) => {
  const { store, home, id, prune, user } = await fixture(onTestFinished);
  const images = await store.persistInputImages(id, [
    { name: 'a.png', mimeType: 'image/png', dataBase64: 'YWJj' }
  ]);
  const first = await user('a', 'a'.repeat(15000), images);
  await store.compact(id, { summary: 'checkpoint' });
  await user('b', 'b'.repeat(5000));
  const initial = await store.read(id);
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const index = join(home, '.mar', 'agent', 'sessions', 'index.json');
  let failed = false;
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (!failed && to === index) {
      failed = true;
      throw new Error('prune index fault');
    }
    return fs.rename(from, to);
  });
  await expect(prune()).rejects.toThrow('prune index fault');
  expect(failed).toBe(true);
  expect(await store.read(id)).toEqual(initial);
  expect(
    (await store.readInputImage(id, { sequence: first.sequence, imageIndex: 0 }))?.dataBase64
  ).toBe('YWJj');
  expect((await prune()).pruned).toBe(true);
});

it('forks a checkpoint whose input identities and image are now private to the retained snapshot', async ({
  onTestFinished
}) => {
  const { store, id, prune, user, catalog } = await fixture(onTestFinished);
  await user('long', 'z'.repeat(14_000));
  const images = await store.persistInputImages(id, [
    { name: 'snapshot.png', mimeType: 'image/png', dataBase64: 'YWJj' }
  ]);
  const payload = { prompt: 'deferred', deferred: true, images };
  const receipt = await store.append(id, {
    type: 'turn.user',
    turnId: 'old',
    executionId: 'old',
    payload
  });
  const pending = await store.append(id, {
    type: 'turn.user',
    turnId: 'old',
    executionId: 'old',
    payload: { prompt: 'pending', deferred: true }
  });
  // Exercise the stored input binding in addition to the public model message fields.
  const deferredContext = {
    role: 'user' as const,
    content: 'deferred',
    inputRef: receipt.recordId,
    input: payload
  };
  await store.compact(id, {
    summary: 'seed',
    retainedModelContext: [deferredContext],
    pendingInputs: [pending]
  });
  await store.append(id, {
    type: 'turn.user',
    turnId: 'new',
    executionId: 'new',
    payload: { clientMessageId: 'must-keep', prompt: 'new'.repeat(1250) }
  });
  await store.append(id, {
    type: 'execution.completed',
    turnId: 'new',
    executionId: 'new',
    payload: {}
  });
  expect(
    await catalog.pruneSessionHistory(id, { ...policy, requiredClientMessageId: 'must-keep' })
  ).toMatchObject({ pruned: true, removedResourceCount: 0 });
  const fork = await store.forkSession(id, { boundaryTurnId: 'new', title: 'Fork' });
  const records = await store.read(fork.id);
  expect(records.filter((r) => r.type === 'turn.user')).toHaveLength(1);
  const snapshot = records[1]!.payload as {
    retainedModelContext: { inputRef: string }[];
    pendingInputs: { recordId: string }[];
  };
  expect(snapshot.retainedModelContext[0]!.inputRef).not.toBe(receipt.recordId);
  expect(snapshot.pendingInputs[0]!.recordId).not.toBe(pending.recordId);
  expect(await store.readResource(fork.id, images[0]!.resourceId)).toMatchObject({
    dataBase64: 'YWJj'
  });
  expect(await catalog.history(fork.id)).toMatchObject({ pruned: true });
  expect(await store.userTurnCount(fork.id)).toBe(4);
  await expect(
    store.forkSession(id, { boundaryTurnId: 'old', title: 'gone' })
  ).rejects.toMatchObject({ code: 'MAR_AGENT_REWIND_TARGET_INVALID' });
  await catalog.clear(id);
  expect(await catalog.history(id)).not.toHaveProperty('pruned');
  expect(await store.userTurnCount(id)).toBe(0);
});

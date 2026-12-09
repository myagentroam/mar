import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { continuationMessage } from '../../src/runtime/compaction/history.js';
import { environmentContextUpdate } from '../../src/runtime/context/environment.js';
import { countModelTokens } from '../../src/runtime/token-budget.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import { openAgentSessionCatalog } from '../../src/sdk/session-catalog.js';

const homes: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'mar-gc-count-'));
  homes.push(home);
  const store = await JsonlSessionStore.open(home);
  const session = await store.createSession({ workspace: home });
  await recordUsage(store, session.id);
  return { home, store, id: session.id };
}

async function recordUsage(
  store: JsonlSessionStore,
  id: string,
  tokens = 500,
  options: { contextInputTokens?: number; purpose?: 'compact' } = {}
) {
  return store.append(id, {
    type: 'usage.updated',
    payload: {
      type: 'usage.updated',
      eventId: 'usage',
      sequence: 1,
      timestamp: new Date().toISOString(),
      sessionId: id,
      executionId: 'execution',
      inputTokens: tokens,
      ...options
    }
  });
}

async function recordGc(
  store: JsonlSessionStore,
  id: string,
  generation: number,
  before: number,
  after?: number
) {
  const usage = await recordUsage(store, id, before);
  await store.append(id, {
    type: 'context.gc.completed',
    payload: {
      generation,
      trigger: { usageSequence: usage.sequence, contextInputTokens: before, modelId: 'model' },
      metrics: { reclaimedTokens: 99999 }
    }
  });
  if (after !== undefined) await recordUsage(store, id, after);
}

async function gcCount(store: JsonlSessionStore, id: string) {
  return (await gcUsage(store, id))?.gcCount;
}

async function gcUsage(store: JsonlSessionStore, id: string) {
  const catalog = await openAgentSessionCatalog({ sessionStore: store });
  try {
    return await catalog.contextUsage(id);
  } finally {
    await catalog.close();
  }
}

describe('Session GC count', () => {
  it('estimates the installed Compact context until a new ordinary request reports input usage', async () => {
    const { store, id } = await fixture();
    await recordGc(store, id, 1, 5000, 3800);
    const summary = 'Retain the current task facts.';
    const environment = { platform: 'linux', workspace: '/workspace' };
    const args = { path: 'source.txt' };
    const result = 'The retained result seen by the model.';
    const user = '继续当前任务';
    const expected = {
      inputTokens: [
        continuationMessage(summary),
        environmentContextUpdate(environment)!.content,
        JSON.stringify(args),
        result,
        user
      ].reduce((total, text) => total + countModelTokens(text), 0),
      gcCount: 0,
      gcReclaimedTokens: 0
    };
    try {
      await store.compact(id, {
        executionId: 'execution',
        summary,
        environment,
        retainedModelContext: [
          { role: 'tool_call', name: 'read', callId: 'call', content: '', arguments: args },
          { role: 'tool', callId: 'call', content: result },
          { role: 'user', content: user },
          { role: 'user', contextKind: 'private', content: 'not part of restored model context' }
        ]
      });
      // The durable checkpoint is sufficient even if publication was interrupted.
      expect(await gcUsage(store, id)).toEqual(expected);
      await store.append(id, {
        type: 'context.compacted',
        executionId: 'execution',
        payload: {
          type: 'context.compacted',
          eventId: 'installed',
          sequence: 2,
          timestamp: new Date().toISOString(),
          sessionId: id,
          executionId: 'execution',
          retainedContext: true
        }
      });
      await recordUsage(store, id, 9000, { purpose: 'compact' });
      expect(await gcUsage(store, id)).toEqual(expected);
      await recordUsage(store, id, 120, { contextInputTokens: 240 });
      expect(await gcUsage(store, id)).toEqual({ ...expected, inputTokens: 240 });
    } finally {
      await store.close();
    }
  });

  it('counts only the replayed handoff for a legacy checkpoint after reopening the store', async () => {
    const { home, store, id } = await fixture();
    const original = 'Original user request';
    const handoff = 'Already wrapped handoff';
    try {
      await store.compact(id, {
        summary: 'Do not count this second copy of the legacy handoff.',
        replacementHistory: [
          { role: 'user', kind: 'user_input', content: original },
          { role: 'user', kind: 'summary', content: handoff }
        ]
      });
    } finally {
      await store.close();
    }
    const catalog = await openAgentSessionCatalog({ homeDirectory: home });
    try {
      expect(await catalog.contextUsage(id)).toEqual({
        inputTokens: countModelTokens(original) + countModelTokens(handoff),
        gcCount: 0,
        gcReclaimedTokens: 0
      });
    } finally {
      await catalog.close();
    }
  });

  it('does not reuse an earlier execution checkpoint for an event-only Compact', async () => {
    const { store, id } = await fixture();
    try {
      await store.compact(id, { executionId: 'execution', summary: 'Earlier Compact.' });
      await store.append(id, {
        type: 'context.compacted',
        executionId: 'legacy-execution',
        payload: {
          type: 'context.compacted',
          eventId: 'legacy-completion',
          sequence: 1,
          timestamp: new Date().toISOString(),
          sessionId: id,
          executionId: 'legacy-execution',
          retainedContext: true
        }
      });
      expect(await gcUsage(store, id)).toBeUndefined();
    } finally {
      await store.close();
    }
  });

  it('reuses settled GC totals across repeated reads and ordinary input updates', async () => {
    const { store, id } = await fixture();
    await recordGc(store, id, 1, 5000, 3800);
    for (let i = 0; i < 24; i++)
      await store.append(id, { type: 'tool.result', payload: { content: `output ${i}` } });
    await recordUsage(store, id, 3000);
    const read = store.readPage.bind(store);
    const pages = vi
      .spyOn(store, 'readPage')
      .mockImplementation((sessionId, options) => read(sessionId, { ...options, limit: 2 }));
    const catalog = await openAgentSessionCatalog({ sessionStore: store });
    try {
      const expected = { inputTokens: 3000, gcCount: 1, gcReclaimedTokens: 1200 };
      expect(await catalog.contextUsage(id)).toEqual(expected);
      expect(pages.mock.calls.length).toBeGreaterThan(10);
      pages.mockClear();
      expect(await catalog.contextUsage(id)).toEqual(expected);
      expect(pages).toHaveBeenCalledTimes(1);
      pages.mockClear();
      for (const tokens of [2900, 2800, 2700, 2600, 2500]) await recordUsage(store, id, tokens);
      expect(await catalog.contextUsage(id)).toEqual({ ...expected, inputTokens: 2500 });
      expect(pages.mock.calls.length).toBeLessThanOrEqual(4);
    } finally {
      await catalog.close();
      await store.close();
    }
  });

  it('refreshes pending GC input updates without making unavailable totals a hot scan', async () => {
    const { store, id } = await fixture();
    await recordGc(store, id, 1, 5000);
    const catalog = await openAgentSessionCatalog({ sessionStore: store });
    try {
      expect(await catalog.contextUsage(id)).toEqual({ inputTokens: 5000, gcCount: 1 });
      await store.append(id, {
        type: 'model.attempt',
        payload: { purpose: 'EXECUTION', state: 'STARTED', requestId: 'post-gc' }
      });
      await recordUsage(store, id, 4000);
      expect((await catalog.contextUsage(id))?.gcReclaimedTokens).toBe(1000);
      await recordUsage(store, id, 3800);
      expect((await catalog.contextUsage(id))?.gcReclaimedTokens).toBe(1200);
      await store.append(id, {
        type: 'model.attempt',
        payload: { purpose: 'EXECUTION', state: 'SUCCEEDED', requestId: 'post-gc' }
      });
      expect((await catalog.contextUsage(id))?.gcReclaimedTokens).toBe(1200);
      await store.append(id, {
        type: 'model.attempt',
        payload: { purpose: 'EXECUTION', state: 'STARTED', requestId: 'later' }
      });
      await recordUsage(store, id, 2000);
      expect(await catalog.contextUsage(id)).toEqual({
        inputTokens: 2000,
        gcCount: 1,
        gcReclaimedTokens: 1200
      });
      await store.append(id, { type: 'context.gc.completed', payload: { generation: 2 } });
      expect((await catalog.contextUsage(id))?.gcReclaimedTokens).toBeUndefined();
      const read = store.readPage.bind(store);
      const pages = vi
        .spyOn(store, 'readPage')
        .mockImplementation((sessionId, options) => read(sessionId, { ...options, limit: 2 }));
      await recordUsage(store, id, 1500);
      expect(await catalog.contextUsage(id)).toEqual({ inputTokens: 1500, gcCount: 2 });
      expect(pages).toHaveBeenCalledTimes(1);
    } finally {
      await catalog.close();
      await store.close();
    }
  });

  it('invalidates warm totals after rollback with reused sequences, Compact, clear and fork', async () => {
    const { store, id } = await fixture();
    await store.append(id, { type: 'turn.user', turnId: 'first', payload: { text: 'First.' } });
    await recordGc(store, id, 1, 5000, 3800);
    const catalog = await openAgentSessionCatalog({ sessionStore: store });
    try {
      expect((await catalog.contextUsage(id))?.gcCount).toBe(1);
      await store.append(id, { type: 'turn.user', turnId: 'second', payload: { text: 'Second.' } });
      await recordGc(store, id, 2, 3000, 2200);
      expect((await catalog.contextUsage(id))?.gcCount).toBe(2);
      const oldTail = (await store.read(id)).at(-1)!;
      await store.rollbackSession(id, { boundaryTurnId: 'second' });
      while ((await store.read(id)).at(-1)!.sequence < oldTail.sequence - 1)
        await store.append(id, { type: 'tool.result', payload: {} });
      const reused = await recordUsage(store, id, 3800);
      expect(reused.sequence).toBe(oldTail.sequence);
      expect(reused.recordId).not.toBe(oldTail.recordId);
      expect(await catalog.contextUsage(id)).toEqual(await gcUsage(store, id));
      expect((await catalog.contextUsage(id))?.gcCount).toBe(1);
      const fork = await catalog.fork(id, { boundaryTurnId: 'first', title: 'Branch' });
      await recordUsage(store, fork.id, 500);
      expect((await catalog.contextUsage(fork.id))?.gcCount).toBe(0);
      await store.compact(id, { summary: 'A new window.' });
      await recordUsage(store, id, 500);
      expect(await catalog.contextUsage(id)).toEqual({
        inputTokens: 500,
        gcCount: 0,
        gcReclaimedTokens: 0
      });
      await recordGc(store, id, 1, 4000, 3000);
      expect((await catalog.contextUsage(id))?.gcReclaimedTokens).toBe(1000);
      await store.clearSession(id);
      await recordUsage(store, id, 500);
      expect(await catalog.contextUsage(id)).toEqual({
        inputTokens: 500,
        gcCount: 0,
        gcReclaimedTokens: 0
      });
    } finally {
      await catalog.close();
      await store.close();
    }
  });

  it('coalesces concurrent reads, recovers read failures, and drains reads before close', async () => {
    const { store, id } = await fixture();
    await recordGc(store, id, 1, 5000, 3800);
    const catalog = await openAgentSessionCatalog({ sessionStore: store });
    const read = store.readPage.bind(store);
    const pages = vi.spyOn(store, 'readPage').mockRejectedValueOnce(new Error('Read failed.'));
    await expect(catalog.contextUsage(id)).rejects.toThrow('Read failed.');
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    pages.mockClear();
    pages.mockImplementationOnce(async (sessionId, options) => {
      await gate;
      return read(sessionId, options);
    });
    const first = catalog.contextUsage(id);
    const second = catalog.contextUsage(id);
    const closing = catalog.close();
    try {
      await expect(catalog.contextUsage(id)).rejects.toMatchObject({ code: 'MAR_AGENT_DISPOSED' });
      release();
      const [a, b] = await Promise.all([first, second]);
      expect(a).toEqual({ inputTokens: 3800, gcCount: 1, gcReclaimedTokens: 1200 });
      expect(b).toEqual(a);
      expect(b).not.toBe(a);
      expect(pages).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await closing;
      await store.close();
    }
  });

  it('keeps warm results identical to cold projection through request retries and usage updates', async () => {
    const { store, id } = await fixture();
    const catalog = await openAgentSessionCatalog({ sessionStore: store });
    const check = async () =>
      expect(await catalog.contextUsage(id)).toEqual(await gcUsage(store, id));
    const attempt = (state: string, requestId: string) =>
      store.append(id, {
        type: 'model.attempt',
        payload: { purpose: 'EXECUTION', state, requestId }
      });
    try {
      await check();
      await recordGc(store, id, 1, 5000);
      await check();
      await attempt('STARTED', 'first');
      await check();
      await recordUsage(store, id, 4100);
      await check();
      await recordUsage(store, id, 3800);
      await check();
      await attempt('FAILED', 'first');
      await check();
      await attempt('STARTED', 'retry');
      await check();
      await recordUsage(store, id, 3500);
      await check();
      await attempt('SUCCEEDED', 'retry');
      await check();
      await recordGc(store, id, 2, 3500);
      await check();
      await attempt('STARTED', 'second');
      await recordUsage(store, id, 2600);
      await check();
      await recordUsage(store, id, 2500, { purpose: 'compact' });
      await check();
      await recordUsage(store, id, 2400);
      await check();
      await attempt('SUCCEEDED', 'second');
      await check();
    } finally {
      await catalog.close();
      await store.close();
    }
  });

  it('sums measured input decreases using the first post-GC usage in the current Compact window', async () => {
    const { home, store, id } = await fixture();
    expect(await gcUsage(store, id)).toEqual({
      inputTokens: 500,
      gcCount: 0,
      gcReclaimedTokens: 0
    });
    await store.append(id, {
      type: 'context.gc.completed',
      payload: { generation: 1, metrics: { reclaimedTokens: 9000 } }
    });
    await store.compact(id, { summary: 'A new statistics window.' });
    await recordGc(store, id, 1, 5000, 3800);
    await recordUsage(store, id, 3000);
    await recordGc(store, id, 2, 3000, 2200);
    await recordUsage(store, id, 1999);
    await store.append(id, { type: 'compact.failed', payload: {} });
    expect(await gcUsage(store, id)).toEqual({
      inputTokens: 1999,
      gcCount: 2,
      gcReclaimedTokens: 2000
    });
    await store.close();
    const reopened = await JsonlSessionStore.open(home);
    expect((await gcUsage(reopened, id))?.gcReclaimedTokens).toBe(2000);
    const summary = 'Reset statistics.';
    await reopened.compact(id, { summary });
    expect(await gcUsage(reopened, id)).toEqual({
      inputTokens: countModelTokens(continuationMessage(summary)),
      gcCount: 0,
      gcReclaimedTokens: 0
    });
    await reopened.close();
  });

  it('does not return partial measurements or fall back to the token estimator', async () => {
    const { store, id } = await fixture();
    await recordGc(store, id, 1, 5000, 3800);
    await store.append(id, {
      type: 'context.gc.completed',
      payload: { generation: 2, metrics: { reclaimedTokens: 800 } }
    });
    await recordUsage(store, id);
    expect(await gcUsage(store, id)).toEqual({ inputTokens: 500, gcCount: 2 });
    await store.close();
  });

  it.each([-1, '800'])('keeps invalid pre-GC usage unknown: %s', async (tokens) => {
    const { store, id } = await fixture();
    await store.append(id, {
      type: 'context.gc.completed',
      payload: {
        generation: 1,
        trigger: { usageSequence: 1, contextInputTokens: tokens },
        metrics: { reclaimedTokens: 99999 }
      }
    });
    await recordUsage(store, id);
    expect(await gcUsage(store, id)).toEqual({ inputTokens: 500, gcCount: 1 });
    await store.close();
  });

  it('waits for real main-request usage, ignores Compact usage, and includes cached input', async () => {
    const { store, id } = await fixture();
    await recordGc(store, id, 1, 5000);
    expect(await gcUsage(store, id)).toEqual({ inputTokens: 5000, gcCount: 1 });
    await recordUsage(store, id, 100, { purpose: 'compact' });
    expect(await gcUsage(store, id)).toEqual({ inputTokens: 5000, gcCount: 1 });
    await recordUsage(store, id, 100, { contextInputTokens: 3800 });
    expect(await gcUsage(store, id)).toEqual({
      inputTokens: 3800,
      gcCount: 1,
      gcReclaimedTokens: 1200
    });
    await store.close();
  });

  it('reports zero net decrease when intervening additions exceed the GC reduction', async () => {
    const { store, id } = await fixture();
    await recordGc(store, id, 1, 500, 600);
    expect(await gcUsage(store, id)).toEqual({
      inputTokens: 600,
      gcCount: 1,
      gcReclaimedTokens: 0
    });
    await store.close();
  });

  it('uses the last input update of the first request rather than an initial streaming placeholder', async () => {
    const { store, id } = await fixture();
    await recordGc(store, id, 1, 5000);
    await store.append(id, {
      type: 'model.attempt',
      payload: { purpose: 'EXECUTION', state: 'STARTED', requestId: 'first-after-gc' }
    });
    await recordUsage(store, id, 0);
    await store.append(id, {
      type: 'model.attempt',
      payload: { purpose: 'COMPACT', state: 'STARTED', requestId: 'background-compact' }
    });
    await recordUsage(store, id, 50, { purpose: 'compact' });
    await recordUsage(store, id, 100, { contextInputTokens: 3800 });
    await store.append(id, {
      type: 'model.attempt',
      payload: { purpose: 'EXECUTION', state: 'SUCCEEDED', requestId: 'first-after-gc' }
    });
    await store.append(id, {
      type: 'model.attempt',
      payload: { purpose: 'EXECUTION', state: 'STARTED', requestId: 'later-request' }
    });
    await recordUsage(store, id, 1000);
    expect(await gcUsage(store, id)).toEqual({
      inputTokens: 1000,
      gcCount: 1,
      gcReclaimedTokens: 1200
    });
    await store.close();
  });

  it.each(['model', 'other'])(
    'does not compare different models across executions: %s',
    async (modelId) => {
      const { store, id } = await fixture();
      await recordGc(store, id, 1, 5000);
      await store.append(id, { type: 'execution.header', payload: { modelId } });
      await recordUsage(store, id, 3800);
      expect(await gcUsage(store, id)).toEqual({
        inputTokens: 3800,
        gcCount: 1,
        ...(modelId === 'model' ? { gcReclaimedTokens: 1200 } : {})
      });
      await store.close();
    }
  );

  it.each(['model', 'other'])(
    'keeps measured model identity when a prior execution has no usage: %s',
    async (modelId) => {
      const { store, id } = await fixture();
      await recordGc(store, id, 1, 5000);
      await store.append(id, {
        type: 'execution.header',
        executionId: 'no-usage',
        payload: { modelId: modelId === 'model' ? 'other' : 'model' }
      });
      for (const state of ['STARTED', 'FAILED'])
        await store.append(id, {
          type: 'model.attempt',
          executionId: 'no-usage',
          payload: { purpose: 'EXECUTION', state, requestId: 'no-usage' }
        });
      await store.append(id, {
        type: 'execution.header',
        executionId: 'measured',
        payload: { modelId }
      });
      await store.append(id, {
        type: 'model.attempt',
        executionId: 'measured',
        payload: { purpose: 'EXECUTION', state: 'STARTED', requestId: 'measured' }
      });
      await store.append(id, {
        type: 'usage.updated',
        executionId: 'measured',
        payload: {
          type: 'usage.updated',
          eventId: 'measured',
          sequence: 1,
          timestamp: new Date().toISOString(),
          sessionId: id,
          executionId: 'measured',
          inputTokens: 3800
        }
      });
      expect(await gcUsage(store, id)).toEqual({
        inputTokens: 3800,
        gcCount: 1,
        ...(modelId === 'model' ? { gcReclaimedTokens: 1200 } : {})
      });
      await store.close();
    }
  );

  it('does not double count consecutive GC checkpoints without intervening measured usage', async () => {
    const { store, id } = await fixture();
    const usage = await recordUsage(store, id, 5000);
    for (const generation of [1, 2])
      await store.append(id, {
        type: 'context.gc.completed',
        payload: {
          generation,
          trigger: { usageSequence: usage.sequence, contextInputTokens: 5000, modelId: 'model' }
        }
      });
    await recordUsage(store, id, 3000);
    expect(await gcUsage(store, id)).toEqual({
      inputTokens: 3000,
      gcCount: 2
    });
    await store.close();
  });
  it('counts only durable completions since the latest Compact and preserves them on reopen', async () => {
    const { home, store, id } = await fixture();
    expect(await gcCount(store, id)).toBe(0);
    await store.append(id, { type: 'context.gc.skipped', payload: {} });
    await store.append(id, { type: 'context.gc.completed', payload: { generation: 1 } });
    await store.append(id, { type: 'compact.failed', payload: {} });
    expect(await gcCount(store, id)).toBe(1);
    await store.compact(id, { summary: 'Continue the task.' });
    expect(await gcCount(store, id)).toBe(0);
    await store.append(id, { type: 'context.gc.completed', payload: { generation: 1 } });
    expect(await gcCount(store, id)).toBe(1);
    await store.close();
    const reopened = await JsonlSessionStore.open(home);
    expect(await gcCount(reopened, id)).toBe(1);
    await reopened.clearSession(id);
    expect(await gcCount(reopened, id)).toBeUndefined();
    await recordUsage(reopened, id);
    expect(await gcCount(reopened, id)).toBe(0);
    await reopened.close();
  });

  it('exposes the full count with bounded usage history, including repeated reads', async () => {
    const { store, id } = await fixture();
    await store.append(id, { type: 'context.gc.completed', payload: { generation: 1 } });
    await store.append(id, {
      type: 'usage.updated',
      payload: {
        type: 'usage.updated',
        eventId: 'usage',
        sequence: 1,
        timestamp: new Date().toISOString(),
        sessionId: id,
        executionId: 'execution',
        inputTokens: 500
      }
    });
    const catalog = await openAgentSessionCatalog({ sessionStore: store });
    const page = vi.spyOn(store, 'readPage');
    const read = vi.spyOn(store, 'read');
    for (let index = 0; index < 2; index++)
      await expect(catalog.contextUsage(id)).resolves.toEqual({ inputTokens: 500, gcCount: 1 });
    expect(page).toHaveBeenCalledTimes(2);
    expect(page).toHaveBeenCalledWith(id, { limit: 1000 });
    expect(read).not.toHaveBeenCalled();
    await catalog.close();
    await store.close();
  });

  it('reads the latest generation across pages without scanning back to Compact or adding index fields', async () => {
    const { home, store, id } = await fixture();
    await store.append(id, { type: 'context.gc.completed', payload: { generation: 1 } });
    await store.compact(id, { summary: 'A new context window.' });
    await recordGc(store, id, 1, 10000, 8800);
    await recordGc(store, id, 2, 8000, 7200);
    await store.append(id, { type: 'tool.result', payload: {} });
    await recordUsage(store, id);
    const history = await store.read(id);
    const page = vi.spyOn(store, 'readPage').mockImplementation(async (_id, input) => {
      const older = history.filter(
        (record) => input?.beforeSequence === undefined || record.sequence < input.beforeSequence
      );
      const records = older.slice(-2);
      return {
        records,
        ...(older.length > records.length ? { previousBeforeSequence: records[0]!.sequence } : {})
      };
    });
    expect(await gcUsage(store, id)).toEqual({
      inputTokens: 500,
      gcCount: 2,
      gcReclaimedTokens: 2000
    });
    expect(page).toHaveBeenCalledTimes(4);
    const index = JSON.parse(
      await readFile(join(home, '.mar', 'agent', 'sessions', 'index.json'), 'utf8')
    );
    expect(index.sessions[0].resume).not.toHaveProperty('gcCount');
    expect(index.sessions[0].resume).not.toHaveProperty('gcReclaimedTokens');
    await store.close();
  });

  it('stops at Compact instead of reusing an older generation', async () => {
    const { store, id } = await fixture();
    await store.append(id, { type: 'context.gc.completed', payload: { generation: 7 } });
    await store.compact(id, { summary: 'A new window.' });
    await recordUsage(store, id);
    expect(await gcCount(store, id)).toBe(0);
    await store.close();
  });

  it('recomputes retained history on rollback and excludes inherited checkpoints on forks', async () => {
    const { store, id } = await fixture();
    await store.append(id, { type: 'turn.user', turnId: 'first', payload: { prompt: 'First' } });
    await recordGc(store, id, 1, 5000, 3800);
    await store.append(id, { type: 'turn.user', turnId: 'second', payload: { prompt: 'Second' } });
    await recordGc(store, id, 2, 3000, 2200);
    const fork = await store.forkSession(id, { boundaryTurnId: 'second', title: 'Branch' });
    await recordUsage(store, fork.id);
    expect(await gcUsage(store, fork.id)).toEqual({
      inputTokens: 500,
      gcCount: 0,
      gcReclaimedTokens: 0
    });
    expect(await gcUsage(store, id)).toEqual({
      inputTokens: 2200,
      gcCount: 2,
      gcReclaimedTokens: 2000
    });
    await store.rollbackSession(id, { boundaryTurnId: 'second' });
    expect(await gcUsage(store, id)).toEqual({
      inputTokens: 3800,
      gcCount: 1,
      gcReclaimedTokens: 1200
    });
    await store.close();
  });
});

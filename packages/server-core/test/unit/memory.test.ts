import { applyMemoryPatch } from '../../src/memory/memory-patch.js';
import { MemoryDreaming } from '../../src/memory/memory-dreaming.js';
import { MemoryRuntime } from '../../src/memory/memory-runtime.js';
import { MemoryCipher } from '../../src/memory/memory-cipher.js';
import { MemoryService } from '../../src/memory/memory-service.js';
import { describe, expect, it, vi } from 'vitest';
import {
  keywords,
  rankCues,
  reviewCandidates,
  resolveDream,
  type MemoryCue
} from '../../src/memory/memory-cues.js';

const cue = (id: string, terms: string[], time = 1): MemoryCue => ({
  id,
  keywords: terms,
  content: id,
  occurredAt: time,
  reviewedAt: time,
  messages: [id],
  nodeId: 'node',
  conversationId: 'chat'
});
const a = cue('a', ['gc', 'c++', 'prompt cache']);
const b = cue('b', ['gc', 'context'], 2);
const c = cue('c', ['context'], 3);
const batch = {
  messages: [{ id: 'm', role: 'user' as const, text: 'Use GC', time: 42 }],
  candidates: [a, b],
  remaining: 0
};
const add = { updateSummary: false, content: 'Use GC', keywords: ['GC', 'gc'], messages: [1] };
const empty = { cues: [], retire: [] };

describe('Personal memory', () => {
  it('keeps technical phrases whole and scores only matching terms once', () => {
    expect(keywords([' GC ', 'ＧＣ', 'C++', 'Prompt  Cache', '   '])).toEqual(a.keywords);
    expect(rankCues([a, b, c], ['GC', 'gc', 'c++'])).toEqual([a, b]);
    expect(rankCues([a, b, c], ['GC'])).toEqual([b, a]);
    expect(rankCues([a, b, c], ['prompt'])).toEqual([]);
    expect(rankCues([], ['gc'])).toEqual([]);
  });
  it('reserves space for the oldest unreviewed items even on a popular topic', () => {
    const list = [c, ...Array.from({ length: 40 }, (_, i) => cue(String(i), ['gc'], i + 10))];
    const result = reviewCandidates(list, 'GC');
    expect(result).toHaveLength(30);
    expect(result).toContain(c);
    expect(new Set(result).size).toBe(30);
  });
  it('resolves batch-local references without trusting model IDs or counting duplicate retirements', () => {
    expect(resolveDream({ ...empty, cues: [add], retire: [1] }, batch)).toMatchObject({
      retire: ['a'],
      create: [{ messages: ['m'], occurredAt: 42, keywords: ['gc'] }]
    });
    for (const invalid of [
      undefined,
      {},
      { ...empty, cues: [add, add], retire: [1] },
      { ...empty, retire: [1, 1] },
      { ...empty, retire: [3] },
      { ...empty, retire: [1], cues: [{ ...add, messages: [2] }] },
      { ...empty, retire: [1], cues: [{ candidate: 1, content: 'x', keywords: ['a'] }] }
    ])
      expect(() => resolveDream(invalid, batch)).toThrow();
  });
  it('distinguishes unchanged from an invalid result and preserves source on rewrite', () => {
    expect(resolveDream(empty, batch)).toEqual({
      profile: [],
      create: [],
      update: [],
      retire: []
    });
    expect(
      resolveDream(
        { ...empty, cues: [{ candidate: 1, content: 'Updated', keywords: ['C++'] }] },
        batch
      ).update
    ).toEqual([{ ...a, content: 'Updated', keywords: ['c++'] }]);
  });
});

it('binds randomized memory ciphertext to the owner, field and application key', () => {
  const cipher = new MemoryCipher(Buffer.alloc(32, 1));
  const value = 'private memory content';
  const encrypted = cipher.seal(1, 'summary', value);
  expect(encrypted.includes(value)).toBe(false);
  expect(cipher.seal(1, 'summary', value)).not.toEqual(encrypted);
  expect(cipher.open(1, 'summary', encrypted)).toBe(value);
  expect(() => cipher.open(2, 'summary', encrypted)).toThrow('MEMORY_DECRYPTION_FAILED');
  expect(() => cipher.open(1, 'cue:a', encrypted)).toThrow('MEMORY_DECRYPTION_FAILED');
  expect(() => new MemoryCipher(Buffer.alloc(32, 2)).open(1, 'summary', encrypted)).toThrow(
    'MEMORY_DECRYPTION_FAILED'
  );
  encrypted[28] = encrypted[28]! ^ 1;
  expect(() => cipher.open(1, 'summary', encrypted)).toThrow('MEMORY_DECRYPTION_FAILED');
});

it('keeps a personal summary intact when the configured model is unavailable', async () => {
  const pool = {
    execute: vi.fn(async () => [
      [{ setting_value: { enabled: true, modelId: 'model', reasoningEffort: 'low' } }]
    ])
  };
  const service = new MemoryService(pool as never, Buffer.alloc(32, 7), {
    canUseModel: async () => true,
    readModel: async () => ({ enabled: false })
  } as never);
  vi.spyOn(service.store, 'read').mockResolvedValue({ summary: 'unchanged', revision: 3 });
  const commit = vi.spyOn(service.store, 'commit');
  await expect(service.revise(1, 3, 'update')).rejects.toMatchObject({
    code: 'MEMORY_MODEL_UNAVAILABLE'
  });
  expect(commit).not.toHaveBeenCalled();
});

it('requires exactly one structured memory response and never retries a malformed result', async () => {
  const call = { name: 'submit_cues', arguments: empty };
  for (const toolCalls of [
    [],
    [call, call],
    [{ ...call, name: 'other' }],
    [{ ...call, arguments: { summary: null } }],
    [call]
  ]) {
    const generate = vi.fn(async () => ({ text: 'plain', toolCalls }));
    const dream = new MemoryDreaming({ generate } as never);
    const result = dream.learn(
      1,
      'model',
      new AbortController().signal,
      'summary',
      {
        remaining: 2,
        candidates: [],
        messages: [{ id: 'r', role: 'user', time: 1, text: 'test' }]
      },
      'low'
    );
    if (toolCalls[0] === call && toolCalls.length === 1)
      await expect(result).resolves.toMatchObject({ summary: null, create: [], retire: [] });
    else await expect(result).rejects.toThrow();
    expect(generate).toHaveBeenCalledTimes(1);
  }
});
it('aborts late results across disable and re-enable and skips inference on a filtered batch', async () => {
  const db = {
    execute: vi.fn(async () => [{ affectedRows: 1 }]),
    beginTransaction: vi.fn(),
    commit: vi.fn(),
    release: vi.fn(),
    query: vi.fn()
  };
  const pool = { ...db, getConnection: async () => db };
  const memory = new MemoryService(pool as never, Buffer.alloc(32, 7), {} as never);
  const old = memory.signal;
  await memory.configure({ enabled: false, modelId: null, reasoningEffort: null });
  await memory.configure({ enabled: true, modelId: 'm', reasoningEffort: 'low' });
  expect(old.aborted).toBe(true);
  expect(memory.signal.aborted).toBe(false);
  const runtime = new MemoryRuntime(memory, {
    read: async () => ({ messages: [], position: 'end' })
  });
  const learn = vi.spyOn(memory.dream, 'learn');
  const commit = vi
    .spyOn(memory.store, 'commit')
    .mockResolvedValue({ summary: 'before', revision: 1 });
  vi.spyOn(memory.store, 'read').mockResolvedValue({ summary: 'before', revision: 1 });
  vi.spyOn(memory.store, 'bodies').mockResolvedValue([]);
  const source = {
    userId: 1,
    nodeId: 'n',
    conversationId: 'c',
    progressId: 'p',
    position: '#start:end',
    upper: 'end'
  };
  await expect(runtime.learn(source, 'm', old, 'low')).rejects.toThrow();
  expect(commit).not.toHaveBeenCalled();
  await runtime.learn(source, 'm', memory.signal, 'low');
  expect(commit).toHaveBeenCalledOnce();
  expect(learn).not.toHaveBeenCalled();
});

describe('Memory document', () => {
  const wrap = (body: string) => ({ patch: '*** Begin Patch\n' + body + '\n*** End Patch' });
  it('requires matching hunks for updates, replacement and clearing', () => {
    expect(applyMemoryPatch('', wrap('*** Add File: memory.md\n+A'))).toBe('A');
    expect(applyMemoryPatch('A\nB', wrap('*** Update File: memory.md\n@@\n-A\n+C'))).toBe('C\nB');
    expect(applyMemoryPatch('A\nB', wrap('*** Update File: memory.md\n@@\n-A\n-B\n+C'))).toBe('C');
    expect(applyMemoryPatch('A', wrap('*** Update File: memory.md\n@@\n-A'))).toBe('');
    expect(applyMemoryPatch('A', { patch: null })).toBeNull();
    for (const bad of [
      { summary: 'replace' },
      { patch: 'replace' },
      wrap('*** Add File: memory.md\n+B'),
      wrap('*** Delete File: memory.md'),
      wrap('*** Update File: other\n@@\n-A'),
      wrap('*** Update File: memory.md\n@@\n-X'),
      wrap('*** Update File: memory.md\n@@\n-A\n+' + 'x'.repeat(16001))
    ])
      expect(() => applyMemoryPatch('A', bad)).toThrow();
    expect(() => applyMemoryPatch('A\nA', wrap('*** Update File: memory.md\n@@\n-A'))).toThrow();
  });
});

it('uses only fresh evidence for patches, even when the cue index is full', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce({
      toolCalls: [
        { name: 'submit_cues', arguments: { cues: [{ ...add, updateSummary: true }], retire: [] } }
      ]
    })
    .mockResolvedValueOnce({
      toolCalls: [
        {
          name: 'submit_patch',
          arguments: {
            patch: '*** Begin Patch\n*** Update File: memory.md\n@@\n-old\n+GC\n*** End Patch'
          }
        }
      ]
    });
  const dream = new MemoryDreaming({ generate });
  const result = await dream.learn(1, 'm', new AbortController().signal, 'old\nkeep', batch, 'low');
  expect(result).toEqual({ summary: 'GC\nkeep', create: [], update: [], retire: [] });
  expect(generate).toHaveBeenCalledTimes(2);
  expect(JSON.parse(generate.mock.calls[1]![2].messages[0].content)).toEqual({
    current: 'old\nkeep',
    profile: [{ content: 'Use GC', evidence: [1] }],
    evidence: [{ number: 1, text: 'Use GC' }]
  });
  expect(() =>
    resolveDream(
      {
        ...empty,
        cues: [{ content: 'old', keywords: ['old'], candidate: 1, updateSummary: true }]
      },
      batch
    )
  ).toThrow();
});

it('does not submit a partial batch when the profile stage returns a raw replacement', async () => {
  const memory = new MemoryService({} as never, Buffer.alloc(32, 7), {} as never);
  const generate = vi
    .fn()
    .mockResolvedValueOnce({
      toolCalls: [
        { name: 'submit_cues', arguments: { cues: [{ ...add, updateSummary: true }], retire: [] } }
      ]
    })
    .mockResolvedValueOnce({
      toolCalls: [{ name: 'submit_patch', arguments: { summary: 'replacement' } }]
    });
  const dream = new MemoryDreaming({ generate });
  vi.spyOn(memory.dream, 'learn').mockImplementation(dream.learn.bind(dream));
  vi.spyOn(memory.store, 'read').mockResolvedValue({ summary: 'old', revision: 2 });
  vi.spyOn(memory.store, 'bodies').mockResolvedValue([]);
  vi.spyOn(memory.store, 'index').mockResolvedValue([]);
  vi.spyOn(memory.store, 'claimSource').mockResolvedValue(true);
  const commit = vi.spyOn(memory.store, 'commit');
  const runtime = new MemoryRuntime(memory, {
    read: async () => ({ messages: batch.messages, position: 'end' })
  });
  await expect(
    runtime.learn(
      {
        userId: 1,
        nodeId: 'n',
        conversationId: 'c',
        progressId: 'p',
        position: '#start:end',
        upper: 'end'
      },
      'm',
      memory.signal,
      'low'
    )
  ).rejects.toThrow();
  expect(generate).toHaveBeenCalledTimes(2);
  expect(commit).not.toHaveBeenCalled();
});

it('recalls user-owned cues when the source is inaccessible without leaking its identifiers', async () => {
  const entry = { ...a, messages: ['a', 'missing'], attached: true };
  const memory = new MemoryService({} as never, Buffer.alloc(32, 7), {} as never);
  vi.spyOn(memory, 'configuration').mockResolvedValue({
    enabled: true,
    modelId: 'm',
    reasoningEffort: 'low'
  });
  vi.spyOn(memory.store, 'prepareSource').mockResolvedValue('p');
  vi.spyOn(memory.store, 'read').mockResolvedValue({ summary: '', revision: 0 });
  const index = vi.spyOn(memory.store, 'index').mockResolvedValue([entry]);
  vi.spyOn(memory.store, 'bodies').mockResolvedValue([entry]);
  const read = vi.fn();
  const runtime = new MemoryRuntime(memory, { read });
  const prep = await runtime.prepare(9, { nodeId: 'caller', conversationId: 'active' });
  const query = { recallId: prep!.recallId, keywords: ['gc'] };
  for (const reason of ['FORBIDDEN', 'OWNER_MISMATCH', 'NODE_OFFLINE', 'NOT_FOUND'])
    read.mockRejectedValueOnce(new Error(reason));
  read
    .mockResolvedValueOnce({ position: '', messages: [] })
    .mockResolvedValueOnce({ unexpected: true })
    .mockResolvedValueOnce({
      position: '',
      messages: [{ id: 'a', role: 'assistant', time: 1, text: 'partial' }]
    });
  for (let i = 0; i < 7; i++)
    await expect(runtime.recall('caller', query)).resolves.toEqual({
      results: [{ cue: 'a', occurredAt: 1 }]
    });
  expect(index).toHaveBeenCalledWith(9);
  await expect(runtime.recall('other', query)).rejects.toThrow('MEMORY_DISABLED');
  expect(read).toHaveBeenCalledTimes(7);
});

it('rechecks net growth after another source filled the last slot', async () => {
  const service = new MemoryService({} as never, Buffer.alloc(32, 7), {} as never);
  const source = {
    userId: 1,
    nodeId: 'n',
    conversationId: 'c',
    progressId: 'p',
    position: '#start:end',
    upper: 'end'
  };
  const execute = vi
    .fn()
    .mockResolvedValueOnce([[{ position: source.position, progress_id: source.progressId }]])
    .mockResolvedValueOnce([[{ total: 2000 }]]);
  await expect(
    service.store.saveBatch({ execute } as never, source, 'end', [], {
      create: [{ content: 'test', keywords: ['k'], messages: ['m'], occurredAt: 1 }],
      update: [],
      retire: []
    })
  ).rejects.toThrow('MEMORY_CONFLICT');
  expect(execute).toHaveBeenCalledTimes(2);
});

it('binds a rewritten cue and its terms to a fresh identity while keeping its source', async () => {
  const store = new MemoryService({} as never, Buffer.alloc(32, 7), {} as never).store;
  const source = {
    userId: 1,
    nodeId: 'other',
    conversationId: 'other',
    progressId: 'p',
    position: 'first',
    upper: 'last'
  };
  const execute = vi.fn().mockResolvedValueOnce([[{ position: 'first', progress_id: 'p' }]]);
  const query = vi.fn().mockResolvedValueOnce([[{ id: a.id }]]);
  await store.saveBatch({ execute, query } as never, source, 'last', [a], {
    create: [],
    retire: [],
    update: [{ ...a, content: 'new', keywords: ['new'] }]
  });
  const inserted = execute.mock.calls.find(([sql]) =>
    sql.startsWith('INSERT INTO conversation_memory_cues')
  )![1];
  expect(inserted.slice(0, 3)).toEqual([1, a.nodeId, a.conversationId]);
  expect(inserted[3]).not.toBe(a.id);
  expect(query).toHaveBeenCalledWith(
    expect.stringContaining('INSERT INTO conversation_memory_terms'),
    [[[1, 'new', inserted[3]]]]
  );
});

it.each(['disable', 'settle', 'expire', 'during index', 'during source read'])(
  'stops recall at the next boundary after invalidation: %s',
  async (reason) => {
    const memory = new MemoryService({} as never, Buffer.alloc(32, 7), {} as never);
    vi.spyOn(memory, 'configuration').mockResolvedValue({
      enabled: true,
      modelId: 'm',
      reasoningEffort: 'low'
    });
    vi.spyOn(memory.store, 'read').mockResolvedValue({ summary: '', revision: 0 });
    vi.spyOn(memory.store, 'prepareSource').mockResolvedValue('p');
    vi.spyOn(memory.store, 'reportSource').mockResolvedValue(undefined);
    const entry = { ...a, attached: true };
    vi.spyOn(memory.store, 'index').mockImplementation(async () => {
      if (reason === 'during index') memory.stop();
      return [entry];
    });
    const read = vi.fn(async () => {
      if (reason === 'during source read') memory.stop();
      return { messages: [{ id: 'a', role: 'user', time: 1, text: 'late' }], position: '' };
    });
    const runtime = new MemoryRuntime(memory, { read });
    const target = { nodeId: 'caller', conversationId: 'active' };
    const prep = (await runtime.prepare(9, target))!;
    const now = vi.spyOn(Date, 'now');
    try {
      const bodies = vi.spyOn(memory.store, 'bodies').mockImplementation(async () => {
        if (reason === 'disable') memory.stop();
        else if (reason === 'settle')
          await runtime.report('caller', {
            kind: 'memory',
            conversationId: 'active',
            userId: 9,
            templateId: 't',
            version: 1,
            memory: {
              recallId: prep.recallId,
              progressId: prep.progressId,
              clientMessageId: 'last'
            }
          });
        else if (reason === 'expire') now.mockReturnValue(Date.now() + 86400001);
        return [entry];
      });
      await expect(
        runtime.recall('caller', { recallId: prep.recallId, keywords: ['gc'] })
      ).rejects.toThrow('MEMORY_DISABLED');
      expect(bodies).toHaveBeenCalledTimes(reason === 'during index' ? 0 : 1);
      expect(read).toHaveBeenCalledTimes(reason === 'during source read' ? 1 : 0);
    } finally {
      now.mockRestore();
      await runtime.close();
    }
  }
);

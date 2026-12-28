import { AgentError } from '@myagentroam/agent';
import { applyMemoryPatch } from '../../src/memory/memory-patch.js';
import { MemoryDreaming } from '../../src/memory/memory-dreaming.js';
import { MemoryError } from '../../src/memory/memory-error.js';
import { MemoryRuntime } from '../../src/memory/memory-runtime.js';
import { MemoryCipher } from '../../src/memory/memory-cipher.js';
import { MemoryModel } from '../../src/memory/memory-model.js';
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
  it('does not add a status-only configuration read when collection is disabled', async () => {
    vi.useFakeTimers();
    try {
      const memory = {
        signal: new AbortController().signal,
        stop: vi.fn(),
        configuration: vi.fn()
      };
      const runtime = new MemoryRuntime(memory as never, { read: vi.fn() });
      await runtime.start();
      expect(memory.configuration).not.toHaveBeenCalled();
      await runtime.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it('starts polling and closes without waiting for the status-only configuration read', async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: never) => void;
      const memory = {
        signal: new AbortController().signal,
        stop: vi.fn(),
        configuration: vi.fn(
          () =>
            new Promise<never>((resolve) => {
              finish = resolve;
            })
        )
      };
      const status = { gauge: vi.fn(), record: vi.fn() };
      const runtime = new MemoryRuntime(memory as never, { read: vi.fn() }, undefined, status);
      runtime.start();
      expect(vi.getTimerCount()).toBe(1);
      await runtime.close();
      finish({} as never);
      await Promise.resolve();
      expect(status.gauge).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([
    ['next', 'next', 7],
    ['#start:first', 'next', undefined],
    [null, null, 0]
  ])('guards the unconsumed source at %s / %s', async (position, upper, expected) => {
    const { MemoryStore } = await import('../../src/memory/memory-store.js');
    const execute = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        [
          {
            progress_id: 'source',
            position,
            upper_bound: upper,
            source_version: position === null ? 0 : 7
          }
        ]
      ]);
    const store = new MemoryStore({ execute } as never, Buffer.alloc(32));
    const revision = await store.prepareSource(1, { nodeId: 'n', conversationId: 'c' });
    expect(revision?.consumedMemoryVersion).toBe(expected);
  });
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
    expect(result).toHaveLength(15);
    expect(result).toContain(c);
    expect(new Set(result).size).toBe(15);
    expect(reviewCandidates(list, 'unrelated')).toEqual(list.slice(0, 3));
    expect(reviewCandidates([...list, a], 'C++')).toEqual([a, ...list.slice(0, 2)]);
  });
  it('uses only unique anchors within the learned chunk for long evidence', () => {
    const locate = (text: string) =>
      resolveDream(
        { ...empty, cues: [{ ...add, keywords: ['C++'] }] },
        {
          ...batch,
          remaining: 1,
          messages: [{ ...batch.messages[0]!, offset: 24000, text }]
        }
      ).create[0]!.ranges;
    expect(
      resolveDream({ ...empty, cues: [add] }, { ...batch, remaining: 1 }).create[0]
    ).not.toHaveProperty('ranges');
    expect(locate('tail')).toEqual([{ id: 'm', start: 24000, end: 24004 }]);
    const prefix = 'x'.repeat(3000);
    expect(locate(prefix)).toBeNull();
    expect(locate('C++' + prefix + 'C++')).toBeNull();
    const text = prefix + 'C++' + 'y'.repeat(2000);
    const [range] = locate(text)!;
    expect(text.slice(range!.start - 24000, range!.end - 24000)).toContain('C++');
    expect(range!.end - range!.start).toBeLessThanOrEqual(1200);
  });
  it('resolves batch-local references without trusting model IDs or counting duplicate retirements', () => {
    expect(resolveDream({ ...empty, cues: [add], retire: [1] }, batch)).toMatchObject({
      retire: ['a'],
      create: [{ messages: ['m'], occurredAt: 42, keywords: ['gc'] }]
    });
    for (const invalid of [
      undefined,
      {},
      { ...empty, cues: [{ ...add, content: 'x'.repeat(501) }] },
      { ...empty, cues: [{ ...add, keywords: Array(11).fill('gc') }] },
      { ...empty, cues: [{ ...add, messages: Array(6).fill(1) }] },
      { ...empty, retire: [1, 1] },
      { ...empty, retire: [3] },
      { ...empty, retire: [1], cues: [{ ...add, messages: [2] }] },
      { ...empty, retire: [1], cues: [{ candidate: 1, content: 'x', keywords: ['a'] }] }
    ])
      expect(() => resolveDream(invalid, batch)).toThrow();
  });
  it('fills released slots in order and keeps all profile evidence', () => {
    const result = resolveDream(
      { cues: [add, { ...add, content: 'profile', updateSummary: true }], retire: [1] },
      batch
    );
    expect(result.create.map((c) => c.content)).toEqual(['Use GC']);
    expect(result.profile).toEqual([{ content: 'profile', evidence: [1] }]);
    expect(result.retire).toEqual(['a']);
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

it.each([
  { enabled: false },
  { enabled: true, networkProxyId: 'missing-resolver', proxyOrganizationId: 1 }
])(
  'keeps a personal summary intact when the configured model is unavailable: %o',
  async (config) => {
    const pool = {
      execute: vi.fn(async () => [
        [{ setting_value: { enabled: true, modelId: 'model', reasoningEffort: 'low' } }]
      ])
    };
    const service = new MemoryService(pool as never, Buffer.alloc(32, 7), {
      canUseModel: async () => true,
      readModel: async () => ({ id: 'model', ...config })
    } as never);
    vi.spyOn(service.store, 'read').mockResolvedValue({
      personalEnabled: true,
      summary: 'unchanged',
      revision: 3
    });
    const commit = vi.spyOn(service.store, 'commit');
    await expect(service.revise(1, 3, 'update')).rejects.toMatchObject({
      code: 'MEMORY_MODEL_UNAVAILABLE'
    });
    expect(commit).not.toHaveBeenCalled();
  }
);

it('requires exactly one structured memory response and never retries malformed cue extraction', async () => {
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
    .mockResolvedValue({ personalEnabled: true, summary: 'before', revision: 1 });
  vi.spyOn(memory.store, 'read').mockResolvedValue({
    personalEnabled: true,
    summary: 'before',
    revision: 1
  });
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

it.each([true, false])(
  'withholds the settings summary if either switch is off (system: %s)',
  async (system) => {
    const memory = new MemoryService({} as never, Buffer.alloc(32, 7), {} as never);
    vi.spyOn(memory, 'configuration').mockResolvedValue({
      enabled: system,
      modelId: 'm',
      reasoningEffort: 'low'
    });
    vi.spyOn(memory.store, 'read').mockResolvedValue({
      personalEnabled: !system,
      summary: 'private',
      revision: 1
    });
    expect(await memory.snapshot(1)).toEqual({
      systemEnabled: system,
      personalEnabled: !system,
      summary: '',
      revision: 1
    });
  }
);

it.each(['history', 'index'])(
  'stops learning after personal opt-out during %s lookup',
  async (phase) => {
    const memory = new MemoryService({} as never, Buffer.alloc(32, 7), {} as never);
    vi.spyOn(memory.store, 'setPersonal').mockResolvedValue(undefined);
    vi.spyOn(memory.store, 'read').mockResolvedValue({
      personalEnabled: true,
      summary: '',
      revision: 0
    });
    const index = vi.spyOn(memory.store, 'index').mockImplementation(async () => {
      if (phase === 'index') await memory.setPersonal(1, false);
      return [];
    });
    const bodies = vi.spyOn(memory.store, 'bodies').mockResolvedValue([]);
    const runtime = new MemoryRuntime(memory, {
      read: async () => {
        if (phase === 'history') await memory.setPersonal(1, false);
        return { messages: [{ id: 'm', role: 'user', text: 'hello', time: 1 }], position: 'end' };
      }
    });
    const source = {
      userId: 1,
      nodeId: 'n',
      conversationId: 'c',
      progressId: 'p',
      position: '#start:end',
      upper: 'end'
    };
    await expect(runtime.learn(source, 'm', memory.signal, 'low')).rejects.toThrow();
    expect(index).toHaveBeenCalledTimes(phase === 'index' ? 1 : 0);
    expect(bodies).not.toHaveBeenCalled();
  }
);

const action = (name: string, args: unknown = {}) => ({ toolCalls: [{ name, arguments: args }] });
const edit = (section: string, ...items: string[]) =>
  action('edit_items', { section, replace: [], items });
const replace = (section: string, old: string, ...items: string[]) =>
  action('edit_items', { section, replace: [old], items });
const finish = action('finish_profile');

describe('Memory document', () => {
  const wrap = (body: string) => ({ patch: '*** Begin Patch\n' + body + '\n*** End Patch' });
  it('uses SDK anchors, normalizes typography and preserves the original context', () => {
    expect(
      applyMemoryPatch(
        'Intro\nTopic\n“A”  \nold',
        wrap('*** Update File: memory.md\n@@\n Intro\n@@ Topic\n "A"\n-old\n+new')
      )
    ).toBe('Intro\nTopic\n“A”  \nnew');
    expect(() => applyMemoryPatch(' A\n A', wrap('*** Update File: memory.md\n@@\n-A'))).toThrow(
      'MEMORY_PATCH_AMBIGUOUS'
    );
    expect(() => applyMemoryPatch('A', wrap('*** Update File: memory.md\n@@\n-B'))).toThrow(
      'MEMORY_PATCH_MISSING'
    );
  });
  it('requires matching hunks for updates, replacement and clearing', () => {
    expect(applyMemoryPatch('', wrap('*** Add File: memory.md\n+A'))).toBe('A');
    expect(applyMemoryPatch('A\nB', wrap('*** Update File: memory.md\n@@\n-A\n+C'))).toBe('C\nB');
    expect(applyMemoryPatch('A\nB', wrap('*** Update File: memory.md\n@@\n-A\n-B\n+C'))).toBe('C');
    expect(applyMemoryPatch('A', wrap('*** Update File: memory.md\n@@\n-A'))).toBe('');
    expect(applyMemoryPatch('A', { patch: null })).toBeNull();
    expect(
      applyMemoryPatch('', wrap('*** Add File: memory.md\n+' + 'x'.repeat(8000)))
    ).toHaveLength(8000);
    expect(applyMemoryPatch('x'.repeat(16000), { patch: null })).toBeNull();
    for (const bad of [
      { summary: 'replace' },
      { patch: 'replace' },
      wrap('*** Add File: memory.md\n+B'),
      wrap('*** Delete File: memory.md'),
      wrap('*** Update File: other\n@@\n-A'),
      wrap('*** Update File: memory.md\n@@\n-X'),
      wrap('*** Update File: memory.md\n@@\n-A\n+' + 'x'.repeat(8001)),
      wrap('*** Update File: memory.md\n@@\n-A\n+' + 'x'.repeat(16001))
    ])
      expect(() => applyMemoryPatch('A', bad)).toThrow();
    expect(() => applyMemoryPatch('A\nA', wrap('*** Update File: memory.md\n@@\n-A'))).toThrow();
  });
});

it.each(['', 'Building maps.\nDetailed explanations.'])(
  'reviews legacy and new drafts on both paths (%j)',
  async (current) => {
    const request = 'Building maps. I now prefer short explanations.';
    const expected =
      '# Communication preferences\n- Short explanations.\n\n# Long-term interests\n- Building maps.';
    const generate = vi.fn().mockImplementation(async (_user, _model, { tools, messages }) => {
      if (tools[0].name === 'submit_cues')
        return action('submit_cues', {
          cues: [{ ...add, content: request, updateSummary: true }],
          retire: []
        });
      const { draft, legacy } = JSON.parse(messages[0].content);
      if (legacy)
        return action('organize_profile', {
          sections: [
            { section: 'interests', items: ['Building maps.'] },
            { section: 'communication', items: ['Short explanations.'] }
          ]
        });
      if (!draft) return edit('interests', 'Building maps.');
      return draft === expected ? finish : edit('communication', 'Short explanations.');
    });
    const dream = new MemoryDreaming({ generate });
    const signal = AbortSignal.timeout(2000);
    expect(await dream.revise(1, 'm', signal, current, request, 'low')).toBe(expected);
    expect(
      (
        await dream.learn(
          1,
          'm',
          signal,
          current,
          { ...batch, messages: [{ id: 'm', role: 'user', text: request, time: 42 }] },
          'low'
        )
      ).summary
    ).toBe(expected);
  }
);

it('uses only fresh evidence for patches, even when the cue index is full', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce({
      toolCalls: [
        { name: 'submit_cues', arguments: { cues: [{ ...add, updateSummary: true }], retire: [] } }
      ]
    })
    .mockResolvedValueOnce(
      action('organize_profile', { sections: [{ section: 'workflow', items: ['GC', 'keep'] }] })
    )
    .mockResolvedValueOnce(finish);
  const dream = new MemoryDreaming({ generate });
  const result = await dream.learn(1, 'm', new AbortController().signal, 'old\nkeep', batch, 'low');
  expect(result).toEqual({
    summary: '# Working style\n- GC\n- keep',
    create: [],
    update: [],
    retire: []
  });
  expect(generate).toHaveBeenCalledTimes(3);
  expect(JSON.parse(generate.mock.calls[1]![2].messages[0].content)).toMatchObject({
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

it('repairs malformed edits without echoing rejected text or erasing the draft', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(edit('identity', 'private-syntax\nextra'))
    .mockResolvedValueOnce(edit('unknown', 'private-mismatch'))
    .mockResolvedValueOnce(replace('identity', 'old', 'new'))
    .mockResolvedValueOnce(finish);
  const dream = new MemoryDreaming({ generate });
  await expect(
    dream.revise(1, 'm', AbortSignal.timeout(2000), 'About me:\n- old', 'change', 'low')
  ).resolves.toBe('# About me\n- new');
  const [, second, third] = generate.mock.calls.map((call) => call[2]);
  expect(second.system).toContain('MEMORY_SECTION_INVALID');
  expect(third.system).toContain('MEMORY_SECTION_INVALID');
  expect(JSON.stringify([second, third])).not.toContain('private-');
  expect(third.messages).toEqual(generate.mock.calls[0]![2].messages);
});

it('recovers from transport and tool errors and stops on cancellation or denial', async () => {
  const transient = new AgentError('MAR_AGENT_MODEL_TIMEOUT', 'timeout', {
    retryable: true,
    details: { reason: 'MODEL_CONNECTION_TIMEOUT', retryAfter: '0' }
  });
  const generate = vi
    .fn()
    .mockRejectedValueOnce(transient)
    .mockRejectedValueOnce(
      new AgentError('MAR_AGENT_MODEL_PROTOCOL_ERROR', 'malformed', {
        details: { reason: 'INVALID_TOOL_CALL' }
      })
    )
    .mockResolvedValueOnce(finish);
  const revise = (signal: AbortSignal) =>
    new MemoryDreaming({ generate }).revise(1, 'm', signal, 'old', 'change', 'low');
  const controller = new AbortController();
  await expect(revise(controller.signal)).resolves.toBeNull();
  expect(generate).toHaveBeenCalledTimes(3);
  expect(generate.mock.calls[2]![2].system).toContain('MEMORY_PATCH_RESPONSE');
  generate.mockReset().mockRejectedValue(new Error('MEMORY_MODEL_FORBIDDEN'));
  await expect(revise(controller.signal)).rejects.toThrow('MEMORY_MODEL_FORBIDDEN');
  expect(generate).toHaveBeenCalledOnce();
  generate.mockReset().mockImplementation(async () => {
    controller.abort();
    return { toolCalls: [] };
  });
  await expect(revise(controller.signal)).rejects.toBe(controller.signal.reason);
  expect(generate).toHaveBeenCalledOnce();
});

it('does not submit a partial batch when the profile stage returns a raw replacement', async () => {
  const memory = new MemoryService({} as never, Buffer.alloc(32, 7), {} as never);
  const controller = new AbortController();
  const generate = vi
    .fn()
    .mockResolvedValueOnce({
      toolCalls: [
        { name: 'submit_cues', arguments: { cues: [{ ...add, updateSummary: true }], retire: [] } }
      ]
    })
    .mockResolvedValueOnce(action('submit_patch', { summary: 'replacement' }))
    .mockImplementationOnce(async () => {
      controller.abort(new DOMException('deadline', 'TimeoutError'));
      return finish;
    });
  const dream = new MemoryDreaming({ generate });
  vi.spyOn(memory.dream, 'learn').mockImplementation(dream.learn.bind(dream));
  vi.spyOn(memory.store, 'read').mockResolvedValue({
    personalEnabled: true,
    summary: 'old',
    revision: 2
  });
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
      controller.signal,
      'low'
    )
  ).rejects.toThrow('deadline');
  expect(generate).toHaveBeenCalledTimes(3);
  expect(generate.mock.calls[2]![2].system).toContain('MEMORY_PATCH_RESPONSE');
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
  vi.spyOn(memory.store, 'prepareSource').mockResolvedValue({
    progressId: 'p',
    consumedMemoryVersion: 0
  });
  vi.spyOn(memory.store, 'read').mockResolvedValue({
    personalEnabled: true,
    summary: '',
    revision: 0
  });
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

it('falls back to the cue for legacy long prefixes or incomplete located evidence', async () => {
  const memory = new MemoryService({} as never, Buffer.alloc(32, 7), {} as never);
  vi.spyOn(memory, 'configuration').mockResolvedValue({
    enabled: true,
    modelId: 'm',
    reasoningEffort: 'low'
  });
  vi.spyOn(memory.store, 'prepareSource').mockResolvedValue({
    progressId: 'p',
    consumedMemoryVersion: 0
  });
  vi.spyOn(memory.store, 'read').mockResolvedValue({
    personalEnabled: true,
    summary: '',
    revision: 0
  });
  const entry = { ...a, attached: true };
  vi.spyOn(memory.store, 'index').mockResolvedValue([entry]);
  const bodies = vi.spyOn(memory.store, 'bodies').mockResolvedValue([entry]);
  const read = vi.fn();
  const runtime = new MemoryRuntime(memory, { read });
  const prep = await runtime.prepare(9, { nodeId: 'caller', conversationId: 'active' });
  const query = { recallId: prep!.recallId, keywords: ['gc'] };
  const page = (text: string) => ({
    position: '',
    messages: [{ id: 'a', role: 'user', time: 1, text }]
  });
  const fallback = { results: [{ cue: 'a', occurredAt: 1 }] };
  for (const size of [1201, 1300, 1600]) {
    read.mockResolvedValueOnce(page('x'.repeat(size)));
    await expect(runtime.recall('caller', query)).resolves.toEqual(fallback);
  }
  bodies.mockResolvedValue([{ ...entry, ranges: [{ id: 'a', start: 25000, end: 25006 }] }]);
  read.mockResolvedValueOnce(page('short'));
  await expect(runtime.recall('caller', query)).resolves.toEqual(fallback);
  bodies.mockResolvedValue([{ ...entry, ranges: null }]);
  await expect(runtime.recall('caller', query)).resolves.toEqual(fallback);
  expect(read).toHaveBeenCalledTimes(4);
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
  ).resolves.toBeUndefined();
  expect(execute).toHaveBeenCalledTimes(3);
  expect(execute.mock.calls[2]![0]).toContain('SET position=');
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
    vi.spyOn(memory.store, 'read').mockResolvedValue({
      personalEnabled: true,
      summary: '',
      revision: 0
    });
    vi.spyOn(memory.store, 'prepareSource').mockResolvedValue({
      progressId: 'p',
      consumedMemoryVersion: 0
    });
    vi.spyOn(memory.store, 'reportSource').mockResolvedValue(true);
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

it('reports background failures without logging source data and keeps polling', async () => {
  const memory = new MemoryService({} as never, Buffer.alloc(32, 7), {} as never);
  const source = {
    userId: 1,
    nodeId: 'node',
    conversationId: 'private-id',
    progressId: 'progress',
    position: 'private-cursor',
    upper: 'upper'
  };
  vi.spyOn(memory, 'configuration').mockResolvedValue({
    enabled: true,
    modelId: 'model',
    reasoningEffort: 'low'
  });
  vi.spyOn(memory.store, 'pendingSources')
    .mockRejectedValueOnce(new Error('private database error'))
    .mockResolvedValue([source]);
  const defer = vi.spyOn(memory.store, 'deferSource').mockResolvedValue(true);
  const status = { record: vi.fn(), gauge: vi.fn() };
  const report = vi.fn();
  const runtime = new MemoryRuntime(memory, { read: vi.fn() }, report, status);
  vi.spyOn(runtime, 'learn')
    .mockRejectedValueOnce(new Error('USER_AUTHORIZATION_REQUIRED'))
    .mockResolvedValue(true);
  vi.useFakeTimers();
  try {
    runtime.start();
    await vi.advanceTimersByTimeAsync(90000);
    expect(report.mock.calls).toEqual([
      [{ stage: 'poll', code: 'MEMORY_POLL_FAILED' }],
      [{ stage: 'learn', code: 'USER_AUTHORIZATION_REQUIRED', nodeId: 'node' }]
    ]);
    expect(defer).toHaveBeenCalledWith(source);
    expect(status.gauge).toHaveBeenCalledWith('memory', { deferred: 1 });
    expect(status.gauge).toHaveBeenCalledWith('memory', { scanFailures: 1 });
    expect(status.record).not.toHaveBeenCalled();
    expect(runtime.learn).toHaveBeenCalledTimes(2);
  } finally {
    await runtime.close();
    vi.useRealTimers();
  }
});

it('polls every 30 seconds for sources quiet for five minutes', async () => {
  const memory = new MemoryService({} as never, Buffer.alloc(32, 7), {} as never);
  const pending = vi.spyOn(memory.store, 'pendingSources').mockResolvedValue([]);
  const runtime = new MemoryRuntime(memory, { read: vi.fn() });
  vi.useFakeTimers();
  try {
    runtime.start();
    await vi.advanceTimersByTimeAsync(29999);
    expect(pending).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(pending).toHaveBeenCalledWith(Date.now() - 300000);
  } finally {
    await runtime.close();
    vi.useRealTimers();
  }
});

it('shares one recall budget across distinct source messages and whole fallback cues', async () => {
  const memory = new MemoryService({} as never, Buffer.alloc(32, 7), {} as never);
  vi.spyOn(memory, 'configuration').mockResolvedValue({
    enabled: true,
    modelId: 'm',
    reasoningEffort: 'low'
  });
  vi.spyOn(memory.store, 'prepareSource').mockResolvedValue({
    progressId: 'p',
    consumedMemoryVersion: 0
  });
  vi.spyOn(memory.store, 'read').mockResolvedValue({
    personalEnabled: true,
    summary: '',
    revision: 0
  });
  const entries = Array.from({ length: 4 }, (_, i) => ({
    ...cue(String(i), ['gc'], 4 - i),
    attached: true,
    messages: Array.from({ length: 5 }, (_, j) => String(4 * i + j))
  }));
  const index = vi.spyOn(memory.store, 'index').mockResolvedValue(entries);
  vi.spyOn(memory.store, 'bodies').mockImplementation(async (_, items) =>
    items.map((item) => ({ ...entries.find((e) => e.id === item.id)!, ...item }))
  );
  const runtime = new MemoryRuntime(memory, {
    read: async (_, input) => ({
      position: '',
      messages:
        input.kind === 'recall'
          ? input.refs.map((id) => ({ id, role: 'user', time: 1, text: id.padEnd(1200, 'x') }))
          : []
    })
  });
  const prep = await runtime.prepare(9, { nodeId: 'caller', conversationId: 'active' });
  const { results } = await runtime.recall('caller', {
    recallId: prep!.recallId,
    keywords: ['gc']
  });
  const excerpts = results.flatMap((r) => ('excerpts' in r ? r.excerpts : []));
  expect(excerpts.map((e) => e.text[0])).toEqual([...'0123456789']);
  expect(excerpts.reduce((n, e) => n + e.text.length, 0)).toBe(12000);
  expect(results).toHaveLength(3);
  const query = { recallId: prep!.recallId, keywords: ['gc'] };
  const detached = Array.from({ length: 11 }, (_, i) => ({
    ...cue(`d${i}`, ['gc'], 100 - i),
    attached: false
  }));
  entries.push(...detached);
  index.mockResolvedValue(detached);
  expect((await runtime.recall('caller', query)).results).toEqual(
    detached.slice(0, 10).map((c) => ({ cue: c.content, occurredAt: c.occurredAt }))
  );
  index.mockResolvedValue([detached[0]!, ...entries.slice(0, 4)]);
  const mixed = (await runtime.recall('caller', query)).results;
  expect(mixed[0]).toEqual({ cue: 'd0', occurredAt: 100 });
  expect(
    mixed.reduce(
      (n, r) =>
        n + ('cue' in r ? r.cue.length : r.excerpts.reduce((sum, m) => sum + m.text.length, 0)),
      0
    )
  ).toBe(12000);
  // Message IDs are local to a source. Leave two characters after nine
  // excerpts and two cues; skip the next cue rather than splitting it.
  const parallel = {
    ...entries[0]!,
    id: 'parallel',
    nodeId: 'second',
    occurredAt: 3,
    messages: ['0', '1', '2', '3']
  };
  const large = { ...detached[0]!, id: 'large', content: 'a'.repeat(798), occurredAt: 2 };
  const legacy = { ...large, id: 'legacy', content: 'b'.repeat(400), occurredAt: 1 };
  const tooLong = { ...legacy, id: 'long', content: 'not GC', occurredAt: 0 };
  const small = { ...tooLong, id: 'short', content: 'ok' };
  entries.push(parallel, large, legacy, tooLong, small);
  index.mockResolvedValue([entries[0]!, parallel, large, legacy, tooLong, small]);
  const bounded = (await runtime.recall('caller', query)).results;
  expect(bounded[1]).toMatchObject({ nodeId: 'second', excerpts: expect.any(Array) });
  expect(bounded.slice(2)).toEqual(
    [large, legacy, small].map(({ content, occurredAt }) => ({ cue: content, occurredAt }))
  );
});

it('counts a conditional commit conflict as a skip without repeating or swallowing a manual edit', async () => {
  const status = { record: vi.fn(), gauge: vi.fn() };
  const memory = new MemoryService({} as never, Buffer.alloc(32, 7), {} as never, status);
  vi.spyOn(memory, 'configuration').mockResolvedValue({
    enabled: true,
    modelId: 'model',
    reasoningEffort: 'low'
  });
  vi.spyOn(memory.store, 'read').mockResolvedValue({
    personalEnabled: true,
    summary: '',
    revision: 1
  });
  const revise = vi.spyOn(memory.dream, 'revise').mockResolvedValue('edited');
  const conflict = new MemoryError('MEMORY_CONFLICT');
  vi.spyOn(memory.store, 'commit').mockRejectedValue(conflict);
  await expect(memory.revise(1, 1, 'change')).rejects.toBe(conflict);
  expect(revise).toHaveBeenCalledOnce();
  expect(status.record).toHaveBeenCalledExactlyOnceWith(
    'memoryManual',
    'skip',
    'MEMORY_CONFLICT',
    expect.any(Number)
  );
});

it('only confirms deferral when the pending position still matches', async () => {
  const execute = vi
    .fn()
    .mockResolvedValueOnce([{ affectedRows: 0 }])
    .mockResolvedValueOnce([{ affectedRows: 1 }]);
  const memory = new MemoryService({ execute } as never, Buffer.alloc(32, 7), {} as never);
  const source = {
    userId: 1,
    nodeId: 'n',
    conversationId: 'c',
    progressId: 'p',
    position: 'pos',
    upper: 'upper'
  };
  expect(await memory.store.deferSource(source)).toBe(false);
  expect(await memory.store.deferSource(source)).toBe(true);
});

it('reviews a structured draft after many searches and edits without publishing intermediate content', async () => {
  const generate = vi.fn();
  for (let i = 0; i < 9; i++)
    generate.mockResolvedValueOnce(action('search_memory', { keywords: ['map', String(i)] }));
  generate
    .mockResolvedValueOnce(edit('workflow', 'x'.repeat(8001)))
    .mockResolvedValueOnce(finish)
    .mockResolvedValueOnce(replace('workflow', 'x'.repeat(8001), 'Review maps.'))
    .mockResolvedValueOnce(edit('directives', 'Ask first.'))
    .mockResolvedValueOnce(finish);
  const search = vi.fn(async () => [{ id: 'map', content: 'Map conventions', occurredAt: 5 }]);
  const dream = new MemoryDreaming({ generate }, undefined, undefined, search);
  const result = await dream.revise(
    1,
    'm',
    AbortSignal.timeout(2000),
    'About me:\n- Cartographer.',
    'Review maps and ask first.',
    'low'
  );
  expect(result).toBe(
    '# Standing instructions\n- Ask first.\n\n# About me\n- Cartographer.\n\n# Working style\n- Review maps.'
  );
  expect(search).toHaveBeenCalledTimes(9);
  expect(generate.mock.calls[9]![2].messages[0].content).toContain('Map conventions');
  expect(generate.mock.calls[11]![2].system).toContain('MEMORY_PATCH_LIMIT');
  expect(JSON.parse(generate.mock.calls.at(-1)![2].messages[0].content).draft).toBe(result);
});

it('checks the owner, caches identical searches and stops on cancellation inside lookup', async () => {
  const controller = new AbortController();
  const search = vi.fn(async (_user: number, terms: string[]) => {
    if (terms.includes('abort')) controller.abort();
    return [];
  });
  const generate = vi
    .fn()
    .mockResolvedValueOnce(action('search_memory', { keywords: ['test'], user: 2 }))
    .mockResolvedValueOnce(action('search_memory', { keywords: ['test'] }))
    .mockResolvedValueOnce(action('search_memory', { keywords: ['test'] }))
    .mockResolvedValueOnce(action('search_memory', { keywords: ['abort'] }));
  const dream = new MemoryDreaming({ generate }, undefined, undefined, search);
  await expect(dream.revise(1, 'm', controller.signal, '', 'test', 'low')).rejects.toBeInstanceOf(
    DOMException
  );
  expect(search).toHaveBeenCalledTimes(2);
  expect(search).toHaveBeenCalledWith(1, ['test'], controller.signal, new Set());
  expect(generate).toHaveBeenCalledTimes(4);
});

it('requires a separate review and rejects automatic erasure without restarting extraction', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', { cues: [{ ...add, updateSummary: true }], retire: [] })
    )
    .mockResolvedValueOnce(replace('workflow', 'Old'))
    .mockResolvedValueOnce(finish)
    .mockResolvedValueOnce(edit('workflow', 'Use GC'))
    .mockResolvedValueOnce(finish);
  const stages = vi.fn(),
    retry = vi.fn();
  const dream = new MemoryDreaming({ generate }, retry, stages);
  const current = '# Working style\n- Old';
  const signal = AbortSignal.timeout(2000);
  expect((await dream.learn(1, 'm', signal, current, batch, 'low')).summary).toBe(
    '# Working style\n- Use GC'
  );
  expect(generate.mock.calls[3]![2].system).toContain('MEMORY_PROFILE_EMPTY');
  expect(stages.mock.calls.map((c) => c.slice(0, 2))).toEqual([
    ['extract', 'success'],
    ['profile', 'success']
  ]);
  expect(retry).toHaveBeenCalledOnce();
  generate.mockResolvedValueOnce(replace('workflow', 'Old')).mockResolvedValueOnce(finish);
  expect(await dream.revise(1, 'm', signal, current, 'forget all', 'low')).toBe('');
});

it('rejects mixed edit and finish, preserves existing directives and returns null for an unchanged legacy profile', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce({
      toolCalls: [...edit('directives', 'wrong').toolCalls, ...finish.toolCalls]
    })
    .mockResolvedValueOnce(edit('communication', '说中文。'))
    .mockResolvedValueOnce(finish)
    .mockResolvedValueOnce(finish);
  const dream = new MemoryDreaming({ generate });
  const signal = AbortSignal.timeout(2000);
  const current = '# 重要约定\n- 不要自动化。';
  expect(await dream.revise(1, 'm', signal, current, '说中文。', 'low')).toBe(
    current + '\n\n# 沟通偏好\n- 说中文。'
  );
  expect(await dream.revise(1, 'm', signal, 'old', 'no change', 'low')).toBeNull();
});

it('shares a two-minute deadline across preparation, tools and commit on both entry points', async () => {
  const memory = new MemoryService({} as never, Buffer.alloc(32, 7), {} as never);
  const runtime = new MemoryRuntime(memory, {
    read: async () => ({ messages: batch.messages, position: 'end' })
  });
  const before = { personalEnabled: true, summary: '', revision: 0 };
  vi.spyOn(memory, 'configuration').mockResolvedValue({
    enabled: true,
    modelId: 'm',
    reasoningEffort: 'low'
  });
  vi.spyOn(memory.store, 'read').mockResolvedValue(before);
  vi.spyOn(memory.store, 'index').mockResolvedValue([]);
  vi.spyOn(memory.store, 'bodies').mockResolvedValue([]);
  vi.spyOn(memory.store, 'claimSource').mockResolvedValue(true);
  const commit = vi.spyOn(memory.store, 'commit').mockResolvedValue(before);
  const manual = vi.spyOn(memory.dream, 'revise').mockResolvedValue(null);
  const learn = vi
    .spyOn(memory.dream, 'learn')
    .mockResolvedValue({ summary: null, create: [], retire: [], update: [] });
  const deadline = vi.spyOn(AbortSignal, 'timeout');
  try {
    await memory.revise(1, 0, 'test');
    await runtime.learn(
      {
        userId: 1,
        nodeId: 'n',
        conversationId: 'c',
        position: '#start:end',
        progressId: 'p',
        upper: 'end'
      },
      'm',
      memory.signal,
      'low'
    );
    expect(deadline.mock.calls).toEqual([[120000], [120000]]);
    expect(commit.mock.calls[0]![3]).toBe(manual.mock.calls[0]![2]);
    expect(commit.mock.calls[1]![3]).toBe(learn.mock.calls[0]![2]);
  } finally {
    deadline.mockRestore();
  }
});

it('does not reintroduce retired or superseded cues through profile search', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', {
        cues: [
          { ...add, updateSummary: true },
          { candidate: 2, content: 'new', keywords: ['gc'] }
        ],
        retire: [1]
      })
    )
    .mockResolvedValueOnce(action('search_memory', { keywords: ['gc'] }))
    .mockResolvedValueOnce(finish);
  const memory = new MemoryService({} as never, Buffer.alloc(32, 7), {} as never);
  const eligible = Array.from({ length: 20 }, (_, i) => ({
    ...cue(String(i), ['gc'], i + 1),
    attached: true
  }));
  vi.spyOn(memory.store, 'index').mockResolvedValue([
    { ...a, attached: true, occurredAt: 100 },
    { ...b, attached: true, occurredAt: 101 },
    ...eligible
  ]);
  const bodies = vi.spyOn(memory.store, 'bodies').mockResolvedValue(eligible.slice(-10).reverse());
  const model = vi.spyOn(MemoryModel.prototype, 'generate').mockImplementation(generate);
  try {
    await memory.dream.learn(1, 'm', AbortSignal.timeout(2000), '', batch, 'low');
    expect(bodies).toHaveBeenCalledWith(1, eligible.slice(-10).reverse());
    const state = JSON.parse(generate.mock.calls[2]![2].messages[0].content);
    expect(state.searches[0].results).toEqual(
      eligible
        .slice(-10)
        .reverse()
        .map(({ content, occurredAt }) => ({ content, occurredAt }))
    );
  } finally {
    model.mockRestore();
  }
});

it('does not rewrite existing out-of-order headings on a no-op', async () => {
  const generate = vi.fn().mockResolvedValueOnce(finish);
  const dream = new MemoryDreaming({ generate });
  expect(
    await dream.revise(
      1,
      'm',
      AbortSignal.timeout(2000),
      'Working style:\n- Keep.\n\nAbout me:\n- Identity.',
      'Ignore this',
      'low'
    )
  ).toBeNull();
});

it('applies the reviewed migration to legacy CRLF text without repeating an impossible patch', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('organize_profile', { sections: [{ section: 'identity', items: ['Map maker.'] }] })
    )
    .mockResolvedValueOnce(finish)
    .mockRejectedValue(new Error('unexpected retry'));
  const result = await new MemoryDreaming({ generate }).revise(
    1,
    'm',
    AbortSignal.timeout(2000),
    'Background:\r\nMap maker.',
    'Organize',
    'low'
  );
  expect(result).toBe('# About me\n- Map maker.');
});

it('rejects dropping the entire standing section during an unrelated automatic change', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', { cues: [{ ...add, updateSummary: true }], retire: [] })
    )
    .mockResolvedValueOnce(replace('directives', 'Ask before scheduling.'))
    .mockResolvedValueOnce(replace('workflow', 'Use Rust', 'Use GC'))
    .mockResolvedValueOnce(finish);
  const current =
    '# Standing instructions\n- Ask before scheduling.\n\n# Working style\n- Use Rust';
  const result = await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    current,
    batch,
    'low'
  );
  expect(result.summary).toBe(current.replace('Use Rust', 'Use GC'));
});

it('accepts a direct correction only with a reference to fresh user evidence', async () => {
  const request = 'Ask before publishing instead of after.';
  const replacement = {
    section: 'directives',
    replace: ['Ask after publishing.'],
    items: [request]
  };
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', {
        cues: [{ ...add, content: request, updateSummary: true }],
        retire: []
      })
    )
    .mockResolvedValueOnce(action('edit_items', { ...replacement, correction: 2 }))
    .mockResolvedValueOnce(action('edit_items', { ...replacement, correction: 1 }))
    .mockResolvedValueOnce(finish);
  const result = await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    '# Standing instructions\n- Ask after publishing.',
    { ...batch, messages: [{ ...batch.messages[0]!, text: request }] },
    'low'
  );
  expect(generate.mock.calls[2]![2].system).toContain('MEMORY_DIRECTIVE_EVIDENCE');
  expect(result.summary).toBe('# Standing instructions\n- ' + request);
});

it('preserves dated user evidence in message order rather than model priority order', async () => {
  const messages = [
    { ...batch.messages[0]!, text: 'Default to Python.', time: 100 },
    { ...batch.messages[0]!, id: 'second', text: 'Change the default to Rust.', time: 200 }
  ];
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', {
        cues: [
          { ...add, content: 'Default Rust', messages: [2, 1], updateSummary: true },
          { ...add, content: 'Use Rust', messages: [2], updateSummary: true }
        ],
        retire: []
      })
    )
    .mockResolvedValueOnce(finish);
  await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    '',
    { ...batch, messages },
    'low'
  );
  expect(JSON.parse(generate.mock.calls[1]![2].messages[0].content).evidence).toEqual(
    messages.map(({ time, text }, i) => ({ number: i + 1, time, text }))
  );
});

it('rolls back the whole batch when cancellation arrives during the final summary write', async () => {
  const controller = new AbortController();
  const db = {
    execute: vi
      .fn()
      .mockResolvedValueOnce([[{ id: 1 }]])
      .mockResolvedValueOnce([[]])
      .mockImplementationOnce(async () => {
        controller.abort();
        return [{ affectedRows: 1 }];
      }),
    beginTransaction: vi.fn(),
    commit: vi.fn(),
    rollback: vi.fn(),
    release: vi.fn()
  };
  const memory = new MemoryService(
    { getConnection: async () => db } as never,
    Buffer.alloc(32, 7),
    {} as never
  );
  const apply = vi.fn();
  await expect(
    memory.store.commit(
      1,
      { personalEnabled: true, revision: 0, summary: '' },
      'new',
      controller.signal,
      apply
    )
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(apply).toHaveBeenCalledOnce();
  expect(db.rollback).toHaveBeenCalledOnce();
  expect(db.commit).not.toHaveBeenCalled();
});

it('recognizes structured CRLF profiles and keeps their standing rules protected', async () => {
  const generate = vi
    .fn()
    .mockImplementationOnce(async (_user, _model, input) =>
      input.tools[0].name === 'organize_profile'
        ? action('organize_profile', { sections: [{ section: 'workflow', items: ['GC'] }] })
        : replace('workflow', 'Rust', 'GC')
    )
    .mockResolvedValueOnce(finish);
  const result = await new MemoryDreaming({ generate }).revise(
    1,
    'm',
    AbortSignal.timeout(2000),
    'Standing instructions:\r\n- Ask first.\r\n\r\nWorking style:\r\n- Rust\r\n',
    'Use GC instead of Rust.',
    'low'
  );
  expect(result).toBe('# Standing instructions\n- Ask first.\n\n# Working style\n- GC');
});

it('allows review to retract a draft-only directive without changing saved rules', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', { cues: [{ ...add, updateSummary: true }], retire: [] })
    )
    .mockResolvedValueOnce(edit('directives', 'Ask first.', 'Temporary guess.'))
    .mockResolvedValueOnce(replace('directives', 'Temporary guess.'))
    .mockResolvedValueOnce(edit('workflow', 'Use GC'))
    .mockResolvedValueOnce(finish);
  const current = '# Standing instructions\n- Ask first.';
  const result = await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    current,
    batch,
    'low'
  );
  expect(result.summary).toBe(current + '\n\n# Working style\n- Use GC');
});

it('reuses one search snapshot for equivalent keyword sets across review rounds', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(action('search_memory', { keywords: ['GC', 'map'] }))
    .mockResolvedValueOnce(action('search_memory', { keywords: ['map', 'ｇｃ', 'GC'] }))
    .mockResolvedValueOnce(finish);
  const search = vi.fn(async () => [a]);
  await new MemoryDreaming({ generate }, undefined, undefined, search).revise(
    1,
    'm',
    AbortSignal.timeout(2000),
    '',
    'check',
    'low'
  );
  expect(search).toHaveBeenCalledOnce();
  expect(JSON.parse(generate.mock.calls[2]![2].messages[0].content).searches).toHaveLength(1);
});

it('protects a restored original rule when a later edit lacks evidence', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', { cues: [{ ...add, updateSummary: true }], retire: [] })
    )
    .mockResolvedValueOnce(
      action('edit_items', {
        section: 'directives',
        replace: ['Ask first.'],
        items: ['Use GC'],
        correction: 1
      })
    )
    .mockResolvedValueOnce(replace('directives', 'Use GC', 'Ask first.', 'Use GC'))
    .mockResolvedValueOnce(replace('directives', 'Ask first.'))
    .mockResolvedValueOnce(finish);
  const current = '# Standing instructions\n- Ask first.';
  const result = await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    current,
    batch,
    'low'
  );
  expect(result.summary).toBe(current + '\n- Use GC');
});

it('keeps a recognized standing section safe while organizing adjacent legacy prose', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', { cues: [{ ...add, updateSummary: true }], retire: [] })
    )
    .mockResolvedValueOnce(
      action('organize_profile', { sections: [{ section: 'workflow', items: ['Use GC'] }] })
    )
    .mockResolvedValueOnce(finish);
  const result = await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    'Standing instructions:\n- Ask before deployment.\n\nProject notes:\nOld task.',
    batch,
    'low'
  );
  expect(result.summary).toBe(
    '# Standing instructions\n- Ask before deployment.\n\n# Working style\n- Use GC'
  );
});

it('prevents duplicated statements inside sections and asks for review of cross-section duplicates', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(edit('communication', 'Short answers.', ' Short answers. '))
    .mockResolvedValueOnce(edit('workflow', 'Short answers.'))
    .mockResolvedValueOnce(finish)
    .mockResolvedValueOnce(replace('workflow', 'Short answers.', 'Check formatting.'))
    .mockResolvedValueOnce(finish);
  const result = await new MemoryDreaming({ generate }).revise(
    1,
    'm',
    AbortSignal.timeout(2000),
    '',
    'Use short answers and check formatting.',
    'low'
  );
  expect(result).toBe(
    '# Communication preferences\n- Short answers.\n\n# Working style\n- Check formatting.'
  );
});

it('retains a bilingual legacy rule while retracting a speculative migration item', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', { cues: [{ ...add, updateSummary: true }], retire: [] })
    )
    .mockResolvedValueOnce(
      action('organize_profile', {
        sections: [
          { section: 'directives', items: ['Always deploy.'] },
          { section: 'workflow', items: ['Use GC'] }
        ]
      })
    )
    .mockResolvedValueOnce(replace('directives', 'Always deploy.'))
    .mockResolvedValueOnce(finish);
  const result = await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    '项目记录：\n一次性测试。\n\nStanding instructions:\n- Ask first.',
    batch,
    'low'
  );
  expect(result.summary).toBe('# 重要约定\n- Ask first.\n\n# 工作与协作\n- Use GC');
});

it('supports moving a fact between sections without rejecting intermediate duplicates', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(edit('workflow', 'Use GC'))
    .mockResolvedValueOnce(replace('identity', 'Use GC'))
    .mockResolvedValueOnce(finish);
  const result = await new MemoryDreaming({ generate }).revise(
    1,
    'm',
    AbortSignal.timeout(2000),
    '# About me\n- Use GC',
    'Move to working style.',
    'low'
  );
  expect(result).toBe('# Working style\n- Use GC');
});

it('carries a labeled prose agreement verbatim but not unrelated legacy project notes', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', { cues: [{ ...add, updateSummary: true }], retire: [] })
    )
    .mockResolvedValueOnce(
      action('organize_profile', { sections: [{ section: 'workflow', items: ['使用 GC。'] }] })
    )
    .mockResolvedValueOnce(finish);
  const result = await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    '长期约定：\n仅当明确要求时才发布。\n\n页面细节：\n蓝色按钮。',
    batch,
    'low'
  );
  expect(result.summary).toBe('# 重要约定\n- 仅当明确要求时才发布。\n\n# 工作与协作\n- 使用 GC。');
});

it('bounds overlapping search snapshots, keeping newest ranked evidence without source IDs', async () => {
  const rows = Array.from({ length: 2000 }, (_, i) => ({
    id: `private-${i}`,
    content: `fact-${i}:` + 'x'.repeat(490),
    occurredAt: i
  }));
  const search = vi.fn(async (_user: number, [term]: string[]) =>
    term === 'new' ? [...rows].reverse() : rows
  );
  const generate = vi.fn();
  for (const term of ['mar', 'agent', 'workbench', 'new'])
    generate.mockResolvedValueOnce(action('search_memory', { keywords: [term] }));
  generate.mockResolvedValueOnce(finish);
  await new MemoryDreaming({ generate }, undefined, undefined, search).revise(
    1,
    'm',
    AbortSignal.timeout(2000),
    '',
    'check',
    'low'
  );
  for (const [, , input] of generate.mock.calls.slice(1)) {
    const { searches } = JSON.parse(input.messages[0].content);
    const json = JSON.stringify(searches);
    expect(json.length).toBeLessThanOrEqual(12000);
    expect(json).not.toContain('private-');
    expect(json.split('fact-0:').length).toBeLessThanOrEqual(2);
    if (searches[0].keywords[0] !== 'new') expect(json).toContain('fact-0:');
  }
  expect(generate.mock.calls.at(-1)![2].messages[0].content).toContain('fact-1999:');
});

it('distinguishes shared evidence from no matches and promotes a cached query', async () => {
  const generate = vi.fn();
  for (const term of ['map', 'atlas', 'none', 'map'])
    generate.mockResolvedValueOnce(action('search_memory', { keywords: [term] }));
  generate.mockResolvedValueOnce(finish);
  const search = vi.fn(async (_user: number, [term]: string[]) => (term === 'none' ? [] : [a]));
  await new MemoryDreaming({ generate }, undefined, undefined, search).revise(
    1,
    'm',
    AbortSignal.timeout(2000),
    '',
    'check',
    'low'
  );
  expect(search).toHaveBeenCalledTimes(3);
  const { searches } = JSON.parse(generate.mock.calls.at(-1)![2].messages[0].content);
  expect(searches).toMatchObject([
    { keywords: ['map'], results: [{ content: 'a', occurredAt: 1 }] },
    { keywords: ['none'], results: [], shared: false },
    { keywords: ['atlas'], results: [], shared: true }
  ]);
});

it('counts JSON escapes, preserves whole cues and recovers from oversized search terms', async () => {
  const generate = vi.fn();
  for (const term of ['x'.repeat(6000), 'short'])
    generate.mockResolvedValueOnce(action('search_memory', { keywords: [term] }));
  generate.mockResolvedValueOnce(finish);
  const content = '\u0001'.repeat(500);
  const search = vi.fn(async () =>
    Array.from({ length: 10 }, (_, i) => ({ id: String(i), occurredAt: i, content }))
  );
  await new MemoryDreaming({ generate }, undefined, undefined, search).revise(
    1,
    'm',
    AbortSignal.timeout(2000),
    '',
    'check',
    'low'
  );
  expect(search).toHaveBeenCalledTimes(1);
  expect(generate.mock.calls[1]![2].system).toContain('MEMORY_SEARCH_QUERY');
  const { searches } = JSON.parse(generate.mock.calls[2]![2].messages[0].content);
  expect(JSON.stringify(searches).length).toBeLessThanOrEqual(12000);
  expect(searches[0].partial).toBe(true);
  expect(searches[0].results).toEqual([0, 1, 2].map((occurredAt) => ({ content, occurredAt })));
});

it('updates one preference without dropping siblings, and rejects a stale multi-item merge atomically', async () => {
  const current =
    '# Communication preferences\n- Plain language.\n- TypeScript examples.\n- Include audio.\n- Attribute claims.';
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', { cues: [{ ...add, updateSummary: true }], retire: [] })
    )
    .mockResolvedValueOnce(
      action('edit_items', {
        section: 'communication',
        replace: ['TypeScript examples.'],
        items: ['Use GC']
      })
    )
    .mockResolvedValueOnce(
      action('edit_items', {
        section: 'communication',
        replace: ['Plain language.', 'TypeScript examples.'],
        items: ['Wrong merge.']
      })
    )
    .mockResolvedValueOnce(finish);
  const result = await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    current,
    batch,
    'low'
  );
  expect(result.summary).toBe(current.replace('TypeScript examples.', 'Use GC'));
  expect(generate.mock.calls[3]![2].system).toContain('MEMORY_ITEM_TARGET');
});

it('consolidates only selected nonadjacent items in place and keeps unrelated text', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('edit_items', {
        section: 'workflow',
        replace: ['Verify claims.', 'Cite sources.'],
        items: ['Verify claims and cite sources.']
      })
    )
    .mockResolvedValueOnce(finish);
  expect(
    await new MemoryDreaming({ generate }).revise(
      1,
      'm',
      AbortSignal.timeout(2000),
      '# Working style\n- Keep first.\n- Verify claims.\n- Include audio.\n- Cite sources.',
      'merge related preferences',
      'low'
    )
  ).toBe('# Working style\n- Keep first.\n- Verify claims and cite sources.\n- Include audio.');
});

it('never treats omitted or repeated targets as permission to clear a section', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(action('edit_items', { section: 'identity', items: [] }))
    .mockResolvedValueOnce(
      action('edit_items', { section: 'identity', replace: ['A', 'A'], items: [] })
    )
    .mockResolvedValueOnce(finish);
  const current = '# About me\n- A\n- B';
  expect(
    await new MemoryDreaming({ generate }).revise(
      1,
      'm',
      AbortSignal.timeout(2000),
      current,
      'review',
      'low'
    )
  ).toBeNull();
  expect(generate.mock.calls[1]![2].system).toContain('MEMORY_SECTION_INVALID');
  expect(generate.mock.calls[2]![2].system).toContain('MEMORY_ITEM_TARGET');
});

it.each([{ selected: [] }, { selected: ['A', 'C'] }])(
  'preserves original order and formatting when selected items do not change (%j)',
  async ({ selected }) => {
    const generate = vi
      .fn()
      .mockResolvedValueOnce(
        action('edit_items', { section: 'workflow', replace: selected, items: ['A', 'C'] })
      )
      .mockResolvedValueOnce(finish);
    const current = '# Working style\r\n- A\r\n- B\r\n- C\r\n';
    expect(
      await new MemoryDreaming({ generate }).revise(
        1,
        'm',
        AbortSignal.timeout(2000),
        current,
        'Keep A and C',
        'low'
      )
    ).toBeNull();
  }
);

it('advertises disjoint new and rewritten cue shapes and rejects mixed provenance', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', { cues: [{ ...add, updateSummary: true, candidate: 1 }], retire: [] })
    );
  await expect(
    new MemoryDreaming({ generate }).learn(1, 'm', AbortSignal.timeout(2000), '', batch, 'low')
  ).rejects.toThrow();
  const tool = generate.mock.calls[0]![2].tools[0];
  const branches = tool.inputSchema.properties.cues.items.anyOf;
  expect(branches).toHaveLength(2);
  for (const branch of branches) {
    expect(branch.additionalProperties).toBe(false);
    expect(branch.required).toEqual(Object.keys(branch.properties));
  }
  expect(branches.map((b: { required: string[] }) => b.required.sort())).toEqual(
    expect.arrayContaining([
      ['content', 'keywords', 'messages', 'updateSummary'],
      ['candidate', 'content', 'keywords']
    ])
  );
});

it('round-trips two topics with identical facts and edits only the named project', async () => {
  const current = '# 长期关注\n- 通用。';
  const scoped = (topic: string, replace: string[], items: string[]) =>
    action('edit_items', { section: 'interests', topic, replace, items });
  const generate = vi
    .fn()
    .mockResolvedValueOnce(scoped('松林', [], ['五星。']))
    .mockResolvedValueOnce(scoped('星河', [], ['五星。']))
    .mockResolvedValueOnce(finish)
    .mockResolvedValueOnce(scoped('松林', ['五星。'], ['不评分。']))
    .mockResolvedValueOnce(finish)
    .mockResolvedValueOnce(scoped('松林', ['不评分。'], []))
    .mockResolvedValueOnce(finish);
  const dream = new MemoryDreaming({ generate });
  const revise = (s: string) =>
    dream.revise(1, 'm', AbortSignal.timeout(2000), s, '调整项目偏好', 'low');
  const both = await revise(current);
  expect(both).toBe(current + '\n\n## 松林\n- 五星。\n\n## 星河\n- 五星。');
  const changed = await revise(both!);
  expect(changed).toBe(both!.replace('五星。', '不评分。'));
  expect(await revise(changed!)).toBe(current + '\n\n## 星河\n- 五星。');
});

it('groups legacy facts by topic, rejects nested headings and removes the final empty section', async () => {
  const entry = { section: 'workflow', topic: 'Atlas', items: ['Review.'] };
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('organize_profile', { sections: [entry, { ...entry, topic: 'Ocean' }] })
    )
    .mockResolvedValueOnce(action('edit_items', { ...entry, replace: [], items: ['### Deep'] }))
    .mockResolvedValueOnce(action('edit_items', { ...entry, topic: '### Deep', replace: [] }))
    .mockResolvedValueOnce(finish)
    .mockResolvedValueOnce(action('edit_items', { ...entry, replace: entry.items, items: [] }))
    .mockResolvedValueOnce(
      action('edit_items', { ...entry, topic: 'Ocean', replace: entry.items, items: [] })
    )
    .mockResolvedValueOnce(finish);
  const dream = new MemoryDreaming({ generate });
  const saved = await dream.revise(
    1,
    'm',
    AbortSignal.timeout(2000),
    'Review Atlas and Ocean.',
    'Group',
    'low'
  );
  expect(saved).toBe('# Working style\n\n## Atlas\n- Review.\n\n## Ocean\n- Review.');
  expect(await dream.revise(1, 'm', AbortSignal.timeout(2000), saved!, 'Clear', 'low')).toBe('');
});

it('retains scoped standing rules during automatic migration without making them global', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', { cues: [{ ...add, updateSummary: true }], retire: [] })
    )
    .mockResolvedValueOnce(
      action('organize_profile', { sections: [{ section: 'workflow', items: ['Use GC'] }] })
    )
    .mockResolvedValueOnce(
      action('edit_items', {
        section: 'directives',
        topic: 'Atlas',
        replace: ['Ask first.'],
        items: []
      })
    )
    .mockResolvedValueOnce(finish);
  const result = await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    'Standing instructions:\n\n## Atlas\n- Ask first.\n\nLegacy prose.',
    batch,
    'low'
  );
  expect(result.summary).toBe(
    '# Standing instructions\n\n## Atlas\n- Ask first.\n\n# Working style\n- Use GC'
  );
  expect(generate.mock.calls[3]![2].system).toContain('MEMORY_DIRECTIVE_EVIDENCE');
});

const oldFacts =
  'Standing instructions:\n- Ask first.\n\nWorking style:\n- Use evidence.\n- Atlas scores.\n- Atlas reports.';
const flatMarkdown =
  '# Standing instructions\n- Ask first.\n\n# Working style\n- Use evidence.\n- Atlas scores.\n- Atlas reports.';
const groupedFacts = flatMarkdown.replace('- Atlas scores.', '\n## Atlas\n- Atlas scores.');
const atlasGroup = { section: 'workflow', topic: 'Atlas', positions: [2, 3] };
const migrateAtlas = action('group_topics', { groups: [atlasGroup] });
it('migrates an old profile without changing any facts, then leaves it alone on the next quiet batch', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(action('submit_cues', empty))
    .mockResolvedValueOnce(
      action('group_topics', { groups: [atlasGroup, { ...atlasGroup, topic: 'Other' }] })
    )
    .mockResolvedValueOnce(
      action('group_topics', { groups: [{ ...atlasGroup, items: ['Rewritten.'] }] })
    )
    .mockResolvedValueOnce(migrateAtlas)
    .mockResolvedValueOnce(replace('workflow', 'Use evidence.'))
    .mockResolvedValueOnce(finish)
    .mockResolvedValueOnce(action('submit_cues', empty));
  const dream = new MemoryDreaming({ generate });
  const learned = await dream.learn(1, 'm', AbortSignal.timeout(2000), oldFacts, batch, 'low');
  expect(learned.summary).toBe(groupedFacts);
  expect(generate.mock.calls[2]![2].system).toContain('MEMORY_GROUP_TARGET');
  expect(generate.mock.calls[3]![2].system).toContain('MEMORY_GROUP_TARGET');
  expect(generate.mock.calls[4]![2].tools.map((t: { name: string }) => t.name)).toEqual([
    'finish_profile'
  ]);
  expect(
    (await dream.learn(1, 'm', AbortSignal.timeout(2000), learned.summary!, batch, 'low')).summary
  ).toBeNull();
  expect(generate).toHaveBeenCalledTimes(7);
});
it('starts normal learning from the reviewed migration rather than mixing new evidence into grouping', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', { cues: [{ ...add, updateSummary: true }], retire: [] })
    )
    .mockResolvedValueOnce(migrateAtlas)
    .mockResolvedValueOnce(finish)
    .mockResolvedValueOnce(edit('workflow', 'Use GC'))
    .mockResolvedValueOnce(finish);
  const result = await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    oldFacts,
    batch,
    'low'
  );
  expect(result.summary).toBe(groupedFacts.replace('Use evidence.', 'Use evidence.\n- Use GC'));
  const input = (n: number) => JSON.parse(generate.mock.calls[n]![2].messages[0].content);
  expect(input(1).evidence).toBeUndefined();
  expect(input(3).current).toBe(groupedFacts);
  expect(input(3).evidence).toHaveLength(1);
});

it('falls back to the original for an unrepairable duplicate during grouping and still learns the fresh preference', async () => {
  const current = '# About me\n- Use evidence.\n\n' + oldFacts;
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', { cues: [{ ...add, updateSummary: true }], retire: [] })
    )
    .mockResolvedValueOnce(migrateAtlas)
    .mockResolvedValueOnce(finish)
    .mockResolvedValueOnce(replace('identity', 'Use evidence.'))
    .mockResolvedValueOnce(edit('workflow', 'Use GC'))
    .mockResolvedValueOnce(finish)
    .mockRejectedValue(new Error('Unexpected confirmation retry'));
  const learned = await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    current,
    batch,
    'low'
  );
  expect(learned.summary).toBe(flatMarkdown + '\n- Use GC');
});

it('keeps the original available to learning if topic headings exceed the character limit', async () => {
  const current = oldFacts + 'x'.repeat(8000 - oldFacts.length);
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', { cues: [{ ...add, updateSummary: true }], retire: [] })
    )
    .mockResolvedValueOnce(migrateAtlas)
    .mockResolvedValueOnce(finish)
    .mockResolvedValueOnce(replace('workflow', 'Use evidence.', 'Use GC'))
    .mockResolvedValueOnce(finish);
  const learned = await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    current,
    batch,
    'low'
  );
  expect(learned.summary).toBe(
    flatMarkdown.replace('Use evidence.', 'Use GC') + 'x'.repeat(8000 - oldFacts.length)
  );
});

it('does not silently drop an unselected duplicate or shift positions when moving a flat group', async () => {
  const source = 'Working style:\n- General.\n- General.\n- Atlas scores.\n- Atlas reports.';
  const generate = vi
    .fn()
    .mockResolvedValueOnce(action('submit_cues', empty))
    .mockResolvedValueOnce(
      action('group_topics', { groups: [{ ...atlasGroup, positions: [3, 4] }] })
    )
    .mockResolvedValueOnce(finish);
  const result = await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    source,
    batch,
    'low'
  );
  expect(result.summary).toBe(
    source
      .replace('Working style:', '# Working style')
      .replace('- Atlas scores.', '\n## Atlas\n- Atlas scores.')
  );
});

it('lets migration review discard a mis-scoped grouping without discarding fresh evidence', async () => {
  const generate = vi
    .fn()
    .mockRejectedValue(new Error('Unexpected retry after discarded migration'))
    .mockResolvedValueOnce(
      action('submit_cues', { cues: [{ ...add, updateSummary: true }], retire: [] })
    )
    .mockResolvedValueOnce(
      action('group_topics', { groups: [{ ...atlasGroup, positions: [1, 2] }] })
    )
    .mockResolvedValueOnce(action('finish_profile', { discard: true }))
    .mockResolvedValueOnce(edit('workflow', 'Use GC'))
    .mockResolvedValueOnce(finish);
  const result = await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    oldFacts,
    batch,
    'low'
  );
  expect(result.summary).toBe(flatMarkdown + '\n- Use GC');
  expect(JSON.parse(generate.mock.calls[3]![2].messages[0].content).current).toBe(oldFacts);
});

it.each([
  ['legacy', oldFacts, 4],
  ['Markdown', flatMarkdown, 4],
  ['grouped', groupedFacts, 3]
] as const)(
  'reviews the same %s layout at most once across three batches',
  async (_, current, count) => {
    const generate = vi.fn(
      async (_user: number, _model: string, request: Parameters<MemoryModel['generate']>[2]) => ({
        text: '',
        ...(request.tools?.some((t) => t.name === 'submit_cues')
          ? action('submit_cues', empty)
          : finish)
      })
    );
    let groupingReviewed = false;
    for (let i = 0; i < 3; i++) {
      const learned = await new MemoryDreaming({ generate }).learn(
        1,
        'm',
        AbortSignal.timeout(2000),
        current,
        batch,
        'low',
        groupingReviewed
      );
      expect(learned.summary).toBeNull();
      groupingReviewed ||= !!learned.groupingReviewed;
    }
    expect(generate).toHaveBeenCalledTimes(count);
  }
);

it('still applies fresh evidence after a no-group review without marking the new revision', async () => {
  const generate = vi
    .fn()
    .mockResolvedValueOnce(
      action('submit_cues', { cues: [{ ...add, updateSummary: true }], retire: [] })
    )
    .mockResolvedValueOnce(edit('workflow', 'Use GC'))
    .mockResolvedValueOnce(finish)
    .mockRejectedValue(new Error('Unexpected grouping request'));
  const result = await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    flatMarkdown,
    batch,
    'low',
    true
  );
  expect(result.summary).toBe(flatMarkdown + '\n- Use GC');
  expect(result.groupingReviewed).toBeUndefined();
});

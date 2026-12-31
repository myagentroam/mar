import { JointMemoryProfile, MemoryProfile } from '../../src/memory/memory-profile.js';
import { expect, it, vi } from 'vitest';
import { MemoryDreaming } from '../../src/memory/memory-dreaming.js';
const batch = {
  messages: [{ id: 'm', role: 'user' as const, time: 1, text: 'Brief answers and use GC' }],
  candidates: [],
  remaining: 3
};
const add = { content: 'Use GC', keywords: ['gc'], messages: [1] };

it('skips both editors when no new proposal is present', async () => {
  const generate = vi.fn().mockResolvedValue({
    toolCalls: [{ name: 'finish_memory', arguments: {} }]
  });
  const result = await new MemoryDreaming({ generate }).learn(
    1,
    'model',
    AbortSignal.timeout(2000),
    '',
    batch,
    null,
    { id: 'p', name: 'Pine', summary: '', candidates: [], remaining: 3 }
  );
  expect(generate).toHaveBeenCalledTimes(1);
  expect(result.summary).toBeNull();
  expect(result.project?.summary).toBeNull();
});

it('edits and reviews both profiles in one loop with a shared evidence window', async () => {
  const group = (content: string) => ({
    cues: [{ ...add, content }],
    retire: []
  });
  const calls = [
    ['edit_cues', { personal: group('Brief answers'), project: group('Use GC') }],
    [
      'edit_items',
      {
        personal: [{ section: 'communication', items: ['Brief answers'], replace: [] }],
        project: [{ section: 'decisions', items: ['Use GC'], replace: [] }]
      }
    ],
    ['finish_memory', {}]
  ] as const;
  const generate = vi.fn().mockImplementation(async () => {
    const [name, args] = calls[generate.mock.calls.length - 1]!;
    return { toolCalls: [{ name, arguments: args }] };
  });
  const stages = vi.fn();
  const result = await new MemoryDreaming({ generate }, undefined, stages).learn(
    1,
    'model',
    AbortSignal.timeout(2000),
    '',
    batch,
    null,
    { id: 'p', name: 'Pine', summary: '', candidates: [], remaining: 3 }
  );
  expect(result.summary).toBe('# Communication preferences\n- Brief answers');
  expect(result.project?.summary).toBe('# Key decisions\n- Use GC');
  expect(generate).toHaveBeenCalledTimes(3);
  expect(stages.mock.calls.map((c) => c[0])).toEqual(['extract', 'profile']);
  const review = JSON.parse(generate.mock.calls[2]![2].messages[0].content);
  expect(review.evidence).toHaveLength(1);
  expect(review.personal.draft).toBe(result.summary);
  expect(review.project.draft).toBe(result.project?.summary);
});

it('keeps corrections and searches scoped and rejects an invalid joint edit as a whole', async () => {
  const group = (n: number) => ({
    cues: [{ ...add, messages: [n] }],
    retire: []
  });
  const personal = [{ section: 'identity', items: ['Developer'], replace: [] }];
  const project = [{ section: 'directives', items: ['New'], replace: ['Old'], correction: 3 }];
  const calls = [
    ['edit_cues', { personal: group(1), project: group(2) }],
    ['edit_items', { personal, project }],
    ['search_memory', { scope: 'project', keywords: ['term'] }],
    ['edit_items', { personal, project: [{ ...project[0], correction: 2 }] }],
    ['finish_memory', {}]
  ] as const;
  const generate = vi.fn().mockImplementation(async () => {
    const [name, args] = calls[generate.mock.calls.length - 1]!;
    return { toolCalls: [{ name, arguments: args }] };
  });
  const search = vi.fn().mockResolvedValue([{ id: 'a', content: 'Past decision', occurredAt: 1 }]);
  const result = await new MemoryDreaming({ generate }, undefined, undefined, search).learn(
    1,
    'model',
    AbortSignal.timeout(2000),
    '',
    {
      ...batch,
      messages: [{ id: 'm', role: 'user', time: 1, text: 'Developer. Replace the rule.' }],
      remaining: 3
    },
    null,
    {
      id: 'p',
      name: 'Pine',
      summary: '# Standing instructions\n- Old',
      candidates: [],
      remaining: 3
    }
  );
  expect(generate.mock.calls[2]![2].system).toContain('MEMORY_DIRECTIVE_EVIDENCE');
  const state = JSON.parse(generate.mock.calls[3]![2].messages[0].content);
  expect(state.personal.draft).toBe('');
  expect(state.personal.searches).toEqual([]);
  expect(state.project.searches[0].results[0].content).toBe('Past decision');
  expect(search.mock.calls[0]![4]).toBe('p');
  expect(result.summary).toBe('# About me\n- Developer');
  expect(result.project?.summary).toBe('# Standing instructions\n- New');
});

it('rejects a query that would evict its own search result from the joint window', async () => {
  const lookup = vi.fn().mockResolvedValue([]);
  const pair = new JointMemoryProfile(
    new MemoryProfile('', [], '', lookup),
    new MemoryProfile('', [], '', lookup, true)
  );
  await expect(
    pair.act('search_memory', { scope: 'project', keywords: ['a'.repeat(5990)] })
  ).rejects.toThrow('MEMORY_SEARCH_QUERY');
  expect(lookup).not.toHaveBeenCalled();
  await pair.act('search_memory', { scope: 'project', keywords: ['short'] });
  expect(pair.snapshot().project.searches[0]?.keywords).toEqual(['short']);
});

const blank = { cues: [], retire: [] };
const projectBatch = { id: 'p', name: 'Pine', summary: '', candidates: [], remaining: 3 };
const submit = (args: unknown) => ({ name: 'edit_cues', arguments: args });
it('repairs a split project submission once without exposing invalid output or reusing partial changes', async () => {
  const personal = { cues: [{ ...add, content: 'private rejected output' }], retire: [] };
  const generate = vi
    .fn()
    .mockResolvedValueOnce({ toolCalls: [submit({ personal }), submit({ project: blank })] })
    .mockResolvedValueOnce({
      toolCalls: [
        submit({
          personal: blank,
          project: { cues: [{ ...add }], retire: [] }
        })
      ]
    });
  generate
    .mockResolvedValueOnce({ toolCalls: [{ name: 'finish_memory', arguments: {} }] })
    .mockRejectedValue(new Error('unexpected turn'));
  const retry = vi.fn();
  const result = await new MemoryDreaming({ generate }, retry).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    '',
    batch,
    null,
    projectBatch
  );
  expect(retry).toHaveBeenCalledOnce();
  expect(generate).toHaveBeenCalledTimes(3);
  expect(generate.mock.calls[1]![2].system).toContain('MEMORY_PATCH_RESPONSE');
  expect(generate.mock.calls[1]![2].system).not.toContain('private rejected output');
  expect(result.create).toEqual([]);
  expect(result.project?.create).toHaveLength(1);
});
it.each([
  ['SCHEMA', { cues: [{ content: 'private malformed output' }], retire: [] }],
  ['MESSAGE', { cues: [{ ...add, messages: [9] }], retire: [] }],
  ['CANDIDATE', { cues: [], retire: [1] }],
  ['EVIDENCE', { cues: [{ ...add, messages: [2] }], retire: [] }]
] as const)(
  'continues past repeated %s errors until the agent submits a valid batch',
  async (reason, project) => {
    const invalid = { toolCalls: [submit({ personal: blank, project })] };
    const generate = vi
      .fn()
      .mockResolvedValueOnce(invalid)
      .mockResolvedValueOnce(invalid)
      .mockResolvedValueOnce(invalid)
      .mockResolvedValueOnce({ toolCalls: [{ name: 'finish_memory', arguments: {} }] })
      .mockRejectedValue(new Error('unexpected turn'));
    const input = {
      ...batch,
      messages: [
        ...batch.messages,
        { id: 'r', role: 'assistant' as const, time: 2, text: 'answer' }
      ]
    };
    await expect(
      new MemoryDreaming({ generate }).learn(
        1,
        'm',
        AbortSignal.timeout(2000),
        '',
        input,
        null,
        projectBatch
      )
    ).resolves.toMatchObject({ create: [], project: { create: [] } });
    expect(generate).toHaveBeenCalledTimes(4);
    expect(generate.mock.calls[3]![2].system).toContain('MEMORY_EXTRACT_' + reason);
    expect(generate.mock.calls[1]![2].system).not.toContain('private malformed output');
  }
);

it('stops correcting only when the shared signal ends, never saving rejected submissions', async () => {
  const controller = new AbortController();
  let turns = 0;
  const generate = vi.fn(async () => {
    if (++turns === 5) controller.abort(new Error('deadline'));
    return { toolCalls: [] };
  });
  await expect(
    new MemoryDreaming({ generate } as never).learn(
      1,
      'm',
      controller.signal,
      '',
      batch,
      null,
      projectBatch
    )
  ).rejects.toThrow('deadline');
  expect(turns).toBe(5);
});

it('lets the agent search and edit before cues, replace a preview and settle only on explicit finish', async () => {
  const edit = { section: 'workflow', replace: [], items: ['Use GC'] };
  const calls = [
    ['search_memory', { keywords: ['gc'] }],
    ['edit_items', edit],
    [
      'edit_cues',
      { cues: [{ content: ' GC ', messages: [1], keywords: ['GC', 'gc'] }], retire: [] }
    ],
    ['edit_cues', { cues: [], retire: [99] }],
    ['edit_cues', { cues: [], retire: [] }],
    ['finish_memory', {}]
  ] as const;
  const generate = vi.fn().mockImplementation(async () => {
    const [name, args] = calls[generate.mock.calls.length - 1]!;
    return { toolCalls: [{ name, arguments: args }] };
  });
  const result = await new MemoryDreaming({ generate }, undefined, undefined, async () => []).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    '',
    batch,
    null
  );
  expect(result).toEqual({
    summary: '# Working style\n- Use GC',
    create: [],
    update: [],
    retire: []
  });
  const state = JSON.parse(generate.mock.calls[4]![2].messages[0].content);
  expect(state.cuePreview.cues[0]).toEqual({ content: 'GC', messages: [1], keywords: ['gc'] });
  expect(state.draft).toBe(result.summary);
  expect(generate.mock.calls[0]![2].tools.map((t: { name: string }) => t.name).sort()).toEqual([
    'edit_cues',
    'edit_items',
    'finish_memory',
    'search_memory'
  ]);
});

it('rejects joint edits above the shared limit before clipping to available slots', async () => {
  const valid = {
    personal: { cues: [add], retire: [] },
    project: { cues: [{ ...add, content: 'Local' }], retire: [] }
  };
  const oversized = {
    personal: { cues: Array(16).fill(add), retire: [] },
    project: { cues: Array(15).fill(add), retire: [] }
  };
  const generate = vi
    .fn()
    .mockResolvedValueOnce({ toolCalls: [submit(valid)] })
    .mockResolvedValueOnce({ toolCalls: [submit(oversized)] })
    .mockResolvedValueOnce({ toolCalls: [{ name: 'finish_memory', arguments: {} }] })
    .mockRejectedValue(new Error('unexpected turn'));
  const result = await new MemoryDreaming({ generate }).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    '',
    batch,
    null,
    projectBatch
  );
  const input = generate.mock.calls[2]![2];
  expect(input.system).toContain('MEMORY_EXTRACT_LIMIT');
  expect(JSON.parse(input.messages[0].content).cuePreview).toEqual(valid);
  expect(result.create.map((c) => c.content)).toEqual(['Use GC']);
  expect(result.project?.create.map((c) => c.content)).toEqual(['Local']);
});

it('retains independent searches and refreshes a retired hit when the edit is undone', async () => {
  const cue = {
    id: 'old',
    content: 'Old GC',
    occurredAt: 1,
    reviewedAt: 1,
    nodeId: 'node',
    conversationId: 'chat',
    messages: ['old'],
    keywords: ['gc']
  };
  const query = (scope: string) => ({
    name: 'search_memory',
    arguments: { scope, keywords: ['gc'] }
  });
  const edit = (project: unknown) => submit({ personal: blank, project });
  const calls = [
    query('personal'),
    query('project'),
    edit({ cues: [add], retire: [] }),
    query('project'),
    edit({ cues: [], retire: [1] }),
    query('project'),
    edit(blank),
    query('project'),
    { name: 'finish_memory', arguments: {} }
  ];
  const generate = vi.fn().mockImplementation(async () => ({ toolCalls: [calls.shift()!] }));
  const lookup = vi.fn(
    async (
      _user: number,
      _terms: string[],
      _signal: AbortSignal,
      excluded: ReadonlySet<string>,
      scope?: string
    ) => (excluded.has(cue.id) ? [] : [{ ...cue, content: scope ? 'Old GC' : 'Preference' }])
  );
  await new MemoryDreaming({ generate }, undefined, undefined, lookup).learn(
    1,
    'm',
    AbortSignal.timeout(2000),
    '',
    batch,
    null,
    { ...projectBatch, candidates: [cue] }
  );
  const view = (turn: number) => JSON.parse(generate.mock.calls[turn]![2].messages[0].content);
  expect(view(3).project.searches[0].results[0].content).toBe('Old GC');
  expect(view(5).project.searches).toEqual([]);
  expect(view(6).project.searches[0].results).toEqual([]);
  expect(view(8).personal.searches[0].results[0].content).toBe('Preference');
  expect(view(8).project.searches[0].results[0].content).toBe('Old GC');
  expect(lookup).toHaveBeenCalledTimes(4);
  expect(lookup.mock.calls.map((c) => [c[4], [...c[3]]])).toEqual([
    [undefined, []],
    ['p', []],
    ['p', ['old']],
    ['p', []]
  ]);
});

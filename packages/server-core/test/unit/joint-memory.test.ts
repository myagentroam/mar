import { JointMemoryProfile, MemoryProfile } from '../../src/memory/memory-profile.js';
import { expect, it, vi } from 'vitest';
import { MemoryDreaming } from '../../src/memory/memory-dreaming.js';
const batch = {
  messages: [{ id: 'm', role: 'user' as const, time: 1, text: 'Brief answers and use GC' }],
  candidates: [],
  remaining: 3
};
const add = { content: 'Use GC', keywords: ['gc'], messages: [1], updateSummary: true };

it('skips both editors when no new proposal is present', async () => {
  const empty = { cues: [], retire: [] };
  const generate = vi.fn().mockResolvedValue({
    toolCalls: [{ name: 'submit_cues', arguments: { personal: empty, project: empty } }]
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
    cues: [{ ...add, content, updateSummary: true }],
    retire: []
  });
  const calls = [
    ['submit_cues', { personal: group('Brief answers'), project: group('Use GC') }],
    [
      'edit_items',
      {
        personal: [{ section: 'communication', items: ['Brief answers'], replace: [] }],
        project: [{ section: 'decisions', items: ['Use GC'], replace: [] }]
      }
    ],
    ['finish_profile', {}]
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
    cues: [{ ...add, messages: [n], updateSummary: true }],
    retire: []
  });
  const personal = [{ section: 'identity', items: ['Developer'], replace: [] }];
  const project = [{ section: 'directives', items: ['New'], replace: ['Old'], correction: 1 }];
  const calls = [
    ['submit_cues', { personal: group(1), project: group(2) }],
    ['edit_items', { personal, project }],
    ['search_memory', { scope: 'project', keywords: ['term'] }],
    ['edit_items', { personal, project: [{ ...project[0], correction: 2 }] }],
    ['finish_profile', {}]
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

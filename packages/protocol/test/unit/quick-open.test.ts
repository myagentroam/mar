import { describe, expect, it } from 'vitest';
import { quickOpenSessionQuerySchema, quickOpenSessionResultSchema } from '../../src/index.js';

describe('Quick Open session protocol', () => {
  const query = { view: 'quick-open', workspaceId: 'w', query: 'title', untitled: 'New session' };
  const hit = { id: 's', title: 'Title', runner: 'codex', score: 1000 };
  const result = { matches: [hit], partial: true, pending: true, truncated: false };

  it('keeps title searches scoped and separate from ordinary list pagination', () => {
    expect(quickOpenSessionQuerySchema.parse({ ...query, discovery: 'settle' })).toEqual({
      ...query,
      discovery: 'settle'
    });
    for (const invalid of [
      { workspaceId: '' },
      { query: ' ' },
      { query: 'x'.repeat(161) },
      { cursor: 'ordinary' },
      { discovery: 'retry' }
    ])
      expect(quickOpenSessionQuerySchema.safeParse({ ...query, ...invalid }).success).toBe(false);
  });

  it('strips result extensions without accepting invalid scores, coverage or hit counts', () => {
    expect(
      quickOpenSessionResultSchema.parse({ ...result, extra: 1, matches: [{ ...hit, extra: 2 }] })
    ).toEqual(result);
    for (const invalid of [
      { matches: [{ ...hit, score: -1 }] },
      { matches: Array.from({ length: 101 }, () => hit) },
      { pending: 'true' },
      { partial: false }
    ])
      expect(quickOpenSessionResultSchema.safeParse({ ...result, ...invalid }).success).toBe(false);
  });
});

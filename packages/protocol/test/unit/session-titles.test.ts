import { expect, it } from 'vitest';
import {
  sessionTitlesQuerySchema,
  sessionTitlesRequestSchema,
  sessionTitlesResultSchema
} from '../../src/index.js';

it('bounds title queries, strips relay extensions and rejects invalid known fields', () => {
  const query = {
    workspaceId: 'work',
    sessionIds: Array.from({ length: 100 }, (_, i) => String(i))
  };
  expect(sessionTitlesQuerySchema.parse({ ...query, future: true })).toEqual(query);
  expect(
    sessionTitlesQuerySchema.safeParse({ ...query, sessionIds: [...query.sessionIds, 'extra'] })
      .success
  ).toBe(false);
  expect(
    sessionTitlesRequestSchema.safeParse({ ...query, nodeId: 'node', future: true }).success
  ).toBe(false);
  const item = { id: 'a', title: 'Checks' };
  expect(
    sessionTitlesResultSchema.parse({ titles: [{ ...item, extra: true }], future: true })
  ).toEqual({ titles: [item] });
  expect(sessionTitlesResultSchema.safeParse({ titles: [{ ...item, id: '' }] }).success).toBe(
    false
  );
});

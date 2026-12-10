import { describe, expect, it } from 'vitest';
import { parseSessionReference } from '../../src/util/session-reference.js';

const target = {
  title: 'Release checklist',
  nodeId: 'node-1',
  workspaceId: 'workspace-1',
  sessionId: 'session-1'
};

describe('session reference source', () => {
  it.each([{}, { messageRef: 'ref_-123' }, { segmentId: 'segment-7', itemId: 'item-7' }])(
    'accepts only the full target and a single optional anchor: %j',
    (anchor) => {
      const reference = { ...target, ...anchor };
      const { title, ...destination } = reference;
      expect(parseSessionReference(JSON.stringify(reference))).toEqual({
        title,
        target: destination
      });
    }
  );

  it.each([{ messageRef: 'ref' }, { segmentId: 's', itemId: 'i' }])(
    'keeps bounded preview text and time separate from navigation: %j',
    (anchor) => {
      const excerpt = '<img src="not-an-image">\n\t' + 'a'.repeat(394);
      const timestamp = 1_800_000_007_000;
      const { title, ...ids } = target;
      expect(excerpt.length).toBe(420);
      expect(
        parseSessionReference(JSON.stringify({ ...target, ...anchor, excerpt, timestamp }))
      ).toEqual({ title, target: { ...ids, ...anchor }, excerpt, timestamp });
    }
  );

  it.each([
    { excerpt: 'a'.repeat(421) },
    { excerpt: '\n\t ' },
    { excerpt: 'bad\u0000text' },
    { timestamp: -1 },
    { timestamp: 1.5 },
    { timestamp: 253_402_300_800_000 },
    { timestamp: '2026-12-10' }
  ])('rejects invalid preview data even with a valid anchor: %j', (preview) => {
    expect(
      parseSessionReference(JSON.stringify({ ...target, messageRef: 'ref', ...preview }))
    ).toBeUndefined();
  });

  it.each([
    { nodeId: '' },
    { title: '  ' },
    { workspaceId: 'abc\u0000def' },
    { messageRef: 'https://example.test' },
    { messageRef: 'ref', segmentId: 'segment-7', itemId: 'item-7' },
    { segmentId: 'segment-7' },
    { itemId: 'item-7' },
    { destination: 'main' },
    { snippet: 'Not a verified preview' },
    { excerpt: 'An unanchored preview' },
    { timestamp: 1_800_000_007_000 },
    { title: 'a'.repeat(257) }
  ])('leaves malformed or unsupported data as code: %j', (override) => {
    expect(parseSessionReference(JSON.stringify({ ...target, ...override }))).toBeUndefined();
  });

  it('does not interpret ordinary code or JSON collections as references', () => {
    expect(parseSessionReference('not JSON')).toBeUndefined();
    expect(parseSessionReference(JSON.stringify([target]))).toBeUndefined();
  });
});

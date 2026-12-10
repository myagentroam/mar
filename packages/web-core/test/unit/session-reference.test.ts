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
      expect(parseSessionReference(JSON.stringify(reference))).toEqual(reference);
    }
  );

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
    { title: 'a'.repeat(257) }
  ])('leaves malformed or unsupported data as code: %j', (override) => {
    expect(parseSessionReference(JSON.stringify({ ...target, ...override }))).toBeUndefined();
  });

  it('does not interpret ordinary code or JSON collections as references', () => {
    expect(parseSessionReference('not JSON')).toBeUndefined();
    expect(parseSessionReference(JSON.stringify([target]))).toBeUndefined();
  });
});

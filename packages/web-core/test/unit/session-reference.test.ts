import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { createSessionReferenceOpener } from '../../src/service/workbench-session-selection-service.js';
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

it('round-trips generated cards without splitting emoji or carrying extra fields', async () => {
  const { sessionReference } = await import('@myagentroam/protocol');
  const { title, ...address } = target;
  const anchored = { ...address, messageRef: 'ref', secret: 'hidden' };
  const card = sessionReference(anchored, title, 123, 'a'.repeat(419) + '🚀 more');
  expect(parseSessionReference(JSON.stringify(card))).toEqual({
    title,
    target: { ...address, messageRef: 'ref' },
    timestamp: 123,
    excerpt: 'a'.repeat(419)
  });
});

it('never switches workspaces on denied, mismatched or superseded lookups', async () => {
  let revision = 0;
  const workspace = ref({ nodeId: 'local', workspaceId: 'current' });
  const activate = vi.fn(),
    openSession = vi.fn(),
    lookup = vi
      .fn()
      .mockRejectedValueOnce(Error('denied'))
      .mockResolvedValueOnce({ id: target.sessionId, workspaceId: 'other' })
      .mockResolvedValueOnce({ id: target.sessionId, workspaceId: target.workspaceId });
  const open = createSessionReferenceOpener({
    workspace,
    activate,
    lookup,
    visible: () => true,
    selection: {
      invalidateNavigation: () => {
        revision++;
      },
      currentNavigationRevision: () => revision,
      openSession
    }
  });
  await expect(open(target, 'aside')).rejects.toThrow('denied');
  await expect(open(target, 'main')).rejects.toMatchObject({ code: 'SESSION_WORKSPACE_MISMATCH' });
  const pending = open(target, 'aside');
  revision++;
  await pending;
  expect(activate).not.toHaveBeenCalled();
  expect(openSession).not.toHaveBeenCalled();
});

it('does not reopen a stale reference after a newer navigation during activation', async () => {
  let revision = 0;
  const workspace = ref({ nodeId: 'local', workspaceId: 'current' });
  const openSession = vi.fn();
  const open = createSessionReferenceOpener({
    workspace,
    activate: async (address) => {
      workspace.value = address;
      await Promise.resolve();
      revision++;
      return true;
    },
    lookup: vi.fn().mockResolvedValue({ id: target.sessionId, workspaceId: target.workspaceId }),
    visible: () => true,
    selection: {
      invalidateNavigation: () => {
        revision++;
      },
      currentNavigationRevision: () => revision,
      openSession
    }
  });
  await open(target, 'main');
  expect(openSession).not.toHaveBeenCalled();
});

import {
  buildConversationFileTree,
  deletionAffectsPreview
} from '../../src/service/conversation-file-tree-service.js';

import { describe, expect, it } from 'vitest';
type ConversationFileProjection = Parameters<typeof buildConversationFileTree>[0][number];

describe('Hosted conversation file tree', () => {
  it('distinguishes the persistent target of a deletion from a same-name temporary or replaced preview', () => {
    const file: ConversationFileProjection = {
      id: 'persistent',
      conversationId: 'chat',
      category: 'FILE',
      relativePath: 'images/chart.svg',
      displayName: 'chart.svg',
      mimeType: 'image/svg+xml',
      createdAt: 1,
      updatedAt: 1,
      size: 32,
      deleteRevision: 'revision'
    };
    const metadata = { ...file };
    delete metadata.deleteRevision;
    const link = {
      ...metadata,
      logicalPath: 'files/images/chart.svg',
      sitePath: file.relativePath
    };
    const scratch = { ...metadata, id: 'scratch', logicalPath: '/tmp/images/chart.svg' };
    const folder = { kind: 'DIRECTORY', path: 'images', name: 'images', children: [] } as const;
    const item = { kind: 'FILE', path: file.relativePath, name: file.displayName, file } as const;
    expect(deletionAffectsPreview(folder, scratch, scratch)).toBe(false);
    expect(deletionAffectsPreview(folder, link, link)).toBe(true);
    expect(deletionAffectsPreview(item, link, link)).toBe(true);
    expect(deletionAffectsPreview(item, file, file)).toBe(true);
    expect(deletionAffectsPreview(item, link, { ...link, updatedAt: 2 })).toBe(false);
    expect(deletionAffectsPreview(item, undefined, link)).toBe(false);
    expect(deletionAffectsPreview(item, file, { ...file, deleteRevision: 'replacement' })).toBe(
      false
    );
  });
  it('groups related files by relative path with directories first and sorted children', () => {
    const file = (id: string, relativePath: string): ConversationFileProjection => ({
      id,
      conversationId: 'conversation-1',
      category: 'OUTPUT',
      relativePath,
      displayName: relativePath.split('/').at(-1) ?? relativePath,
      mimeType: 'text/plain',
      size: 1,
      source: 'AGENT',
      createdAt: 1,
      updatedAt: 1
    });
    const tree = buildConversationFileTree([
      file('q2', 'reports/2026/q2.txt'),
      file('root', 'notes.txt'),
      file('logo', 'assets/logo.png'),
      file('summary', 'reports/summary.txt'),
      file('q1', 'reports/2026/q1.txt')
    ]);

    expect(tree.map((node) => [node.kind, node.path])).toEqual([
      ['DIRECTORY', 'assets'],
      ['DIRECTORY', 'reports'],
      ['FILE', 'notes.txt']
    ]);
    expect(tree[2]).toMatchObject({ file: { id: 'root' } });
    expect(tree[1]).toMatchObject({
      children: [
        {
          kind: 'DIRECTORY',
          path: 'reports/2026',
          children: [
            { kind: 'FILE', path: 'reports/2026/q1.txt', file: { id: 'q1' } },
            { kind: 'FILE', path: 'reports/2026/q2.txt', file: { id: 'q2' } }
          ]
        },
        { kind: 'FILE', path: 'reports/summary.txt', file: { id: 'summary' } }
      ]
    });
  });
});

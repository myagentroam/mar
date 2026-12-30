import { createQuotePaneWorkbench } from './support/workspace-file-workbench-controller-fixture.js';
import { describe, expect, it } from 'vitest';
import {
  gitQuoteIntent,
  fileQuoteColumns,
  locateFileQuote,
  locateText
} from '../../src/util/quote-location.js';
describe('Draft quote location', () => {
  it('restores the Git repository, version and rename without inventing a tool resource', () => {
    const target = { nodeId: 'node', workspaceId: 'workspace' };
    const quote = {
      id: '1',
      type: 'quote',
      source: 'diff',
      label: 'diff',
      path: 'new.ts',
      previousPath: 'old.ts',
      origin: 'HISTORY',
      revision: 'abc',
      repositoryPath: 'nested',
      text: 'review'
    } as const;
    expect(gitQuoteIntent(target, quote)).toEqual({
      ...target,
      kind: 'HISTORY_DIFF',
      path: 'new.ts',
      previousPath: 'old.ts',
      commit: 'abc',
      repositoryPath: 'nested',
      worktreePath: ''
    });
    expect(gitQuoteIntent(target, { ...quote, origin: 'TOOL_CHANGE' })).toBeUndefined();
  });
  it('prefers the selected occurrence and never guesses among moved duplicates', () => {
    const snapshot = { text: 'one', startLine: 2, startColumn: 3 };
    expect(locateFileQuote('one\n  one', snapshot)).toBe(6);
    expect(locateFileQuote('added\nline\n  one', snapshot)).toBe(13);
    expect(locateFileQuote('added\nline\n  one one', snapshot)).toBeUndefined();
    expect(locateFileQuote('added\nchanged', snapshot)).toBeUndefined();
    expect(locateText('aaa', 'aa', 9)).toBeUndefined();
  });
  it('uses UTF-16 columns on the first and last selected rows', () => {
    expect(fileQuoteColumns('🧭abc\r\ndef', 2, 8)).toEqual({ startColumn: 3, endColumn: 3 });
    expect(fileQuoteColumns('a\nb', 0, 2)).toEqual({ startColumn: 1, endColumn: 3 });
  });
});

it.each([{ repositoryPath: '' }, { repositoryPath: 'nested' }, { worktreePath: '/repo/linked' }])(
  'reopens the exact quoted file scope %o in its originating pane',
  async (scope) => {
    const owner = createQuotePaneWorkbench();
    try {
      const intent = gitQuoteIntent(
        { nodeId: 'node', workspaceId: 'workspace' },
        {
          id: 'file',
          type: 'quote',
          source: 'file',
          origin: 'WORKING_TREE',
          label: 'excerpt',
          path: 'src/main.ts',
          startLine: 1,
          endLine: 1,
          startColumn: 7,
          endColumn: 12,
          text: 'value',
          ...scope
        }
      );
      expect(intent).toBeDefined();
      await owner.openTab({ ...intent!, quotePane: 'aside' });
      expect(owner.activeTab.value).toMatchObject({
        ...scope,
        kind: 'WORKTREE_TEXT',
        quotePane: 'aside',
        path: 'src/main.ts',
        targetLine: 1,
        targetColumn: 7
      });
      expect(owner.frames.value[0]?.repositoryPath).toBe(scope.repositoryPath);
      expect(owner.frames.value[0]?.worktreePath.value).toBe(scope.worktreePath);
      expect(owner.frames.value[0]?.fileContent.value?.content).toContain('const value');
    } finally {
      owner.dispose();
    }
  }
);

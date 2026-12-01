import { expect, test } from 'vitest';
import { projectCodeDiff } from '@myagentroam/code-editor/diff-model';

// @test-covers packages/code-editor/src/util/code-diff.ts

test.each([
  ['@@ -1 +0,0 @@', 'second', ['removed', 'second'], 1],
  ['@@ -2 +1,0 @@', 'first\nthird', ['first', 'removed', 'third'], 2],
  ['@@ -2 +1,0 @@', 'first', ['first', 'removed'], 2]
])(
  'places zero-context deletions at the correct position (%s)',
  (hunk, afterText, expected, oldLine) => {
    const { workingTreeRows } = projectCodeDiff({ text: `${hunk}\n-removed`, afterText });
    expect(workingTreeRows.map(({ text }) => text)).toEqual(expected);
    expect(workingTreeRows.find(({ kind }) => kind === 'deleted')).toMatchObject({
      oldLine,
      diffIndex: 0,
      text: 'removed'
    });
  }
);

import { expect, test } from 'vitest';
import { diffNavigationSourceWindow, projectCodeDiff } from '@myagentroam/code-editor/diff-model';
import {
  MAX_NAVIGATION_SOURCE_CONTEXT_BYTES,
  navigationSourceWindow
} from '@myagentroam/code-editor/navigation';

// @test-covers packages/code-editor/src/util/code-diff.ts

test('navigation only counts changes present in the rendered text', () => {
  const text = '@@ -1 +1 @@\n-old\n+new\n@@ -50 +50 @@\n-later\n+last';
  const preview = projectCodeDiff({ text, afterText: 'new\nsecond', afterTruncated: true });
  expect(preview.changeCount).toBe(1);
  expect(projectCodeDiff({ text }).changeCount).toBe(2);
  expect(
    projectCodeDiff({ text: '@@ -1 +1 @@\n same\n@@ -5 +5 @@\n-a\n+b' }).unifiedLines.at(-1)
      ?.diffIndex
  ).toBe(0);
});

test('keeps both sides aligned across insertions, gaps and deletions', () => {
  const model = projectCodeDiff({
    text: '@@ -1 +1,2 @@\n a\n+b\n@@ -3,2 +4 @@\n-d\n e',
    afterText: 'a\nb\nc\ne'
  });
  expect(model.workingTreeRows.map((row) => [row.oldLine, row.lineNumber])).toEqual([
    [1, 1],
    [undefined, 2],
    [2, 3],
    [3, null],
    [4, 4]
  ]);
});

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

test('uses neighboring new-side lines even when a deleted row is painted between them', () => {
  const { afterLines, workingTreeRows } = projectCodeDiff({
    text: '@@ -1,3 +1,2 @@\n first\n-deleted\n second',
    afterText: 'first\nsecond'
  });
  expect(workingTreeRows.map(({ text }) => text)).toEqual(['first', 'deleted', 'second']);
  expect(diffNavigationSourceWindow(afterLines, 2, 2)).toEqual({
    text: 'first\nsecond',
    position: 8,
    from: -6
  });
});

test.each([
  [['first', '😀'.repeat(9_000), 'last'], 2, 9_001],
  [['é'.repeat(9_000), 'target', '😀'.repeat(9_000)], 2, 1],
  [[...Array<string>(8_500).fill(''), 'first'], 8_501, 0]
] as const)(
  'matches the canonical UTF-8 window for long new-side source (%#)',
  (lines, at, column) => {
    const lineStart = lines.slice(0, at - 1).reduce((length, line) => length + line.length + 1, 0);
    const expected = navigationSourceWindow(lines.join('\n'), lineStart + column);
    expect(diffNavigationSourceWindow(lines, at, column)).toEqual({
      ...expected,
      from: expected.from - lineStart
    });
  }
);

// @test-covers packages/code-editor/src/util/navigation-source-window.ts

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

test('whole source is returned unchanged when it fits the navigation window', () => {
  expect(navigationSourceWindow('const value = 1;', 6)).toEqual({
    text: 'const value = 1;',
    position: 6,
    from: 0
  });
});

test.each([
  ['an astral pair', '😀'.repeat(4_200), 1_001],
  ['emoji at the click boundary', `${'é'.repeat(5_000)}😀${'é'.repeat(5_000)}`, 5_000]
])(
  'never exceeds the byte budget and keeps the click inside the window (%s)',
  (_label, source, position) => {
    const window = navigationSourceWindow(source, position);
    expect(utf8Bytes(window.text)).toBeLessThanOrEqual(MAX_NAVIGATION_SOURCE_CONTEXT_BYTES);
    expect(window.from).toBeLessThanOrEqual(position);
    expect(window.position).toBe(position - window.from);
    expect(window.position).toBeGreaterThan(0);
    expect(window.position).toBeLessThanOrEqual(window.text.length);
    expect(window.text).toBe(source.slice(window.from, window.from + window.text.length));
  }
);

test.each([
  ['lone low surrogates', 'A\udc00'.repeat(4_000), 4_000],
  ['a leading lone low surrogate', `\udc00${'A'.repeat(20_000)}`, 0],
  ['a trailing lone high surrogate', `${'A'.repeat(20_000)}\ud800`, 20_000]
])('bounds lone surrogate text without splitting offsets (%s)', (_label, source, position) => {
  const window = navigationSourceWindow(source, position);
  expect(utf8Bytes(window.text)).toBeLessThanOrEqual(MAX_NAVIGATION_SOURCE_CONTEXT_BYTES);
  expect(window.from).toBeGreaterThanOrEqual(0);
  expect(window.position).toBeGreaterThanOrEqual(0);
  expect(window.position).toBeLessThanOrEqual(window.text.length);
  expect(window.text).toBe(source.slice(window.from, window.from + window.text.length));
});

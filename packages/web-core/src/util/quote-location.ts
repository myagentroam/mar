import type { WorkspaceTarget } from '../model/workbench.js';
import type { WorkspaceFileOpenIntent } from './workspace-file-tab.js';
import type { ComposerQuote } from '@myagentroam/protocol';

/** Hit-test individual lines, not the empty space inside a multiline bounding box. */
export function hitsQuoteRange(range: Range, event: MouseEvent): boolean {
  return Array.from(range.getClientRects()).some(
    (rect) =>
      event.clientX >= rect.left &&
      event.clientX <= rect.right &&
      event.clientY >= rect.top &&
      event.clientY <= rect.bottom
  );
}

/** Reopen only reconstructible Git sources. A tool change needs the original authorized change entry. */
export function gitQuoteIntent(
  target: WorkspaceTarget,
  quote: Extract<ComposerQuote, { source: 'file' | 'diff' }>
): WorkspaceFileOpenIntent | undefined {
  const source = {
    nodeId: target.nodeId,
    workspaceId: target.workspaceId,
    path: quote.path,
    repositoryPath: quote.repositoryPath ?? '',
    worktreePath: quote.worktreePath ?? ''
  };
  if (quote.origin === 'WORKING_TREE') {
    if (quote.source === 'diff') return { ...source, kind: 'WORKTREE_DIFF' };
    if (quote.repositoryPath === undefined && !quote.worktreePath) return;
    return {
      ...source,
      kind: 'WORKTREE_TEXT',
      ...(quote.repositoryPath === undefined ? {} : { gitFile: true }),
      targetLine: quote.startLine,
      ...(quote.startColumn ? { targetColumn: quote.startColumn } : {})
    };
  }
  if (quote.origin !== 'HISTORY' || !quote.revision) return;
  const history = { ...source, commit: quote.revision };
  if (quote.source === 'diff')
    return {
      ...history,
      kind: 'HISTORY_DIFF',
      ...(quote.previousPath ? { previousPath: quote.previousPath } : {})
    };
  return {
    ...history,
    kind: 'HISTORY_TEXT',
    targetLine: quote.startLine,
    ...(quote.startColumn ? { targetColumn: quote.startColumn } : {})
  };
}

/** CodeMirror and native textareas both measure LF-normalized UTF-16 offsets. */
export function fileQuoteColumns(content: string, from: number, to: number) {
  const text = content.replace(/\r\n?/gu, '\n');
  return {
    startColumn: from - (from ? text.lastIndexOf('\n', from - 1) : -1),
    endColumn: to - (to > 1 ? text.lastIndexOf('\n', to - 2) : -1)
  };
}
export function locateText(text: string, excerpt: string, expected: number): number | undefined {
  if (!excerpt) return undefined;
  if (expected >= 0 && text.startsWith(excerpt, expected)) return expected;
  const first = text.indexOf(excerpt);
  return first >= 0 && text.indexOf(excerpt, first + 1) < 0 ? first : undefined;
}
export function locateFileQuote(
  text: string,
  quote: { text: string; startLine: number; startColumn?: number | undefined }
) {
  let offset = 0;
  for (let line = 1; line < quote.startLine; line++) {
    offset = text.indexOf('\n', offset) + 1;
    if (!offset) {
      offset = -1;
      break;
    }
  }
  const expected = offset < 0 || !quote.startColumn ? -1 : offset + quote.startColumn - 1;
  return locateText(
    text,
    quote.text,
    expected >= 0 && !text.slice(offset, expected).includes('\n') ? expected : -1
  );
}

/** Rebuild native ranges from visible text, never from a stored DOM node or Markdown markup. */
export function replyQuoteRange(
  body: HTMLElement,
  quote: Extract<ComposerQuote, { source: 'assistant' }>
) {
  const walker = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const nodes: { node: Text; separator: string }[] = [];
  const expectedOffset = (quote.textOffset ?? 0) - 1;
  let expected = expectedOffset,
    offset = 0;
  let previous: HTMLTableCellElement | undefined;
  // Selection serializes cell boundaries as tabs. Range offsets count only
  // actual UTF-16 text, so project the anchor and range through the same gaps.
  const table = quote.text.includes('\t') && body.querySelector('table');
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const node = current as Text;
    if (!node.length) continue;
    const cell = table ? node.parentElement?.closest<HTMLTableCellElement>('td,th') : undefined;
    let separator = '';
    if (cell && previous && cell !== previous && cell.parentElement === previous.parentElement) {
      separator = '\t'.repeat(cell.cellIndex - previous.cellIndex);
      if (offset <= expectedOffset) expected += separator.length;
    }
    if (cell || node.data.trim()) previous = cell ?? undefined;
    nodes.push({ node, separator });
    offset += node.length;
  }
  const text = nodes.map(({ node, separator }) => separator + node.data).join('');
  // Native selection inserts layout newlines between Markdown blocks, unlike Range.toString().
  const excerpt = quote.text.replace(/\n/gu, '');
  // A literal tab in a code block can be an exact match elsewhere while the
  // selected table contains formatting newlines. Compare both in one projection
  // before accepting a relocated match; never let the code block win by default.
  const position =
    table && !(expected >= 0 && text.startsWith(quote.text, expected))
      ? undefined
      : locateText(text, quote.text, expected);
  const compact = position === undefined;
  const from =
    position ??
    locateText(
      text.replace(/\n/gu, ''),
      excerpt,
      expected < 0 ? -1 : text.slice(0, expected).replace(/\n/gu, '').length
    );
  if (from === undefined) return;
  const end = from + (compact ? excerpt.length : quote.text.length);
  const range = body.ownerDocument.createRange();
  let index = 0;
  for (const { node, separator } of nodes) {
    // A synthetic tab has no text-node offset. Clamp partial selections to
    // the adjacent cell edge rather than leaving the Range at document start.
    if (separator && index <= from && from < index + separator.length) range.setStart(node, 0);
    index += separator.length;
    if (separator && end <= index) {
      range.setEnd(node, 0);
      return range.collapsed ? undefined : range;
    }
    for (let i = 0; i < node.length; i++) {
      if (compact && node.data[i] === '\n') continue;
      if (index === from) range.setStart(node, i);
      if (++index === end) {
        range.setEnd(node, i + 1);
        return range;
      }
    }
  }
}

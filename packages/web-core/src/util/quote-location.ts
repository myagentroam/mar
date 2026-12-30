import type { WorkspaceTarget } from '../model/workbench.js';
import type { WorkspaceFileOpenIntent } from './workspace-file-tab.js';
import type { ComposerQuote } from '@myagentroam/protocol';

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
  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
  const text = nodes.map((node) => node.data).join('');
  const expected = (quote.textOffset ?? 0) - 1;
  // Native selection inserts layout newlines between Markdown blocks, unlike Range.toString().
  const excerpt = quote.text.replace(/\n/gu, '');
  const position = locateText(text, quote.text, expected);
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
  for (const node of nodes) {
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

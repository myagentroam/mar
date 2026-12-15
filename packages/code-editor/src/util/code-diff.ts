import { unifiedDiffLines, type UnifiedDiffLine } from './diff-selection.js';
import {
  MAX_NAVIGATION_SOURCE_CONTEXT_BYTES,
  navigationSourceWindow,
  type NavigationSourceWindow
} from './navigation-source-window.js';

interface DiffHunk {
  readonly addedLines: readonly number[];
  readonly deletedLines: readonly {
    readonly text: string;
    readonly insertBefore: number;
    readonly oldLine: number;
  }[];
}

export interface DiffRow {
  readonly kind: 'context' | 'added' | 'deleted';
  readonly lineNumber: number | null;
  readonly oldLine?: number;
  readonly text: string;
  readonly diffIndex: number | undefined;
}

export interface CodeDiffInput {
  readonly text?: string;
  readonly afterText?: string;
  readonly afterTruncated?: boolean;
}

/** Project unified text and optional full new text into one model for painting and selection. */
export function projectCodeDiff({ text = '', afterText, afterTruncated }: CodeDiffInput) {
  const afterLines = afterText === undefined ? [] : textLines(afterText);
  let maxLine = afterLines.length;
  let patchCount = 0;
  let hunkIndex: number | undefined;
  const unifiedLines = unifiedDiffLines(text).map((line) => {
    if (line.hunk) hunkIndex = undefined;
    maxLine = Math.max(maxLine, line.newLine ?? 0, line.oldLine ?? 0);
    const changed = (line.oldLine === undefined) !== (line.newLine === undefined);
    if (changed && hunkIndex === undefined) hunkIndex = patchCount++;
    return { ...line, diffIndex: changed ? hunkIndex : undefined };
  });
  // A patch can extend beyond the loaded worktree. Only number navigation
  // targets with a rendered row, including a deletion at the end of a file.
  const endOfFile = afterLines.length + 1;
  const hunks =
    afterText === undefined
      ? []
      : parseDiffHunks(unifiedLines).filter(
          (hunk) =>
            hunk.addedLines.some((line) => line <= afterLines.length) ||
            hunk.deletedLines.some((line) => line.insertBefore <= endOfFile)
        );
  const deletedBefore = new Map<number, DiffRow[]>();
  const addedAt = new Map<number, number>();
  hunks.forEach((hunk, diffIndex) => {
    for (const line of hunk.addedLines) if (!addedAt.has(line)) addedAt.set(line, diffIndex);
    for (const deleted of hunk.deletedLines) {
      const rows = deletedBefore.get(deleted.insertBefore) ?? [];
      rows.push({
        kind: 'deleted',
        lineNumber: null,
        oldLine: deleted.oldLine,
        text: deleted.text,
        diffIndex
      });
      deletedBefore.set(deleted.insertBefore, rows);
    }
  });
  const rows: DiffRow[] = [];
  // Unchanged lines between hunks advance both sides. Insertions advance only
  // the new side; removed rows have already consumed their old coordinates.
  let oldLine = 1;
  afterLines.forEach((text, index) => {
    const lineNumber = index + 1;
    const removed = deletedBefore.get(lineNumber);
    if (removed) {
      rows.push(...removed);
      oldLine += removed.length;
    }
    const diffIndex = addedAt.get(lineNumber);
    rows.push({
      kind: diffIndex === undefined ? 'context' : 'added',
      lineNumber,
      ...(diffIndex === undefined && hunks.length ? { oldLine: oldLine++ } : {}),
      text,
      diffIndex
    });
  });
  rows.push(...(deletedBefore.get(endOfFile) ?? []));
  return {
    hasFullText: afterText !== undefined,
    hasUnifiedText: text.length > 0,
    afterLines,
    afterTruncated: afterTruncated === true,
    lineDigits: String(Math.max(oldLine - 1, maxLine)).length,
    changeCount: afterText === undefined ? patchCount : hunks.length,
    workingTreeRows: rows,
    unifiedLines,
    unifiedLineKinds: historyDiffLineKindsFor(unifiedLines)
  };
}

export type CodeDiffModel = ReturnType<typeof projectCodeDiff>;

/** Uses contiguous new-side text only; `from` is relative to the clicked row. */
export function diffNavigationSourceWindow(
  afterLines: CodeDiffModel['afterLines'],
  lineNumber: number,
  column: number
): NavigationSourceWindow {
  const lineIndex = lineNumber - 1;
  const line = afterLines[lineIndex]!;
  const limit = MAX_NAVIGATION_SOURCE_CONTEXT_BYTES;
  const before = [line.slice(Math.max(0, column - limit), column)];
  const after = [line.slice(column, column + limit)];
  let beforeLength = before[0]!.length;
  let afterLength = after[0]!.length;
  // One UTF-16 unit consumes at least one byte. Bound the source we assemble
  // before applying the shared UTF-8 window, including the intervening newlines.
  for (let i = lineIndex - 1; i >= 0 && beforeLength < limit; i -= 1) {
    const previous = afterLines[i]!;
    const text = previous.slice(Math.max(0, previous.length - (limit - beforeLength - 1)));
    before.push(`${text}\n`);
    beforeLength += text.length + 1;
  }
  for (let i = lineIndex + 1; i < afterLines.length && afterLength < limit; i += 1) {
    const text = afterLines[i]!.slice(0, limit - afterLength - 1);
    after.push('\n', text);
    afterLength += text.length + 1;
  }
  const source = before.reverse().join('') + after.join('');
  const window = navigationSourceWindow(source, beforeLength);
  return { ...window, from: column - beforeLength + window.from };
}

function textLines(value: string): readonly string[] {
  if (value.length === 0) return [];
  return value.endsWith('\n') ? value.slice(0, -1).split('\n') : value.split('\n');
}

function parseDiffHunks(lines: readonly UnifiedDiffLine[]): readonly DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current:
    | {
        addedLines: number[];
        deletedLines: { text: string; insertBefore: number; oldLine: number }[];
      }
    | undefined;
  let afterLine = 1;
  for (const line of lines) {
    if (line.hunk) {
      current = { addedLines: [], deletedLines: [] };
      hunks.push(current);
      const newRange = /\+(\d+)(?:,(\d+))? @@/.exec(line.text);
      // A zero-length new range denotes the line before the deletion point.
      afterLine = Number(newRange?.[1] ?? 1) + (newRange?.[2] === '0' ? 1 : 0);
    } else if (current && line.oldLine !== undefined && line.newLine === undefined) {
      current.deletedLines.push({
        text: line.text.slice(1),
        insertBefore: afterLine,
        oldLine: line.oldLine
      });
    } else if (line.newLine !== undefined) {
      if (line.oldLine === undefined) current?.addedLines.push(line.newLine);
      afterLine = line.newLine + 1;
    }
  }
  return hunks;
}

function historyDiffLineKindsFor(
  lines: readonly UnifiedDiffLine[]
): readonly (string | undefined)[] {
  let hunkPrefixWidth = 0;
  return lines.map(({ text: line }) => {
    if (line.startsWith('diff ')) {
      hunkPrefixWidth = 0;
      return 'is-meta';
    }
    const hunk = /^(@{2,})\s/u.exec(line);
    if (hunk !== null) {
      const hunkPrefix = hunk[1];
      if (hunkPrefix === undefined) return 'is-meta';
      hunkPrefixWidth = hunkPrefix.length - 1;
      return 'is-hunk';
    }
    if (line.startsWith('\\ No newline')) return 'is-meta';
    if (hunkPrefixWidth > 0) {
      const prefixes = line.slice(0, hunkPrefixWidth);
      if (prefixes.includes('+') && prefixes.includes('-')) return 'is-mixed';
      if (prefixes.includes('+')) return 'is-added';
      if (prefixes.includes('-')) return 'is-deleted';
      return undefined;
    }
    if (/^\+\+\+\s/u.test(line)) return 'is-added';
    if (/^---\s/u.test(line)) return 'is-deleted';
    if (line.startsWith('index ') || line.startsWith('mode ') || line.startsWith('old mode ')) {
      return 'is-meta';
    }
    if (line.startsWith('new mode ') || line.startsWith('new file ')) return 'is-meta';
    if (line.startsWith('deleted file ') || line.startsWith('similarity ')) return 'is-meta';
    if (line.startsWith('dissimilarity ') || line.startsWith('rename ')) return 'is-meta';
    if (line.startsWith('copy ') || line.startsWith('Binary files ')) return 'is-meta';
    if (line.startsWith('GIT binary patch') || line.startsWith('literal ')) return 'is-meta';
    if (line.startsWith('delta ')) return 'is-meta';
    return undefined;
  });
}

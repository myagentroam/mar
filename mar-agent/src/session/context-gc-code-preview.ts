import { legacyCodeStringRanges } from './context-gc-legacy-ranges.js';
import { parseCellSource } from '../tools/code-mode/native-parser.js';

// Bound the history scan independently of cell execution. Planning and checkpoint
// validation must not choose different folds as the host stack and JIT change.
const SCAN_LIMITS = { maxTokens: 1024, maxDepth: 128 };
const SOURCE_LIMIT = 1280;
// Reserve room for the entire middle marker, including its line breaks.
const SOURCE_EDGE = (SOURCE_LIMIT - 32) / 2;

function omission(text: string): string {
  const lines = text.match(/\r\n|[\n\r\u2028\u2029]/gu)?.length ?? 0;
  return lines
    ? `\n[... ${lines} line${lines === 1 ? '' : 's'} omitted ...]\n`
    : `[... ${[...text].length} chars omitted ...]`;
}

// Slice by Unicode characters but keep the engine's UTF-16 coordinates. Never split CRLF.
function edges(text: string, limit: number, size: number) {
  if (text.length <= limit) return;
  const characters = [...text];
  if (characters.length <= limit) return;
  let left = characters.slice(0, size).join('').length;
  let right = text.length - characters.slice(-size).join('').length;
  if (text[left - 1] === '\r' && text[left] === '\n') left--;
  if (text[right - 1] === '\r' && text[right] === '\n') right++;
  return { left, right };
}

function legacySpans(source: string) {
  return legacyCodeStringRanges(source, SCAN_LIMITS).map(({ start, end }) => {
    const cut = edges(source.slice(start, end), 256, 64);
    return { kind: 'legacy', omission: cut && { start: start + cut.left, end: start + cut.right } };
  });
}

/** Project history only. Copy unmodified slices; never print an AST or execute a preview. */
export function previewCodeSource(source: string, legacy = false): string {
  const gaps: { start: number; end: number; from: number; to: number }[] = [];
  let folded = '';
  let cursor = 0;
  const spans = legacy ? legacySpans(source) : parseCellSource(source, SCAN_LIMITS).ranges;
  for (const { omission: cut, kind } of spans) {
    if (!cut) continue;
    const { start, end } = cut;
    folded += source.slice(cursor, start);
    const from = folded.length;
    const removed = source.slice(start, end);
    if (kind === 'heredoc' && source[start - 1] === '\n' && source[end - 1] === '\n') {
      const count = removed.match(/\r\n|[\r\n\u2028\u2029]/gu)!.length;
      folded += `[... ${count} lines omitted ...]` + (removed.endsWith('\r\n') ? '\r\n' : '\n');
    } else folded += omission(removed);
    cursor = end;
    gaps.push({ start, end, from, to: folded.length });
  }
  folded += source.slice(cursor);
  const cut = edges(folded, SOURCE_LIMIT, SOURCE_EDGE);
  if (!cut) return folded;

  // Translate both cuts back to the original source. Merge a touched marker into
  // the middle omission rather than splitting it or counting its display characters.
  let { left, right } = cut;
  let start = left;
  let end = right;
  for (const gap of gaps) {
    if (gap.from > right) break;
    if (gap.to < left) start = gap.end + left - gap.to;
    else if (gap.from <= left) {
      left = gap.from;
      start = gap.start;
    }
    if (gap.to < right) end = gap.end + right - gap.to;
    else {
      right = gap.to;
      end = gap.end;
      break;
    }
  }
  return folded.slice(0, left) + omission(source.slice(start, end)) + folded.slice(right);
}

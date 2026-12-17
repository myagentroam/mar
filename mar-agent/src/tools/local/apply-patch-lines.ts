import { AgentError } from '../../error.js';
import type { PatchHunk as Hunk } from './apply-patch-parser.js';

/** Apply parsed updates to logical lines without filesystem access or changing the caller's input. */
export function applyPatchHunks(
  original: readonly string[],
  hunks: readonly Hunk[],
  path: string,
  mode: 'first' | 'unique'
): string[] {
  const lines = [...original];
  let searchStart = 0;
  for (const [hunkIndex, hunk] of hunks.entries()) {
    const locate = (pattern: string[], label: string) => {
      const position = seekSequence(lines, pattern, searchStart, mode);
      if (position !== undefined && position >= 0) return position;
      const reason = position === undefined ? 'missing' : 'ambiguous';
      const problem = reason === 'missing' ? 'could not find' : 'found multiple matches for';
      throw new AgentError(
        'MAR_AGENT_PATCH_CONFLICT',
        `Patch hunk ${hunkIndex + 1} ${problem} ${label} in ${path}:\n${summarizePatchLines(pattern)}`,
        { details: { reason, hunk: hunkIndex + 1 } }
      );
    };
    if (hunk.changeContext !== undefined)
      searchStart = locate([hunk.changeContext], 'change context') + 1;
    const position = locate(hunk.oldLines, 'expected lines');
    if (hunk.anchor) {
      searchStart = position + hunk.oldLines.length;
      continue;
    }
    const replacement = materializeHunk(lines, position, hunk.patchLines);
    lines.splice(position, hunk.oldLines.length, ...replacement);
    searchStart = position + replacement.length;
  }
  return lines;
}

function materializeHunk(
  source: readonly string[],
  position: number,
  patchLines: readonly Hunk['patchLines'][number][]
) {
  const replacement: string[] = [];
  let sourceOffset = 0;
  for (const line of patchLines) {
    if (line.kind === 'addition') {
      replacement.push(line.value);
      continue;
    }
    if (line.kind === 'context') replacement.push(source[position + sourceOffset]!);
    sourceOffset++;
  }
  return replacement;
}

function seekSequence(
  lines: readonly string[],
  pattern: readonly string[],
  start: number,
  mode: 'first' | 'unique'
) {
  if (!pattern.length) return start;
  if (pattern.length > lines.length - start) return undefined;
  const tiers = [
    (line: string) => line,
    (line: string) => line.trimEnd(),
    (line: string) => line.trim(),
    normalizePatchContext
  ];
  // Only ties at the best matching tier are ambiguous. Normalize the pattern once
  // per tier, not once per candidate line when a large hunk fails to match.
  for (const normalize of tiers) {
    const expected = pattern.map(normalize);
    let found: number | undefined;
    for (let position = start; position <= lines.length - pattern.length; position++) {
      if (!expected.every((line, offset) => normalize(lines[position + offset]!) === line))
        continue;
      if (mode === 'first') return position;
      if (found !== undefined) return -1;
      found = position;
    }
    if (found !== undefined) return found;
  }
  return undefined;
}

function normalizePatchContext(value: string) {
  return [...value.trim()]
    .map((character) => {
      if ('‐‑‒–—―−'.includes(character)) return '-';
      if ('‘’‚‛'.includes(character)) return "'";
      if ('“”„‟'.includes(character)) return '"';
      if ('            　'.includes(character)) return ' ';
      return character;
    })
    .join('');
}

function summarizePatchLines(lines: readonly string[]) {
  const value = lines.join('\n');
  return value.length <= 1_000 ? value : `${[...value].slice(0, 1_000).join('')}…`;
}

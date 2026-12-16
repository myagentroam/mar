import { parsePatch } from '@myagentroam/agent';
import { z } from 'zod';

export const summaryLimit = 8000;
const response = z.object({ patch: z.string().max(65536).nullable() }).strict();
function invalid(): never {
  throw new Error('MEMORY_INVALID_PATCH');
}

/** Only one virtual document. Unlike workspace edits, an ambiguous or approximate match is unsafe. */
export function applyMemoryPatch(current: string, raw: unknown): string | null {
  const { patch } = response.parse(raw);
  if (patch === null) return null;
  const changes = parsePatch(patch);
  const change = changes[0];
  if (changes.length !== 1 || change?.path !== 'memory.md') return invalid();
  const output: string[] = [];
  if (change.kind === 'add' && current === '') {
    if (!change.lines.length) return invalid();
    output.push(...change.lines);
  } else if (change.kind === 'update' && current !== '' && !change.targetPath) {
    const lines = current.split('\n');
    let cursor = 0;
    for (const hunk of change.hunks) {
      if (hunk.changeContext || hunk.anchor) return invalid();
      const { oldLines } = hunk;
      let match = -1;
      for (let i = cursor; i <= lines.length - oldLines.length; i++) {
        if (lines[i] !== oldLines[0] || !oldLines.every((line, j) => lines[i + j] === line))
          continue;
        if (match !== -1) return invalid();
        match = i;
      }
      if (match === -1) return invalid();
      output.push(...lines.slice(cursor, match));
      for (const line of hunk.patchLines) if (line.kind !== 'deletion') output.push(line.value);
      cursor = match + oldLines.length;
    }
    output.push(...lines.slice(cursor));
  } else return invalid();
  const text = output.join('\n');
  if (text.length > summaryLimit) return invalid();
  return text;
}

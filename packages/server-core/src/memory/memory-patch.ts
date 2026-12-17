import { AgentError, applyPatchHunks, parsePatch } from '@myagentroam/agent';
import { z } from 'zod';

export const summaryLimit = 8000;
const response = z.object({ patch: z.string().max(65536).nullable() }).strict();
const corrections = {
  MEMORY_PATCH_RESPONSE:
    'Call submit_patch exactly once with only the patch field (string or null).',
  MEMORY_PATCH_SYNTAX:
    'Check patch markers and line prefixes. Insertion hunks need unchanged context in the body.',
  MEMORY_PATCH_TARGET:
    'Only edit memory.md. Add to an empty profile; otherwise use Update without moving or deleting the file.',
  MEMORY_PATCH_MISSING:
    'Copy complete old lines from current in order. Do not use line numbers or match previously added lines.',
  MEMORY_PATCH_AMBIGUOUS: 'Include adjacent unchanged lines to make each match unique.',
  MEMORY_PATCH_LIMIT: 'Shorten the patch and keep the resulting profile within the character limit.'
};

/** SDK diagnostics may quote private text. Only expose a fixed hint and numeric location. */
export class MemoryPatchError extends Error {
  readonly feedback: string;
  constructor(code: keyof typeof corrections, location = '') {
    super(code);
    this.feedback = `${code}${location}: ${corrections[code]}`;
  }
}

/** Apply the SDK grammar and matching rules without allowing filesystem operations or ambiguous edits. */
export function applyMemoryPatch(current: string, raw: unknown): string | null {
  const result = response.safeParse(raw);
  if (!result.success)
    throw new MemoryPatchError(
      result.error.issues.some((issue) => issue.code === 'too_big')
        ? 'MEMORY_PATCH_LIMIT'
        : 'MEMORY_PATCH_RESPONSE'
    );
  const { patch } = result.data;
  if (patch === null) return null;
  let lines: string[];
  try {
    const changes = parsePatch(patch);
    const change = changes[0];
    if (changes.length !== 1 || change?.path !== 'memory.md')
      throw new MemoryPatchError('MEMORY_PATCH_TARGET');
    if (change.kind === 'add' && !current && change.lines.length) lines = change.lines;
    else if (change.kind === 'update' && current && !change.targetPath)
      lines = applyPatchHunks(current.split('\n'), change.hunks, change.path, 'unique');
    else throw new MemoryPatchError('MEMORY_PATCH_TARGET');
  } catch (error) {
    if (!(error instanceof AgentError)) throw error;
    const { reason, hunk, line, column } = error.details ?? {};
    if (error.code === 'MAR_AGENT_PATCH_CONFLICT')
      throw new MemoryPatchError(
        reason === 'ambiguous' ? 'MEMORY_PATCH_AMBIGUOUS' : 'MEMORY_PATCH_MISSING',
        ` at hunk ${hunk}`
      );
    if (error.code === 'MAR_AGENT_TOOL_INPUT_INVALID')
      throw new MemoryPatchError(
        'MEMORY_PATCH_SYNTAX',
        line ? ` at line ${line}, column ${column}` : ''
      );
    if (error.code === 'MAR_AGENT_TOOL_OUTPUT_LIMIT')
      throw new MemoryPatchError('MEMORY_PATCH_LIMIT');
    throw error;
  }
  const text = lines.join('\n');
  if (text.length > summaryLimit) throw new MemoryPatchError('MEMORY_PATCH_LIMIT');
  return text;
}

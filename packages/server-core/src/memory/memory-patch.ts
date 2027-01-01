import { AgentError, applyPatchHunks, parsePatch } from '@myagentroam/agent';
import { z } from 'zod';

export const summaryLimit = 8000;
const response = z.object({ patch: z.string().nullable() }).strict();
const corrections = {
  MEMORY_PATCH_RESPONSE:
    'Call exactly one available tool with its declared arguments. Use finish_memory to confirm.',
  MEMORY_SEARCH_QUERY: 'Use concise search terms instead of long passages.',
  MEMORY_SECTION_INVALID:
    'Use a declared section, optional plain topic name and single-line items without bullets or headings.',
  MEMORY_ITEM_TARGET:
    'For numbered drafts select distinct integer IDs from this section and topic; otherwise use exact current statements without bullets. To add, use replace: [] and nonempty items.',
  MEMORY_DIRECTIVE_EVIDENCE:
    'Keep existing directives verbatim unless a fresh user correction applies. Cite its evidence number in correction.',
  MEMORY_PROFILE_DUPLICATE:
    'Remove repeated statements with edit_items. Keep each fact only in its most specific section.',
  MEMORY_PROFILE_EMPTY: 'Automatic learning must not erase the entire profile.',
  MEMORY_PATCH_SYNTAX:
    'Check patch markers and line prefixes. Insertion hunks need unchanged context in the body.',
  MEMORY_PATCH_TARGET:
    'Only edit memory.md. Add to an empty profile; otherwise use Update without moving or deleting the file.',
  MEMORY_PATCH_MISSING:
    'Copy complete old lines from current in order. Do not use line numbers or match previously added lines.',
  MEMORY_PATCH_AMBIGUOUS: 'Include adjacent unchanged lines to make each match unique.',
  MEMORY_PATCH_LIMIT: 'Shorten the draft with edit_items before finishing.'
};

/** SDK diagnostics may quote private text. Only expose a fixed hint and numeric location. */
export class MemoryPatchError extends Error {
  readonly feedback: string;
  constructor(
    readonly code: keyof typeof corrections,
    location = '',
    readonly facts?: Record<string, string | number>
  ) {
    super(code);
    this.feedback = `${code}${location}: ${corrections[code]}${facts ? ` ${JSON.stringify(facts)}` : ''}`;
  }
}

/** Apply the SDK grammar and matching rules without allowing filesystem operations or ambiguous edits. */
export function applyMemoryPatch(current: string, raw: unknown): string | null {
  const result = response.safeParse(raw);
  if (!result.success) throw new MemoryPatchError('MEMORY_PATCH_RESPONSE');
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

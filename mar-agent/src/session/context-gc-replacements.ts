import { historyMarkup, contextGcRetainedInputMarkup } from './context-gc-markup.js';
import { modelTokenBudgetBytes } from '../runtime/token-budget.js';
import { readCodeSource, replaceHeredocs } from '../tools/code-mode/heredoc.js';
import type { ParsedReadContextItem } from '../prompts/read-context.js';
import {
  parseApplyPatchResult,
  parseApplyPatchPartialResult
} from '../tools/shared/patch-result.js';

const RAW_MODEL_CONTEXT_PREVIEW_CHARACTERS = 256;
const EXEC_COMMAND_PREVIEW_CHARACTERS = 256;
const EXEC_INPUT_COMPLETE_CHARACTERS = EXEC_COMMAND_PREVIEW_CHARACTERS * 2;
const TEXT_PREVIEW_CHARACTERS = 512;
const HEREDOC_PREVIEW_CHARACTERS = 512;

export function hasGenericContextGcPreview(originalContent: string): boolean {
  // Each Unicode code point occupies one or two UTF-16 units. Count only ambiguous lengths.
  const limit = TEXT_PREVIEW_CHARACTERS * 2;
  if (originalContent.length <= limit) return false;
  return originalContent.length > limit * 2 || [...originalContent].length > limit;
}

import type { ContextGcWebToolName } from './context-gc-contract.js';
export type { ContextGcWebToolName } from './context-gc-contract.js';

export interface ContextGcCodeModeInput {
  readonly code: string;
  readonly inputMode: 'freeform' | 'json';
}

export function normalizeContextGcCodeModeInput(
  arguments_: unknown
): ContextGcCodeModeInput | undefined {
  if (typeof arguments_ === 'string' && arguments_.length > 0)
    return { code: arguments_, inputMode: 'freeform' };
  if (
    isRecord(arguments_) &&
    Object.keys(arguments_).length === 1 &&
    typeof arguments_.code === 'string' &&
    arguments_.code.length > 0
  )
    return { code: arguments_.code, inputMode: 'json' };
  return undefined;
}

// Old checkpoints compare the exact preamble-era preview. Only history recognizes this
// format; never forward historical declarations to the executable grammar.
function legacyCodeParts(code: string, offset: number) {
  const opening = /^(?:[ \t]*\r?\n)*[ \t]*\/\/ @heredoc[ \t]*(?:\r?\n|$)/u.exec(code.slice(offset));
  if (!opening) return;
  offset += opening[0].length;
  const blocks = new Map<string, string>();
  let pending: { tag: string; name: string; start: number } | undefined;
  while (offset < code.length) {
    const start = offset;
    const lf = code.indexOf('\n', start);
    const line = code.slice(start, lf === -1 ? code.length : lf).replace(/\r$/u, '');
    offset = lf === -1 ? code.length : lf + 1;
    if (pending) {
      if (line === pending.tag) {
        blocks.set(pending.name, code.slice(pending.start, start));
        pending = undefined;
      }
    } else if (line.trim() === '// @endheredoc') {
      if (!blocks.size) return;
      return {
        js: code.slice(offset),
        blocks: Array.from(blocks, ([name, body]) => ({ name, body }))
      };
    } else if (line.trim()) {
      const match = /^hdoc\.([a-zA-Z_$][\w$]*)[ \t]*=[ \t]*<<'([^'\r\n]+)'$/u.exec(line.trim());
      if (!match || blocks.has(match[1]!)) return;
      pending = { name: match[1]!, tag: match[2]!, start: offset };
    }
  }
}

/** Planning and checkpoint validation share one preview of the submitted cell, never generated JS. */
export function contextGcCodePreview(code: string) {
  if (code.length <= HEREDOC_PREVIEW_CHARACTERS) return undefined;
  const parsed = readCodeSource(code);
  const parts = parsed.optionsError
    ? undefined
    : parsed.blocks.length
      ? {
          js: replaceHeredocs(code, parsed.blocks, () => '…;', parsed.optionsEnd),
          blocks: parsed.blocks
        }
      : legacyCodeParts(code, parsed.optionsEnd);
  if (!parts)
    return hasGenericContextGcPreview(code)
      ? { source: unicodeHeadTail(code, TEXT_PREVIEW_CHARACTERS) }
      : undefined;
  const { js } = parts;
  const blocks = parts.blocks.map(({ name, body }) => ({
    name,
    body,
    characters: [...body],
    budget: 0
  }));
  // Short blocks return spare capacity to the shared budget. Render in declaration order.
  let remaining = HEREDOC_PREVIEW_CHARACTERS;
  const shortestFirst = [...blocks].sort((a, b) => a.characters.length - b.characters.length);
  for (const [index, block] of shortestFirst.entries()) {
    block.budget = Math.min(
      block.characters.length,
      Math.ceil(remaining / (blocks.length - index))
    );
    remaining -= block.budget;
  }
  if (!hasGenericContextGcPreview(js) && blocks.every((b) => b.characters.length === b.budget))
    return undefined;
  return {
    source: unicodeHeadTail(js, TEXT_PREVIEW_CHARACTERS),
    heredocs: blocks.map(({ name, body, characters, budget }) => ({
      name,
      originalBytes: Buffer.byteLength(body),
      preview: characters.length === budget ? body : truncatedHeadTail(characters, budget)
    }))
  };
}

export function contextGcCodeModeInputReplacement(
  input: ContextGcCodeModeInput,
  retainedInputs: readonly unknown[] = [],
  preview = contextGcCodePreview(input.code)
): unknown {
  const content = preview
    ? historyMarkup('code', {
        status: 'completed',
        originalBytes: Buffer.byteLength(input.code),
        lines: lineCount(input.code),
        note: 'This cell already ran. Incomplete source preview; do not replay.',
        ...preview,
        retainedInputs
      })
    : input.code;
  return input.inputMode === 'freeform' ? content : { code: content };
}

export function contextGcCodeModeOutputReplacement(
  originalContent: string,
  truncated: boolean
): string {
  return outputPreview('Cell output', originalContent, truncated);
}

function outputPreview(
  label: string,
  originalContent: string,
  truncated: boolean,
  toolName?: string
): string {
  const preview = unicodeHeadTail(originalContent, TEXT_PREVIEW_CHARACTERS);
  const previewComplete = !truncated && preview === originalContent;
  return JSON.stringify({
    toolName,
    originalBytes: Buffer.byteLength(originalContent),
    lines: lineCount(originalContent),
    truncated,
    preview,
    previewComplete,
    note: previewComplete
      ? label + ' shown in full.'
      : label + ' preview only. Some content is omitted.'
  });
}

export interface ContextGcPatchFile {
  readonly path: string;
  readonly targetPath?: string;
  readonly operation: 'added' | 'modified' | 'deleted' | 'moved';
  readonly addedLines: number;
  readonly deletedLines: number;
}

export interface ContextGcPatchResult {
  readonly files: readonly ContextGcPatchFile[];
  readonly totals: {
    readonly files: number;
    readonly addedLines: number;
    readonly deletedLines: number;
  };
}

interface ContextGcExecMetadata {
  readonly cached?: true;
  readonly waitOutcome?: 'timeout' | 'interrupted';
  readonly reason?: 'steer' | 'superseded';
  readonly processId?: string;
  readonly exitCode?: number | null;
  readonly truncated: boolean;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly stdoutDroppedBytes: number;
  readonly stderrDroppedBytes: number;
}

export type ContextGcExecResult = ContextGcExecMetadata &
  (
    | {
        readonly source: 'STRUCTURED';
        readonly status: 'running' | 'completed' | 'cancelled';
        readonly stdout: string;
        readonly stderr: string;
      }
    | {
        readonly source: 'MODEL_CONTEXT_TRUNCATED';
        readonly status: 'completed' | 'cancelled';
        readonly modelContextContent: string;
      }
  );

export function contextGcPatchResultFromCompletedPayload(
  payload: unknown
): ContextGcPatchResult | undefined {
  if (!isRecord(payload) || payload.type !== 'tool.completed') return undefined;
  const result = parseApplyPatchResult(payload.data);
  return result?.files.length ? result : undefined;
}

export function contextGcPatchResultFromFailedPayload(
  payload: unknown
): ContextGcPatchResult | undefined {
  if (
    !isRecord(payload) ||
    payload.type !== 'tool.failed' ||
    payload.toolName !== 'apply_patch' ||
    payload.code !== 'MAR_AGENT_PATCH_PARTIAL'
  )
    return undefined;
  return parseApplyPatchPartialResult(payload.data);
}

export function contextGcApplyPatchInputReplacement(
  arguments_: unknown,
  result: ContextGcPatchResult
): string {
  const original = typeof arguments_ === 'string' ? arguments_ : stableJson(arguments_);
  const summary = result.files
    .map(
      (file) =>
        `${file.operation} ${file.path}${file.targetPath ? ` -> ${file.targetPath}` : ''} (+${
          file.addedLines
        }/-${file.deletedLines})`
    )
    .join('; ');
  return historyMarkup('patch', {
    status: 'applied',
    originalBytes: Buffer.byteLength(original),
    note: `Patch applied: ${summary}. Totals: ${result.totals.files} files, +${result.totals.addedLines}/-${result.totals.deletedLines}. Patch body omitted.`
  });
}

export function contextGcStaleReadReplacement(input: {
  readonly path: string;
  readonly content: string;
  readonly operation: Exclude<ContextGcPatchFile['operation'], 'added'>;
}): string {
  return historyMarkup('read', {
    status: 'outdated',
    originalBytes: Buffer.byteLength(input.content),
    operation: input.operation,
    note: 'The file changed after this read. Read the path again if you need its current contents.'
  });
}

export function contextGcReadRangeCovers(
  original: ParsedReadContextItem,
  later: ParsedReadContextItem
): boolean {
  const oldStart = original.metadata.startLine;
  const oldEnd = original.metadata.endLine;
  const newStart = later.metadata.startLine;
  const newEnd = later.metadata.endLine;
  return (
    !original.pathTruncated &&
    !later.pathTruncated &&
    later.metadata.previewComplete === true &&
    later.metadata.oversizedLine === undefined &&
    !later.history &&
    typeof oldStart === 'number' &&
    typeof oldEnd === 'number' &&
    typeof newStart === 'number' &&
    typeof newEnd === 'number' &&
    newStart <= oldStart &&
    newEnd >= oldEnd
  );
}

export function contextGcCoveredReadReplacement(original: ParsedReadContextItem): string {
  return historyMarkup('read', {
    status: 'superseded',
    originalBytes: Buffer.byteLength(original.content),
    note: 'A later read includes this entire range.'
  });
}

export function contextGcWebOutputReplacement(
  toolName: ContextGcWebToolName,
  originalContent: string,
  truncated: boolean
): string {
  return outputPreview('Web result', originalContent, truncated, toolName);
}

/** Tools with their own evidence and lifecycle policies are never handled as generic output. */
export function isGenericContextGcTool(toolName: string): boolean {
  return (
    toolName.length > 0 &&
    ![
      'read',
      'apply_patch',
      'exec',
      'exec_wait',
      'code_exec',
      'code_exec_wait',
      'web_search',
      'web_fetch',
      'skill',
      'question',
      'thought',
      'todo',
      'todo_read',
      'todo_write',
      'tool_search'
    ].includes(toolName)
  );
}

export function contextGcToolOutputReplacement(
  toolName: string,
  originalContent: string,
  truncated: boolean
): string {
  return outputPreview('Tool output', originalContent, truncated, toolName);
}

// Only visible, complete guidance can stand in for a prior load. A load receipt
// confirms delivery, not that its instructions appear in this tool result.
export function hasCompleteSkillGuidance(
  completed: unknown,
  content: unknown,
  observationTruncated?: boolean
): boolean {
  return (
    isRecord(completed) &&
    completed.truncated === false &&
    !observationTruncated &&
    typeof content === 'string' &&
    content.trim().length > 0 &&
    !/^\s*\{\s*"success"\s*:\s*true\s*\}\s*$/u.test(content)
  );
}

export function contextGcSkillOutputReplacement(name: string, originalContent: string): string {
  const firstLine = originalContent.split('\n', 1)[0] ?? '';
  return JSON.stringify({
    name,
    ...(firstLine.startsWith('<mar_skill ') && firstLine.length <= 1024
      ? { source: firstLine }
      : {}),
    note: 'A later load of this Skill contains the guidance.'
  });
}

type ExecInputProjection = 'direct' | 'legacy' | `nested-${ContextGcCodeModeInput['inputMode']}`;

export function contextGcExecInputReplacement(
  arguments_: unknown,
  toolName: string = 'exec',
  format: ExecInputProjection = 'direct'
): unknown {
  if (!isRecord(arguments_)) return arguments_;
  // Historical projection only: preserve the call shape, never create a new executable call.
  let retained = arguments_;
  for (const key of ['command', 'data'] as const) {
    const value = arguments_[key];
    if (typeof value !== 'string') continue;
    const characters = [...value];
    if (characters.length <= EXEC_INPUT_COMPLETE_CHARACTERS) continue;
    const commandPreview =
      format !== 'legacy' && toolName === 'exec' && key === 'command'
        ? truncatedHeadTail(characters, EXEC_INPUT_COMPLETE_CHARACTERS)
        : undefined;
    const replacement =
      format === 'legacy'
        ? legacyExecInput(toolName, key)
        : historyMarkup(key === 'command' ? 'command' : 'stdin', {
            note: commandPreview
              ? 'Previously executed command. Incomplete preview; do not replay.'
              : 'Previous input omitted. Do not replay this placeholder.',
            ...(commandPreview ? { command: commandPreview } : {})
          });
    if (
      commandPreview &&
      ([...replacement].length >= characters.length ||
        !shrinksExecCommand(value, replacement, format))
    )
      continue;
    retained = { ...retained, [key]: replacement };
  }
  return retained;
}

// Validation only: old checkpoints used a non-executable placeholder without a preview.
function legacyExecInput(toolName: string, key: string): string {
  return (
    '<mar_context_gc kind="terminal_exec_input">\n  <instruction>Historical ' +
    toolName +
    ' ' +
    key +
    ' content was reclaimed after the protection period. This placeholder is not executable input and must not be replayed.</instruction>\n</mar_context_gc>'
  );
}

function shrinksExecCommand(
  original: string,
  replacement: string,
  format: ExecInputProjection
): boolean {
  // A fragment shares its token rounding with the enclosing message. Require a whole
  // token of savings, including when a retained cell is itself a JSON argument string.
  const encode = (command: string) =>
    JSON.stringify(format === 'direct' ? command : contextGcRetainedInputMarkup({ command }));
  const after = encode(replacement);
  const minimum = modelTokenBudgetBytes(1);
  const wrapped = format === 'nested-json';
  const requiredBytes = Buffer.byteLength(wrapped ? JSON.stringify(after) : after) + minimum;
  // Escaping cannot shorten the original. Only near the boundary do we need to encode it.
  if (Buffer.byteLength(original) >= requiredBytes) return true;
  const before = encode(original);
  if (Buffer.byteLength(before) - Buffer.byteLength(after) < minimum) return false;
  return !wrapped || Buffer.byteLength(JSON.stringify(before)) >= requiredBytes;
}

export function contextGcExecOutputReplacement(
  result: ContextGcExecResult,
  legacyVersion?: 3 | 4 | 5
): string {
  const maximumVersion = legacyVersion ?? 5;
  const cached = maximumVersion >= 5 && result.cached === true;
  const wait =
    maximumVersion >= 4 && result.waitOutcome !== undefined
      ? { waitOutcome: result.waitOutcome, reason: result.reason }
      : undefined;
  // Versions 3–5 are reproduced only for exact validation of historical exec records.
  const metadata =
    legacyVersion === undefined
      ? {
          note:
            result.source === 'MODEL_CONTEXT_TRUNCATED'
              ? 'Terminal output preview only. The original JSON was truncated.'
              : 'Terminal output preview. Check each stream’s completeness before relying on it.'
        }
      : {
          contextGcFormatVersion: cached ? 5 : wait === undefined ? 3 : 4,
          contextGc:
            result.source === 'MODEL_CONTEXT_TRUNCATED'
              ? 'The model-visible terminal result was truncated after execution and is no longer valid JSON. Detailed terminal input/output was reclaimed after the process reached a stable terminal state.'
              : 'Detailed terminal input/output was reclaimed after the process reached a stable terminal state. An incomplete preview is not the complete result.'
        };
  if (result.source === 'MODEL_CONTEXT_TRUNCATED')
    return JSON.stringify({
      status: result.status,
      ...wait,
      ...(cached ? { cached: true } : {}),
      ...(result.processId === undefined ? {} : { processId: result.processId }),
      ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
      truncated: result.truncated,
      stdoutBytes: result.stdoutBytes,
      stderrBytes: result.stderrBytes,
      stdoutDroppedBytes: result.stdoutDroppedBytes,
      stderrDroppedBytes: result.stderrDroppedBytes,
      modelContextTruncated: true,
      modelContextBytes: Buffer.byteLength(result.modelContextContent),
      modelContextPreview: unicodeHeadTail(
        result.modelContextContent,
        RAW_MODEL_CONTEXT_PREVIEW_CHARACTERS,
        legacyVersion !== undefined
      ),
      ...metadata
    });
  const stdout = result.stdout;
  const stderr = result.stderr;
  const stdoutPreview = unicodeHeadTail(
    stdout,
    TEXT_PREVIEW_CHARACTERS,
    legacyVersion !== undefined
  );
  const stderrPreview = unicodeHeadTail(
    stderr,
    TEXT_PREVIEW_CHARACTERS,
    legacyVersion !== undefined
  );
  return JSON.stringify({
    status: result.status,
    ...wait,
    ...(cached ? { cached: true } : {}),
    ...(result.processId === undefined ? {} : { processId: result.processId }),
    ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
    truncated: result.truncated === true,
    stdoutBytes: nonnegativeNumber(result.stdoutBytes) ?? Buffer.byteLength(stdout),
    stderrBytes: nonnegativeNumber(result.stderrBytes) ?? Buffer.byteLength(stderr),
    stdoutDroppedBytes: nonnegativeNumber(result.stdoutDroppedBytes) ?? 0,
    stderrDroppedBytes: nonnegativeNumber(result.stderrDroppedBytes) ?? 0,
    stdoutPreview,
    stderrPreview,
    stdoutLines: lineCount(stdout),
    stderrLines: lineCount(stderr),
    stdoutPreviewComplete:
      result.truncated === false &&
      result.stdoutDroppedBytes === 0 &&
      result.stdoutBytes === Buffer.byteLength(stdout) &&
      stdoutPreview === stdout,
    stderrPreviewComplete:
      result.truncated === false &&
      result.stderrDroppedBytes === 0 &&
      result.stderrBytes === Buffer.byteLength(stderr) &&
      stderrPreview === stderr,
    ...metadata
  });
}

/** Match the exact projection saved by any supported exec output format. */
export function matchesContextGcExecOutputReplacement(
  result: ContextGcExecResult,
  content: string
): boolean {
  return (
    content === contextGcExecOutputReplacement(result) ||
    content === contextGcExecOutputReplacement(result, 5) ||
    // Version 4 retained exceptional wait metadata, but not the cached replay marker.
    (result.cached === true &&
      result.waitOutcome !== undefined &&
      content === contextGcExecOutputReplacement(result, 4)) ||
    content === contextGcExecOutputReplacement(result, 3)
  );
}

export function normalizeContextGcExecResult(
  modelContent: unknown,
  completedPayload: unknown
): ContextGcExecResult | undefined {
  const parsed = parseContextGcExecResult(modelContent);
  if (parsed) return parsed;
  if (
    typeof modelContent !== 'string' ||
    !isRecord(completedPayload) ||
    completedPayload.type !== 'tool.completed' ||
    (completedPayload.toolName !== 'exec' && completedPayload.toolName !== 'exec_wait') ||
    completedPayload.truncated !== true
  )
    return undefined;
  const data = completedPayload.data;
  if (!isRecord(data) || (data.status !== 'completed' && data.status !== 'cancelled'))
    return undefined;
  const metadata = parseContextGcExecMetadata(data);
  return metadata
    ? {
        source: 'MODEL_CONTEXT_TRUNCATED',
        ...metadata,
        status: data.status,
        modelContextContent: modelContent
      }
    : undefined;
}

export function parseContextGcExecResult(value: unknown): ContextGcExecResult | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed = JSON.parse(value);
    if (
      !isRecord(parsed) ||
      (parsed.status !== 'running' &&
        parsed.status !== 'completed' &&
        parsed.status !== 'cancelled') ||
      typeof parsed.stdout !== 'string' ||
      (parsed.stderr !== undefined && typeof parsed.stderr !== 'string') ||
      (parsed.truncated === true &&
        (parsed.stdoutBytes === undefined || parsed.stderrBytes === undefined))
    )
      return undefined;
    const stderr = parsed.stderr === undefined ? '' : parsed.stderr;
    // Native exec bodies omit only empty/default fields and exactly derivable byte counts.
    const defaults = {
      truncated: false,
      stdoutBytes: Buffer.byteLength(parsed.stdout),
      stderrBytes: Buffer.byteLength(stderr),
      stdoutDroppedBytes: 0,
      stderrDroppedBytes: 0
    };
    const metadata = parseContextGcExecMetadata({ ...defaults, ...parsed });
    return metadata
      ? {
          source: 'STRUCTURED',
          ...metadata,
          status: parsed.status,
          stdout: parsed.stdout,
          stderr
        }
      : undefined;
  } catch {
    return undefined;
  }
}

function parseContextGcExecMetadata(
  value: Record<string, unknown>
): ContextGcExecMetadata | undefined {
  if (
    typeof value.truncated !== 'boolean' ||
    (value.processId !== undefined &&
      (typeof value.processId !== 'string' || value.processId.length === 0)) ||
    (value.exitCode !== undefined &&
      value.exitCode !== null &&
      (typeof value.exitCode !== 'number' || !Number.isSafeInteger(value.exitCode))) ||
    !isNonnegativeInteger(value.stdoutBytes) ||
    !isNonnegativeInteger(value.stderrBytes) ||
    !isNonnegativeInteger(value.stdoutDroppedBytes) ||
    !isNonnegativeInteger(value.stderrDroppedBytes) ||
    value.stdoutDroppedBytes > value.stdoutBytes ||
    value.stderrDroppedBytes > value.stderrBytes
  )
    return undefined;
  return {
    // A cached terminal result is a replay, not newly produced output.
    ...(value.cached === true ? { cached: true } : {}),
    // A wait outcome is distinct from process status. Keep only explicitly recorded exceptions.
    ...(value.waitOutcome === 'timeout' || value.waitOutcome === 'interrupted'
      ? { waitOutcome: value.waitOutcome }
      : {}),
    ...(value.waitOutcome === 'interrupted' &&
    (value.reason === 'steer' || value.reason === 'superseded')
      ? { reason: value.reason }
      : {}),
    ...(typeof value.processId === 'string' ? { processId: value.processId } : {}),
    ...(value.exitCode === undefined ? {} : { exitCode: value.exitCode as number | null }),
    truncated: value.truncated,
    stdoutBytes: value.stdoutBytes,
    stderrBytes: value.stderrBytes,
    stdoutDroppedBytes: value.stdoutDroppedBytes,
    stderrDroppedBytes: value.stderrDroppedBytes
  };
}

function unicodeHeadTail(value: string, count: number, legacy = false): string {
  const characters = [...value];
  if (characters.length <= count * 2) return value;
  return truncatedHeadTail(characters, count * 2, legacy);
}

function truncatedHeadTail(characters: readonly string[], budget: number, legacy = false): string {
  const gap = legacy ? 'context GC omitted middle' : 'middle omitted';
  return (
    characters.slice(0, Math.ceil(budget / 2)).join('') +
    '\n...[' +
    gap +
    ']...\n' +
    characters.slice(characters.length - Math.floor(budget / 2)).join('')
  );
}

function lineCount(value: string): number {
  return value.length === 0 ? 0 : value.split('\n').length;
}

function nonnegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonnegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

/** A returned tool wait is not proof that its retained JavaScript cell finished. */
export function codeCellCompletionSequence(
  records: readonly import('./store/types.js').SessionRecord[],
  completed: import('./store/types.js').SessionRecord
): number | undefined {
  if (!isRecord(completed.payload)) return undefined;
  const data = completed.payload.data;
  if (!isRecord(data) || typeof data.cellId !== 'string') return undefined;
  if (data.status === 'completed') return completed.sequence;
  if (data.status !== 'running') return undefined;
  return records.findLast(
    (record) =>
      record.type === 'code.cell.completed' &&
      isRecord(record.payload) &&
      record.payload.cellId === data.cellId &&
      record.payload.status === 'completed'
  )?.sequence;
}

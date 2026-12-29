import { AGENT_EXECUTION_POLICY } from '../runtime/execution-policy.js';
import { readModelText, boundReadEvidence } from '../prompts/read-context.js';
import type { ExecResult } from '../tools/contracts.js';
import { modelTokenBudgetBytes, truncateModelText } from '../runtime/token-budget.js';
import { escapeMarkupText, markupText } from '../prompts/markup.js';
import { parseContextGcExecResult } from './exec-evidence.js';

/** A successful tool call can still report a failed, interrupted or unfinished process. */
interface ProcessView {
  status: string;
  processId?: string;
  exitCode?: number | null;
  waitOutcome?: string;
  reason?: string;
  cached?: boolean;
  truncated?: boolean;
  stdoutDroppedBytes?: number;
  stderrDroppedBytes?: number;
  stdout: string;
  stderr: string;
  incremental?: boolean;
  missing?: boolean;
  stdoutBytes?: number;
  stderrBytes?: number;
}

/** Compare cumulative counters with the original delivery, never with a history excerpt. */
export function incrementalProcessOutput(result: ProcessView) {
  return (
    !result.cached &&
    (['stdout', 'stderr'] as const).some(
      (stream) =>
        (result[`${stream}Bytes`] ?? 0) >
        Buffer.byteLength(result[stream]) + (result[`${stream}DroppedBytes`] ?? 0)
    )
  );
}

function execFields(result: ProcessView) {
  const dropped = (['stdout', 'stderr'] as const).filter(
    (stream) => (result[`${stream}DroppedBytes`] ?? 0) > 0
  );
  const header = {
    status:
      result.status === 'completed' && typeof result.exitCode === 'number'
        ? undefined
        : result.status,
    processId:
      result.status === 'running' || result.waitOutcome === 'interrupted'
        ? result.processId
        : undefined,
    exitCode: result.exitCode,
    waitOutcome: result.waitOutcome === 'completion' ? undefined : result.waitOutcome,
    reason: result.reason,
    cached: result.cached || undefined,
    incremental: (result.incremental ?? incrementalProcessOutput(result)) || undefined,
    incomplete: dropped.length ? dropped : result.truncated || undefined,
    fragment: result.missing || undefined
  };
  return header;
}
export function execModelText(result: ProcessView) {
  const header = execFields(result);
  return [
    JSON.stringify(header),
    result.stdout && markupText('stdout', result.stdout),
    result.stderr && markupText('stderr', result.stderr)
  ]
    .filter(Boolean)
    .join('\n');
}

/** Failure evidence retains the permission actor; only the action and its target guide recovery. */
export function permissionModelResult(
  stop: import('../tools/permission-contract.js').PermissionStop
) {
  return { action: stop.action, reason: stop.reason, toolName: stop.source?.toolName };
}

function failureModelText(content: string) {
  try {
    const { error, message, permissionStop, data, retryable } = JSON.parse(content);
    if (typeof error === 'string' && (permissionStop || retryable !== undefined))
      return JSON.stringify({
        error,
        message,
        permissionStop: permissionStop ? permissionModelResult(permissionStop) : undefined,
        data
      });
  } catch {
    /* Plain error text remains opaque. */
  }
  return undefined;
}

/** Only the owner of a recognized evidence format may reinterpret its body. */
export function toolModelText(
  name: string | undefined,
  content: string,
  failed = false
): string | undefined {
  if (failed) return failureModelText(content);
  if (name === 'sleep') {
    try {
      const { wakeReason, elapsedMs } = JSON.parse(content);
      if (typeof wakeReason === 'string')
        return JSON.stringify({
          wakeReason,
          elapsedMs: wakeReason === 'elapsed' ? undefined : elapsedMs
        });
    } catch {
      return undefined;
    }
  }
  if (name === 'read') return readModelText(content);
  if (name === 'run_command' || name === 'run_command_wait')
    return execModelResult(content)?.content;
  return undefined;
}

export function execModelResult(content: string) {
  const result = parseContextGcExecResult(content);
  if (result?.source !== 'STRUCTURED') return;
  const fields = execFields(result);
  const data = {
    ...fields,
    stdout: result.stdout || undefined,
    stderr: result.stderr || undefined
  };
  return { content: JSON.stringify(data), data };
}

/** Direct tools and Cells share the same last-resort cut. Normal records remain
 * parseable evidence; no projection reads programmatic data for arbitrary tools. */
export function boundToolEvidence(
  name: string,
  result: { content: string; data?: unknown },
  maxTokens: number,
  failed = false
) {
  if (!failed && name === 'read') {
    const evidence = boundReadEvidence(result.content, modelTokenBudgetBytes(maxTokens));
    if (evidence !== undefined) return evidence;
  }
  if (!failed && (name === 'run_command' || name === 'run_command_wait')) {
    const fragment = boundedExecText(result.data, maxTokens);
    if (fragment !== undefined) return fragment;
  }
  return truncateModelText(toolModelText(name, result.content, failed) ?? result.content, maxTokens)
    .content;
}

/** Reserve status before clipping. Short streams keep their share; a long stream cannot bury stderr. */
export function boundedExecText(data: unknown, maxTokens: number) {
  return boundedExecResult(data, maxTokens)?.content;
}
export function boundedExecResult(data: unknown, maxTokens: number) {
  if (
    !data ||
    typeof data !== 'object' ||
    !('stdout' in data) ||
    !('stderr' in data) ||
    typeof data.stdout !== 'string' ||
    typeof data.stderr !== 'string' ||
    !('status' in data) ||
    typeof data.status !== 'string'
  )
    return;
  const source = data as ExecResult;
  const fields = execFields({ ...source, missing: true });
  const header = JSON.stringify(fields);
  const streamsData: Partial<Record<'stdout' | 'stderr', string>> = {};
  const limit = modelTokenBudgetBytes(maxTokens) - Buffer.byteLength(header) - 48;
  if (limit < 0) return;
  const streams = (['stdout', 'stderr'] as const).filter((key) => source[key]);
  const fragments: string[] = [];
  let remaining = limit;
  streams.sort((a, b) => source[a].length - source[b].length);
  for (const [index, key] of streams.entries()) {
    const budget = Math.floor(remaining / (streams.length - index));
    const text = streamPreview(source[key], budget);
    const escaped = escapeMarkupText(text);
    remaining -= Buffer.byteLength(escaped);
    streamsData[key] = text;
    fragments.push(`<${key}>${escaped}</${key}>`);
  }
  const clipped = streams.some((key) => streamsData[key] !== source[key]);
  const visible = clipped ? fields : execFields(source);
  return {
    content: [JSON.stringify(visible), ...fragments].join('\n'),
    data: { ...visible, ...streamsData }
  };
}

// Slice the raw stream, accounting for the escaped cost. Never split an entity or
// interpret a marker printed by the child as a host-generated omission.
function streamPreview(value: string, budget: number) {
  if (Buffer.byteLength(value) <= budget && Buffer.byteLength(escapeMarkupText(value)) <= budget)
    return value;
  const marker = '\n...[middle omitted]...\n';
  if (budget < marker.length) return '';
  const half = Math.floor((budget - marker.length) / 2);
  const head = prefixLength(value, half);
  // At most one UTF-16 code unit per remaining UTF-8 byte can fit.
  const tail = Array.from(value.slice(-half - 1))
    .reverse()
    .join('');
  const keep = prefixLength(tail, budget - marker.length - half);
  return value.slice(0, head) + marker + value.slice(value.length - keep);
}

function prefixLength(text: string, budget: number) {
  let end = 0;
  for (const point of text) {
    budget -= Buffer.byteLength(escapeMarkupText(point));
    if (budget < 0) break;
    end += point.length;
  }
  return end;
}

/** Only stream a prefix guaranteed to fit even when both streams require a head/tail cut.
 * Leave room for process headers, markup, the omission marker and UTF-8 boundaries. */
export function visibleProcessStream(publish: (value: unknown) => void) {
  const prefix =
    Math.floor(modelTokenBudgetBytes(AGENT_EXECUTION_POLICY.modelToolOutputTokens) / 4) - 512;
  const remaining = { stdout: prefix, stderr: prefix };
  return (value: unknown) => {
    if (!value || typeof value !== 'object' || !('channel' in value) || !('text' in value)) return;
    const { channel, text } = value;
    if (
      (channel !== 'stdout' && channel !== 'stderr') ||
      typeof text !== 'string' ||
      !remaining[channel]
    )
      return;
    const end = prefixLength(text, remaining[channel]);
    remaining[channel] =
      end < text.length ? 0 : remaining[channel] - Buffer.byteLength(escapeMarkupText(text));
    if (end) publish({ channel, text: text.slice(0, end) });
  };
}

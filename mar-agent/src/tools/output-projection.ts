import { readModelResult, readModelText } from '../prompts/read-context.js';
import { codeActivity } from './shared/code-input.js';
import { AgentError } from '../error.js';
import { parseApplyPatchResult, parseApplyPatchPartialResult } from './shared/patch-result.js';
import { AGENT_EXECUTION_POLICY } from '../runtime/execution-policy.js';
import {
  toolModelText,
  boundToolEvidence,
  execModelResult,
  boundedExecResult
} from '../session/tool-result-projection.js';
import { countModelTokens, truncateModelText } from '../runtime/token-budget.js';
import type {
  ApplyPatchResult,
  ApplyPatchPartialResult,
  CodeCellEventData,
  ExecResult,
  AgentToolArtifact,
  ToolExecutionResult,
  ReadEventData,
  ViewImageRegion,
  ViewImageResult
} from './contracts.js';
import { TOOL_EXECUTION_LIMITS } from './execution-limits.js';
import type { ToolRuntimeImage } from './runtime-context.js';
import type { SleepResult } from './agent/sleep.js';
import { publicToolMetadata, type PublicToolMetadata } from '../runtime/public-tool-metadata.js';
import type { ModelImage } from '../model/image.js';
/** Copy an explicitly public JSON object without exposing the full tool result. */
export function publicExtensionToolEventData(
  value: unknown
): Readonly<Record<string, unknown>> | undefined {
  if (!isRecord(value)) return undefined;
  try {
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json, 'utf8') > 8192) return undefined;
    const copy: unknown = JSON.parse(json);
    return isRecord(copy) ? copy : undefined;
  } catch {
    return undefined;
  }
}

/** Only the explicitly public, bounded JSON extension belongs in event history. */
export function publicInputPresentation(value: unknown) {
  const inputPresentation = publicExtensionToolEventData(value);
  return inputPresentation === undefined ? {} : { inputPresentation };
}

export function currentExecutionImages(
  modelInputImages: readonly ModelImage[] | undefined,
  toolImages: readonly ToolRuntimeImage[]
): ToolRuntimeImage[] {
  return [
    ...(modelInputImages ?? [])
      .filter((image) => image.dataBase64 !== undefined)
      .map((image) => ({
        mimeType: image.mimeType,
        data: Buffer.from(image.dataBase64!, 'base64')
      })),
    ...toolImages
  ]
    .slice(-5)
    .map((image) => ({ mimeType: image.mimeType, data: Buffer.from(image.data) }));
}

// Leave room for a single observation header on either route. Read already reserves
// more than this in its evidence tags; cutting that record can erase an entire line.
const visibleToolBudget = AGENT_EXECUTION_POLICY.modelToolOutputTokens - 32;
export function exceedsModelToolBudget(name: string, content: string) {
  if (name !== 'read') return countModelTokens(content) > visibleToolBudget;
  // An additive internal attribute can push evidence over the limit without
  // changing the model view. Do not cut an otherwise complete numbered line.
  const limit = AGENT_EXECUTION_POLICY.modelToolOutputTokens;
  return countModelTokens(content) > limit && countModelTokens(readModelText(content)) > limit;
}

/** Failure receipts are not successful domain evidence, even when the tool is Read. */
export function boundedToolFailureText(content: string) {
  // Keep permission source evidence until the failure is projected for the request.
  return truncateModelText(content, visibleToolBudget).content;
}

/** The only tool-return boundary for direct calls and the JS worker. The host keeps
 * evidence for replay and events; the guest receives only content and its public facts. */
export function boundedModelToolOutput(toolName: string, value: string, data: unknown) {
  if (
    (toolName === 'run_code' || toolName === 'run_code_wait') &&
    isRecord(data) &&
    Array.isArray(data.observations)
  )
    return {
      content: value,
      truncated: data.truncated === true,
      data: undefined,
      evidenceContent: undefined
    };
  const limit = visibleToolBudget;
  const truncated = exceedsModelToolBudget(toolName, value);
  if (toolName === 'run_command' || toolName === 'run_command_wait') {
    const view = truncated ? boundedExecResult(data, limit) : execModelResult(value);
    if (view)
      return {
        ...view,
        truncated: view.data.fragment === true,
        evidenceContent: truncated ? undefined : value
      };
  }
  const evidence = truncated ? boundToolEvidence(toolName, { content: value, data }, limit) : value;
  if (toolName === 'read') {
    const view = readModelResult(evidence, data);
    return { ...view, truncated: truncated || !view.data, evidenceContent: evidence };
  }
  const content = toolModelText(toolName, evidence) ?? evidence;
  let visible = truncated ? undefined : data;
  if (toolName === 'apply_patch' && !truncated) visible = parseApplyPatchResult(data);

  if (toolName === 'view_image' && isRecord(data)) {
    const { path, resourceId, width, height, mimeType, bytes, sourceWidth, sourceHeight, region } =
      data;
    visible = {
      path,
      resourceId,
      width,
      height,
      mimeType,
      bytes,
      sourceWidth,
      sourceHeight,
      region: isRecord(region)
        ? { x: region.x, y: region.y, width: region.width, height: region.height }
        : undefined
    };
  }
  if (toolName === 'audio_read' && isRecord(data)) {
    const { startSeconds, endSeconds, mimeType, channels, sampleRate } = data;
    visible = { startSeconds, endSeconds, mimeType, channels, sampleRate };
  }
  if (toolName === 'view_video' && isRecord(data)) {
    const {
      durationSeconds,
      width,
      height,
      fps,
      hasAudio,
      startSeconds,
      endSeconds,
      frameCount,
      hasSpectrogram
    } = data;
    visible = {
      durationSeconds,
      width,
      height,
      fps,
      hasAudio,
      startSeconds,
      endSeconds,
      frameCount,
      hasSpectrogram,
      ...(Array.isArray(data.frames)
        ? {
            frames: data.frames
              .filter(isRecord)
              .map(({ timestampSeconds, mimeType }) => ({ timestampSeconds, mimeType }))
          }
        : {})
    };
  }
  return {
    content,
    truncated,
    data: visible,
    evidenceContent: content === evidence ? undefined : evidence
  };
}

/** The opted-in allowlist fails closed and never mutates the invocation arguments. */
export function publicToolEventInput(
  value: unknown,
  fields: readonly string[]
): Readonly<Record<string, unknown>> {
  try {
    if (!isRecord(value)) return {};
    const projected = Object.fromEntries(
      fields
        .filter(
          (key) =>
            Object.hasOwn(value, key) &&
            (typeof value[key] === 'string' ||
              typeof value[key] === 'boolean' ||
              (Array.isArray(value[key]) &&
                value[key].length <= 100 &&
                value[key].every((item: unknown) => typeof item === 'string')) ||
              (typeof value[key] === 'number' && Number.isFinite(value[key])) ||
              value[key] === null)
        )
        .map((key) => [key, value[key]])
    );
    return publicExtensionToolEventData(projected) ?? {};
  } catch {
    return {};
  }
}

// Keep the cell's opt-in across wait/reprojection, never infer it from result JSON.
const successReceipt = Symbol('successReceipt');

// V8 slices can pin the full source for the lifetime of a cached receipt. Copy only
// clipped windows, preserving the exact UTF-16 code units at the display boundary.
export function codePreviewSlice(text: string, start: number, end = text.length): string {
  if (start === 0 && end >= text.length) return text;
  return Buffer.from(text.slice(start, end), 'utf16le').toString('utf16le');
}

/** Explicit observations are public, but their event projection must remain bounded. */
export function publicCodeObservations(
  values: unknown,
  data: CodeCellEventData,
  receiptTools?: ReadonlySet<string>
): CodeCellEventData {
  if (!Array.isArray(values)) return data;
  const retained = new Set<unknown>(data.observations ?? []);
  const selected: NonNullable<CodeCellEventData['observations']>[number][] = [];
  let displayedCount = 0;
  let remaining = 10_000;
  let truncated = false;
  let headTruncated = data.outputHeadTruncated === true;
  let sourceTruncated = data.outputSourceTruncated === true;
  const clip = (text: string) => {
    let start = Math.max(0, text.length - remaining);
    if (start > 0 && /[\uDC00-\uDFFF]/u.test(text[start]!)) start++;
    const result = codePreviewSlice(text, start);
    remaining -= result.length;
    truncated ||= start > 0;
    headTruncated ||= start > 0;
    return result;
  };
  for (let index = values.length - 1; index >= 0; index--) {
    const entry = values[index];
    if (!isRecord(entry)) continue;
    if (
      entry.type === 'value' &&
      typeof entry.value === 'string' &&
      typeof entry.id === 'string' &&
      (entry.format === 'text' || entry.format === 'json' || entry.format === 'image')
    ) {
      if (displayedCount >= 32) {
        truncated = true;
        headTruncated = true;
        continue;
      }
      displayedCount++;
      if (!data.outputSourceKnown && entry.truncated === true) sourceTruncated = true;
      truncated ||= entry.truncated === true;
      const value = clip(entry.value);
      selected.unshift({
        type: 'value',
        id: entry.id,
        format: entry.format,
        value,
        ...(entry.truncated === true || value.length < entry.value.length
          ? { truncated: true }
          : {})
      });
    } else if (entry.type === 'tool_result' && isRecord(entry.source) && isRecord(entry.result)) {
      const name = entry.source.toolName;
      const shell = name === 'run_command' || name === 'run_command_wait';
      const text = entry.result.content;
      // Skill instructions are contextual; only the unmodified success receipt is public output.
      const skillReceipt =
        typeof name === 'string' &&
        (name === 'skill_load' ||
          receiptTools?.has(name) ||
          Object.hasOwn(entry, successReceipt)) &&
        entry.outcome === 'completed' &&
        text === '{"success":true}';
      const publicText = name === 'read' || name === 'web_fetch' || name === 'web_search';
      if (!shell && !skillReceipt && !publicText) {
        if (retained.has(entry)) {
          if (!data.outputSourceKnown && entry.result.truncated === true) sourceTruncated = true;
          selected.unshift(
            entry as unknown as NonNullable<CodeCellEventData['observations']>[number]
          );
        }
      } else if (
        typeof entry.id === 'string' &&
        typeof entry.source.callId === 'string' &&
        (entry.outcome === 'completed' || entry.outcome === 'failed')
      ) {
        if (displayedCount >= 32 || (skillReceipt && text.length > remaining)) {
          truncated = true;
          headTruncated = true;
          continue;
        }
        displayedCount++;
        if (!data.outputSourceKnown && entry.result.truncated === true) sourceTruncated = true;
        truncated ||= entry.result.truncated === true;
        const resultData = shell && isRecord(entry.result.data) ? entry.result.data : undefined;
        const stderr = typeof resultData?.stderr === 'string' ? clip(resultData.stderr) : undefined;
        const stdout = typeof resultData?.stdout === 'string' ? clip(resultData.stdout) : undefined;
        const content =
          stdout === undefined && stderr === undefined && typeof text === 'string'
            ? clip(text)
            : '';
        selected.unshift({
          type: 'tool_result',
          ...(skillReceipt && name !== 'skill_load' ? { [successReceipt]: true } : {}),
          id: entry.id,
          source: { callId: entry.source.callId, toolName: name, input: null },
          outcome: entry.outcome,
          result: {
            content,
            ...(stdout === undefined && stderr === undefined ? {} : { data: { stdout, stderr } }),
            ...(entry.result.truncated === true || truncated ? { truncated: true } : {})
          }
        });
      }
    }
  }
  return {
    ...data,
    observations: selected,
    outputSourceKnown: true,
    ...(sourceTruncated ? { outputSourceTruncated: true } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(headTruncated ? { outputHeadTruncated: true } : {})
  };
}

/** Classify only facts about the public body, never model or summary limits. */
export function publicOutputTruncation(
  toolName: string,
  data: unknown
): 'HEAD' | 'SOURCE' | undefined {
  if (!isRecord(data)) return undefined;
  if (toolName === 'read' && data.mode === 'batch' && data.truncated === true) return 'SOURCE';
  if (toolName === 'run_code' || toolName === 'run_code_wait') {
    if (data.outputSourceTruncated === true) return 'SOURCE';
    if (data.outputHeadTruncated === true) return 'HEAD';
  }
  if (toolName === 'run_command' || toolName === 'run_command_wait') {
    const display = isRecord(data.displayOutput) ? data.displayOutput : undefined;
    if (display)
      return Number(display.stdoutDroppedBytes) > 0 || Number(display.stderrDroppedBytes) > 0
        ? 'HEAD'
        : undefined;
    if (data.truncated === true) return 'SOURCE';
  }
  return undefined;
}

/** Remove the internal display direction from published structured data. */
export function publicEventOutputData<T>(data: T): T {
  if (!isRecord(data)) return data;
  const {
    outputHeadTruncated: _head,
    outputSourceKnown: _known,
    outputSourceTruncated: _source,
    ...rest
  } = data;
  return rest as T;
}

export function liveOutputTruncation(
  output: import('./contracts.js').ExecOutputSnapshot
): 'HEAD' | 'SOURCE' | undefined {
  if (!output.truncated) return undefined;
  return output.displayOutput &&
    (output.displayOutput.stdoutDroppedBytes > 0 || output.displayOutput.stderrDroppedBytes > 0)
    ? 'HEAD'
    : 'SOURCE';
}

/** Project only known, validated tool result shapes into public structured events. */
export function structuredToolEventData(
  toolName: string,
  value: unknown
):
  | CodeCellEventData
  | ExecResult
  | ApplyPatchResult
  | ReadEventData
  | ViewImageResult
  | SleepResult
  | PublicToolMetadata
  | undefined {
  if (!isRecord(value)) return undefined;
  const metadata = publicToolMetadata(toolName, value);
  if (metadata !== undefined) return metadata;
  if (
    toolName === 'sleep' &&
    typeof value.durationMs === 'number' &&
    Number.isInteger(value.durationMs) &&
    value.durationMs >= 1 &&
    value.durationMs <= TOOL_EXECUTION_LIMITS.sleepMaxDurationMs &&
    typeof value.elapsedMs === 'number' &&
    Number.isFinite(value.elapsedMs) &&
    value.elapsedMs >= 0 &&
    (value.wakeReason === 'elapsed' ||
      value.wakeReason === 'steer' ||
      value.wakeReason === 'subagent_message' ||
      value.wakeReason === 'context_update')
  )
    return {
      durationMs: value.durationMs,
      elapsedMs: value.elapsedMs,
      wakeReason: value.wakeReason
    };
  if (
    (toolName === 'run_code' || toolName === 'run_code_wait') &&
    typeof value.cellId === 'string' &&
    ['running', 'completed', 'failed', 'cancelled'].includes(String(value.status))
  ) {
    const activity = codeActivity(value.executionSource);
    return publicCodeObservations(value.observations, {
      cellId: value.cellId,
      ...(isRecord(value.executionSource) &&
      value.executionSource.kind === 'CODE' &&
      typeof value.executionSource.text === 'string'
        ? {
            executionSource: {
              kind: 'CODE' as const,
              ...(activity ? { activity } : {}),
              text: codePreviewSlice(value.executionSource.text, 0, 10_000),
              ...publicInputPresentation(value.executionSource.inputPresentation),
              truncated:
                value.executionSource.truncated === true ||
                value.executionSource.text.length > 10_000
            }
          }
        : {}),
      status: value.status as CodeCellEventData['status'],
      ...(value.outputHeadTruncated === true ? { outputHeadTruncated: true } : {}),
      ...(value.outputSourceKnown === true ? { outputSourceKnown: true } : {}),
      ...(value.outputSourceTruncated === true ? { outputSourceTruncated: true } : {}),
      cached: value.cached === true,
      ...(['snapshot', 'completion', 'timeout', 'yield', 'interrupted'].includes(
        String(value.waitOutcome)
      )
        ? { waitOutcome: value.waitOutcome as NonNullable<CodeCellEventData['waitOutcome']> }
        : {}),
      ...(value.waitOutcome === 'interrupted' && value.reason === 'steer'
        ? { reason: 'steer' as const }
        : {}),
      ...(value.truncated === true ? { truncated: true } : {}),
      ...(isRecord(value.error) &&
      typeof value.error.code === 'string' &&
      value.error.code.length > 0 &&
      typeof value.error.message === 'string'
        ? {
            ...(value.error.code.length > 80 || value.error.message.length > 1000
              ? { truncated: true }
              : {}),
            error: {
              code: value.error.code.slice(0, 80).replace(/[\uD800-\uDBFF]$/u, ''),
              message: value.error.message.slice(0, 1000).replace(/[\uD800-\uDBFF]$/u, '')
            }
          }
        : {}),
      ...(isRecord(value.permissionStop)
        ? {
            permissionStop: value.permissionStop as unknown as NonNullable<
              CodeCellEventData['permissionStop']
            >
          }
        : {}),
      ...(Array.isArray(value.calls)
        ? {
            calls: value.calls.filter(
              (entry) => isRecord(entry) && entry.toolName === 'apply_patch'
            ) as NonNullable<CodeCellEventData['calls']>
          }
        : {}),
      ...(Array.isArray(value.observations)
        ? {
            observations: value.observations.filter(
              (entry) =>
                isRecord(entry) &&
                entry.type === 'tool_result' &&
                isRecord(entry.source) &&
                entry.source.toolName === 'apply_patch'
            ) as NonNullable<CodeCellEventData['observations']>
          }
        : {})
    });
  }
  if (
    toolName === 'read' &&
    value.mode === 'batch' &&
    Array.isArray(value.results) &&
    typeof value.truncated === 'boolean' &&
    value.results.every(
      (result) =>
        isRecord(result) &&
        typeof result.path === 'string' &&
        (result.startLine === undefined || isNonnegativeInteger(result.startLine)) &&
        (result.endLine === undefined || isNonnegativeInteger(result.endLine)) &&
        (result.empty === undefined || result.empty === true) &&
        (result.contentRange === undefined ||
          (isRecord(result.contentRange) &&
            isNonnegativeInteger(result.contentRange.start) &&
            isNonnegativeInteger(result.contentRange.end) &&
            result.contentRange.end >= result.contentRange.start)) &&
        (result.error === undefined ||
          (isRecord(result.error) &&
            typeof result.error.code === 'string' &&
            typeof result.error.message === 'string'))
    )
  ) {
    const result = value as unknown as ReadEventData;
    return {
      mode: 'batch',
      truncated: result.truncated,
      results: result.results.map((item) => ({
        path: item.path,
        ...('startLine' in item && item.startLine !== undefined
          ? { startLine: item.startLine }
          : {}),
        ...('endLine' in item && item.endLine !== undefined ? { endLine: item.endLine } : {}),
        ...(item.contentRange === undefined ? {} : { contentRange: { ...item.contentRange } }),
        ...(item.empty === true ? { empty: true as const } : {}),
        ...('error' in item ? { error: { ...item.error } } : {})
      }))
    };
  }
  if (toolName === 'view_image') return parseViewImageResult(value);
  if (
    (toolName === 'run_command' || toolName === 'run_command_wait') &&
    (value.status === 'running' || value.status === 'completed' || value.status === 'cancelled') &&
    typeof value.stdout === 'string' &&
    typeof value.stderr === 'string' &&
    typeof value.truncated === 'boolean' &&
    (value.processId === undefined || typeof value.processId === 'string') &&
    (value.exitCode === undefined ||
      value.exitCode === null ||
      (typeof value.exitCode === 'number' && Number.isInteger(value.exitCode))) &&
    isNonnegativeInteger(value.stdoutBytes) &&
    isNonnegativeInteger(value.stderrBytes) &&
    isNonnegativeInteger(value.stdoutDroppedBytes) &&
    isNonnegativeInteger(value.stderrDroppedBytes)
  ) {
    const result = value as unknown as ExecResult;
    if (!result.executionSource) return result;
    const { inputPresentation, ...source } = result.executionSource;
    return {
      ...result,
      executionSource: { ...source, ...publicInputPresentation(inputPresentation) }
    };
  }
  if (toolName === 'apply_patch') return parseApplyPatchResult(value);
  return undefined;
}

function parseViewImageResult(value: Record<string, unknown>): ViewImageResult | undefined {
  if (
    !(
      (typeof value.path === 'string' && value.path.length > 0 && value.resourceId === undefined) ||
      (typeof value.resourceId === 'string' &&
        value.resourceId.length > 0 &&
        value.path === undefined)
    ) ||
    (value.mimeType !== 'image/png' &&
      value.mimeType !== 'image/jpeg' &&
      value.mimeType !== 'image/webp') ||
    !isPositiveSafeInteger(value.bytes) ||
    value.bytes > TOOL_EXECUTION_LIMITS.viewImageMaxBytes ||
    !isPositiveSafeInteger(value.width) ||
    !isPositiveSafeInteger(value.height) ||
    !withinImagePixelLimit(value.width, value.height) ||
    typeof value.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.sha256)
  )
    return undefined;

  const hasSourceWidth = Object.hasOwn(value, 'sourceWidth');
  const hasSourceHeight = Object.hasOwn(value, 'sourceHeight');
  if (hasSourceWidth !== hasSourceHeight) return undefined;
  if (
    hasSourceWidth &&
    (!isPositiveSafeInteger(value.sourceWidth) ||
      !isPositiveSafeInteger(value.sourceHeight) ||
      !withinImagePixelLimit(value.sourceWidth, value.sourceHeight) ||
      value.width > value.sourceWidth ||
      value.height > value.sourceHeight)
  )
    return undefined;

  let region: ViewImageRegion | undefined;
  if (Object.hasOwn(value, 'region')) {
    if (!isRecord(value.region)) return undefined;
    const candidate = value.region;
    if (
      Object.keys(candidate).some((key) => !['x', 'y', 'width', 'height'].includes(key)) ||
      !isNonnegativeSafeInteger(candidate.x) ||
      !isNonnegativeSafeInteger(candidate.y) ||
      !isPositiveSafeInteger(candidate.width) ||
      !isPositiveSafeInteger(candidate.height) ||
      !hasSourceWidth ||
      candidate.x > (value.sourceWidth as number) ||
      candidate.y > (value.sourceHeight as number) ||
      candidate.width > (value.sourceWidth as number) - candidate.x ||
      candidate.height > (value.sourceHeight as number) - candidate.y ||
      value.width > candidate.width ||
      value.height > candidate.height
    )
      return undefined;
    region = {
      x: candidate.x,
      y: candidate.y,
      width: candidate.width,
      height: candidate.height
    };
  }

  return {
    ...(typeof value.path === 'string'
      ? { path: value.path }
      : { resourceId: value.resourceId as string }),
    mimeType: value.mimeType,
    bytes: value.bytes,
    width: value.width,
    height: value.height,
    ...(hasSourceWidth
      ? { sourceWidth: value.sourceWidth as number, sourceHeight: value.sourceHeight as number }
      : {}),
    ...(region ? { region } : {}),
    sha256: value.sha256
  };
}

function withinImagePixelLimit(width: number, height: number): boolean {
  return width <= Math.floor(TOOL_EXECUTION_LIMITS.viewImageMaxPixels / height);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isNonnegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** Only the built-in patch parser may derive public facts from private details. */
export function structuredToolFailureData(
  toolName: string,
  error: unknown
): ApplyPatchPartialResult | AgentError['publicToolData'] {
  if (!(error instanceof AgentError)) return undefined;
  if (toolName === 'apply_patch' && error.code === 'MAR_AGENT_PATCH_PARTIAL')
    return parseApplyPatchPartialResult(error.details);
  const data = error.publicToolData;
  if (!isRecord(data)) return undefined;
  const fields = Object.entries(data);
  if (
    !fields.every(
      ([, value]) =>
        value === null ||
        typeof value === 'string' ||
        typeof value === 'boolean' ||
        Number.isFinite(value)
    )
  )
    return undefined;
  return publicExtensionToolEventData(Object.fromEntries(fields)) as AgentError['publicToolData'];
}

export function structuredToolArtifacts(
  value: readonly AgentToolArtifact[] | undefined
): readonly AgentToolArtifact[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length !== 1 ||
    value.some(
      (artifact) =>
        !artifact ||
        artifact.kind !== 'image' ||
        (artifact.mimeType !== 'image/png' && artifact.mimeType !== 'image/gif') ||
        typeof artifact.name !== 'string' ||
        artifact.name.length === 0 ||
        typeof artifact.fileName !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.(?:png|gif)$/u.test(artifact.fileName) ||
        !artifact.fileName.endsWith(artifact.mimeType === 'image/gif' ? '.gif' : '.png') ||
        !isNonnegativeInteger(artifact.byteSize) ||
        typeof artifact.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(artifact.sha256)
    )
  )
    throw new AgentError('MAR_AGENT_TOOL_OUTPUT_INVALID', 'Tool image artifact is invalid.');
  return value.map((artifact) => ({ ...artifact }));
}

/** Shared result contract for model, programmatic, and native API callers. */
export function validateToolResult(value: ToolExecutionResult): ToolExecutionResult {
  if (!value || typeof value.content !== 'string')
    throw new AgentError(
      'MAR_AGENT_TOOL_OUTPUT_INVALID',
      'Tool result must contain string content.'
    );
  const artifacts = structuredToolArtifacts(value.artifacts);
  return artifacts === undefined ? value : { ...value, artifacts };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

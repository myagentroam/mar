import { ModelWorkHistory } from '../../session/model-switch.js';
import { historyMarkerText } from '../../prompts/markup.js';
import { historyResultText } from '../../session/history-result-projection.js';
import type { SessionModelMessage as ModelMessage } from '../../session/model-request.js';
import { retainedGcMessages } from '../../session/context-gc-tail.js';
import { restoreNativeModelContext } from '../../model/native-context.js';
import { appliedInputRecord } from '../../session/deferred-input.js';
import {
  inputMetadataFromRecord,
  parseModelInputMetadata
} from '../../session/record-projection.js';

import { parseModelImages } from '../../model/image.js';
import {
  contextGcTargetKey,
  latestValidContextGcCheckpoint,
  type ContextGcCheckpointCache,
  type ContextGcCheckpointPayload,
  type ContextGcReplacement,
  type ContextGcTarget
} from '../../session/context-gc-checkpoint.js';
import type { SessionRecord } from '../../session/record-contract.js';
import { parseMcpDiscoveryReceipt } from '../../session/mcp-discovery.js';
import { HISTORY_INPUT_LIMITS } from '../../session/history-input-limits.js';
import { replaceReadContextItems } from '../../prompts/read-context.js';
import {
  parseCodeCalls,
  parseObservations,
  renderObservationResult
} from '../../session/code-observation-projection.js';

export interface ContextProjectionEntry {
  readonly record: SessionRecord;
  readonly message: ModelMessage;
}

export interface ContextProjection {
  readonly workHistory: ModelWorkHistory;
  readonly entries: readonly ContextProjectionEntry[];
  /** A present key with no message is a retained item excluded by the projection. */
  readonly byRecordId: ReadonlyMap<string, ModelMessage | undefined>;
  readonly checkpoint?: ContextGcCheckpointPayload;
}

const MAX_MODEL_CONTEXT_BYTES = 1024 * 1024;

export function buildContextProjection(
  records: readonly SessionRecord[],
  checkpointCache?: ContextGcCheckpointCache,
  activeExecutionId?: string
): ContextProjection {
  const workHistory = new ModelWorkHistory();
  let activeModelId: string | undefined;
  const rawEntries: ContextProjectionEntry[] = [];
  const byRecordId = new Map<string, ModelMessage | undefined>();
  for (const record of records) {
    workHistory.observe(record);
    if (record.type === 'execution.header') {
      activeModelId = modelIdFromPayload(record.payload);
      continue;
    }
    if (record.type === 'compact.completed') {
      activeModelId = modelIdFromPayload(record.payload);
      rawEntries.splice(0);
      byRecordId.clear();
      for (const source of retainedGcMessages(record)) {
        // Restore must not revive an alias or an unpaired call from the raw tail.
        byRecordId.set(source.recordId, undefined);
        if (
          source.type !== 'model.context' ||
          !isRecord(source.payload) ||
          source.payload.contextKind === 'compact_control' ||
          (source.payload.contextKind === 'private' && source.payload.role !== 'provider')
        )
          continue;
        const message = restoreModelContext(source.payload, activeModelId);
        if (message) rawEntries.push({ record: source, message });
      }
      continue;
    }
    if (record.type !== 'model.context' || !isRecord(record.payload)) continue;
    const applied = appliedInputRecord(record);
    const message = applied
      ? {
          role: 'user' as const,
          content: (record.payload as Record<string, unknown>).content as string,
          metadata: inputMetadataFromRecord(applied)
        }
      : restoreModelContext(record.payload, activeModelId);
    if (message) rawEntries.push({ record, message });
  }
  const valid = checkpointCache
    ? checkpointCache.read(records)
    : latestValidContextGcCheckpoint(records);
  const messages: ModelMessage[] = [];
  const sources: SessionRecord[] = [];
  for (const { message, record } of rawEntries) {
    if (workHistory.hidesBoundary(message.modelSwitch, activeExecutionId)) continue;
    messages.push(message);
    sources.push(record);
  }
  const applied = applyContextGcReplacementsToMessages(
    messages,
    sources,
    valid?.payload.replacements ?? []
  );
  const paired = filterPairedContext(applied.messages, applied.messageSources);
  const entries = paired.messages.map((message, index) => {
    const record = paired.messageSources[index]!;
    byRecordId.set(record.recordId, message);
    return { message, record };
  });
  return { entries, byRecordId, workHistory, ...(valid ? { checkpoint: valid.payload } : {}) };
}

export function applyContextGcReplacementsToMessages(
  messages: readonly ModelMessage[],
  messageSources: readonly SessionRecord[],
  replacements: readonly ContextGcReplacement[]
): { readonly messages: ModelMessage[]; readonly messageSources: SessionRecord[] } {
  if (messages.length !== messageSources.length)
    throw new Error('Context projection message sources are not aligned.');
  const direct = new Map(
    replacements.map((replacement) => [contextGcTargetKey(replacement.target), replacement])
  );
  const aliases = new Set(
    replacements.flatMap((replacement) =>
      replacement.kind === 'TOOL_CALL_INPUT'
        ? replacement.providerAliasTargets.map(contextGcTargetKey)
        : []
    )
  );
  const projected: Array<{ message: ModelMessage; source: SessionRecord }> = [];
  for (const [index, source] of messageSources.entries()) {
    const message = messages[index]!;
    const target = targetFromMessage(source, message);
    if (target && aliases.has(contextGcTargetKey(target))) continue;
    const replacement = target ? direct.get(contextGcTargetKey(target)) : undefined;
    let next = cloneMessage(message);
    if (next.observations && target) {
      const observations = next.observations.map((value) => {
        const itemTarget = { ...target, observationId: value.id };
        const item = direct.get(contextGcTargetKey(itemTarget));
        if (!item || !targetMatchesReplacement(itemTarget, item.target)) return value;
        if (item.kind === 'READ_OUTPUT_ITEMS' && value.type === 'tool_result')
          return {
            ...value,
            result: {
              ...value.result,
              content: replaceReadContextItems(value.result.content, item.items)
            }
          };
        if ('replacementContent' in item)
          return value.type === 'tool_result'
            ? {
                ...value,
                result: {
                  ...value.result,
                  content: historyResultText(item, value.result.content),
                  truncated: false
                }
              }
            : {
                ...value,
                value: historyResultText(item),
                format: 'text' as const,
                truncated: false
              };
        return value;
      });
      next = {
        ...next,
        observations,
        content:
          next.textBlocks === undefined
            ? renderObservationResult(observations, next.content)
            : next.content
      };
    }
    if (replacement && target && targetMatchesReplacement(target, replacement.target)) {
      if (
        replacement.kind === 'READ_OUTPUT_ITEMS' &&
        next.role === 'tool' &&
        typeof next.content === 'string'
      )
        next = {
          ...next,
          content: replaceReadContextItems(next.content, replacement.items)
        };
      else if (replacement.kind === 'TOOL_CALL_INPUT' && next.role === 'tool_call')
        next = {
          ...next,
          arguments:
            replacement.toolName === 'apply_patch' &&
            typeof replacement.replacementArguments === 'string'
              ? historyMarkerText(replacement.replacementArguments)
              : structuredClone(replacement.replacementArguments)
        };
      else if (
        (replacement.kind === 'EXEC_OUTPUT' ||
          replacement.kind === 'CODE_MODE_OUTPUT' ||
          replacement.kind === 'TOOL_OUTPUT' ||
          replacement.kind === 'SUBAGENT_OUTPUT' ||
          replacement.kind === 'WEB_OUTPUT') &&
        next.role === 'tool'
      )
        next = {
          ...next,
          content: historyResultText(replacement, message.content),
          ...(replacement.kind === 'TOOL_OUTPUT' &&
          replacement.retainedToolNames !== undefined &&
          next.toolSearchTools !== undefined
            ? {
                toolSearchTools: next.toolSearchTools.filter((tool) =>
                  replacement.retainedToolNames!.includes(tool.name)
                )
              }
            : {})
        };
    }
    if (next.textBlocks !== undefined && next.content !== message.content)
      next = {
        ...next,
        textBlocks: [{ text: next.content }]
      };
    projected.push({ message: next, source });
  }
  return {
    messages: projected.map(({ message }) => message),
    messageSources: projected.map(({ source }) => source)
  };
}

export function filterPairedContext(
  messages: readonly ModelMessage[],
  messageSources: readonly SessionRecord[]
): { readonly messages: ModelMessage[]; readonly messageSources: SessionRecord[] } {
  if (messages.length !== messageSources.length)
    throw new Error('Context projection message sources are not aligned.');
  // A result cannot settle another Execution's interrupted call, even if the provider reuses its ID.
  const completedByExecution = new Map<string | undefined, Set<string>>();
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'tool' || !message.callId) continue;
    const { executionId } = messageSources[index]!;
    let completed = completedByExecution.get(executionId);
    if (completed === undefined) {
      completed = new Set();
      completedByExecution.set(executionId, completed);
    }
    completed.add(message.callId);
  }
  const pairedMessages: ModelMessage[] = [];
  const pairedSources: SessionRecord[] = [];
  for (const [index, message] of messages.entries()) {
    const source = messageSources[index]!;
    const callId =
      message.role === 'tool_call' ? (message.callId ?? '') : providerToolCallId(message);
    if (callId !== undefined && !completedByExecution.get(source.executionId)?.has(callId))
      continue;
    pairedMessages.push(message);
    pairedSources.push(source);
  }
  return { messages: pairedMessages, messageSources: pairedSources };
}

export function restoreModelContext(
  payload: Record<string, unknown>,
  providerModelId?: string
): ModelMessage | undefined {
  if (payload.inputRef !== undefined) {
    const input = appliedInputRecord({ type: 'model.context', payload } as SessionRecord)!;
    const metadata = inputMetadataFromRecord(input);
    const receivedAt = parseModelInputMetadata(payload.metadata)?.receivedAt;
    if (metadata.source === 'user' && receivedAt) metadata.receivedAt = receivedAt;
    return {
      role: 'user',
      content: payload.content as string,
      metadata
    };
  }
  const nativeItem =
    payload.role === 'provider' && payload.provider === 'OPENAI_RESPONSES' && isRecord(payload.item)
      ? payload.item
      : undefined;
  const toolName =
    payload.role === 'tool_call'
      ? payload.name
      : nativeItem?.type === 'custom_tool_call'
        ? nativeItem.name
        : undefined;
  const inputLimit =
    toolName === 'run_code' || toolName === 'run_code_wait'
      ? HISTORY_INPUT_LIMITS.codeMaxInputBytes
      : toolName === 'apply_patch'
        ? HISTORY_INPUT_LIMITS.patchMaxBytes
        : undefined;
  const byteLimit = inputLimit === undefined ? MAX_MODEL_CONTEXT_BYTES : inputLimit * 6 + 4096;
  if (Buffer.byteLength(JSON.stringify(payload)) > byteLimit) return undefined;
  if (payload.role === 'user' && typeof payload.content === 'string') {
    const blocks = payload.textBlocks;
    const discovery = parseMcpDiscoveryReceipt(payload.mcpDiscovery);
    const textBlocks =
      Array.isArray(blocks) &&
      Array.from(blocks).every((block) => block && typeof block.text === 'string') &&
      blocks.map((block) => block.text).join('') === payload.content
        ? blocks.map((block) => ({ text: block.text as string }))
        : undefined;
    return {
      role: 'user',
      content: payload.content,
      contextKind: 'contextual',
      ...(typeof payload.modelSwitch === 'string' && { modelSwitch: payload.modelSwitch }),
      ...(discovery ? { mcpDiscovery: discovery } : {}),
      ...(textBlocks === undefined ? {} : { textBlocks })
    };
  }
  if (
    payload.role === 'tool' &&
    typeof payload.content === 'string' &&
    typeof payload.callId === 'string'
  ) {
    const images = parseModelImages(payload.images);
    const calls = parseCodeCalls(payload.calls);
    const observations = parseObservations(payload.observations);
    return {
      role: 'tool',
      content: payload.content,
      callId: payload.callId,
      ...(Array.isArray(payload.media) ? { media: payload.media } : {}),
      ...(images?.length ? { images } : {}),
      ...(typeof payload.name === 'string' ? { name: payload.name } : {}),
      ...(typeof payload.isError === 'boolean' ? { isError: payload.isError } : {}),
      ...(Array.isArray(payload.textBlocks) &&
      payload.textBlocks.every(
        (block) =>
          block &&
          typeof block.text === 'string' &&
          (block.cache === undefined || block.cache === true)
      ) &&
      payload.textBlocks.map((block) => block.text).join('') === payload.content
        ? {
            textBlocks: payload.textBlocks.map((block) => ({
              text: block.text,
              ...(block.cache === true ? { cache: true as const } : {})
            }))
          }
        : {}),
      ...(calls ? { calls } : {}),
      ...(observations ? { observations } : {}),
      ...(Array.isArray(payload.toolSearchTools)
        ? {
            toolSearchTools: payload.toolSearchTools.filter(
              (tool): tool is NonNullable<ModelMessage['toolSearchTools']>[number] =>
                isRecord(tool) &&
                typeof tool.name === 'string' &&
                typeof tool.description === 'string' &&
                isRecord(tool.inputSchema)
            )
          }
        : {})
    };
  }
  if (
    payload.role === 'tool_call' &&
    typeof payload.callId === 'string' &&
    typeof payload.name === 'string'
  )
    return {
      role: 'tool_call',
      content: '',
      callId: payload.callId,
      name: payload.name,
      arguments: payload.arguments,
      ...(payload.inputMode === 'json' || payload.inputMode === 'freeform'
        ? { inputMode: payload.inputMode }
        : {})
    };
  if (payload.role === 'provider') return restoreNativeModelContext(payload, providerModelId);
  return undefined;
}

export function providerToolCallId(message: ModelMessage): string | undefined {
  if (message.role !== 'provider' || message.provider !== 'OPENAI_RESPONSES' || !message.item)
    return undefined;
  if (
    message.item.type !== 'function_call' &&
    message.item.type !== 'custom_tool_call' &&
    (!['tool_search_call', 'video_read_call', 'video_metadata_call'].includes(
      String(message.item.type)
    ) ||
      message.item.execution === 'server')
  )
    return undefined;
  return typeof message.item.call_id === 'string' ? message.item.call_id : undefined;
}

export function providerToolName(message: ModelMessage): string | undefined {
  if (message.role !== 'provider' || !message.item) return undefined;
  if (
    message.item.type === 'video_read_call' ||
    message.item.type === 'video_metadata_call' ||
    message.item.name === 'video_open'
  )
    return 'video_read';
  if (message.item.type === 'tool_search_call') return 'tool_search';
  return typeof message.item.name === 'string' ? message.item.name : undefined;
}

function targetFromMessage(
  record: SessionRecord,
  message: ModelMessage
): ContextGcTarget | undefined {
  if (record.type !== 'model.context') return undefined;
  const callId = message.role === 'provider' ? providerToolCallId(message) : message.callId;
  const toolName = message.role === 'provider' ? providerToolName(message) : message.name;
  if (message.role !== 'tool_call' && message.role !== 'tool' && message.role !== 'provider')
    return undefined;
  return {
    sequence: record.sequence,
    recordId: record.recordId,
    role: message.role,
    ...(callId === undefined ? {} : { callId }),
    ...(toolName === undefined ? {} : { toolName })
  };
}

function targetMatchesReplacement(left: ContextGcTarget, right: ContextGcTarget): boolean {
  return (
    contextGcTargetKey(left) === contextGcTargetKey(right) &&
    (right.toolName === undefined || right.toolName === left.toolName)
  );
}

function cloneMessage(message: ModelMessage): ModelMessage {
  return structuredClone(message);
}

function modelIdFromPayload(
  payload: unknown,
  key: 'modelId' | 'providerModelId' = 'modelId'
): string | undefined {
  if (!isRecord(payload)) return undefined;
  const value = payload[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

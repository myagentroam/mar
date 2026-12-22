import { gcEvidenceRecords, reclaimedFragments } from './context-gc-tail.js';
import { posix, win32 } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inlineMediaGcAnchored, parseInlineMediaGc } from './inline-media.js';
import { buildContextGcProtection, contextGcProtectionMature } from './context-gc-protection.js';
import { findEarlyExecCompletion } from './context-gc-tool-evidence.js';
import {
  completedTodoWrite,
  todoWriteForCall,
  isTodoRead,
  isTodoWrite,
  todoInputReplacement,
  todoSnapshotReplacement,
  visibleTodoSnapshot
} from './context-gc-todo.js';
import {
  codeCallEvidence,
  codePartialPatchCallEvidence,
  callsFromRecord,
  codeObservationEvidence,
  observationsFromRecord,
  retainedCodeInputs
} from './context-gc-observations.js';
import { parseReadContextOutput } from '../prompts/read-context.js';
import {
  codeCellCompletionSequence,
  contextGcApplyPatchInputReplacement,
  contextGcCodeModeInputReplacement,
  contextGcCodeModeOutputReplacement,
  contextGcCodeValueReplacement,
  contextGcExecInputReplacement,
  contextGcPatchResultFromCompletedPayload,
  contextGcPatchResultFromFailedPayload,
  contextGcStaleReadReplacement,
  contextGcReadRangeCovers,
  contextGcCoveredReadReplacement,
  contextGcSkillOutputReplacement,
  hasCompleteSkillGuidance,
  contextGcToolOutputReplacement,
  contextGcWebOutputReplacement,
  isGenericContextGcTool,
  matchesContextGcExecOutputReplacement,
  contextGcCodePreview,
  normalizeContextGcCodeModeInput,
  normalizeContextGcExecResult
} from './context-gc-replacements.js';
import {
  contextGcSubagentNeedsRetainedPriorFinal,
  contextGcSubagentOutputReplacement,
  contextGcSubagentSnapshotIsPreciselyCovered,
  contextGcSubagentSnapshotIsSuperseded,
  normalizeContextGcSubagentSnapshot,
  type ContextGcSubagentSnapshot
} from './context-gc-subagent.js';
import type { SessionRecord } from './record-contract.js';
import { legacyGcCompactSummaryReceipt } from './prepared-compact.js';
import type {
  ContextGcPlatform,
  ContextGcEconomicsPolicy,
  ContextGcBase,
  ContextGcTarget,
  ContextGcReadItemReplacement,
  ContextGcReplacement,
  ContextGcCheckpointPayload
} from './context-gc-contract.js';
export type {
  ContextGcPlatform,
  ContextGcEconomicsPolicy,
  ContextGcBase,
  ContextGcTarget,
  ContextGcReadItemReplacement,
  ContextGcReplacement,
  ContextGcMetrics,
  ContextGcCheckpointDraft,
  ContextGcCheckpointPayload
} from './context-gc-contract.js';

export const CONTEXT_GC_CHECKPOINT_VERSION = 1 as const;
export const CONTEXT_GC_MAX_TARGETS = 4_096;
/** Disposable memoization for one evaluation's immutable record snapshot. */
export class ContextGcCheckpointCache {
  #snapshot:
    | {
        records: readonly SessionRecord[];
        boundarySequence: number;
        value: ReturnType<typeof latestValidContextGcCheckpoint>;
      }
    | undefined;

  read(
    records: readonly SessionRecord[],
    boundarySequence = records.at(-1)?.sequence ?? 0
  ): ReturnType<typeof latestValidContextGcCheckpoint> {
    const cached = this.#snapshot;
    if (cached?.records === records && cached.boundarySequence === boundarySequence)
      return cached.value;
    const value = latestValidContextGcCheckpoint(records, boundarySequence);
    this.#snapshot = { records, boundarySequence, value };
    return value;
  }
}

export function contextGcLogicalPathKey(
  path: string,
  workspace: string,
  platform?: ContextGcPlatform
): string | undefined {
  if (!path || !workspace || path.includes('\0') || workspace.includes('\0')) return undefined;
  const windows =
    platform === 'win32' ||
    (platform === undefined &&
      (/^[a-zA-Z]:[\\/]/u.test(workspace) || /^[\\/]{2}/u.test(workspace)));
  if (windows) {
    const root = win32.resolve(workspace.replaceAll('/', '\\'));
    const resolved = win32.resolve(root, path.replaceAll('/', '\\'));
    const relative = win32.relative(root, resolved);
    if (relative === '..' || relative.startsWith(`..${win32.sep}`) || win32.isAbsolute(relative))
      return undefined;
    return resolved.replaceAll('\\', '/').toLowerCase();
  }
  const root = posix.resolve(workspace);
  const resolved = posix.resolve(root, path);
  const relative = posix.relative(root, resolved);
  if (relative === '..' || relative.startsWith('../') || posix.isAbsolute(relative))
    return undefined;
  return resolved;
}

export function contextGcTargetKey(target: ContextGcTarget): string {
  // Tool outputs are identified by their record/call and observation, not optional tool-name metadata.
  return `${target.sequence}:${target.recordId}:${target.role}:${target.callId ?? ''}:${
    target.role === 'tool' ? '' : (target.toolName ?? '')
  }${target.observationId ? `:${target.observationId}` : ''}`;
}

export function contextGcReplacementKey(replacement: ContextGcReplacement): string {
  return contextGcTargetKey(replacement.target);
}

export function contextGcBaseFromRecords(
  records: readonly SessionRecord[],
  boundarySequence = records.at(-1)?.sequence ?? 0
): ContextGcBase | undefined {
  const compact = records.findLast(
    (record) =>
      record.sequence <= boundarySequence &&
      record.type === 'compact.completed' &&
      isNonemptyString((record.payload as { summary?: unknown } | undefined)?.summary)
  );
  if (compact) return { type: 'COMPACT', sequence: compact.sequence, recordId: compact.recordId };
  const first = records.find(
    (record) => record.sequence <= boundarySequence && record.type === 'session.created'
  );
  return first ? { type: 'SESSION_START', firstSequence: first.sequence } : undefined;
}

export function contextGcBaseSequence(base: ContextGcBase): number {
  return base.type === 'COMPACT' ? base.sequence : base.firstSequence;
}

export function normalizeContextGcReplacements(
  replacements: readonly ContextGcReplacement[]
): ContextGcReplacement[] | undefined {
  const normalized = new Map<string, ContextGcReplacement>();
  const readItems = new Map<string, Map<number, ContextGcReadItemReplacement>>();
  for (const replacement of replacements) {
    if (!isContextGcReplacement(replacement)) return undefined;
    const value = structuredClone(replacement);
    const key = contextGcReplacementKey(value);
    if (value.kind === 'READ_OUTPUT_ITEMS') {
      const items =
        normalized.get(key)?.kind === 'READ_OUTPUT_ITEMS'
          ? readItems.get(key)!
          : new Map<number, ContextGcReadItemReplacement>();
      for (const item of value.items) items.set(item.index, item);
      readItems.set(key, items);
    }
    normalized.set(key, value);
  }
  const values = [...normalized].map(([key, value]): ContextGcReplacement => {
    if (value.kind !== 'READ_OUTPUT_ITEMS') return value;
    const items = [...readItems.get(key)!.values()];
    return {
      ...value,
      items,
      evidenceSequences: [...new Set(items.map((item) => item.evidenceSequence))]
    };
  });
  const targets = new Set(
    values.flatMap((replacement) => [
      contextGcTargetKey(replacement.target),
      ...(replacement.kind === 'TOOL_CALL_INPUT'
        ? replacement.providerAliasTargets.map(contextGcTargetKey)
        : [])
    ])
  );
  if (targets.size > CONTEXT_GC_MAX_TARGETS) return undefined;
  return values.sort(
    (left, right) =>
      left.target.sequence - right.target.sequence ||
      contextGcReplacementKey(left).localeCompare(contextGcReplacementKey(right))
  );
}

export function parseContextGcCheckpoint(
  record: SessionRecord | undefined
): ContextGcCheckpointPayload | undefined {
  if (record?.type !== 'context.gc.completed' || !isRecord(record.payload)) return undefined;
  const payload = record.payload;
  const boundarySequence = payload.boundarySequence;
  if (
    payload.version !== CONTEXT_GC_CHECKPOINT_VERSION ||
    !isNonemptyString(payload.checkpointId) ||
    !isPositiveInteger(payload.generation) ||
    !isContextGcBase(payload.base) ||
    !isPositiveInteger(boundarySequence) ||
    !Array.isArray(payload.replacements) ||
    (payload.summaryReceipts !== undefined &&
      (!Array.isArray(payload.summaryReceipts) ||
        !payload.summaryReceipts.every(
          (value, index, values) =>
            isPositiveInteger(value) &&
            value <= boundarySequence &&
            value > (values[index - 1] ?? 0)
        ))) ||
    (payload.replacements.length === 0 && payload.inlineMedia === undefined) ||
    !isContextGcTrigger(payload.trigger) ||
    (payload.economics !== undefined && !isContextGcEconomicsPolicy(payload.economics)) ||
    !isContextGcMetrics(payload.metrics) ||
    (payload.inlineMedia !== undefined && !parseInlineMediaGc(payload.inlineMedia))
  )
    return undefined;
  const replacements = normalizeContextGcReplacements(
    payload.replacements as ContextGcReplacement[]
  );
  if (!replacements || replacements.length !== payload.replacements.length) return undefined;
  return {
    version: 1,
    checkpointId: payload.checkpointId,
    generation: payload.generation,
    base: structuredClone(payload.base),
    boundarySequence: payload.boundarySequence,
    replacements,
    ...(payload.summaryReceipts === undefined
      ? {}
      : { summaryReceipts: [...payload.summaryReceipts] }),
    trigger: structuredClone(payload.trigger),
    ...(payload.economics === undefined ? {} : { economics: structuredClone(payload.economics) }),
    metrics: structuredClone(payload.metrics),
    ...(payload.inlineMedia === undefined
      ? {}
      : { inlineMedia: parseInlineMediaGc(payload.inlineMedia)! })
  } as ContextGcCheckpointPayload;
}

export function validateContextGcCheckpoint(
  records: readonly SessionRecord[],
  record: SessionRecord,
  workspace = sessionWorkspace(records),
  committedReplacements: readonly ContextGcReplacement[] = [],
  committedSummaries: readonly number[] = []
): ContextGcCheckpointPayload | undefined {
  const payload = parseContextGcCheckpoint(record);
  if (!payload || payload.boundarySequence >= record.sequence) return undefined;
  const base = contextGcBaseFromRecords(records, payload.boundarySequence);
  if (!sameContextGcBase(payload.base, base)) return undefined;
  const baseSequence = contextGcBaseSequence(payload.base);
  // Later cell completion cannot retroactively authorize an earlier checkpoint.
  records = records.filter((item) => item.sequence <= payload.boundarySequence);
  if (payload.inlineMedia && !inlineMediaGcAnchored(records, payload.inlineMedia)) return undefined;
  records = gcEvidenceRecords(records);
  const recordsBySequence = new Map(records.map((item) => [item.sequence, item]));
  if (!triggerMatchesRecords(records, recordsBySequence, payload)) return undefined;
  const summaries = payload.summaryReceipts ?? [];
  if (
    summaries.length < committedSummaries.length ||
    summaries.length > committedSummaries.length + 1 ||
    !committedSummaries.every((sequence, index) => summaries[index] === sequence)
  )
    return undefined;
  if (
    summaries.length > committedSummaries.length &&
    legacyGcCompactSummaryReceipt(records, baseSequence, committedSummaries) !== summaries.at(-1)
  )
    return undefined;
  if (
    payload.trigger.usageSequence === null &&
    !isDeepStrictEqual(payload.replacements, committedReplacements)
  )
    return undefined;
  const committed = new Map(
    committedReplacements.map((replacement) => [contextGcReplacementKey(replacement), replacement])
  );
  const changed = payload.replacements.flatMap((replacement): ContextGcReplacement[] => {
    const previous = committed.get(contextGcReplacementKey(replacement));
    if (isDeepStrictEqual(previous, replacement)) return [];
    if (previous?.kind === 'READ_OUTPUT_ITEMS' && replacement.kind === 'READ_OUTPUT_ITEMS') {
      const retained = new Map(previous.items.map((item) => [item.index, item]));
      const items = replacement.items.filter(
        (item) => !isDeepStrictEqual(retained.get(item.index), item)
      );
      if (items.length > 0)
        return [
          {
            ...replacement,
            items,
            evidenceSequences: [...new Set(items.map((item) => item.evidenceSequence))]
          }
        ];
    }
    return [replacement];
  });
  const targets = payload.replacements.flatMap((replacement) => [
    replacement.target,
    ...(replacement.kind === 'TOOL_CALL_INPUT' ? replacement.providerAliasTargets : [])
  ]);
  if (new Set(targets.map(contextGcTargetKey)).size !== targets.length) return undefined;
  const protection = buildContextGcProtection(
    records,
    payload.trigger.modelId,
    payload.trigger.contextWindowTokens
  );
  for (const replacement of changed) {
    const source = recordsBySequence.get(replacement.target.sequence);
    if (
      !source ||
      !targetMatchesRecord(replacement.target, source) ||
      reclaimedFragments(source).includes(replacement.target.observationId ?? '')
    )
      return undefined;
    if (replacement.kind === 'TOOL_CALL_INPUT')
      for (const target of replacement.providerAliasTargets) {
        const alias = recordsBySequence.get(target.sequence);
        if (
          !alias ||
          alias.executionId !== source.executionId ||
          !targetMatchesRecord(target, alias)
        )
          return undefined;
      }
    const evidence =
      replacement.kind === 'READ_OUTPUT_ITEMS'
        ? replacement.evidenceSequences
        : [
            replacement.evidenceSequence,
            ...(replacement.kind === 'SUBAGENT_OUTPUT' &&
            replacement.retainedPriorFinal !== undefined
              ? [replacement.retainedPriorFinal.evidenceSequence]
              : [])
          ];
    if (
      evidence.some(
        (sequence) =>
          !isPositiveInteger(sequence) ||
          (payload.base.type !== 'COMPACT' && sequence < baseSequence) ||
          sequence > payload.boundarySequence ||
          !recordsBySequence.has(sequence)
      )
    )
      return undefined;
    const anchors =
      replacement.kind === 'READ_OUTPUT_ITEMS'
        ? replacement.items.map((item) =>
            Math.max(replacement.target.sequence, item.evidenceSequence)
          )
        : [Math.max(replacement.target.sequence, ...evidence)];
    if (
      replacement.kind === 'TOOL_CALL_INPUT' &&
      ['todo_write', 'todo'].includes(replacement.toolName)
    ) {
      const source = recordsBySequence.get(replacement.target.sequence)!;
      const own = todoWriteForCall(records, source);
      if (own) anchors[0] = Math.max(anchors[0]!, own.record.sequence);
    }
    if (
      (replacement.kind === 'TOOL_CALL_INPUT' && replacement.toolName === 'run_code') ||
      (replacement.kind === 'CODE_MODE_OUTPUT' && !replacement.target.observationId)
    ) {
      const result = recordsBySequence.get(replacement.evidenceSequence);
      if (result && isRecord(result.payload) && typeof result.payload.callId === 'string') {
        const callId = result.payload.callId;
        const terminal = records.findLast(
          (item) =>
            item.sequence < result.sequence &&
            item.executionId === result.executionId &&
            item.type === 'tool.completed' &&
            isRecord(item.payload) &&
            (item.payload.toolName === 'run_code' || item.payload.toolName === 'run_code_wait') &&
            item.payload.callId === callId
        );
        const completion = terminal && codeCellCompletionSequence(records, terminal);
        if (completion !== undefined) anchors[0] = Math.max(anchors[0]!, completion);
      }
    }
    if (
      anchors.some((anchor) => {
        const count = protection.after(anchor);
        return !contextGcProtectionMature(count);
      })
    )
      return undefined;
    if (
      !replacementMatchesRecords(
        replacement,
        records,
        recordsBySequence,
        workspace,
        payload.trigger.platform,
        payload.replacements,
        protection,
        committed.get(contextGcReplacementKey(replacement))
      )
    )
      return undefined;
  }
  return payload;
}

export function latestValidContextGcCheckpoint(
  records: readonly SessionRecord[],
  boundarySequence = records.at(-1)?.sequence ?? 0,
  base = contextGcBaseFromRecords(records, boundarySequence)
): { readonly record: SessionRecord; readonly payload: ContextGcCheckpointPayload } | undefined {
  if (!base) return undefined;
  const baseSequence = contextGcBaseSequence(base);
  // Committed local checkpoints are trusted; historical evidence is checked at commit only.
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index]!;
    if (record.sequence < baseSequence) break;
    if (record.sequence > boundarySequence || record.type !== 'context.gc.completed') continue;
    const payload = parseContextGcCheckpoint(record);
    if (
      payload &&
      payload.boundarySequence >= baseSequence &&
      payload.boundarySequence < record.sequence &&
      sameContextGcBase(payload.base, base)
    )
      return { record, payload };
  }
  return undefined;
}

export function sameContextGcBase(
  left: ContextGcBase | undefined,
  right: ContextGcBase | undefined
): boolean {
  if (!left || !right || left.type !== right.type) return false;
  return left.type === 'SESSION_START'
    ? left.firstSequence ===
        (right as Extract<ContextGcBase, { type: 'SESSION_START' }>).firstSequence
    : left.sequence === (right as Extract<ContextGcBase, { type: 'COMPACT' }>).sequence &&
        left.recordId === (right as Extract<ContextGcBase, { type: 'COMPACT' }>).recordId;
}

function targetMatchesRecord(target: ContextGcTarget, record: SessionRecord): boolean {
  if (
    record.type !== 'model.context' ||
    record.recordId !== target.recordId ||
    !isRecord(record.payload) ||
    record.payload.role !== target.role
  )
    return false;
  const messageCallId = modelContextCallId(record.payload);
  const messageToolName = modelContextToolName(record.payload);
  return (
    (target.callId === undefined || target.callId === messageCallId) &&
    (target.observationId === undefined ||
      observationsFromRecord(record)?.some((value) => value.id === target.observationId) ===
        true) &&
    (target.toolName === undefined || target.toolName === messageToolName)
  );
}

function resultVisibleAfter(
  source: SessionRecord,
  observationId: string | undefined,
  successor: SessionRecord
): boolean {
  if (successor.sequence !== source.sequence) return successor.sequence > source.sequence;
  if (!isRecord(successor.payload)) return false;
  const observations = observationsFromRecord(source) ?? [];
  const sourceIndex = observations.findIndex((value) => value.id === observationId);
  const successorId = successor.payload.observationId;
  return (
    sourceIndex >= 0 && observations.findIndex((value) => value.id === successorId) > sourceIndex
  );
}

/** A checkpoint draft is valid only when its replacements match the source records and evidence. */
function replacementMatchesRecords(
  replacement: ContextGcReplacement,
  records: readonly SessionRecord[],
  recordsBySequence: ReadonlyMap<number, SessionRecord>,
  workspace: string | undefined,
  platform: ContextGcPlatform,
  allReplacements: readonly ContextGcReplacement[],
  protection: ReturnType<typeof buildContextGcProtection>,
  previous: ContextGcReplacement | undefined
): boolean {
  let source = recordsBySequence.get(replacement.target.sequence);
  if (!source || !isRecord(source.payload)) return false;
  let sourceToolSequence = source.sequence;
  let observed: ReturnType<typeof codeObservationEvidence>;
  let observationTruncated = false;
  if (replacement.target.observationId) {
    const selected = observationsFromRecord(source)?.find(
      (value) => value.id === replacement.target.observationId
    );
    if (!selected) return false;
    if (selected.type === 'tool_result') {
      const evidence = codeObservationEvidence(records, source, selected);
      if (!evidence || selected.source.callId !== replacement.callId) return false;
      if (replacement.kind === 'TOOL_OUTPUT' || replacement.kind === 'WEB_OUTPUT') {
        if (selected.source.toolName !== replacement.toolName) return false;
        observed = evidence;
        observationTruncated = selected.result.truncated === true;
      }
      sourceToolSequence = evidence.completed.sequence;
      source = {
        ...source,
        payload: {
          ...source.payload,
          callId: selected.source.callId,
          content: selected.result.content
        }
      };
    } else {
      if (replacement.kind !== 'CODE_MODE_OUTPUT') return false;
      source = { ...source, payload: { ...source.payload, content: selected.value } };
    }
  }
  if (!isRecord(source.payload)) return false;
  if (replacement.kind === 'READ_OUTPUT_ITEMS') {
    if (!workspace || toolNameForCallId(records, replacement.callId, source) !== 'read')
      return false;
    const parsed =
      typeof source.payload.content === 'string'
        ? parseReadContextOutput(source.payload.content)
        : undefined;
    if (!parsed) return false;
    const originalItems = new Map(parsed.items.map((item) => [item.index, item]));
    return replacement.items.every((item) => {
      const original = originalItems.get(item.index);
      if (original?.history) return false;
      const evidence = appliedPatchEvidenceForPath(
        records,
        recordsBySequence,
        item.evidenceSequence,
        item.path,
        workspace,
        platform,
        sourceToolSequence,
        item.supersededByCallId
      );
      if (original && !evidence && item.supersededByCallId) {
        const later = successfulToolEvidence(
          records,
          recordsBySequence,
          item.evidenceSequence,
          'read',
          item.supersededByCallId
        );
        if (
          !later ||
          !resultVisibleAfter(source, replacement.target.observationId, later.result) ||
          !isRecord(later.result.payload) ||
          typeof later.result.payload.content !== 'string'
        )
          return false;
        const laterItems = parseReadContextOutput(later.result.payload.content)?.items ?? [];
        const pathKey = contextGcLogicalPathKey(original.path, workspace, platform);
        const observationId =
          typeof later.result.payload.observationId === 'string'
            ? later.result.payload.observationId
            : undefined;
        const laterRecord = recordsBySequence.get(item.evidenceSequence);
        if (laterRecord && observationsFromRecord(laterRecord) !== undefined && !observationId)
          return false;
        const covered = laterItems.some(
          (next) =>
            pathKey !== undefined &&
            contextGcLogicalPathKey(next.path, workspace, platform) === pathKey &&
            contextGcReadRangeCovers(original, next) &&
            !allReplacements.some(
              (prior) =>
                prior.kind === 'READ_OUTPUT_ITEMS' &&
                prior.target.sequence === later.result.sequence &&
                prior.target.observationId === observationId &&
                prior.items.some((existing) => existing.index === next.index)
            )
        );
        return covered && item.replacement === contextGcCoveredReadReplacement(original);
      }
      return (
        original?.pathTruncated === false &&
        original?.path === item.path &&
        evidence !== undefined &&
        item.replacement ===
          contextGcStaleReadReplacement({
            path: item.path,
            content: original.content,
            operation: evidence.file.operation
          })
      );
    });
  }
  if (replacement.kind === 'TOOL_CALL_INPUT' && replacement.toolName === 'apply_patch') {
    const evidence = successfulToolEvidence(
      records,
      recordsBySequence,
      replacement.evidenceSequence,
      'apply_patch'
    );
    const result = contextGcPatchResultFromCompletedPayload(evidence?.completed.payload);
    return (
      evidence?.callId === replacement.callId &&
      evidence.call.sequence === replacement.target.sequence &&
      result !== undefined &&
      isDeepStrictEqual(
        replacement.replacementArguments,
        contextGcApplyPatchInputReplacement(source.payload.arguments, result)
      )
    );
  }
  if (
    replacement.kind === 'TOOL_CALL_INPUT' &&
    isTodoWrite(replacement.toolName, source.payload.arguments)
  ) {
    const original = todoWriteForCall(records, source);
    const successorRecord = recordsBySequence.get(replacement.evidenceSequence);
    const successor = successorRecord && completedTodoWrite(successorRecord, records);
    const args = source.payload.arguments;
    return (
      original !== undefined &&
      successor !== undefined &&
      successorRecord!.sequence > original.record.sequence &&
      successor.revision > original.revision &&
      isRecord(args) &&
      Array.isArray(args.items) &&
      isDeepStrictEqual(
        replacement.replacementArguments,
        todoInputReplacement(original.revision, args.items.length, successor.revision)
      )
    );
  }
  if (replacement.kind === 'TOOL_CALL_INPUT' && replacement.toolName === 'run_code') {
    const evidence = successfulToolEvidence(
      records,
      recordsBySequence,
      replacement.evidenceSequence,
      replacement.toolName
    );
    const args = replacement.replacementArguments;
    const input = normalizeContextGcCodeModeInput(source.payload.arguments);
    const completion = evidence && codeCellCompletionSequence(records, evidence.completed);
    if (
      !input ||
      evidence?.callId !== replacement.callId ||
      completion === undefined ||
      evidence.call.sequence !== replacement.target.sequence
    )
      return false;
    const preview = contextGcCodePreview(input.code, replacement.codePreview === undefined);
    if (!preview) return false;
    // Source may itself contain any JSON line. Only the suffix after the exact
    // recomputed preview can select a summary; the full replacement must match below.
    const content = normalizeContextGcCodeModeInput(args)?.code;
    if (!content?.startsWith(preview.source)) return false;
    const retained = new Set(content.slice(preview.source.length).split('\n'));
    // Acorn never retained activity; earlier QuickJS checkpoints omitted it too.
    const retainsActivity =
      replacement.codePreview === 'quickjs-v1' && isRecord(args) && 'activity' in args;
    const { activity: _activity, ...legacyInput } = input;
    return isDeepStrictEqual(
      replacement.replacementArguments,
      contextGcCodeModeInputReplacement(
        retainsActivity ? input : legacyInput,
        observationsFromRecord(evidence.result)
          ? retainedCodeInputs(
              records,
              { callId: replacement.callId, executionId: evidence.call.executionId },
              (original, successor) => {
                const count = protection.after(
                  Math.max(
                    replacement.target.sequence,
                    replacement.evidenceSequence,
                    completion,
                    original.sequence,
                    successor.sequence
                  )
                );
                return contextGcProtectionMature(count);
              },
              {
                inputMode: input.inputMode,
                activeProcessIds: new Set(),
                evidenceMature: (sequence) => {
                  const count = protection.after(
                    Math.max(
                      replacement.target.sequence,
                      replacement.evidenceSequence,
                      completion,
                      sequence
                    )
                  );
                  return contextGcProtectionMature(count);
                },
                selected: (callId, toolName, summary) =>
                  retained.has(JSON.stringify({ callId, toolName, input: summary }))
              }
            )
          : [],
        preview
      )
    );
  }
  if (replacement.kind === 'CODE_MODE_OUTPUT') {
    if (replacement.target.observationId) {
      const observation = observationsFromRecord(source)?.find(
        (value) => value.id === replacement.target.observationId && value.type === 'value'
      );
      return (
        observation?.type === 'value' &&
        source.payload.callId === replacement.callId &&
        replacement.evidenceSequence === source.sequence &&
        ['run_code', 'run_code_wait'].includes(
          toolNameForCallId(records, replacement.callId, source) ?? ''
        ) &&
        replacement.replacementContent ===
          contextGcCodeValueReplacement(observation.value, observation.truncated === true)
      );
    }
    const evidence = (['run_code', 'run_code_wait'] as const)
      .map((name) =>
        successfulToolEvidence(records, recordsBySequence, replacement.evidenceSequence, name)
      )
      .find((item) => item !== undefined);
    return (
      evidence?.callId === replacement.callId &&
      codeCellCompletionSequence(records, evidence.completed) !== undefined &&
      evidence.result.sequence === replacement.target.sequence &&
      isRecord(evidence.result.payload) &&
      typeof evidence.result.payload.content === 'string' &&
      isRecord(evidence.completed.payload) &&
      typeof evidence.completed.payload.truncated === 'boolean' &&
      replacement.replacementContent ===
        contextGcCodeModeOutputReplacement(
          source.payload.content as string,
          evidence.completed.payload.truncated
        )
    );
  }
  if (replacement.kind === 'TOOL_OUTPUT') {
    if (replacement.toolName === 'tool_search') {
      const original = successfulToolEvidence(
        records,
        recordsBySequence,
        source.sequence,
        'tool_search',
        replacement.callId
      );
      if (
        !original ||
        !isRecord(source.payload) ||
        !Array.isArray(source.payload.toolSearchTools) ||
        replacement.retainedToolNames === undefined ||
        replacement.replacementContent !== source.payload.content
      )
        return false;
      const sourceNames = source.payload.toolSearchTools.flatMap((tool) =>
        isRecord(tool) && typeof tool.name === 'string' ? [tool.name] : []
      );
      const priorNames =
        previous?.kind === 'TOOL_OUTPUT' && previous.retainedToolNames !== undefined
          ? previous.retainedToolNames
          : sourceNames;
      if (
        replacement.retainedToolNames.some((name) => !priorNames.includes(name)) ||
        !isDeepStrictEqual(
          replacement.retainedToolNames,
          priorNames.filter((name) => replacement.retainedToolNames!.includes(name))
        )
      )
        return false;
      const removed = priorNames.filter((name) => !replacement.retainedToolNames!.includes(name));
      if (removed.length === 0) return false;
      const successors = records.filter(
        (item) =>
          item.sequence > source.sequence &&
          item.sequence <= replacement.evidenceSequence &&
          item.type === 'model.context' &&
          isRecord(item.payload) &&
          item.payload.role === 'tool' &&
          typeof item.payload.callId === 'string' &&
          Array.isArray(item.payload.toolSearchTools) &&
          successfulToolEvidence(
            records,
            recordsBySequence,
            item.sequence,
            'tool_search',
            item.payload.callId
          ) !== undefined
      );
      return (
        removed.every((name) =>
          successors.some((item) => {
            if (!isRecord(item.payload) || !Array.isArray(item.payload.toolSearchTools))
              return false;
            const target = {
              sequence: item.sequence,
              recordId: item.recordId,
              role: 'tool' as const,
              ...(typeof item.payload.callId === 'string' ? { callId: item.payload.callId } : {})
            };
            const applied = allReplacements.find(
              (candidate) => contextGcTargetKey(candidate.target) === contextGcTargetKey(target)
            );
            return (
              item.payload.toolSearchTools.some((tool) => isRecord(tool) && tool.name === name) &&
              !(
                applied?.kind === 'TOOL_OUTPUT' &&
                applied.retainedToolNames !== undefined &&
                !applied.retainedToolNames.includes(name)
              )
            );
          })
        ) && successors.some((item) => item.sequence === replacement.evidenceSequence)
      );
    }
    if (replacement.toolName === 'todo_read' || replacement.toolName === 'todo') {
      const original = successfulToolEvidence(
        records,
        recordsBySequence,
        source.sequence,
        replacement.toolName,
        replacement.callId
      );
      const successorRecord = recordsBySequence.get(replacement.evidenceSequence);
      const successor = successorRecord && completedTodoWrite(successorRecord, records);
      const snapshot =
        typeof source.payload.content === 'string'
          ? visibleTodoSnapshot(source.payload.content)
          : undefined;
      return (
        original !== undefined &&
        isRecord(original.call.payload) &&
        isTodoRead(replacement.toolName, original.call.payload.arguments) &&
        snapshot !== undefined &&
        successor !== undefined &&
        successorRecord!.sequence > original.completed.sequence &&
        successor.revision > snapshot.revision &&
        replacement.replacementContent ===
          todoSnapshotReplacement(snapshot.revision, snapshot.count, successor.revision)
      );
    }
    if (replacement.toolName === 'skill') {
      const original =
        observed ??
        successfulToolEvidence(
          records,
          recordsBySequence,
          source.sequence,
          'skill',
          replacement.callId
        );
      // Do not use model-facing summary text as a source of successor identity.
      const successorCallId = replacement.supersededByCallId;
      if (!successorCallId) return false;
      const successorRecord = recordsBySequence.get(replacement.evidenceSequence);
      if (!successorRecord || !isRecord(successorRecord.payload)) return false;
      // Repeated observations of the same load can have different visibility limits.
      const successorObservationId = replacement.supersededByObservationId;
      const observations = observationsFromRecord(successorRecord);
      const selected = observations?.find((item) => item.id === successorObservationId);
      if (
        observations &&
        (selected?.type !== 'tool_result' ||
          selected.source.callId !== successorCallId ||
          selected.source.toolName !== 'skill')
      )
        return false;
      if (!observations && successorObservationId) return false;
      const successor =
        selected?.type === 'tool_result'
          ? codeObservationEvidence(records, successorRecord, selected)
          : successfulToolEvidence(
              records,
              recordsBySequence,
              replacement.evidenceSequence,
              'skill',
              successorCallId
            );
      if (
        !successor ||
        !isRecord(successor.result.payload) ||
        !hasCompleteSkillGuidance(
          successor.completed.payload,
          successor.result.payload.content,
          selected?.type === 'tool_result' && selected.result.truncated === true
        )
      )
        return false;
      const successorKey = contextGcTargetKey({
        sequence: successorRecord.sequence,
        recordId: successorRecord.recordId,
        role: 'tool',
        ...(typeof successorRecord.payload.callId === 'string'
          ? { callId: successorRecord.payload.callId }
          : {}),
        ...(typeof successorObservationId === 'string'
          ? { observationId: successorObservationId }
          : {})
      });
      if (
        !original ||
        !resultVisibleAfter(source, replacement.target.observationId, successor.result) ||
        !isRecord(original.call.payload) ||
        !isRecord(successor.call.payload) ||
        !isRecord(original.call.payload.arguments) ||
        !isRecord(successor.call.payload.arguments) ||
        typeof original.call.payload.arguments.name !== 'string' ||
        original.call.payload.arguments.name !== successor.call.payload.arguments.name ||
        typeof source.payload.content !== 'string' ||
        allReplacements.some((item) => contextGcTargetKey(item.target) === successorKey)
      )
        return false;
      return (
        replacement.replacementContent ===
        contextGcSkillOutputReplacement(
          original.call.payload.arguments.name,
          source.payload.content
        )
      );
    }
    const evidence =
      observed ??
      successfulToolEvidence(
        records,
        recordsBySequence,
        replacement.evidenceSequence,
        replacement.toolName,
        replacement.callId
      );
    return (
      replacement.evidenceSequence === source.sequence &&
      isGenericContextGcTool(replacement.toolName) &&
      evidence !== undefined &&
      evidence.result.sequence === replacement.target.sequence &&
      !hasFailedToolEvidence(records, evidence.call, evidence.result, replacement.toolName) &&
      isRecord(evidence.completed.payload) &&
      typeof evidence.completed.payload.truncated === 'boolean' &&
      typeof source.payload.content === 'string' &&
      replacement.replacementContent ===
        contextGcToolOutputReplacement(
          replacement.toolName,
          source.payload.content,
          evidence.completed.payload.truncated || observationTruncated
        )
    );
  }
  if (replacement.kind === 'SUBAGENT_OUTPUT') {
    const retainedPriorFinal = replacement.retainedPriorFinal;
    const sourceEvidence = successfulToolEvidence(
      records,
      recordsBySequence,
      source.sequence,
      replacement.toolName
    );
    const terminalEvidence = successfulToolEvidence(
      records,
      recordsBySequence,
      replacement.evidenceSequence,
      replacement.terminalToolName,
      replacement.terminalCallId
    );
    if (
      !sourceEvidence ||
      sourceEvidence.callId !== replacement.callId ||
      !terminalEvidence ||
      terminalEvidence.callId !== replacement.terminalCallId ||
      !isRecord(terminalEvidence.result.payload) ||
      !isRecord(sourceEvidence.result.payload)
    )
      return false;
    let retainedPriorFinalEvidence: ReturnType<typeof successfulToolEvidence> | undefined;
    let retainedPriorFinalSnapshot: ContextGcSubagentSnapshot | undefined;
    if (retainedPriorFinal !== undefined) {
      retainedPriorFinalEvidence = successfulToolEvidence(
        records,
        recordsBySequence,
        retainedPriorFinal.evidenceSequence,
        retainedPriorFinal.toolName,
        retainedPriorFinal.callId
      );
      if (
        !retainedPriorFinalEvidence ||
        retainedPriorFinalEvidence.callId !== retainedPriorFinal.callId ||
        !isRecord(retainedPriorFinalEvidence.result.payload)
      )
        return false;
      retainedPriorFinalSnapshot = normalizeContextGcSubagentSnapshot(
        retainedPriorFinalEvidence.result.payload.content,
        retainedPriorFinalEvidence.completed.payload,
        retainedPriorFinal.toolName
      );
    }
    const sourceSnapshot = normalizeContextGcSubagentSnapshot(
      sourceEvidence.result.payload.content,
      sourceEvidence.completed.payload,
      replacement.toolName
    );
    const terminalSnapshot = normalizeContextGcSubagentSnapshot(
      terminalEvidence.result.payload.content,
      terminalEvidence.completed.payload,
      replacement.terminalToolName
    );
    return (
      sourceSnapshot !== undefined &&
      terminalSnapshot !== undefined &&
      contextGcSubagentNeedsRetainedPriorFinal(sourceSnapshot) ===
        (retainedPriorFinal !== undefined) &&
      (retainedPriorFinalEvidence === undefined ||
        retainedPriorFinalEvidence.result.sequence < sourceEvidence.result.sequence) &&
      sourceEvidence.completed.sequence < terminalEvidence.completed.sequence &&
      (contextGcSubagentSnapshotIsSuperseded(
        sourceSnapshot,
        terminalSnapshot,
        retainedPriorFinalSnapshot
      ) ||
        contextGcSubagentSnapshotIsPreciselyCovered(sourceSnapshot, terminalSnapshot)) &&
      replacement.replacementContent ===
        contextGcSubagentOutputReplacement({
          sourceContent: sourceEvidence.result.payload.content as string,
          source: sourceSnapshot,
          terminal: terminalSnapshot
        })
    );
  }
  if (replacement.kind === 'WEB_OUTPUT') {
    const sourceEvidence =
      observed ??
      successfulToolEvidence(records, recordsBySequence, source.sequence, replacement.toolName);
    if (
      !sourceEvidence ||
      sourceEvidence.callId !== replacement.callId ||
      hasFailedToolEvidence(
        records,
        sourceEvidence.call,
        sourceEvidence.result,
        replacement.toolName
      ) ||
      !completeWebToolEvidence(sourceEvidence.completed, sourceEvidence.result) ||
      !isRecord(sourceEvidence.result.payload) ||
      typeof sourceEvidence.result.payload.content !== 'string' ||
      sourceEvidence.result.sequence !== replacement.evidenceSequence ||
      !isRecord(sourceEvidence.completed.payload) ||
      typeof sourceEvidence.completed.payload.truncated !== 'boolean'
    )
      return false;
    return (
      replacement.replacementContent ===
      contextGcWebOutputReplacement(
        replacement.toolName,
        sourceEvidence.result.payload.content,
        sourceEvidence.completed.payload.truncated || observationTruncated
      )
    );
  }
  const result = execReplacementResult(replacement, source, records, recordsBySequence);
  if (!result) return false;
  // Existing checkpoints must still match their original, deterministic projection.
  if (replacement.kind === 'TOOL_CALL_INPUT') {
    const { replacementArguments, toolName } = replacement;
    return (
      isDeepStrictEqual(
        replacementArguments,
        contextGcExecInputReplacement(source.payload.arguments, toolName)
      ) ||
      isDeepStrictEqual(
        replacementArguments,
        contextGcExecInputReplacement(source.payload.arguments, toolName, 'legacy')
      )
    );
  }
  return matchesContextGcExecOutputReplacement(result, replacement.replacementContent);
}

function toolNameForCallId(
  records: readonly SessionRecord[],
  callId: string,
  result: SessionRecord
): string | undefined {
  const call = modelToolCallForCallId(records, callId, result);
  return call && isRecord(call.payload) && typeof call.payload.name === 'string'
    ? call.payload.name
    : undefined;
}

function successfulToolEvidence(
  records: readonly SessionRecord[],
  recordsBySequence: ReadonlyMap<number, SessionRecord>,
  evidenceSequence: number,
  toolName: string,
  expectedCallId?: string
):
  | {
      readonly callId: string;
      readonly call: SessionRecord;
      readonly completed: SessionRecord;
      readonly result: SessionRecord;
    }
  | undefined {
  const result = recordsBySequence.get(evidenceSequence);
  if (
    result?.type !== 'model.context' ||
    !isRecord(result.payload) ||
    result.payload.role !== 'tool' ||
    typeof result.payload.callId !== 'string'
  )
    return undefined;
  const callId = result.payload.callId;
  const call = modelToolCallForCallId(records, callId, result);
  if (
    !call ||
    !isRecord(call.payload) ||
    call.payload.name !== toolName ||
    (expectedCallId && expectedCallId !== callId)
  ) {
    const observations = observationsFromRecord(result) ?? [];
    // Repeated observations of a known call use its last visible occurrence.
    for (const observation of expectedCallId ? [...observations].reverse() : observations) {
      if (
        observation.type !== 'tool_result' ||
        observation.source.toolName !== toolName ||
        (expectedCallId && observation.source.callId !== expectedCallId)
      )
        continue;
      const evidence = codeObservationEvidence(records, result, observation);
      if (evidence) return evidence;
    }
    for (const entry of callsFromRecord(result) ?? []) {
      if (entry.toolName !== toolName || (expectedCallId && entry.callId !== expectedCallId))
        continue;
      const evidence = codeCallEvidence(records, result, entry);
      if (evidence) return evidence;
    }
    return undefined;
  }
  const completed =
    records.findLast(
      (record) =>
        record.sequence > call.sequence &&
        record.sequence < result.sequence &&
        record.executionId === call.executionId &&
        record.type === 'tool.completed' &&
        isRecord(record.payload) &&
        record.payload.type === 'tool.completed' &&
        record.payload.callId === callId &&
        record.payload.toolName === toolName
    ) ?? (toolName === 'run_command' ? findEarlyExecCompletion(records, call, result) : undefined);
  return completed ? { callId, call, completed, result } : undefined;
}

function completeWebToolEvidence(completed: SessionRecord, result: SessionRecord): boolean {
  return (
    isRecord(completed.payload) &&
    completed.payload.type === 'tool.completed' &&
    typeof completed.payload.truncated === 'boolean' &&
    isRecord(result.payload) &&
    typeof result.payload.content === 'string'
  );
}

function hasFailedToolEvidence(
  records: readonly SessionRecord[],
  call: SessionRecord,
  result: SessionRecord,
  toolName: string
): boolean {
  if (!isRecord(result.payload) || typeof result.payload.callId !== 'string') return true;
  const callId = result.payload.callId;
  return records.some(
    (record) =>
      record.sequence > call.sequence &&
      record.sequence < result.sequence &&
      record.executionId === call.executionId &&
      record.type === 'tool.failed' &&
      isRecord(record.payload) &&
      record.payload.type === 'tool.failed' &&
      record.payload.callId === callId &&
      record.payload.toolName === toolName
  );
}

function modelToolCallForCallId(
  records: readonly SessionRecord[],
  callId: string,
  result: SessionRecord
): SessionRecord | undefined {
  const direct = records.findLast(
    (record) =>
      record.sequence < result.sequence &&
      record.executionId === result.executionId &&
      record.type === 'model.context' &&
      isRecord(record.payload) &&
      record.payload.role === 'tool_call' &&
      record.payload.callId === callId
  );
  if (direct) return direct;
  const started = records.findLast(
    (record) =>
      record.sequence < result.sequence &&
      record.executionId === result.executionId &&
      record.type === 'tool.started' &&
      isRecord(record.payload) &&
      record.payload.callId === callId &&
      typeof record.payload.parentCallId === 'string'
  );
  return started && isRecord(started.payload)
    ? {
        ...started,
        payload: {
          role: 'tool_call',
          name: started.payload.toolName,
          callId,
          arguments: started.payload.input
        }
      }
    : undefined;
}

function modelToolResultForCall(
  records: readonly SessionRecord[],
  call: SessionRecord,
  beforeSequence: number
): SessionRecord | undefined {
  if (!isRecord(call.payload) || typeof call.payload.callId !== 'string') return undefined;
  const callId = call.payload.callId;
  return records.find(
    (record) =>
      record.sequence > call.sequence &&
      record.sequence <= beforeSequence &&
      record.executionId === call.executionId &&
      record.type === 'model.context' &&
      isRecord(record.payload) &&
      record.payload.role === 'tool' &&
      record.payload.callId === callId
  );
}

function partialPatchEvidence(
  records: readonly SessionRecord[],
  recordsBySequence: ReadonlyMap<number, SessionRecord>,
  evidenceSequence: number,
  expectedCallId?: string
) {
  const result = recordsBySequence.get(evidenceSequence);
  if (
    result?.type !== 'model.context' ||
    !isRecord(result.payload) ||
    result.payload.role !== 'tool' ||
    typeof result.payload.callId !== 'string'
  )
    return undefined;
  const callId = result.payload.callId;
  const call = modelToolCallForCallId(records, callId, result);
  if (
    !call ||
    !isRecord(call.payload) ||
    call.payload.name !== 'apply_patch' ||
    (expectedCallId && callId !== expectedCallId)
  ) {
    for (const entry of callsFromRecord(result) ?? []) {
      if (expectedCallId && entry.callId !== expectedCallId) continue;
      const evidence = codePartialPatchCallEvidence(records, result, entry);
      if (evidence) return evidence;
    }
    return undefined;
  }
  const failed = records.findLast(
    (record) =>
      record.sequence > call.sequence &&
      record.sequence < result.sequence &&
      record.executionId === call.executionId &&
      record.type === 'tool.failed' &&
      isRecord(record.payload) &&
      record.payload.callId === callId &&
      contextGcPatchResultFromFailedPayload(record.payload) !== undefined
  );
  return failed ? { callId, call, failed, result } : undefined;
}

function appliedPatchEvidenceForPath(
  records: readonly SessionRecord[],
  recordsBySequence: ReadonlyMap<number, SessionRecord>,
  evidenceSequence: number,
  path: string,
  workspace: string,
  platform: ContextGcPlatform,
  readSequence: number,
  expectedCallId?: string
):
  | {
      readonly callId: string;
      readonly file: {
        readonly operation: 'modified' | 'deleted' | 'moved';
      };
    }
  | undefined {
  const evidence = successfulToolEvidence(
    records,
    recordsBySequence,
    evidenceSequence,
    'apply_patch',
    expectedCallId
  );
  const partial = evidence
    ? undefined
    : partialPatchEvidence(records, recordsBySequence, evidenceSequence, expectedCallId);
  const callId = evidence?.callId ?? partial?.callId;
  const terminalSequence = evidence?.completed.sequence ?? partial?.failed.sequence;
  const result = evidence
    ? contextGcPatchResultFromCompletedPayload(evidence.completed.payload)
    : contextGcPatchResultFromFailedPayload(partial?.failed.payload);
  if (!result || !callId || terminalSequence === undefined || readSequence >= terminalSequence)
    return undefined;
  const expected = contextGcLogicalPathKey(path, workspace, platform);
  if (!expected) return undefined;
  const file = result.files.find(
    (file) =>
      file.operation !== 'added' &&
      contextGcLogicalPathKey(file.path, workspace, platform) === expected
  );
  return file && file.operation !== 'added'
    ? { callId, file: { operation: file.operation } }
    : undefined;
}

function execReplacementResult(
  replacement: Extract<ContextGcReplacement, { kind: 'TOOL_CALL_INPUT' | 'EXEC_OUTPUT' }>,
  source: SessionRecord,
  records: readonly SessionRecord[],
  recordsBySequence: ReadonlyMap<number, SessionRecord>
) {
  const evidencePayload = recordsBySequence.get(replacement.evidenceSequence)?.payload;
  // A Direct result identifies its own call; a cell result needs the nested call ID.
  const terminalCallId =
    replacement.terminalCallId ?? (isRecord(evidencePayload) ? evidencePayload.callId : undefined);
  if (typeof terminalCallId !== 'string' || !terminalCallId) return undefined;
  const evidence =
    successfulToolEvidence(
      records,
      recordsBySequence,
      replacement.evidenceSequence,
      'run_command',
      terminalCallId
    ) ??
    successfulToolEvidence(
      records,
      recordsBySequence,
      replacement.evidenceSequence,
      'run_command_wait',
      terminalCallId
    );
  if (!evidence || !isRecord(evidence.call.payload) || !isRecord(evidence.result.payload))
    return undefined;
  const finalResult = normalizeContextGcExecResult(
    evidence.result.payload.content,
    evidence.completed.payload
  );
  if (!finalResult || finalResult.status === 'running') return undefined;
  const targetCall =
    replacement.kind === 'TOOL_CALL_INPUT'
      ? source
      : modelToolCallForCallId(records, replacement.callId, source);
  if (
    !targetCall ||
    targetCall.sequence > evidence.call.sequence ||
    !isRecord(targetCall.payload) ||
    targetCall.payload.role !== 'tool_call' ||
    (targetCall.payload.name !== 'run_command' && targetCall.payload.name !== 'run_command_wait') ||
    targetCall.payload.callId !== replacement.callId
  )
    return undefined;
  const targetResult =
    replacement.kind === 'EXEC_OUTPUT'
      ? source
      : modelToolResultForCall(records, targetCall, evidence.result.sequence);
  if (!targetResult || !isRecord(targetResult.payload)) return undefined;
  const targetEvidence = successfulToolEvidence(
    records,
    recordsBySequence,
    targetResult.sequence,
    targetCall.payload.name,
    replacement.callId
  );
  if (!targetEvidence || targetEvidence.call.sequence !== targetCall.sequence) return undefined;
  const targetOutput = normalizeContextGcExecResult(
    targetResult.payload.content,
    targetEvidence.completed.payload
  );
  if (targetEvidence.call.sequence === evidence.call.sequence) return targetOutput;
  const evidenceInput = evidence.call.payload.arguments;
  const targetInput = targetCall.payload.arguments;
  if (!isRecord(evidenceInput) || !isRecord(targetInput)) return undefined;
  const targetProcessId =
    typeof targetInput.processId === 'string' ? targetInput.processId : targetOutput?.processId;
  return typeof targetProcessId === 'string' &&
    targetProcessId === evidenceInput.processId &&
    targetResult.sequence <= evidence.result.sequence
    ? targetOutput
    : undefined;
}

function triggerMatchesRecords(
  records: readonly SessionRecord[],
  recordsBySequence: ReadonlyMap<number, SessionRecord>,
  payload: ContextGcCheckpointPayload
): boolean {
  if (
    payload.trigger.usageSequence !== null &&
    (payload.trigger.usageSequence < contextGcBaseSequence(payload.base) ||
      payload.trigger.usageSequence > payload.boundarySequence)
  )
    return false;
  const withoutUsage = payload.trigger.usageSequence === null;
  if (
    withoutUsage &&
    (!payload.inlineMedia ||
      payload.inlineMedia.reason === 'TEXT_GC' ||
      payload.metrics.stage !== 'INLINE_MEDIA' ||
      payload.trigger.contextInputTokens !== 0)
  )
    return false;
  const usageRecord = withoutUsage
    ? undefined
    : recordsBySequence.get(payload.trigger.usageSequence!);
  if (
    !withoutUsage &&
    (!usageRecord ||
      !isRecord(usageRecord.payload) ||
      usageRecord.payload.type !== 'usage.updated' ||
      usageRecord.payload.purpose === 'compact' ||
      modelContextUsage(usageRecord.payload) !== payload.trigger.contextInputTokens)
  )
    return false;
  const baseSequence = contextGcBaseSequence(payload.base);
  let modelId: string | undefined;
  let contextWindowTokens: number | undefined;
  let triggerConfigurationMatches = false;
  let latestMatchingUsageSequence: number | undefined;
  let normalRolloutOrdinal = 0;
  for (const record of records) {
    if (record.sequence < baseSequence) continue;
    if (record.sequence > payload.boundarySequence) break;
    // GC invalidates request usage, not model identity or the rollout protection clock.
    if (record.type === 'context.gc.completed') latestMatchingUsageSequence = undefined;
    if (
      (record.type === 'execution.header' || record.type === 'compact.completed') &&
      isRecord(record.payload)
    ) {
      if (typeof record.payload.modelId === 'string') modelId = record.payload.modelId;
      if (isPositiveInteger(record.payload.contextWindowTokens))
        contextWindowTokens = record.payload.contextWindowTokens;
      if (withoutUsage) latestMatchingUsageSequence = undefined;
    }
    const matchingConfiguration =
      modelId === payload.trigger.modelId &&
      contextWindowTokens === payload.trigger.contextWindowTokens;
    if (record.sequence === usageRecord?.sequence || withoutUsage)
      triggerConfigurationMatches = matchingConfiguration;
    if (
      matchingConfiguration &&
      isRecord(record.payload) &&
      record.payload.type === 'usage.updated' &&
      record.payload.purpose !== 'compact' &&
      modelContextUsage(record.payload) !== undefined
    )
      latestMatchingUsageSequence = record.sequence;
    if (
      matchingConfiguration &&
      record.type === 'model.attempt' &&
      isRecord(record.payload) &&
      record.payload.purpose === 'EXECUTION' &&
      record.payload.state === 'SUCCEEDED'
    )
      normalRolloutOrdinal++;
  }
  return (
    triggerConfigurationMatches &&
    (withoutUsage
      ? latestMatchingUsageSequence === undefined
      : latestMatchingUsageSequence === payload.trigger.usageSequence) &&
    normalRolloutOrdinal === payload.trigger.normalRolloutOrdinal
  );
}

function modelContextUsage(value: Record<string, unknown>): number | undefined {
  const context = value.contextInputTokens ?? value.inputTokens;
  return isNonnegativeInteger(context) ? context : undefined;
}

function sessionWorkspace(records: readonly SessionRecord[]): string | undefined {
  const created = records.find(
    (record) => record.type === 'session.created' && isRecord(record.payload)
  );
  return created && isRecord(created.payload) && isNonemptyString(created.payload.workspace)
    ? created.payload.workspace
    : undefined;
}

function modelContextCallId(payload: Record<string, unknown>): string | undefined {
  if (typeof payload.callId === 'string') return payload.callId;
  if (payload.role !== 'provider' || !isRecord(payload.item)) return undefined;
  const value = payload.item.call_id;
  return typeof value === 'string' ? value : undefined;
}

function modelContextToolName(payload: Record<string, unknown>): string | undefined {
  if ((payload.role === 'tool_call' || payload.role === 'tool') && typeof payload.name === 'string')
    return payload.name;
  if (payload.role !== 'provider' || !isRecord(payload.item)) return undefined;
  const value = payload.item.name;
  return typeof value === 'string' ? value : undefined;
}

function isContextGcReplacement(value: unknown): value is ContextGcReplacement {
  if (
    !isRecord(value) ||
    !isContextGcTarget(value.target) ||
    !isNonemptyString(value.callId) ||
    (value.target.callId !== value.callId && value.target.observationId === undefined)
  )
    return false;
  if (value.kind === 'READ_OUTPUT_ITEMS') {
    const items = value.items;
    const evidenceSequences = value.evidenceSequences;
    if (!(
      hasOnlyKeys(value, ['kind', 'callId', 'target', 'items', 'evidenceSequences']) &&
      value.target.role === 'tool' &&
      Array.isArray(items) &&
      items.length > 0 &&
      items.every(
        (item) =>
          isRecord(item) &&
          hasOnlyKeys(item, [
            'index',
            'path',
            'replacement',
            'evidenceSequence',
            'supersededByCallId'
          ]) &&
          (item.supersededByCallId === undefined || isNonemptyString(item.supersededByCallId)) &&
          isNonnegativeInteger(item.index) &&
          isNonemptyString(item.path) &&
          isNonemptyString(item.replacement) &&
          isPositiveInteger(item.evidenceSequence)
      ) &&
      Array.isArray(evidenceSequences) &&
      evidenceSequences.length > 0 &&
      evidenceSequences.every(isPositiveInteger)
    ))
      return false;
    const evidence = new Set(evidenceSequences);
    const usedEvidence = new Set(items.map((item) => item.evidenceSequence));
    return (
      new Set(items.map((item) => item.index)).size === items.length &&
      evidence.size === evidenceSequences.length &&
      usedEvidence.size === evidence.size &&
      evidenceSequences.every((sequence) => usedEvidence.has(sequence))
    );
  }
  if (value.kind === 'TOOL_CALL_INPUT')
    return (
      hasOnlyKeys(value, [
        'kind',
        'toolName',
        'callId',
        'target',
        'codePreview',
        'replacementArguments',
        'providerAliasTargets',
        'evidenceSequence',
        'terminalCallId'
      ]) &&
      (value.codePreview === undefined ||
        (value.toolName === 'run_code' && value.codePreview === 'quickjs-v1')) &&
      value.target.role === 'tool_call' &&
      (value.toolName === 'apply_patch' ||
        value.toolName === 'run_command' ||
        value.toolName === 'run_command_wait' ||
        value.toolName === 'run_code' ||
        value.toolName === 'todo_write' ||
        value.toolName === 'todo') &&
      (value.terminalCallId === undefined ||
        ((value.toolName === 'run_command' || value.toolName === 'run_command_wait') &&
          isNonemptyString(value.terminalCallId))) &&
      value.target.toolName === value.toolName &&
      Array.isArray(value.providerAliasTargets) &&
      value.providerAliasTargets.every(
        (target) =>
          isContextGcTarget(target) &&
          target.role === 'provider' &&
          target.callId === value.callId &&
          target.toolName === value.toolName
      ) &&
      isPositiveInteger(value.evidenceSequence) &&
      value.replacementArguments !== undefined
    );
  if (value.kind === 'SUBAGENT_OUTPUT')
    return (
      hasOnlyKeys(value, [
        'kind',
        'toolName',
        'callId',
        'target',
        'replacementContent',
        'terminalToolName',
        'terminalCallId',
        'evidenceSequence',
        'retainedPriorFinal'
      ]) &&
      value.target.role === 'tool' &&
      (value.toolName === 'agent_wait' ||
        value.toolName === 'agent_message' ||
        value.toolName === 'agent_cancel') &&
      (value.target.toolName === undefined || value.target.toolName === value.toolName) &&
      isNonemptyString(value.replacementContent) &&
      (value.terminalToolName === 'agent_start' ||
        value.terminalToolName === 'agent_wait' ||
        value.terminalToolName === 'agent_message' ||
        value.terminalToolName === 'agent_cancel') &&
      isNonemptyString(value.terminalCallId) &&
      isPositiveInteger(value.evidenceSequence) &&
      (value.retainedPriorFinal === undefined ||
        (isRecord(value.retainedPriorFinal) &&
          Object.keys(value.retainedPriorFinal).every((key) =>
            ['toolName', 'callId', 'evidenceSequence'].includes(key)
          ) &&
          (value.retainedPriorFinal.toolName === 'agent_start' ||
            value.retainedPriorFinal.toolName === 'agent_wait' ||
            value.retainedPriorFinal.toolName === 'agent_message' ||
            value.retainedPriorFinal.toolName === 'agent_cancel') &&
          isNonemptyString(value.retainedPriorFinal.callId) &&
          isPositiveInteger(value.retainedPriorFinal.evidenceSequence)))
    );
  if (value.kind === 'WEB_OUTPUT')
    return (
      hasOnlyKeys(value, [
        'kind',
        'toolName',
        'callId',
        'target',
        'replacementContent',
        'evidenceSequence'
      ]) &&
      value.target.role === 'tool' &&
      (value.toolName === 'web_search' || value.toolName === 'web_fetch') &&
      (value.target.toolName === undefined || value.target.toolName === value.toolName) &&
      isNonemptyString(value.replacementContent) &&
      isPositiveInteger(value.evidenceSequence)
    );
  if (value.kind === 'TOOL_OUTPUT')
    return (
      hasOnlyKeys(value, [
        'kind',
        'toolName',
        'callId',
        'target',
        'replacementContent',
        'retainedToolNames',
        'supersededByCallId',
        'supersededByObservationId',
        'evidenceSequence'
      ]) &&
      value.target.role === 'tool' &&
      isNonemptyString(value.toolName) &&
      (value.toolName === 'skill' ||
        value.toolName === 'todo_read' ||
        value.toolName === 'todo' ||
        value.toolName === 'tool_search' ||
        isGenericContextGcTool(value.toolName)) &&
      (value.target.toolName === undefined || value.target.toolName === value.toolName) &&
      (isNonemptyString(value.replacementContent) ||
        (value.toolName === 'tool_search' && value.replacementContent === '')) &&
      (value.supersededByCallId === undefined ||
        (value.toolName === 'skill' && isNonemptyString(value.supersededByCallId))) &&
      (value.supersededByObservationId === undefined ||
        (isNonemptyString(value.supersededByCallId) &&
          isNonemptyString(value.supersededByObservationId))) &&
      (value.retainedToolNames === undefined ||
        (value.toolName === 'tool_search' &&
          Array.isArray(value.retainedToolNames) &&
          value.retainedToolNames.every(isNonemptyString) &&
          new Set(value.retainedToolNames).size === value.retainedToolNames.length)) &&
      isPositiveInteger(value.evidenceSequence)
    );
  if (value.kind === 'CODE_MODE_OUTPUT')
    return (
      hasOnlyKeys(value, ['kind', 'callId', 'target', 'replacementContent', 'evidenceSequence']) &&
      value.target.role === 'tool' &&
      isNonemptyString(value.replacementContent) &&
      isPositiveInteger(value.evidenceSequence)
    );
  return (
    value.kind === 'EXEC_OUTPUT' &&
    hasOnlyKeys(value, [
      'kind',
      'callId',
      'target',
      'replacementContent',
      'evidenceSequence',
      'terminalCallId'
    ]) &&
    (value.terminalCallId === undefined || isNonemptyString(value.terminalCallId)) &&
    value.target.role === 'tool' &&
    isNonemptyString(value.replacementContent) &&
    isPositiveInteger(value.evidenceSequence)
  );
}

function isContextGcTarget(value: unknown): value is ContextGcTarget {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['sequence', 'recordId', 'role', 'callId', 'toolName', 'observationId']) &&
    (value.observationId === undefined ||
      (value.role === 'tool' && isNonemptyString(value.observationId))) &&
    isPositiveInteger(value.sequence) &&
    isNonemptyString(value.recordId) &&
    (value.role === 'tool_call' || value.role === 'tool' || value.role === 'provider') &&
    (value.callId === undefined || isNonemptyString(value.callId)) &&
    (value.toolName === undefined || isNonemptyString(value.toolName))
  );
}

function isContextGcBase(value: unknown): value is ContextGcBase {
  return (
    isRecord(value) &&
    ((value.type === 'SESSION_START' && isPositiveInteger(value.firstSequence)) ||
      (value.type === 'COMPACT' &&
        isPositiveInteger(value.sequence) &&
        isNonemptyString(value.recordId)))
  );
}

function isContextGcTrigger(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value.usageSequence === null || isPositiveInteger(value.usageSequence)) &&
    isNonnegativeInteger(value.contextInputTokens) &&
    isPositiveInteger(value.contextWindowTokens) &&
    isNonnegativeInteger(value.normalRolloutOrdinal) &&
    isNonemptyString(value.modelId) &&
    (value.platform === 'linux' || value.platform === 'darwin' || value.platform === 'win32')
  );
}

function isContextGcEconomicsPolicy(value: unknown): value is ContextGcEconomicsPolicy {
  return (
    isRecord(value) &&
    value.version === 1 &&
    [
      'maximumPaybackRollouts',
      'contextGrowthSampleWindow',
      'minimumContextGrowthSamples',
      'minimumObservationRollouts',
      'stageAProtectionRollouts',
      'largeExecProtectionRollouts'
    ].every((key) => isNonnegativeInteger(value[key])) &&
    ['minimumPaybackRollouts', 'immediatePaybackRollouts'].every(
      (key) => value[key] === undefined || isNonnegativeInteger(value[key])
    ) &&
    ['normalInputCostRate', 'cacheReadCostRate'].every((key) => isNonnegativeFinite(value[key])) &&
    [
      'cacheWriteCostRate',
      'minimumCacheInvestmentRoi',
      'minimumGrossReductionRate',
      'outputCostRate'
    ].every((key) => value[key] === undefined || isNonnegativeFinite(value[key]))
  );
}

function isContextGcMetrics(value: unknown): boolean {
  if (
    !isRecord(value) ||
    (value.stage !== 'UNIFIED' &&
      value.stage !== 'STAGE_A' &&
      value.stage !== 'STAGE_A_AND_EXEC' &&
      value.stage !== 'INLINE_MEDIA')
  )
    return false;
  const nonnegative = [
    'beforeTokens',
    'afterTokens',
    'reclaimedTokens',
    'minimumObservedRollouts',
    'protectedCandidateTokens',
    'eligibleCandidateCount',
    'eligibleTargetCount'
  ];
  const optionalNonnegative = [
    'grossReductionRate',
    'cacheRebuildPenaltyCostUnits',
    'projectedRolloutsUntilCompactAfterGc',
    'contextGrowthSampleCount',
    'contextGrowthP75Tokens',
    'effectiveMinimumGrossReductionRate',
    'compactDeferralCreditCostUnits',
    'minimumRequiredReclaimedTokens',
    'imminentCompactAvoidanceCreditCostUnits',
    'appliedCompactCreditCostUnits',
    'projectedTokensBeforeGc',
    'projectedTokensAfterGc'
  ];
  return (
    nonnegative.every((key) => isNonnegativeFinite(value[key])) &&
    [
      ...(value.requiredPositiveNetRollouts === undefined ? [] : ['requiredPositiveNetRollouts']),
      ...(value.requiredTargetRoiRollouts === undefined ? [] : ['requiredTargetRoiRollouts'])
    ].every(
      (key) =>
        isNonnegativeFinite(value[key]) || (value.stage === 'INLINE_MEDIA' && value[key] === null)
    ) &&
    optionalNonnegative.every(
      (key) => value[key] === undefined || isNonnegativeFinite(value[key])
    ) &&
    (value.expectedNetSavedCostUnits === undefined ||
      Number.isFinite(value.expectedNetSavedCostUnits)) &&
    (value.cacheInvestmentRoi === undefined || Number.isFinite(value.cacheInvestmentRoi)) &&
    (value.tokenEstimator === undefined || value.tokenEstimator === 'UTF8_BYTES_V1') &&
    (value.cachePenaltyKnown === undefined || typeof value.cachePenaltyKnown === 'boolean')
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isNonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

function isNonnegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isNonnegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

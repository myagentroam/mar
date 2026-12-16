import { compactSummaryFromCheckpoint } from '../record-projection.js';
import { todoItemsFromSnapshot, type TodoItem } from '../todo.js';
import { isDeepStrictEqual } from 'node:util';
import {
  advanceStateLocators,
  emptyStateLocators,
  MAX_CODE_STATE_DELTAS,
  stateBaselineFromCheckpoint,
  type SessionStateLocators
} from './state-baseline.js';
import type { SessionExecutionState, SessionMeta, SessionRecord } from './types.js';

export function deriveExecutionState(records: readonly SessionRecord[]): SessionExecutionState & {
  resume: NonNullable<SessionMeta['resume']>;
} {
  let automaticTitle = false;
  let sawUserTurn = false;
  let compactSequence: number | undefined;
  let todoSequence: number | undefined;
  let todoRevision = 0;
  let todoItems: TodoItem[] = [];
  let executionModel: ReturnType<typeof executionModelFromRecord>;
  let firstUserMessagePreview: string | undefined;
  let userTurns = prunedUserTurns(records[0]);
  const state = emptyStateLocators();
  for (const record of records) {
    const compact = isCompactCheckpoint(record);
    advanceStateLocators(state, record, compact);
    if (isNativeUserTurn(record)) userTurns++;
    firstUserMessagePreview ??= userMessagePreviewFromRecord(record);
    if (record.type === 'session.created')
      automaticTitle =
        (record.payload as { automaticTitle?: unknown } | undefined)?.automaticTitle === true;
    else if (record.type === 'turn.user') sawUserTurn = true;
    else if (record.type === 'session.title.updated') automaticTitle = false;
    else if (compact) {
      compactSequence = record.sequence;
      const baseline = stateBaselineFromCheckpoint(record);
      if (baseline) {
        todoSequence = undefined;
        todoRevision = baseline.todo.revision;
        todoItems = baseline.todo.items;
      }
    } else if (record.type === 'todo.updated') {
      const items = todoItemsFromSnapshot(record.payload);
      if (!items) continue;
      todoSequence = record.sequence;
      todoRevision++;
      todoItems = items;
    }
    const candidate = executionModelFromRecord(record);
    if (candidate !== undefined) executionModel = candidate;
  }
  const boundary = records.findLastIndex(isCompactCheckpoint);
  return {
    automaticTitlePending: automaticTitle && !sawUserTurn,
    todo: { revision: todoRevision, items: todoItems },
    contextRecords: boundary < 0 ? [...records] : records.slice(boundary),
    resume: {
      version: 1,
      userTurns,
      ...(compactSequence === undefined ? {} : { compactSequence }),
      ...(todoSequence === undefined ? {} : { todoSequence }),
      todoRevision,
      state,
      executionModelIndexed: true,
      firstUserMessageIndexed: true,
      ...(firstUserMessagePreview === undefined ? {} : { firstUserMessagePreview }),
      ...(executionModel === undefined ? {} : executionModel)
    }
  };
}

/** Only the journal head carries the count of permanently retired native inputs. */
export function prunedUserTurns(record: SessionRecord | undefined): number {
  if (record?.type !== 'session.created' || !isObject(record.payload)) return 0;
  const count = record.payload.prunedUserTurns;
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

export function isNativeUserTurn(record: SessionRecord): boolean {
  return (
    record.type === 'turn.user' &&
    (record.payload as { inputSource?: unknown }).inputSource === undefined
  );
}

export function userMessagePreviewFromRecord(record: SessionRecord): string | undefined {
  if (
    record.type !== 'turn.user' ||
    !isObject(record.payload) ||
    record.payload.inputSource === 'parent_agent' ||
    typeof record.payload.prompt !== 'string'
  )
    return undefined;
  const preview = record.payload.prompt.trim().replace(/\s+/gu, ' ').slice(0, 160);
  return preview || undefined;
}

export function executionModelFromRecord(
  record: SessionRecord
):
  | { modelId: string; upstreamModelId?: string; modelName?: string; reasoningEffort?: string }
  | undefined {
  if (
    !isObject(record.payload) ||
    (record.type !== 'execution.header' &&
      !(record.type === 'session.created' && record.payload.prunedUserTurns !== undefined))
  )
    return undefined;
  const modelId = record.payload.modelId;
  if (typeof modelId !== 'string' || modelId.trim().length === 0) return undefined;
  const upstreamModelId = record.payload.upstreamModelId;
  const modelName = record.payload.modelName;
  const reasoningEffort = record.payload.reasoningEffort;
  return {
    modelId,
    ...(typeof upstreamModelId === 'string' && upstreamModelId.trim().length > 0
      ? { upstreamModelId }
      : {}),
    ...(typeof modelName === 'string' && modelName.trim().length > 0 ? { modelName } : {}),
    ...(typeof reasoningEffort === 'string' && reasoningEffort.trim().length > 0
      ? { reasoningEffort }
      : {})
  };
}

export function isCompactCheckpoint(record: SessionRecord | undefined): boolean {
  return compactSummaryFromCheckpoint(record) !== undefined;
}

/** A retained prefix may predate the state baseline or periodic Code Mode snapshots. */
export function needsLegacyStateRecovery(
  checkpoint: SessionRecord | undefined,
  state: SessionStateLocators | undefined
): boolean {
  return isCompactCheckpoint(checkpoint)
    ? stateBaselineFromCheckpoint(checkpoint) === undefined
    : (state?.code.length ?? 0) > MAX_CODE_STATE_DELTAS;
}

export function sameResumeIndex(
  left: SessionMeta['resume'],
  right: NonNullable<SessionMeta['resume']>
): boolean {
  return (
    left?.version === right.version &&
    left.userTurns === right.userTurns &&
    left.compactSequence === right.compactSequence &&
    left.todoSequence === right.todoSequence &&
    left.todoRevision === right.todoRevision &&
    isDeepStrictEqual(left.state, right.state) &&
    left.executionModelIndexed === right.executionModelIndexed &&
    left.firstUserMessageIndexed === right.firstUserMessageIndexed &&
    left.firstUserMessagePreview === right.firstUserMessagePreview &&
    left.modelId === right.modelId &&
    left.upstreamModelId === right.upstreamModelId &&
    left.modelName === right.modelName &&
    left.reasoningEffort === right.reasoningEffort
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function indexedExecutionModel(
  resume: SessionMeta['resume']
): ReturnType<typeof executionModelFromRecord> {
  if (resume?.modelId === undefined) return undefined;
  return {
    modelId: resume.modelId,
    ...(resume.upstreamModelId === undefined ? {} : { upstreamModelId: resume.upstreamModelId }),
    ...(resume.modelName === undefined ? {} : { modelName: resume.modelName }),
    ...(resume.reasoningEffort === undefined ? {} : { reasoningEffort: resume.reasoningEffort })
  };
}

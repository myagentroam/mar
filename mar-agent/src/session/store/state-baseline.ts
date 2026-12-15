import { AgentError } from '../../error.js';
import { todoItemsFromSnapshot, type TodoSnapshot } from '../todo.js';
import type { SessionRecord } from './types.js';

/** Durable non-model state at Compact. Older v1 checkpoints omitted code and reset it. */
export interface SessionStateBaseline {
  readonly version: 1;
  readonly todo: TodoSnapshot;
  /** Validated lazily by Code Mode, independently of Todo and Extension reads. */
  readonly code?: unknown;
  readonly codeRecency?: unknown;
  readonly extensions: readonly Record<string, unknown>[];
}

/** Derived locators only. State values remain in the checkpoint and the selected JSONL records. */
export interface SessionStateLocators {
  compactRecordId?: string;
  code: number[];
  extensions: Array<{ extensionId: string; key: string; sequence: number }>;
  positions: Record<number, StateRecordPosition>;
}

export interface StateRecordPosition {
  readonly offset: number;
  readonly length: number;
}

export type RecordPositionObserver = (record: SessionRecord, position: StateRecordPosition) => void;

export function canLocateStateRecord(record: SessionRecord): boolean {
  return (
    record.type === 'compact.completed' ||
    record.type === 'todo.updated' ||
    record.type === 'code.state.updated' ||
    record.type === 'extension.checkpoint.updated'
  );
}

export const MAX_CODE_STATE_DELTAS = 16;

export function emptyStateLocators(): SessionStateLocators {
  return { code: [], extensions: [], positions: {} };
}

export function stateBaselineFromCheckpoint(
  record: SessionRecord | undefined
): SessionStateBaseline | undefined {
  if (record?.type !== 'compact.completed' || !isObject(record.payload)) return undefined;
  const baseline = record.payload.stateBaseline;
  if (baseline === undefined) return undefined;
  if (!isObject(baseline) || baseline.version !== 1 || !isObject(baseline.todo))
    throw invalidStateLocator();
  const { revision } = baseline.todo;
  const items = todoItemsFromSnapshot(baseline.todo);
  if (
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    !items ||
    !Array.isArray(baseline.extensions) ||
    !baseline.extensions.every(extensionStateIdentity)
  )
    throw invalidStateLocator();
  return {
    version: 1,
    todo: { revision, items },
    code: baseline.code,
    codeRecency: baseline.codeRecency,
    extensions: baseline.extensions
  };
}

export function advanceStateLocators(
  state: SessionStateLocators,
  record: SessionRecord,
  compact: boolean,
  previousTodoSequence?: number,
  position?: StateRecordPosition
): void {
  let selected = true;
  if (compact) {
    state.compactRecordId = record.recordId;
    state.code = [];
    state.extensions = [];
    state.positions = {};
  } else if (record.type === 'code.state.updated') {
    if (isObject(record.payload) && Array.isArray(record.payload.snapshot)) {
      for (const sequence of state.code) delete state.positions[sequence];
      state.code = [];
    }
    // A direct malformed append must not make an already durable record fail publication.
    if (state.code.length <= MAX_CODE_STATE_DELTAS) state.code.push(record.sequence);
    else selected = false;
  } else if (
    record.type === 'extension.checkpoint.updated' &&
    extensionStateIdentity(record.payload)
  ) {
    const { extensionId, key } = record.payload;
    const existing = state.extensions.find(
      (item) => item.extensionId === extensionId && item.key === key
    );
    if (existing) {
      delete state.positions[existing.sequence];
      existing.sequence = record.sequence;
    } else state.extensions.push({ extensionId, key, sequence: record.sequence });
  } else if (record.type === 'todo.updated' && todoItemsFromSnapshot(record.payload)) {
    if (previousTodoSequence !== undefined) delete state.positions[previousTodoSequence];
  } else selected = false;
  if (selected && position) state.positions[record.sequence] = position;
}

export function invalidStateLocator(): AgentError {
  return new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Session state recovery data is invalid.');
}

function extensionStateIdentity(value: unknown): value is Record<string, unknown> & {
  extensionId: string;
  key: string;
} {
  return isObject(value) && typeof value.extensionId === 'string' && typeof value.key === 'string';
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

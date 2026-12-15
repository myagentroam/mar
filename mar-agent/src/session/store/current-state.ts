import { AgentError } from '../../error.js';
import { cloneCoreJson, type ExtensionCheckpoint } from '../extension-checkpoint.js';
import {
  restoreCodeModeBaseline,
  restoreCodeModeState,
  type CodeModeStateSnapshot
} from '../code-state.js';
import { isCompactCheckpoint } from './execution-state.js';
import { stateBaselineFromCheckpoint } from './state-baseline.js';
import type { SessionMeta, SessionRecord } from './types.js';

export type ExtensionCheckpointIndex = Map<string, Map<string, Record<string, unknown>>>;

/** The recovery record identifies the order's basis even before state locators exist. */
export interface StoredCodeState extends CodeModeStateSnapshot {
  readonly stateRecordId: string | undefined;
}

/** Derived non-model state owned by one physical Session writer lease. */
export interface SessionCurrentState {
  codeState?: StoredCodeState;
  extensionCheckpoints?: ExtensionCheckpointIndex;
}

/** Read-only cells do not append state records. Keep just a bounded permutation
 * across writer leases, never values or key names. A new history or a state write
 * from another process invalidates it before any positions can be reused. */
export class PendingCodeRecency {
  readonly #pending = new Map<string, { version: string; order: Uint8Array }>();

  #version(meta: SessionMeta, state: StoredCodeState) {
    return JSON.stringify([
      meta.storage?.encoding === 2 ? meta.storage.generation : undefined,
      // Rollback can keep both the storage generation and the last state record.
      meta.storageTransactionId,
      state.stateRecordId
    ]);
  }

  remember(meta: SessionMeta, state: StoredCodeState, order: readonly number[]) {
    this.#pending.delete(meta.id);
    this.#pending.set(meta.id, {
      version: this.#version(meta, state),
      order: Uint8Array.from(order)
    });
    if (this.#pending.size > 256) this.#pending.delete(this.#pending.keys().next().value!);
  }

  apply(meta: SessionMeta, snapshot: StoredCodeState): StoredCodeState {
    const hint = this.#pending.get(meta.id);
    if (!hint) return snapshot;
    if (
      hint.version !== this.#version(meta, snapshot) ||
      hint.order.length !== snapshot.entries.length
    ) {
      this.#pending.delete(meta.id);
      return snapshot;
    }
    return { ...snapshot, recency: Array.from(hint.order, (i) => snapshot.entries[i]!.key) };
  }

  clear(sessionId: string) {
    this.#pending.delete(sessionId);
  }
}

export function restoreLegacyCodeModeState(records: readonly SessionRecord[]): StoredCodeState {
  const boundary = latestStateBaseline(records);
  const compactRecordId = records.findLast(isCompactCheckpoint)?.recordId;
  return {
    stateRecordId: records.findLast(
      (r) => r.type === 'code.state.updated' || isCompactCheckpoint(r)
    )?.recordId,
    ...(compactRecordId === undefined ? {} : { compactRecordId }),
    ...restoreCodeModeState(
      records.slice((boundary?.index ?? -1) + 1),
      restoreCodeModeBaseline(boundary?.baseline.code, boundary?.baseline.codeRecency)
    )
  };
}

export function restoreLegacyExtensionCheckpoints(
  records: readonly SessionRecord[]
): ExtensionCheckpointIndex {
  const boundary = latestStateBaseline(records);
  const index: ExtensionCheckpointIndex = new Map();
  for (const payload of boundary?.baseline.extensions ?? [])
    indexExtensionCheckpoint(index, payload);
  for (let i = (boundary?.index ?? -1) + 1; i < records.length; i++) {
    const record = records[i]!;
    if (record.type === 'extension.checkpoint.updated')
      indexExtensionCheckpoint(index, record.payload);
  }
  return index;
}

function latestStateBaseline(records: readonly SessionRecord[]) {
  // A checkpoint written before state baselines did not reset these state records.
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index];
    if (!isCompactCheckpoint(record)) continue;
    const baseline = stateBaselineFromCheckpoint(record);
    if (baseline) return { index, baseline };
  }
  return undefined;
}

export function updateSessionCurrentState(
  cache: SessionCurrentState | undefined,
  record: SessionRecord,
  serialized: string
): void {
  if (!cache) return;
  if (isCompactCheckpoint(record)) {
    if (!cache.codeState && !cache.extensionCheckpoints) return;
    try {
      const baseline = stateBaselineFromCheckpoint(JSON.parse(serialized));
      if (!baseline) {
        delete cache.codeState;
        delete cache.extensionCheckpoints;
        return;
      }
      if (cache.codeState)
        cache.codeState = {
          stateRecordId: record.recordId,
          compactRecordId: record.recordId,
          ...restoreCodeModeBaseline(baseline.code, baseline.codeRecency)
        };
      if (cache.extensionCheckpoints) {
        const index: ExtensionCheckpointIndex = new Map();
        for (const payload of baseline.extensions) indexExtensionCheckpoint(index, payload);
        cache.extensionCheckpoints = index;
      }
    } catch {
      delete cache.codeState;
      delete cache.extensionCheckpoints;
    }
  } else if (record.type === 'code.state.updated' && cache.codeState !== undefined) {
    try {
      cache.codeState = {
        stateRecordId: record.recordId,
        ...(cache.codeState.compactRecordId === undefined
          ? {}
          : { compactRecordId: cache.codeState.compactRecordId }),
        ...restoreCodeModeState([JSON.parse(serialized)], cache.codeState)
      };
    } catch {
      // Cache maintenance must not fail an already durable append.
      delete cache.codeState;
    }
  } else if (record.type === 'extension.checkpoint.updated' && cache.extensionCheckpoints) {
    indexExtensionCheckpoint(cache.extensionCheckpoints, JSON.parse(serialized).payload);
  }
}

export function indexExtensionCheckpoint(index: ExtensionCheckpointIndex, payload: unknown): void {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return;
  const value = payload as Record<string, unknown>;
  if (typeof value.extensionId !== 'string' || typeof value.key !== 'string') return;
  let namespace = index.get(value.extensionId);
  if (!namespace) index.set(value.extensionId, (namespace = new Map()));
  namespace.set(value.key, value);
}

export function extensionCheckpointFromPayload(
  payload: Record<string, unknown> | undefined
): ExtensionCheckpoint {
  if (!payload) return { revision: 0 };
  if (
    typeof payload.revision !== 'number' ||
    !Number.isSafeInteger(payload.revision) ||
    payload.revision < 1
  )
    throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Extension checkpoint revision is corrupt.');
  return {
    revision: payload.revision,
    ...(payload.deleted === true ? {} : { value: cloneCoreJson(payload.value) })
  };
}

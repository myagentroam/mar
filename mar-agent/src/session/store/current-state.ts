import { AgentError } from '../../error.js';
import { cloneCoreJson, type ExtensionCheckpoint } from '../extension-checkpoint.js';
import {
  restoreCodeModeSnapshot,
  restoreCodeModeState,
  type CodeModeStateSnapshot
} from '../code-state.js';
import { isCompactCheckpoint } from './execution-state.js';
import { stateBaselineFromCheckpoint } from './state-baseline.js';
import type { SessionRecord } from './types.js';

export type ExtensionCheckpointIndex = Map<string, Map<string, Record<string, unknown>>>;

/** Derived non-model state owned by one physical Session writer lease. */
export interface SessionCurrentState {
  codeState?: CodeModeStateSnapshot;
  extensionCheckpoints?: ExtensionCheckpointIndex;
}

export function restoreLegacyCodeModeState(
  records: readonly SessionRecord[]
): CodeModeStateSnapshot {
  const boundary = latestStateBaseline(records);
  const compactRecordId = records.findLast(isCompactCheckpoint)?.recordId;
  return {
    ...(compactRecordId === undefined ? {} : { compactRecordId }),
    entries: restoreCodeModeState(
      records.slice((boundary?.index ?? -1) + 1),
      restoreCodeModeSnapshot(boundary?.baseline.code)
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
          compactRecordId: record.recordId,
          entries: restoreCodeModeSnapshot(baseline.code)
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
        ...cache.codeState,
        entries: restoreCodeModeState([JSON.parse(serialized)], cache.codeState.entries)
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

import type { SessionStore } from './session/store/contracts.js';
import {
  JsonlSessionStore,
  type JsonlSessionStoreOptions
} from './session/store/jsonl/jsonl-store.js';

export type { JsonlSessionStoreOptions };

/** Open a shared JSONL store. An explicit rg executable enables optional keyword search. */
export function openJsonlSessionStore(
  homeDirectory: string,
  options?: JsonlSessionStoreOptions
): Promise<SessionStore> {
  return JsonlSessionStore.open(homeDirectory, options);
}

export type { ExtensionCheckpoint, ExtensionJsonValue } from './session/extension-checkpoint.js';
export type {
  AvailableToolResultResource,
  CodeModeStateEntry,
  CodeModeStateSnapshot,
  CodeObservation,
  CodeToolCallRecord,
  CompactHistoryMessage,
  CompactUserInput,
  ContextGcBase,
  ContextGcCheckpointDraft,
  ContextGcEconomicsPolicy,
  ContextGcMetrics,
  ContextGcPlatform,
  ContextGcReadItemReplacement,
  ContextGcReplacement,
  ContextGcSubagentToolName,
  ContextGcTarget,
  ContextGcWebToolName,
  EnvironmentContextState,
  ModelContextualBlock,
  ModelInputMetadata,
  ModelMessage,
  ModelTextBlock,
  ModelUsage,
  RestoredSessionInputImage,
  SessionExecutionState,
  SessionHistoryScanInput,
  SessionHistoryScanResult,
  SessionInputImage,
  SessionInputImageData,
  SessionInputImageMetadata,
  SessionRecord,
  SessionRecordInput,
  SessionResource,
  SessionStore,
  SessionStoreCompactInput,
  SessionHistoryPruneOptions,
  SessionHistoryPruneResult,
  SessionStoreMaintenance,
  SessionStoreSession,
  TodoItem,
  TodoSnapshot
} from './session/store/contracts.js';

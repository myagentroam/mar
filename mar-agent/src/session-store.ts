import type { SessionStore } from './session/store/contracts.js';
import { JsonlSessionStore } from './session/store/jsonl/jsonl-store.js';

/** Open an SDK JSONL store for the caller to share and close. */
export function openJsonlSessionStore(homeDirectory: string): Promise<SessionStore> {
  return JsonlSessionStore.open(homeDirectory);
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
  SessionInputImage,
  SessionInputImageData,
  SessionInputImageMetadata,
  SessionRecord,
  SessionRecordInput,
  SessionResource,
  SessionStore,
  SessionStoreCompactInput,
  SessionStoreMaintenance,
  SessionStoreSession,
  TodoItem,
  TodoSnapshot
} from './session/store/contracts.js';

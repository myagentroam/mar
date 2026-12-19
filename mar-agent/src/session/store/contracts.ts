import type { SessionModelMessage as ModelMessage } from '../model-request.js';
import type { ExtensionCheckpoint, ExtensionJsonValue } from '../extension-checkpoint.js';
import type { ModelUsage } from '../../model/contracts.js';
import type { EnvironmentContextState } from '../../runtime/context/contracts.js';
import type { CodeModeStateEntry, CodeModeStateSnapshot } from '../code-state.js';
import type { AvailableToolResultResource } from '../../tools/result-extension-contract.js';
import type { AgentSessionPage, AgentSessionSummary } from '../summary.js';
import type { ContextGcCheckpointDraft } from '../context-gc-contract.js';
import type { SessionResource } from '../resource-contract.js';
import type { ToolResultResourceInput, ToolResultResourcePage } from '../tool-result-resources.js';
import type { SessionListInput, SessionSource, SessionTitleUpdateInput } from '../types.js';
import type { AgentSessionRollbackInput } from '../rollback.js';
import type { SessionHistoryScanInput, SessionHistoryScanResult } from '../history-search.js';
export type { SessionHistoryScanInput, SessionHistoryScanResult } from '../history-search.js';
import type {
  CompactHistoryMessage,
  RestoredSessionInputImage,
  SessionExecutionState,
  SessionInputImage,
  SessionInputImageData,
  SessionInputImageMetadata,
  SessionRecord
} from './types.js';

export type {
  CompactHistoryMessage,
  CompactUserInput,
  RestoredSessionInputImage,
  SessionExecutionState,
  SessionInputImage,
  SessionInputImageData,
  SessionInputImageMetadata,
  SessionRecord
} from './types.js';
export type { CodeModeStateEntry, CodeModeStateSnapshot } from '../code-state.js';
export type { SessionResource } from '../resource-contract.js';
export type { TodoSnapshot, TodoItem } from '../todo.js';
export type { CodeToolCallRecord, CodeObservation } from '../code-observation-contract.js';
export type { SessionModelMessage as ModelMessage } from '../model-request.js';
export type {
  ModelUsage,
  ModelInputMetadata,
  ModelTextBlock,
  ModelContextualBlock
} from '../../model/contracts.js';
export type { EnvironmentContextState } from '../../runtime/context/contracts.js';
export type {
  ContextGcCheckpointDraft,
  ContextGcBase,
  ContextGcPlatform,
  ContextGcEconomicsPolicy,
  ContextGcMetrics,
  ContextGcReplacement,
  ContextGcTarget,
  ContextGcReadItemReplacement
} from '../context-gc-contract.js';
export type { ContextGcWebToolName, ContextGcSubagentToolName } from '../context-gc-contract.js';
export type { AvailableToolResultResource } from '../../tools/result-extension-contract.js';

/** Logical Session identity, without a physical index or recovery layout. */
export interface SessionStoreSession {
  id: string;
  title: string;
  workspace: string;
  createdAt: string;
  lastActivityAt: string;
  source?: SessionSource | undefined;
}

export interface SessionRecordInput {
  type: string;
  payload: unknown;
  executionId?: string;
  turnId?: string;
  timestamp?: string;
}

export interface SessionStoreCompactInput {
  summary: string;
  excludedDialogueExecutionId?: string;
  recentDialogue?: readonly import('../record-contract.js').CompactDialogueRow[];
  compactionId?: string;
  preparedCompactId?: string;
  replacementHistory?: readonly CompactHistoryMessage[];
  retainedModelContext?: readonly ModelMessage[];
  /** Write-only source locators for retained tools, indexed like retainedModelContext. */
  retainedGcSources?: readonly (number | null)[];
  retainedRolloutBoundaries?: readonly number[];
  worldTail?: import('../../runtime/compaction/world-tail.js').CompactWorldTail;
  inlineMediaState?: import('../inline-media.js').InlineMediaState;
  pendingInputs?: readonly SessionRecord[];
  snapshotRecordId?: string;
  snapshotMessageCount?: number;
  environment?: EnvironmentContextState;
  automatic?: boolean;
  modelId?: string;
  contextWindowTokens?: number;
  usage?: ModelUsage;
  executionId?: string;
  turnId?: string;
}

/** Store-issued ownership spanning SDK cleanup and the final durable mutation. */
export interface SessionStoreMaintenance {
  readonly sessionIds: readonly string[];
  /** Idempotent; releases maintenance only, never another owner's Execution/retained references. */
  release(): Promise<void>;
}

export interface SessionAppendOptions {
  readonly signal?: AbortSignal;
  /** Optional SDK receipt hook, called synchronously after the complete write, before sync and
   * publication. A synchronous exception must not affect the append. Stores without this hook
   * acknowledge on append return.
   */
  readonly onWritten?: (timestamp?: string) => void;
}

/**
 * Session persistence port. Implementations preserve record order, committed-resource
 * visibility and the existing per-Session writer/checkpoint atomic boundaries.
 * Owned handles are closed by their creator; injected instances are borrowed.
 */
export interface SessionStore {
  createSession(input: {
    title?: string;
    workspace: string;
    source?: SessionSource;
  }): Promise<SessionStoreSession>;
  getSession(sessionId: string): Promise<AgentSessionSummary & { automaticTitlePending: boolean }>;
  list(input?: SessionListInput): Promise<AgentSessionPage>;
  /** Complete, detached metadata from one directory read; unordered and without history reads. */
  listSnapshot(): Promise<AgentSessionSummary[]>;
  listSubagentChildren(parentSessionId: string): Promise<
    Array<
      AgentSessionSummary & {
        source: Extract<SessionSource, { type: 'subagent' }>;
      }
    >
  >;
  executionConfiguration(sessionId: string): Promise<
    | {
        readonly modelId: string;
        readonly upstreamModelId?: string;
        readonly modelName?: string;
        readonly reasoningEffort?: string;
      }
    | undefined
  >;
  firstUserMessagePreview(sessionId: string): Promise<string | undefined>;
  sessionTree(sessionId: string): Promise<readonly string[]>;
  updateTitle(
    sessionId: string,
    title: string,
    input?: SessionTitleUpdateInput,
    owner?: object
  ): Promise<boolean>;
  /** Reject with signal.reason only when cancellation prevents entering the write. */
  append(
    sessionId: string,
    input: SessionRecordInput,
    options?: SessionAppendOptions
  ): Promise<SessionRecord>;
  read(sessionId: string): Promise<SessionRecord[]>;
  readPage(
    sessionId: string,
    input?: { limit?: number; beforeSequence?: number }
  ): Promise<{
    records: SessionRecord[];
    previousBeforeSequence?: number;
  }>;
  historyBoundaryAfter?(
    sessionId: string,
    input: { readonly sequence: number; readonly newerTurns: number; readonly signal?: AbortSignal }
  ): Promise<number | undefined>;
  /** Scan current readable segments. The consumer must not wait for maintenance that drains
   * the current Session's read pin while the Store is still delivering its candidates.
   */
  scanHistoryRecords?(
    sessionIds: readonly string[],
    input: SessionHistoryScanInput,
    accept: (record: SessionRecord) => Promise<void>
  ): Promise<SessionHistoryScanResult | void>;
  readExecutionState(sessionId: string): Promise<SessionExecutionState>;
  userTurnCount(sessionId: string): Promise<number>;
  readContextualWorldState(sessionId: string): Promise<unknown | undefined>;
  writeContextualWorldState(sessionId: string, state: unknown): Promise<void>;
  readCodeModeState(sessionId: string): Promise<CodeModeStateEntry[]>;
  /** Capture the committed entries used for optimistic concurrency checks. */
  readCodeModeStateSnapshot(sessionId: string): Promise<CodeModeStateSnapshot>;
  commitCodeModeState(
    sessionId: string,
    mutations: unknown,
    input: {
      readonly executionId: string;
      readonly turnId: string;
      readonly expectedState?: readonly CodeModeStateEntry[];
      readonly expectedSnapshot?: CodeModeStateSnapshot;
      readonly touches?: readonly string[];
    }
  ): Promise<CodeModeStateEntry[]>;
  readExtensionCheckpoint(
    sessionId: string,
    extensionId: string,
    key: string
  ): Promise<ExtensionCheckpoint>;
  writeExtensionCheckpoint(
    sessionId: string,
    extensionId: string,
    key: string,
    value: ExtensionJsonValue | undefined,
    expectedRevision: number | undefined,
    input: {
      owner: object;
      signal: AbortSignal;
      executionId?: string;
      turnId?: string;
    }
  ): Promise<ExtensionCheckpoint>;
  compact(
    sessionId: string,
    input: SessionStoreCompactInput,
    options?: {
      readonly signal?: AbortSignal;
    }
  ): Promise<SessionRecord>;
  commitContextGc(
    sessionId: string,
    draft: ContextGcCheckpointDraft,
    planningRecords?: readonly SessionRecord[]
  ): Promise<SessionRecord>;
  persistInputImages(
    sessionId: string,
    images: readonly SessionInputImage[]
  ): Promise<SessionInputImageMetadata[]>;
  persistMedia?(
    sessionId: string,
    item: import('../../model/media.js').ModelMedia
  ): Promise<import('../../model/media.js').ModelMedia>;
  readMedia?(
    sessionId: string,
    resourceId: string,
    kind: 'segment' | 'audio'
  ): Promise<import('../../model/media.js').MediaAudio | undefined>;
  persistResource(
    sessionId: string,
    image: import('../../model/image.js').ModelImage
  ): Promise<SessionResource>;
  setResourceUrl(
    sessionId: string,
    resourceId: string,
    published: { url: string; urlExpiresAt: number }
  ): Promise<SessionResource>;
  readResource(
    sessionId: string,
    resourceId: string
  ): Promise<{ mimeType: string; dataBase64: string } | undefined>;
  readInputImages(sessionId: string, value: unknown): Promise<RestoredSessionInputImage[]>;
  readInputImage(
    sessionId: string,
    input: {
      readonly sequence: number;
      readonly imageIndex: number;
    }
  ): Promise<SessionInputImageData | undefined>;
  writeToolResultResource(sessionId: string, text: string): Promise<AvailableToolResultResource>;
  readToolResultResource(
    sessionId: string,
    input: ToolResultResourceInput
  ): Promise<ToolResultResourcePage>;
  /** One main Execution per Session; an owner may reuse its healthy retained writer. */
  acquireSessionLease(sessionId: string, owner?: object): Promise<() => Promise<void>>;
  /** Native writes join the same owner's writer, without admitting another Execution. */
  acquireSessionWriteLease(sessionId: string, owner: object): Promise<() => Promise<void>>;
  /** Retention requires the originating owner to hold an active Execution lease. */
  retainSessionLease(sessionId: string, owner: object): Promise<() => Promise<void>>;
  hasRetainedSessionLease(sessionId: string, owner: object): boolean;
  /** Conflicts fail before cleanup; delete admits only the explicit members, or the given Session. */
  acquireSessionMaintenance(
    sessionId: string,
    kind: 'clear' | 'delete',
    owner?: object,
    members?: readonly string[]
  ): Promise<SessionStoreMaintenance>;
  forkSession(
    sessionId: string,
    input: {
      readonly boundaryTurnId: string | null;
      /** Publish into a separate JSONL home without exporting generated files. */
      readonly isolatedTarget?: { readonly homeDirectory: string; readonly notice: string };
      /** Opt in to model-visible history boundaries for shared workspaces. */
      readonly forkNotice?: string;
      /** Exclude the named Turn, including any work still in progress. */
      readonly beforeTurn?: boolean;
      /** Cut within the named Turn at a durable reply or inserted input. */
      readonly messageBoundary?: {
        readonly kind: 'afterMessage' | 'beforeInput';
        readonly id: string;
      };
      readonly title: string;
    }
  ): Promise<SessionStoreSession>;
  /** Optional for stores without byte-addressable history. Never falls back to clear. */
  pruneSessionHistory?(
    sessionId: string,
    options: SessionHistoryPruneOptions
  ): Promise<SessionHistoryPruneResult>;
  rollbackSession(
    sessionId: string,
    input: AgentSessionRollbackInput
  ): Promise<AgentSessionSummary>;
  clearSession(
    sessionId: string,
    maintenance?: SessionStoreMaintenance
  ): Promise<AgentSessionSummary>;
  delete(
    sessionId: string,
    maintenance?: SessionStoreMaintenance
  ): Promise<{ readonly deleted: boolean }>;
  /** Stop using the handle and release its leases before closing it. Never preempts other owners. */
  close(): Promise<void>;
}

/** Journal bytes only; independently stored resources follow their surviving references. */
export interface SessionHistoryPruneOptions {
  readonly maxBytes: number;
  readonly retainBytes: number;
  /** Host-owned consumer still requires this input and every later record. */
  readonly requiredClientMessageId?: string;
}
export interface SessionHistoryPruneResult {
  readonly pruned: boolean;
  readonly previousBytes: number;
  readonly retainedBytes: number;
  readonly removedResourceCount: number;
  readonly reason?: 'below_threshold' | 'no_eligible_boundary';
}

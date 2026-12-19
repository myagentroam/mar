import type { ModelUsage } from './usage.js';
export type { ModelUsage } from './usage.js';
import type { ModelImage } from './image.js';
import type {
  AgentModelConfiguration,
  AgentReasoningEffort,
  ModelCredentialAcquireReason
} from './configuration.js';

export interface ModelToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  nativeType?: 'tool_search' | 'video_read';
  inputMode?: 'json' | 'freeform';
}

export type ModelContentPart =
  | (ModelTextBlock & { type: 'text'; observationId?: string })
  | { type: 'image'; image: ModelImage };

export interface ModelTextBlock {
  readonly text: string;
  readonly cache?: true;
}

export interface ModelInputMetadata {
  source: 'user' | 'parent_agent' | 'extension';
  receivedAt?: string;
  recordId?: string;
  clientMessageId?: string;
  extensionId?: string;
  truncated?: true;
}

/** SDK-owned provenance. Text labels never grant instruction authority. */
export interface ModelContextualBlock {
  id: string;
  kind: string;
  source: 'sdk' | 'host' | 'extension' | 'runtime';
  authority: 'instruction' | 'context';
  revision: string;
  operation: 'replace' | 'remove';
}

export interface ModelMessage {
  media?: readonly import('./media.js').ModelMedia[];
  /** Model-facing tool-result status; independent of the actual execution outcome. */
  isError?: boolean;
  role: 'user' | 'assistant' | 'tool' | 'tool_call' | 'provider';
  content: string;
  textBlocks?: readonly ModelTextBlock[];
  contentParts?: readonly ModelContentPart[];
  contextKind?:
    'environment' | 'private' | 'contextual' | 'summary' | 'historical_summary' | 'compact_control';
  contextualBlock?: ModelContextualBlock;
  /** Local provenance and truncation state. Only receipt time is rendered, never the metadata object. */
  metadata?: ModelInputMetadata;
  callId?: string;
  name?: string;
  arguments?: unknown;
  /** Definitions returned by a successful Tool Search output. */
  toolSearchTools?: readonly ModelToolDefinition[];
  inputMode?: 'json' | 'freeform';
  provider?: 'OPENAI_RESPONSES' | 'ANTHROPIC_MESSAGES';
  providerModelId?: string;
  item?: Record<string, unknown>;
  images?: readonly ModelImage[];
}
export interface ModelAttemptDiagnostic {
  protocol: AgentModelConfiguration['protocol'];
  transport: 'HTTP' | 'WEBSOCKET';
  state: 'STARTED' | 'SUCCEEDED' | 'FAILED';
  attempt: number;
  maxAttempts: number;
  continuation: boolean;
  credentialReason: ModelCredentialAcquireReason;
  semanticEventObserved?: boolean;
  firstSemanticEventType?: ModelEvent['type'];
  connectionId?: string;
  connectionReused?: boolean;
  proxyType?: 'DIRECT' | 'SOCKS5';
  /** Item count of the lowered full logical request, not just a continuation suffix. */
  requestInputItems?: number;
  /** Actual serialized WebSocket request size, including inline image Base64. */
  requestBytes?: number;
  imageCount?: number;
  /** Decoded byte count of inline input images; external URLs do not add bytes. */
  imageBytes?: number;
  requestFrameCount?: number;
  sentFrameCount?: number;
  webSocketPhase?: 'CONNECT' | 'SEND' | 'RECEIVE';
  webSocketCloseCode?: number;
  durationMs?: number;
  errorCode?: string;
  errorMessage?: string;
  causeCode?: string;
  reason?: string;
  retryable?: boolean;
  willRetry?: boolean;
  retryDelayMs?: number;
  retryReason?: 'INVALID_CONTINUATION' | 'UNAUTHORIZED' | 'STREAM';
}
export interface ModelRetryState {
  attempts: number;
  readonly maxAttempts?: number;
  retryDelayMs?: number;
}

/** Content-free adapter observations, before retry prelude buffering. */
export type ModelStreamActivity =
  | 'parsedEvents'
  | 'reasoningDeltas'
  | 'summaryDeltas'
  | { kind: 'toolInput'; call: ModelToolInputCall | undefined; blank: boolean };

/** A fresh identity per call, never the provider item, its ID or its input. */
export interface ModelToolInputCall {
  readonly toolName: string | undefined;
}

export interface ModelRequest {
  /** Local watchdog counters only; never serialized upstream. */
  onStreamActivity?: (activity: ModelStreamActivity) => void;
  /** Metering identity and sink are local only, never serialized upstream. */
  usageRequestId?: string;
  onModelUsage?: (usage: import('./usage.js').ModelRequestUsage) => Promise<void> | void;
  onModelUsageFailure?: () => void;
  /** Shared local attempt accounting across Adapter retries and Runtime continuation. Never sent upstream. */
  retryState?: ModelRetryState;
  /** The preceding tool batch forbids full replay even if the continuation cache is lost. */
  outputsOnly?: boolean;
  system: string;
  systemBlocks?: readonly ModelTextBlock[];
  /** Retain the automatic cache boundary of an actual captured prefix, excluding a fork tail. */
  cachePrefixMessages?: number;
  messages: readonly ModelMessage[];
  tools: readonly ModelToolDefinition[];
  /** Optional per-request cap; adapters never exceed their configured output ceiling. */
  outputLimit?: number;
  allowTools?: boolean;
  /** Neutral capability intersection; excludes provider-executed tools when false. */
  allowHostedTools?: boolean;
  /** Preserve the visible tool catalog while controlling whether the model may call it. */
  toolChoice?: 'auto' | 'none';
  /** Native Compact only: an adapter may preserve wire cache settings if it rejects tool use locally. */
  preserveToolChoiceForCache?: boolean;
  reasoningEffort?: AgentReasoningEffort;
  /** Stable request-level effort while native configuration updates select the current effort. */
  requestReasoningEffort?: AgentReasoningEffort;
  promptCacheKey?: string;
  images?: readonly ModelImage[];
  /** Awaited by the request; cancel via its signal rather than awaiting a close that joins it. */
  onAttemptDiagnostic?: (diagnostic: ModelAttemptDiagnostic) => Promise<void> | void;
}
export type ModelStopReason = 'completed' | 'tool_use' | 'pause' | 'max_output' | 'cancelled';
export type ModelEvent =
  | { type: 'response.started'; responseId: string; modelId?: string }
  | { type: 'output.started' }
  | { type: 'output.delta' }
  | { type: 'output.paused' }
  | { type: 'output.completed' }
  | { type: 'output.reset' }
  | {
      type: 'response.item';
      provider: 'OPENAI_RESPONSES' | 'ANTHROPIC_MESSAGES';
      contextKind?: ModelMessage['contextKind'];
      item: Record<string, unknown>;
    }
  | { type: 'text.delta'; itemId: string; phase: 'commentary' | 'final_answer'; delta: string }
  | {
      type: 'text.completed';
      itemId: string;
      phase?: 'commentary' | 'final_answer';
      text: string;
    }
  | {
      type: 'reasoning.completed';
      itemId: string;
      representation: 'summary' | 'visible_thinking' | 'unspecified';
      text: string;
    }
  | {
      type: 'client_tool.call';
      callId: string;
      name: string;
      arguments: unknown;
      argumentError?: string;
      outputsOnly?: true;
      inputMode?: 'json' | 'freeform';
    }
  | {
      type: 'hosted_tool';
      itemId: string;
      kind: 'WEB_SEARCH' | 'WEB_FETCH';
      status: 'RUNNING' | 'COMPLETED' | 'FAILED';
      toolName?: string;
      input?: Record<string, unknown>;
      output?: unknown;
      truncated?: boolean;
      summary: {
        query?: string | undefined;
        url?: string | undefined;
        title?: string | undefined;
        sources?:
          | readonly { url: string; title?: string | undefined; snippet?: string | undefined }[]
          | undefined;
        sourcesTruncated?: boolean | undefined;
      };
    }
  | {
      type: 'citation';
      citation: {
        id: string;
        url: string;
        title?: string | undefined;
        start?: number | undefined;
        end?: number | undefined;
      };
    }
  | { type: 'usage'; usage: ModelUsage; final?: boolean }
  | { type: 'unknown'; nativeType: string }
  | { type: 'completed'; reason: ModelStopReason };

export interface ModelTurnSessionOptions {
  /** Permits transport reuse beyond this Turn; not a request cancellation signal. */
  readonly runLifetime?: AbortSignal | undefined;
  /** Generation of the restored model history, including replacements and replay differences. */
  readonly contextGeneration?: string | undefined;
}

export interface ModelAdapter {
  readonly configuration: AgentModelConfiguration;
  start(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent>;
  createTurnSession?(options?: ModelTurnSessionOptions): ModelTurnSession;
  /**
   * Prepares an equivalent model rebind without mutating live state.
   * The returned commit callback must be synchronous and non-throwing.
   */
  prepareReconfigure?(configuration: AgentModelConfiguration): (() => void) | undefined;
  close?(): Promise<void>;
}

export interface ModelTurnSession {
  start(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent>;
  /** Drops incremental response state after a local context replacement. */
  resetContinuation?(): void;
  continuationInputCount?(): number;
  commitContinuationInput?(messageCount: number): void;
  /** Cancels and joins active requests. An awaited request callback must not await this barrier. */
  close(): Promise<void>;
}

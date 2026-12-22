import type { ExecutionMode } from '../runtime/contracts.js';
import type { ModelToolDefinition } from '../model/contracts.js';
import type { CodeModeStateEntry, CodeModeStateMutation } from '../session/code-state.js';
export type { CodeModeStateEntry, CodeModeStateMutation } from '../session/code-state.js';
export type { TodoItem, TodoSnapshot } from '../session/todo.js';

export type ToolCaller = 'direct' | 'programmatic';

export interface ClientToolDefinition extends ModelToolDefinition {
  /** Runtime-only result contract; never forwarded as an upstream tool field. */
  outputSchema?: Record<string, unknown>;
  /** Directory placement only. MCP defaults to both listings, other tools to direct. */
  allowedCallers?: readonly ToolCaller[];
  /** Runtime-only allowlist of scalars and bounded string arrays in public tool.started input. */
  eventInputFields?: readonly string[];
  /** Opt in only to the fixed success receipt, never arbitrary observation text. */
  eventObservation?: 'success';
  /** Runtime-only exposure override; retains both listings with Code Mode enabled. */
  codeModeExposure?: 'both';
  /** Runtime-only scheduling policy; defaults to safe. Serial calls are exclusive barriers. */
  parallelSafety?: 'safe' | 'serial';
  /** Preserved business-schema eligibility after framework metadata projection. */
  parameterless?: boolean;
  /** SDK built-ins only: omit the Auto permission field from a flat JSON model schema. */
  autoPermission?: 'omit';
  /** Runtime-only Agent catalog scope; never forwarded as an upstream tool field. */
  agentScope?: 'ROOT_AND_SUBAGENTS' | 'ROOT_ONLY';
}
export interface ToolCall {
  name: string;
  arguments: unknown;
  callId?: string;
  /** Framework metadata for native invocations, never a business argument. */
  permission?: import('./permission-contract.js').ToolPermission | null;
}
export interface ToolExecutionContext {
  /** Present only for a Host tool with its own captured, named file guidance. */
  loadSkill?(name: string): Promise<ToolExecutionResult>;
  mode: ExecutionMode;
  signal: AbortSignal;
  waitInterrupt?: import('./wait.js').ToolWaitInterrupt | undefined;
  /** Emit a guest-visible JSON value for this invocation only, never a UI preview. */
  onStreamData?: (data: unknown) => void;
  /** Live-only process output; does not consume the eventual tool result. */
  onOutput?: (output: ExecOutputSnapshot) => Promise<void>;
  /** Publish owner-confirmed source metadata before waiting, without consuming output. */
  onExecutionSource?: (source: ExecutionSource) => Promise<void> | void;
  sessionId: string;
  executionId: string;
  /** Current model identity for neutral Host-owned tool policies. */
  modelId?: string;
  recentImages?: readonly { readonly mimeType: string; readonly data: Buffer }[];
  codeMode?: {
    readonly activity?: string | undefined;
    subscribeToolOutput?(listener: (output: ExecOutputSnapshot) => void): () => void;
    retainSession?(): Promise<() => Promise<void>>;
    onSettled?(result: CodeCellEventData): Promise<void>;
    supportsImages?: boolean;
    permissionStop?(): import('./permission-contract.js').PermissionStop | undefined;
    tools: readonly ClientToolDefinition[];
    /** Names to list in the guest; the callable set can also contain deferred tools. */
    listedTools?: readonly string[];
    state?: readonly CodeModeStateEntry[];
    stateRecency?: readonly string[];
    commitState?(
      mutations: readonly CodeModeStateMutation[],
      touches?: readonly string[],
      expected?: readonly CodeModeStateEntry[]
    ): Promise<readonly CodeModeStateEntry[]>;
    invoke(
      call: ToolCall,
      signal: AbortSignal,
      onData?: ToolExecutionContext['onStreamData']
    ): Promise<ToolExecutionResult>;
  };
}
export interface McpToolCatalogContext extends Pick<
  ToolExecutionContext,
  'sessionId' | 'executionId' | 'modelId'
> {
  executionScopeId?: string;
  claimExecutionScope?: boolean;
}
export interface McpToolCatalog {
  readonly revision: string;
  readonly servers: readonly {
    readonly id: string;
    readonly name: string;
    readonly description?: string;
    readonly instructions?: string;
  }[];
  readonly tools: readonly McpCatalogTool[];
}
export interface McpCatalogTool {
  readonly definition: ClientToolDefinition;
  readonly serverId: string;
  readonly rawName: string;
  readonly sourceIdentity: string;
  readonly definitionRevision: string;
  readonly lifetime: 'session' | 'execution';
  readonly exposure: 'direct' | 'deferred';
  /** Untrusted MCP hints; never an authorization or parallel-safety decision. */
  readonly annotations?: Readonly<Record<string, unknown>>;
}
export interface McpToolCallContext extends Pick<
  ToolExecutionContext,
  'sessionId' | 'executionId'
> {
  readonly mode?: ExecutionMode;
  readonly caller?: ToolCaller;
  readonly expectedTool?: {
    readonly sourceIdentity: string;
    readonly definitionRevision: string;
  };
}
export interface AgentToolImageArtifact {
  kind: 'image';
  name: string;
  mimeType: 'image/png' | 'image/gif';
  byteSize: number;
  sha256: string;
  fileName: string;
}
export type AgentToolArtifact = AgentToolImageArtifact;
export interface ExecOutputSnapshot {
  processId: string;
  /** Omitted for legacy snapshot sources; delta is a real decoded process chunk. */
  mode?: 'delta' | 'snapshot';
  stdout: string;
  stderr: string;
  truncated: boolean;
  displayOutput?: ExecDisplayOutput;
}

/** Bounded, non-consuming tail for public presentation, not model output. */
export interface ExecDisplayOutput {
  stdout: string;
  stderr: string;
  stdoutDroppedBytes: number;
  stderrDroppedBytes: number;
}

/** Bounded original input for public presentation, never added to model results. */
export interface ExecutionSource {
  /** Display-only label of the originating cell, including on subsequent waits. */
  activity?: string;
  kind: 'SHELL' | 'CODE';
  text: string;
  /** Owner-provided public JSON hints, independent of the model and execution. */
  inputPresentation?: Readonly<Record<string, unknown>>;
  cwd?: string;
  truncated: boolean;
}

export interface ToolExecutionResult {
  media?: readonly import('../model/media.js').ModelMedia[];
  calls?: readonly import('../session/code-observation-contract.js').CodeToolCallRecord[];
  content: string;
  observations?: readonly import('../session/code-observation-contract.js').CodeObservation[];
  /** Explicit, bounded public structured projection; never inferred from data. */
  eventData?: Readonly<Record<string, unknown>>;
  data?: unknown;
  /** Explicit public event summary, separate from model-visible content. */
  eventSummary?: string;
  /** Runtime-only definitions used to encode a Tool Search output. */
  toolSearchTools?: readonly ClientToolDefinition[];
  truncated?: boolean;
  images?: readonly import('../model/image-contract.js').ModelImage[];
  artifacts?: readonly AgentToolArtifact[];
  /** Host-facing evidence, excluded from model and programmatic guest results. */
  resultExtensions?: readonly import('./result-extension-contract.js').ToolResultExtension[];
}
export interface CodeCellEventData {
  executionSource?: ExecutionSource;
  permissionStop?: import('./permission-contract.js').PermissionStop;
  calls?: readonly import('../session/code-observation-contract.js').CodeToolCallRecord[];
  cellId: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  waitOutcome?: import('./wait.js').ToolWaitOutcome;
  reason?: 'steer';
  cached?: boolean;
  truncated?: boolean;
  /** Public output projection discarded older text; not inferred from source truncation. */
  outputHeadTruncated?: boolean;
  /** Internal public-observation source fact, separate from local head clipping. */
  outputSourceKnown?: boolean;
  outputSourceTruncated?: boolean;
  observations?: readonly import('../session/code-observation-contract.js').CodeObservation[];
  error?: { code: string; message: string };
}
export interface ExecResult {
  executionSource?: ExecutionSource;
  status: 'running' | 'completed' | 'cancelled';
  waitOutcome?: import('./wait.js').ToolWaitOutcome;
  reason?: 'steer' | 'superseded';
  processId?: string;
  stdout: string;
  stderr: string;
  exitCode?: number | null;
  truncated: boolean;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutDroppedBytes: number;
  stderrDroppedBytes: number;
  /** A terminal snapshot replay rather than new process output. */
  cached?: boolean;
  displayOutput?: ExecDisplayOutput;
}
export interface ApplyPatchFileResult {
  path: string;
  targetPath?: string;
  operation: 'added' | 'modified' | 'deleted' | 'moved';
  addedLines: number;
  deletedLines: number;
}
export interface ApplyPatchResult {
  files: ApplyPatchFileResult[];
  totals: { files: number; addedLines: number; deletedLines: number };
}
export interface ApplyPatchPartialResult extends ApplyPatchResult {
  failedFile: string;
  pendingFiles: string[];
}
export interface ReadEventData {
  mode: 'batch';
  results: Array<{
    path: string;
    startLine?: number;
    endLine?: number;
    contentRange?: { start: number; end: number };
    empty?: true;
    error?: { code: string; message: string };
  }>;
  truncated: boolean;
}

export interface ViewImageRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ViewImageResult {
  /** The input source; transformations may produce a different output resource. */
  path?: string;
  resourceId?: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  bytes: number;
  width: number;
  height: number;
  sourceWidth?: number;
  sourceHeight?: number;
  region?: ViewImageRegion;
  sha256: string;
}

export interface SleepResult {
  durationMs: number;
  elapsedMs: number;
  wakeReason: 'elapsed' | 'steer' | 'subagent_message' | 'context_update';
}

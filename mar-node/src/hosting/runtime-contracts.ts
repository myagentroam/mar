import type { RunPerformance, MarAgentRuntimeModelConfiguration } from '@myagentroam/protocol';
import type { LocalProcessExecutor, WorkspacePathMount } from '@myagentroam/agent/host';
import type {
  PreparedConnector,
  MarappRequest,
  MiniAppArtifactReference,
  MiniAppPalette,
  ConversationToolRequest,
  ConversationNotificationRequest,
  NotificationChannelsResult
} from '@myagentroam/protocol';
import type { ConnectorBindingIdentity } from '../connectors/version-reference.js';
import type { ConnectorVersionReference } from '../connectors/sync.js';
import type { SessionHistoryPruneResult } from '@myagentroam/agent';

/** The hosting layer owns the callable surfaces. Runner adapters supply tool schemas, not authority. */
export type MiniAppResult = { metadata: Record<string, unknown>; zip?: Buffer };
export interface MiniAppRelay {
  changed(): void;
  available(): boolean;
  invoke(request: MarappRequest, signal: AbortSignal, zip?: Buffer): Promise<MiniAppResult>;
}
export type MessageFollows = (clientMessageId: string, start: string) => boolean;
export type Recall = (id: string, query: unknown, signal: AbortSignal) => Promise<unknown>;
export interface ConversationRuntimeEvent {
  readonly kind: 'RUN' | 'ITEM' | 'DELTA';
  readonly executionId: string;
  readonly turnId?: string;
  readonly sequence: number;
  readonly createdAt: number;
  readonly payload: unknown;
}

export interface ConversationRuntimeRun {
  readonly id: string;
  readonly status: 'RUNNING';
  readonly startedAt: number;
  readonly completedAt: null;
}

interface ConversationInputAttachments {
  readonly images?: readonly import('@myagentroam/agent').RunInputImage[];
}
export interface ConversationRuntimeHandle {
  readonly approvals?: {
    pending(id: string): boolean;
    decide(id: string, decision: import('@myagentroam/agent').ToolApprovalDecision): boolean;
  };
  readonly acceptsImages?: boolean;
  readonly steer?: (
    input: ConversationInputAttachments & {
      readonly prompt: string;
      readonly modelText: string;
      readonly clientMessageId: string;
      readonly modelId?: string;
      readonly effort?: import('@myagentroam/protocol').MarAgentReasoningEffort;
      readonly connectorBindings?: readonly ConnectorBindingIdentity[];
    }
  ) => Promise<import('@myagentroam/agent').SteerResult>;
  readonly run: ConversationRuntimeRun;
  readonly performance?: RunPerformance | undefined;
  /** Resolves with the durable SDK title independently of the Run's terminal result. */
  readonly automaticTitle?: Promise<string | undefined>;
  readonly completion: Promise<{
    readonly goalProgress?: boolean;
    readonly status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
    readonly completedAt: number;
  }>;
  /** User interruption preserves the independent title task; shutdown releases it. */
  readonly cancel: (reason?: 'interrupt' | 'shutdown') => boolean;
}

export interface ConversationRuntimeSessionInput {
  readonly fork?: {
    readonly homeDirectory: string;
    readonly sessionId: string;
    readonly boundaryTurnId: string;
    readonly beforeTurn: boolean;
  };
  readonly conversationId: string;
  readonly homeDirectory: string;
  readonly workspaceDirectory: string;
  readonly systemInstruction: string;
  readonly defaultModelId: string;
  readonly models: readonly MarAgentRuntimeModelConfiguration[];
  readonly runtimeScopeId?: string;
  readonly pathMounts: readonly WorkspacePathMount[];
  readonly processExecutor: LocalProcessExecutor;
}

export interface ConversationRuntimeHistoryInput {
  readonly sourceWorkspacePath?: string;
  readonly conversationId: string;
  readonly sessionId: string;
  readonly homeDirectory: string;
  readonly modelId?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ConversationRuntimeHistoryPage {
  readonly turns: readonly unknown[];
  readonly nextCursor: string | null;
  readonly pruned?: true;
}

export type ConversationRuntimeHistoryPruneResult = SessionHistoryPruneResult;

export interface ConversationRuntimeRollbackInput extends ConversationRuntimeHistoryInput {
  readonly boundaryTurnId: string | null;
  readonly beforeInput?: { readonly turnId: string; readonly clientMessageId: string };
}

export interface ConversationRuntimeRunInput extends ConversationInputAttachments {
  readonly goal?: {
    get(): unknown;
    update(status: 'completed' | 'blocked', newBlocker?: boolean): unknown;
  };
  readonly sourceWorkspacePath?: string;
  /** Synchronous scheduled admission gate, immediately before session.run. */
  readonly reserveExecution?: () => void;
  /** Cancels preparation before the SDK Execution takes over. */
  readonly signal?: AbortSignal;
  readonly browserUse?: import('../browser/browser-agent-access.js').BrowserToolAction;
  readonly searchBackendAvailable?: boolean;
  readonly onPerformance?: (value: RunPerformance) => void;
  readonly onModelUsage?: import('@myagentroam/agent').ModelUsageObserver;
  readonly compact?: unknown;
  readonly connectors?: readonly PreparedConnector[];
  /** Node-local admission refs; never serialized into protocol/history. */
  readonly connectorReferences?: readonly ConnectorVersionReference[];
  readonly conversationId: string;
  readonly sessionId: string;
  readonly clientMessageId: string;
  readonly userPrompt: string;
  readonly prompt: string;
  readonly attachmentIds: readonly string[];
  readonly access: 'auto';
  readonly modelId: string;
  readonly reasoningEffort?: import('@myagentroam/protocol').MarAgentReasoningEffort;
  readonly models: readonly MarAgentRuntimeModelConfiguration[];
  readonly runtimeScopeId?: string;
  readonly systemInstruction: string;
  readonly deliver?: (
    file: import('@myagentroam/protocol').FileDelivery
  ) => Promise<import('@myagentroam/protocol').FileDelivery>;
  readonly notify?:
    | ((
        request: Omit<
          ConversationNotificationRequest,
          'userId' | 'templateId' | 'conversationId' | 'source'
        >
      ) => Promise<NotificationChannelsResult>)
    | undefined;
  readonly marctl?: boolean;
  readonly marapp?: {
    palette?: MiniAppPalette;
    bind(publish: (artifact: MiniAppArtifactReference) => Promise<void>): void;
  };
  readonly automationTool?:
    | ((command: ConversationToolRequest['command'], signal: AbortSignal) => Promise<unknown>)
    | undefined;
  readonly memoryRecall?: Recall | undefined;
  readonly memory?: import('@myagentroam/protocol').PreparedMemory;
  readonly guaranteedCommands?: Readonly<Record<string, string>>;
  readonly executionEnvironment?: Readonly<Record<string, string>>;
  readonly projectContext?: import('@myagentroam/protocol').ProjectContext;
  readonly personalInstructions?: string;
  readonly conversationPreferences?: string;
  readonly helpDirectory?: string;
  readonly intelligentUi?: boolean;
  readonly homeDirectory: string;
  readonly workspaceDirectory: string;
  readonly temporaryDirectory: string;
  readonly pathMounts: readonly WorkspacePathMount[];
  readonly processExecutor: LocalProcessExecutor;
  readonly webAccess: boolean;
  readonly onApproval?: (runId: string, approvalId: string) => void;
  readonly onEvent?: (event: ConversationRuntimeEvent) => Promise<void> | void;
}

export interface ConversationRuntime {
  memoryPage?(
    input: ConversationRuntimeHistoryInput,
    read: import('@myagentroam/protocol').MemoryRead,
    messageFollows: MessageFollows
  ): Promise<import('@myagentroam/protocol').MemoryPage>;
  invalidateWebStorage?(homeDirectory: string): void;
  readToolResultResource?(
    input: {
      readonly sourceWorkspacePath?: string;
      homeDirectory: string;
      sessionId: string;
    } & import('@myagentroam/protocol').ToolResultResourceInput
  ): Promise<import('@myagentroam/protocol').ToolResultResourcePage>;
  createSession(input: ConversationRuntimeSessionInput): Promise<{ readonly sessionId: string }>;
  history(input: ConversationRuntimeHistoryInput): Promise<ConversationRuntimeHistoryPage>;
  pruneSessionHistory(
    input: Pick<ConversationRuntimeHistoryInput, 'homeDirectory' | 'sessionId'> & {
      requiredClientMessageId?: string;
    }
  ): Promise<ConversationRuntimeHistoryPruneResult>;
  rollback(input: ConversationRuntimeRollbackInput): Promise<{ readonly lastActivityAt: number }>;
  startRun(input: ConversationRuntimeRunInput): Promise<ConversationRuntimeHandle>;
  releaseSession(input: ConversationRuntimeHistoryInput): Promise<void>;
}

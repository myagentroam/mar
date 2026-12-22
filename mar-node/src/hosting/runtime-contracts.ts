import type { RunPerformance, MarAgentRuntimeModelConfiguration } from '@myagentroam/protocol';
import type { LocalProcessExecutor, WorkspacePathMount } from '@myagentroam/agent/host';
import type { PreparedConnector } from '@myagentroam/protocol';
import type { ConnectorBindingIdentity } from '../runner/contracts.js';
import type { ConnectorVersionReference } from '../connectors/sync.js';
import type { SessionHistoryPruneResult } from '@myagentroam/agent';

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
  readonly approvals?: Pick<
    import('../runner/mar-agent/conversation-approvals.js').ConversationApprovals,
    'decide' | 'pending'
  >;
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
  readonly notify?: Parameters<
    typeof import('../runner/mar-agent/conversation-automation-tools.js').conversationAutomationTools
  >[2];
  readonly marpa?: boolean;
  readonly automationTool?: Parameters<
    typeof import('../runner/mar-agent/conversation-automation-tools.js').conversationAutomationTools
  >[1];
  readonly memoryRecall?: import('../runner/mar-agent/memory-tools.js').Recall | undefined;
  readonly memory?: import('@myagentroam/protocol').PreparedMemory;
  readonly guaranteedCommands?: Readonly<Record<string, string>>;
  readonly executionEnvironment?: Readonly<Record<string, string>>;
  readonly personalInstructions?: string;
  readonly conversationPreferences?: string;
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
    messageFollows: import('../runner/mar-agent/memory-tools.js').MessageFollows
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

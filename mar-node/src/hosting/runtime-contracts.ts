import type { MarAgentRuntimeModelConfiguration } from '@myagentroam/protocol';
import type { LocalProcessExecutor, WorkspacePathMount } from '@myagentroam/agent/host';
import type { PreparedConnector } from '@myagentroam/protocol';
import type { ConnectorBindingIdentity } from '../runner/contracts.js';
import type { ConnectorVersionReference } from '../connectors/sync.js';

export interface HostedConversationRuntimeEvent {
  readonly kind: 'RUN' | 'ITEM' | 'DELTA';
  readonly executionId: string;
  readonly turnId?: string;
  readonly sequence: number;
  readonly createdAt: number;
  readonly payload: unknown;
}

export interface HostedConversationRuntimeRun {
  readonly id: string;
  readonly status: 'RUNNING';
  readonly startedAt: number;
  readonly completedAt: null;
}

interface HostedInputAttachments {
  readonly images?: readonly import('@myagentroam/agent').RunInputImage[];
}
export interface HostedConversationRuntimeHandle {
  readonly acceptsImages?: boolean;
  readonly steer?: (
    input: HostedInputAttachments & {
      readonly prompt: string;
      readonly modelText: string;
      readonly clientMessageId: string;
      readonly modelId?: string;
      readonly runtimeScopeId?: string;
      readonly connectorBindings?: readonly ConnectorBindingIdentity[];
    }
  ) => Promise<import('@myagentroam/agent').SteerResult>;
  readonly run: HostedConversationRuntimeRun;
  /** Resolves with the durable SDK title independently of the Run's terminal result. */
  readonly automaticTitle?: Promise<string | undefined>;
  readonly completion: Promise<{
    readonly status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
    readonly completedAt: number;
  }>;
  /** User interruption preserves the independent title task; shutdown releases it. */
  readonly cancel: (reason?: 'interrupt' | 'shutdown') => boolean;
}

export interface HostedConversationRuntimeSessionInput {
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

export interface HostedConversationRuntimeHistoryInput {
  readonly conversationId: string;
  readonly sessionId: string;
  readonly homeDirectory: string;
  readonly modelId?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface HostedConversationRuntimeHistoryPage {
  readonly turns: readonly unknown[];
  readonly nextCursor: string | null;
}

export interface HostedConversationRuntimeRollbackInput extends HostedConversationRuntimeHistoryInput {
  readonly boundaryTurnId: string | null;
  readonly beforeInput?: { readonly turnId: string; readonly clientMessageId: string };
}

export interface HostedConversationRuntimeRunInput extends HostedInputAttachments {
  /** Cancels preparation before the SDK Execution takes over. */
  readonly signal?: AbortSignal;
  readonly searchBackendAvailable?: boolean;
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
  readonly access: 'full-access';
  readonly modelId: string;
  readonly models: readonly MarAgentRuntimeModelConfiguration[];
  readonly runtimeScopeId?: string;
  readonly systemInstruction: string;
  readonly personalInstructions?: string;
  readonly conversationPreferences?: string;
  readonly intelligentUi?: boolean;
  readonly homeDirectory: string;
  readonly workspaceDirectory: string;
  readonly temporaryDirectory: string;
  readonly pathMounts: readonly WorkspacePathMount[];
  readonly processExecutor: LocalProcessExecutor;
  readonly webAccess: boolean;
  readonly onEvent?: (event: HostedConversationRuntimeEvent) => Promise<void> | void;
}

export interface HostedConversationRuntime {
  invalidateWebStorage?(homeDirectory: string): void;
  readToolResultResource?(
    input: {
      homeDirectory: string;
      sessionId: string;
    } & import('@myagentroam/protocol').ToolResultResourceInput
  ): Promise<import('@myagentroam/protocol').ToolResultResourcePage>;
  createSession(
    input: HostedConversationRuntimeSessionInput
  ): Promise<{ readonly sessionId: string }>;
  history(
    input: HostedConversationRuntimeHistoryInput
  ): Promise<HostedConversationRuntimeHistoryPage>;
  rollback(
    input: HostedConversationRuntimeRollbackInput
  ): Promise<{ readonly lastActivityAt: number }>;
  startRun(input: HostedConversationRuntimeRunInput): Promise<HostedConversationRuntimeHandle>;
  releaseSession(input: HostedConversationRuntimeHistoryInput): Promise<void>;
}

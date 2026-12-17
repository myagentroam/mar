import type { AgentReasoningEffort } from '../model/configuration.js';
import type { ModelImage } from '../model/image-contract.js';

export type ExecutionMode = 'run' | 'plan' | 'compact';
export interface RunInputImage extends ModelImage {
  name: string;
}
export interface AgentImageMetadata {
  name: string;
  mimeType: string;
  byteSize: number;
}
export interface RunInput {
  prompt: string;
  /** Optional model-facing text; the durable public receipt still stores prompt. */
  modelText?: string;
  clientMessageId?: string;
  modelId?: string;
  reasoningEffort?: AgentReasoningEffort;
  /** Exclude all tool sources for this execution, without changing the session. */
  toolsDisabled?: boolean;
  permissionMode?: import('../tools/permission-contract.js').PermissionMode;
  images?: readonly RunInputImage[];
}
export interface ExecutionResult {
  executionId: string;
  status: 'completed' | 'failed' | 'cancelled';
  finalAnswer: string;
  permissionStop?: import('../tools/permission-contract.js').PermissionStop;
  /** The input hook answered without admitting input; no model Turn was requested. */
  inputHandled?: boolean;
  /** For a cancelled run or plan: whether its initial input was stored. Omitted if unknown. */
  initialInputCommitted?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

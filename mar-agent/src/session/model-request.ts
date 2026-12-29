import type { ModelMessage, ModelRequest } from '../model/contracts.js';
import type { ClientToolDefinition } from '../tools/contracts.js';
import type { CodeObservation, CodeToolCallRecord } from './code-observation-contract.js';
import type { McpDiscoveryReceipt } from './mcp-discovery.js';

/** Durable execution facts, projected to protocol input at the SDK adapter boundary. */
export interface SessionModelMessage extends ModelMessage {
  /** Preserve progress classification through native tails without replaying it as an answer. */
  commentary?: true;
  /** Internal source of a handoff, including across a retained Compact tail. */
  modelSwitch?: string;
  /** Original execution before a retained row is rebound to its Compact checkpoint. */
  dialogueExecutionId?: string;
  calls?: readonly CodeToolCallRecord[];
  observations?: readonly CodeObservation[];
  observationId?: string;
  toolSearchTools?: readonly ClientToolDefinition[];
  /** SDK discovery receipt; names are rebound to the current authorized catalog. */
  mcpDiscovery?: McpDiscoveryReceipt;
}

export interface SessionModelRequest extends ModelRequest {
  messages: readonly SessionModelMessage[];
  tools: readonly ClientToolDefinition[];
}

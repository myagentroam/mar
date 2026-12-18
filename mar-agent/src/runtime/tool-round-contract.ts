import type { ModelEvent } from '../model/contracts.js';
import type { ToolExecutionResult } from '../tools/contracts.js';

export type ClientToolCall = Extract<ModelEvent, { type: 'client_tool.call' }>;

/** Dispatch may overlap streaming; only the ExecutionLoop commits results to model history. */
export interface StreamingToolRound {
  enqueue(call: ClientToolCall): void;
  finish(): Promise<ExecutedToolCall[]>;
  stop(cancelInFlight?: boolean): Promise<ExecutedToolCall[]>;
  hasAdmitted(): boolean;
}
export type ExecutedToolCall = {
  call: ClientToolCall;
  content: string;
  media?: ToolExecutionResult['media'];
  images?: ToolExecutionResult['images'];
  sourceImages?: ToolExecutionResult['images'];
  observations?: ToolExecutionResult['observations'];
  calls?: ToolExecutionResult['calls'];
} & ({ failed: false; output: ToolExecutionResult } | { failed: true; error: unknown });

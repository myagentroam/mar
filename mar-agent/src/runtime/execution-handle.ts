import type { ExecutionResult, RunInput } from './contracts.js';
import type { AgentEvent } from './events.js';

/** A live execution exposes streamed events separately from its terminal result. */
export interface ExecutionHandle extends AsyncIterable<AgentEvent> {
  readonly executionId: string;
  /** Identity of the admitted Turn when the operation creates one. */
  readonly turnId?: string;
  /** True when saved; false when known not saved; undefined when unknown or not applicable. */
  initialInputCommit(): Promise<boolean | undefined>;
  result(): Promise<ExecutionResult>;
  /** Signals abort; await result() to observe the terminal status and cleanup. */
  cancel(): void;
}
export type CompactInput = Partial<RunInput> & { readonly async?: boolean };

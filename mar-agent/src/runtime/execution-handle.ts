import type { ExecutionResult, RunInput } from './contracts.js';
import type { AgentEvent } from './events.js';

/** A live execution exposes streamed events separately from its terminal result. */
export interface ExecutionHandle extends AsyncIterable<AgentEvent> {
  readonly executionId: string;
  /** Identity of the admitted Turn when the operation creates one. */
  readonly turnId?: string;
  /** Timestamp of the original turn.user write, when supplied by the store. */
  readonly initialInputTimestamp?: string | undefined;
  /** True after the complete input write; false if not written; undefined if unknown or inapplicable. */
  initialInputCommit(): Promise<boolean | undefined>;
  /** Trusted application output, separate from tool results and model context. Not available on compaction handles. */
  publishArtifact?(name: string, data: Readonly<Record<string, unknown>>): Promise<void>;
  result(): Promise<ExecutionResult>;
  /** Signals abort; await result() to observe the terminal status and cleanup. */
  cancel(): void;
}
export type CompactInput = Partial<RunInput> & { readonly async?: boolean };

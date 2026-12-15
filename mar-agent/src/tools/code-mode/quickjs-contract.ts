import type { ToolCall, ToolExecutionResult } from '../contracts.js';
import type { CodeModeStateEntry, CodeModeStateMutation } from '../../session/code-state.js';

type ProgrammaticToolResult = Omit<ToolExecutionResult, 'content'> & { content?: string };

/** Private QuickJS bridge contract used inside the worker. */
export interface QuickJSEngine {
  execute(input: {
    code: string;
    hasHeredocs?: boolean;
    tools: readonly string[];
    parameterlessTools: readonly string[];
    state: readonly CodeModeStateEntry[];
    stateRecency?: readonly string[];
    signal: AbortSignal;
    interrupted?(): boolean;
    onFailureState?(checkpoint: {
      stateMutations: readonly CodeModeStateMutation[];
      stateTouches: readonly string[];
    }): void;
    limits: {
      memoryBytes: number;
      stackBytes: number;
      /** Cumulative synchronous guest execution budget; asynchronous waiting is excluded. */
      timeoutMs: number;
      outputBytes: number;
      stateEntries: number;
      stateMutations: number;
      stateKeyBytes: number;
      stateValueBytes: number;
      stateTotalBytes: number;
      sleepMs: number;
    };
    onToolCall(
      call: ToolCall,
      stream?: { push(data: unknown): void; close?: () => void }
    ): Promise<ProgrammaticToolResult>;
    onObserve(
      value:
        | { type: 'tool_result'; operationId: string }
        | {
            type: 'value';
            format: 'text' | 'json';
            value: string;
            originalBytes: number;
            /** Public display tail, independent of the model capture budget. */
            displayValue?: string;
          }
        | { type: 'image'; value: unknown }
    ): void;
    onYield(): void;
  }): Promise<{
    readonly stateMutations: readonly CodeModeStateMutation[];
    readonly stateTouches: readonly string[];
  }>;
  dispose(): Promise<void>;
}

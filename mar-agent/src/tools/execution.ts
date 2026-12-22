import { AgentError, describeAgentError } from '../error.js';
import { THOUGHT_TOOL_NAME } from '../runtime/context/thought-contract.js';
import type {
  ClientToolCall,
  ExecutedToolCall,
  StreamingToolRound
} from '../runtime/tool-round-contract.js';
export type { ClientToolCall, ExecutedToolCall } from '../runtime/tool-round-contract.js';
import type { EventPayload } from '../runtime/events.js';
import { toolEventSummary } from '../runtime/event-projection.js';
import { CodeCellExecutionError } from './code-mode/cells.js';
import { createCodeToolDispatch } from './code-mode/dispatch.js';
import type {
  ClientToolDefinition,
  McpToolCallContext,
  ToolExecutionContext
} from './contracts.js';
import {
  boundedModelToolOutput,
  publicToolEventInput,
  structuredToolArtifacts,
  publicExtensionToolEventData,
  publicOutputTruncation,
  publicEventOutputData,
  structuredToolEventData,
  structuredToolFailureData
} from './output-projection.js';
import type { ToolRuntimeContext, ToolRuntimeImage } from './runtime-context.js';
import { publishModelResources } from '../runtime/resource-publication.js';
import { executeRegisteredTool } from './runtime.js';
import { failedToolResultExtensions } from './result-extensions.js';
import { codeActivity, executableCodeInput } from './shared/code-input.js';
import { permissionStopFromError } from './permissions.js';
import {
  createToolCallScheduler,
  scheduleToolCallBatch,
  type createSessionToolScheduler
} from './scheduler.js';
import type { ToolCall } from './contracts.js';
import { readThoughtInput } from './agent/thought.js';

/** One immutable model round's catalog; execution resources remain owned by the SDK/Host. */
export interface RoundToolScope {
  readonly context: Omit<
    ToolRuntimeContext,
    'codeMode' | 'expectedMcpTool' | 'searchMcpTools' | 'recentImages'
  >;
  readonly tools: readonly ClientToolDefinition[];
  readonly listedTools?: readonly ClientToolDefinition[];
  readonly canDispatchEarly?: (call: ClientToolCall) => boolean;
  readonly expectations: ReadonlyMap<string, McpToolCallContext['expectedTool']>;
  readonly extensionToolNames: ReadonlySet<string>;
  readonly schedule: ReturnType<typeof createSessionToolScheduler>;
  readonly assertLive: () => void;
  readonly assertExecutionLive: () => void;
  readonly emit: (event: EventPayload, assertLive?: () => void) => Promise<void>;
  readonly searchMcpTools: NonNullable<ToolRuntimeContext['searchMcpTools']>;
  readonly recentImages: () => Promise<ToolRuntimeImage[]>;
  readonly captureCodeContext: () => Omit<
    ToolRuntimeContext,
    'signal' | 'codeMode' | 'expectedMcpTool' | 'searchMcpTools'
  >;
  readonly codeModeContext: (
    call: ToolCall & { readonly callId: string }
  ) => Promise<Omit<NonNullable<ToolExecutionContext['codeMode']>, 'invoke'>>;
}

/** Shared raw context construction for physical tools and native calls in a real model round. */
export async function createRoundToolRuntimeContext(
  scope: RoundToolScope,
  call: ToolCall & { readonly callId: string },
  signal: AbortSignal
): Promise<ToolRuntimeContext> {
  scope.assertLive();
  signal.throwIfAborted();
  const codeMode = await scope.codeModeContext(call);
  const recentImages =
    scope.extensionToolNames.has(call.name) ||
    call.name === 'run_code' ||
    call.name === 'run_code_wait'
      ? await scope.recentImages()
      : undefined;
  scope.assertLive();
  signal.throwIfAborted();
  const assertSessionLive = scope.assertLive;
  const assertExecutionLive = scope.assertExecutionLive;
  const emitCodeEvent = scope.emit;
  const outputListeners = new Set<(output: import('./contracts.js').ExecOutputSnapshot) => void>();
  const retainSession = codeMode.retainSession?.bind(codeMode);
  let retained = 0;
  const assertDispatchLive = () => {
    assertSessionLive();
    if (retained === 0) assertExecutionLive();
  };
  return {
    ...scope.context,
    ...(scope.expectations.get(call.name)
      ? { expectedMcpTool: scope.expectations.get(call.name)! }
      : {}),
    searchMcpTools: scope.searchMcpTools,
    signal,
    codeMode: {
      ...codeMode,
      ...(call.name === 'run_code' ? { activity: codeActivity(call.arguments) } : {}),
      subscribeToolOutput: (listener) => {
        outputListeners.add(listener);
        return () => outputListeners.delete(listener);
      },
      ...(retainSession === undefined
        ? {}
        : {
            retainSession: async () => {
              assertDispatchLive();
              const release = await retainSession();
              retained++;
              let released = false;
              return async () => {
                if (released) return;
                released = true;
                retained--;
                await release();
              };
            }
          }),
      invoke: createCodeToolDispatch({
        context: {
          ...scope.captureCodeContext(),
          ...(recentImages === undefined ? {} : { recentImages })
        },
        searchMcpTools: scope.searchMcpTools,
        tools: scope.tools,
        expectations: scope.expectations,
        parentCallId: call.callId,
        schedule: scope.schedule,
        assertLive: assertDispatchLive,
        emit: (event) => {
          if (event.type === 'tool.output')
            for (const listener of outputListeners) listener(event.output);
          return emitCodeEvent(event, assertDispatchLive);
        }
      })
    },
    ...(scope.extensionToolNames.has(call.name) && recentImages !== undefined
      ? { recentImages }
      : {})
  };
}

function createRoundToolExecutor(scope: RoundToolScope) {
  const run = async (
    call: ClientToolCall,
    signal: AbortSignal = scope.context.signal,
    admitEarlyHandler?: NonNullable<ToolRuntimeContext['admitEarlyHandler']>
  ): Promise<ExecutedToolCall> => {
    const inputFields = scope.tools.find((tool) => tool.name === call.name)?.eventInputFields;
    const publicInput =
      inputFields === undefined
        ? call.arguments
        : publicToolEventInput(call.arguments, inputFields);
    await scope.emit({
      type: 'tool.started',
      toolName: call.name,
      callId: call.callId,
      input: publicInput
    });
    try {
      if (call.argumentError)
        throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', call.argumentError);
      if (!scope.tools.some((tool) => tool.name === call.name))
        throw new AgentError(
          'MAR_AGENT_TOOL_NOT_AVAILABLE',
          'Tool is unavailable in this execution.'
        );
      // Invocation hooks may edit their input; keep the recorded model argument intact.
      let arguments_ =
        call.name === 'run_code' ? executableCodeInput(call.arguments) : call.arguments;
      if (call.name === THOUGHT_TOOL_NAME) {
        readThoughtInput(arguments_);
        arguments_ = structuredClone(arguments_);
      }
      const context = await createRoundToolRuntimeContext(scope, call, signal);
      if (admitEarlyHandler) context.admitEarlyHandler = admitEarlyHandler;
      const runTool = () => {
        signal.throwIfAborted();
        return executeRegisteredTool(call.name, arguments_, call.callId, context);
      };
      const rawOutput =
        call.name === 'run_code' || call.name === 'run_code_wait'
          ? await runTool()
          : await scope.schedule(
              scope.tools.find((tool) => tool.name === call.name),
              runTool
            );
      const publishedImages = await publishModelResources(
        scope.context.host,
        rawOutput.images,
        {
          sessionId: scope.context.sessionId,
          executionId: scope.context.executionId
        },
        scope.context.imageStore
      );
      const output =
        publishedImages === rawOutput.images
          ? rawOutput
          : {
              ...rawOutput,
              ...(publishedImages === undefined ? {} : { images: publishedImages })
            };
      const modelOutput = boundedModelToolOutput(call.name, output.content, output.data);
      const eventSummary = toolEventSummary(
        output.eventSummary === undefined
          ? output.content
          : typeof output.eventSummary === 'string'
            ? output.eventSummary
            : ''
      );
      const structuredData =
        call.name === 'read' ||
        call.name === 'web_search' ||
        call.name === 'run_command' ||
        call.name === 'run_command_wait' ||
        call.name === 'run_code' ||
        call.name === 'run_code_wait'
          ? structuredToolEventData(call.name, output.eventData ?? output.data)
          : output.eventData === undefined
            ? structuredToolEventData(call.name, output.data)
            : publicExtensionToolEventData(output.eventData);
      const artifacts = structuredToolArtifacts(output.artifacts);
      const outputTruncation = publicOutputTruncation(call.name, structuredData);
      await scope.emit({
        type: 'tool.completed',
        ...(output.resultExtensions ? { resultExtensions: output.resultExtensions } : {}),
        toolName: call.name,
        callId: call.callId,
        summary: eventSummary.summary,
        truncated: output.truncated === true || modelOutput.truncated,
        ...(eventSummary.truncated ? { summaryTruncated: true } : {}),
        ...(outputTruncation ? { outputTruncation } : {}),
        ...(artifacts === undefined ? {} : { artifacts }),
        ...(structuredData === undefined ? {} : { data: publicEventOutputData(structuredData) })
      });
      return {
        call,
        output,
        content: modelOutput.content,
        ...(rawOutput.images?.length ? { sourceImages: rawOutput.images } : {}),
        ...(output.calls
          ? { calls: output.calls.map(({ resultExtensions: _evidence, ...call }) => call) }
          : {}),
        ...(output.observations ? { observations: output.observations } : {}),
        ...(output.images?.length ? { images: output.images } : {}),
        failed: false
      };
    } catch (error) {
      const diagnostic = describeAgentError(error, 'MAR_AGENT_HOST_OPERATION_FAILED');
      const partialResult = error instanceof CodeCellExecutionError ? error.result : undefined;
      const publishedPartialImages = await publishModelResources(
        scope.context.host,
        partialResult?.images,
        { sessionId: scope.context.sessionId, executionId: scope.context.executionId },
        scope.context.imageStore
      );
      const partial =
        partialResult !== undefined && publishedPartialImages !== partialResult.images
          ? { ...partialResult, images: publishedPartialImages }
          : partialResult;
      const failureData = structuredToolFailureData(call.name, error);
      const eventData =
        failureData ??
        (partial?.data === undefined
          ? undefined
          : (structuredToolEventData(
              call.name,
              partial.eventData ?? partial.data
            ) as import('./contracts.js').CodeCellEventData));
      const outputTruncation = publicOutputTruncation(call.name, eventData);
      await scope.emit({
        type: 'tool.failed',
        ...(failedToolResultExtensions(error)
          ? { resultExtensions: failedToolResultExtensions(error)! }
          : {}),
        toolName: call.name,
        callId: call.callId,
        code: diagnostic.code,
        message: diagnostic.message,
        ...(permissionStopFromError(error)
          ? { permissionStop: permissionStopFromError(error)! }
          : {}),
        ...(outputTruncation ? { outputTruncation } : {}),
        ...(eventData === undefined ? {} : { data: publicEventOutputData(eventData) })
      });
      return {
        call,
        content:
          partial === undefined
            ? boundedModelToolOutput(
                call.name,
                JSON.stringify({
                  error: diagnostic.code,
                  message: diagnostic.message,
                  ...(permissionStopFromError(error)
                    ? { permissionStop: permissionStopFromError(error)! }
                    : {}),
                  ...(failureData === undefined ? {} : { data: failureData }),
                  ...(error instanceof AgentError && error.retryable ? { retryable: true } : {})
                }),
                failureData
              ).content
            : boundedModelToolOutput(call.name, partial.content, partial.data).content,
        ...(partial?.media?.length ? { media: partial.media } : {}),
        ...(partial?.images?.length ? { images: partial.images } : {}),
        ...(partialResult?.images?.length ? { sourceImages: partialResult.images } : {}),
        failed: true,
        ...(partial?.calls
          ? { calls: partial.calls.map(({ resultExtensions: _evidence, ...call }) => call) }
          : {}),
        ...(partial?.observations ? { observations: partial.observations } : {}),
        error
      };
    }
  };

  return run;
}

/** Complete every call in model order even if individual execution fails. */
export function executeRoundTools(
  calls: readonly ClientToolCall[],
  scope: RoundToolScope
): Promise<ExecutedToolCall[]> {
  scope.context.outputsOnly = calls.some((c) => c.outputsOnly);
  return scheduleToolCallBatch(calls, scope.tools, createRoundToolExecutor(scope));
}

/** A deferred entry occupies its round barrier immediately, but not the Session tool lock. */
export function createStreamingToolRound(
  scope: RoundToolScope,
  admit: (call: ClientToolCall) => Promise<void>
): StreamingToolRound {
  const execute = createRoundToolExecutor(scope);
  const gate = Promise.withResolvers<void>();
  const controller = new AbortController();
  const signal = AbortSignal.any([scope.context.signal, controller.signal]);
  let released = false;
  let stopped = false;
  let admitted = false;
  let approvalBoundaryQueued = false;
  const stop = (cancelInFlight = true) => {
    stopped = true;
    if (cancelInFlight) controller.abort();
    gate.resolve();
  };
  type Entry = {
    name: string;
    call: ClientToolCall;
    admitted: boolean;
    blockedByApproval: boolean;
  };
  const schedule = createToolCallScheduler<Entry, ExecutedToolCall | undefined>(
    scope.tools,
    async (entry) => {
      const early =
        !released && !entry.blockedByApproval && scope.canDispatchEarly?.(entry.call) === true;
      if (!early) await gate.promise;
      if (stopped || signal.aborted) return undefined;
      return execute(
        entry.call,
        signal,
        early
          ? async (eligible) => {
              signal.throwIfAborted();
              if (stopped) throw new AgentError('MAR_AGENT_CANCELLED', 'Tool round is closed.');
              if (!eligible)
                throw new AgentError(
                  'MAR_AGENT_TOOL_NOT_AVAILABLE',
                  'Early tool binding is no longer eligible.'
                );
              if (!released) {
                await admit(entry.call);
                entry.admitted = admitted = true;
                if (stopped) throw new AgentError('MAR_AGENT_CANCELLED', 'Tool round is closed.');
              }
            }
          : undefined
      );
    }
  );
  const entries: {
    entry: Entry;
    result: Promise<PromiseSettledResult<ExecutedToolCall | undefined>>;
  }[] = [];
  return {
    enqueue(call) {
      if (call.outputsOnly) scope.context.outputsOnly = true;
      const entry = {
        name: call.name,
        call,
        admitted: false,
        blockedByApproval: approvalBoundaryQueued
      };
      if (scope.context.permissionPolicy?.canStopAtApprovalBoundary(call.arguments))
        approvalBoundaryQueued = true;
      entries.push({
        entry,
        result: schedule(entry).then(
          (value) => ({ status: 'fulfilled', value }),
          (reason: unknown) => {
            stop();
            return { status: 'rejected', reason };
          }
        )
      });
    },
    hasAdmitted: () => admitted,
    async finish() {
      released = true;
      gate.resolve();
      const settled = await Promise.all(entries.map(({ result }) => result));
      const failure = settled.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
      return settled.flatMap((result) =>
        result.status === 'fulfilled' && result.value ? [result.value] : []
      );
    },
    async stop(cancelInFlight) {
      stop(cancelInFlight);
      const settled = await Promise.all(entries.map(({ result }) => result));
      return settled.flatMap((result, index) =>
        result.status === 'fulfilled' &&
        result.value &&
        (released || entries[index]!.entry.admitted)
          ? [result.value]
          : []
      );
    }
  };
}

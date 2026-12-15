import type { ClientToolDefinition } from '../contracts.js';
import { randomUUID } from 'node:crypto';
import { AgentError, describeAgentError } from '../../error.js';

import type { AgentEvent } from '../../runtime/events.js';
import { toolEventSummary } from '../../runtime/event-projection.js';
import { allowsToolCaller } from '../callers.js';
import type {
  McpToolCallContext,
  ToolCall,
  ToolExecutionContext,
  ToolExecutionResult
} from '../contracts.js';
import {
  boundedModelToolOutput,
  publicToolEventInput,
  publicExtensionToolEventData,
  publicEventOutputData,
  publicOutputTruncation,
  structuredToolEventData,
  structuredToolFailureData
} from '../output-projection.js';
import type { ToolRuntimeContext } from '../runtime-context.js';
import { executeRegisteredTool } from '../runtime.js';
import { failedToolResultExtensions } from '../result-extensions.js';
import { permissionStopFromError } from '../permissions.js';
import type { createSessionToolScheduler } from '../scheduler.js';

type ToolEvent = Extract<
  AgentEvent,
  { type: 'tool.started' | 'tool.updated' | 'tool.output' | 'tool.completed' | 'tool.failed' }
>;
type Payload<T = ToolEvent> = T extends ToolEvent
  ? Omit<T, 'eventId' | 'sequence' | 'timestamp' | 'sessionId' | 'executionId' | 'turnId'>
  : never;

/** Capture only the cell's immutable dispatch identity, never the model loop or its AbortSignal. */
export function createCodeToolDispatch(input: {
  context: Omit<ToolRuntimeContext, 'signal' | 'codeMode' | 'expectedMcpTool' | 'searchMcpTools'>;
  searchMcpTools?: NonNullable<ToolRuntimeContext['searchMcpTools']>;
  tools: readonly ClientToolDefinition[];
  expectations: ReadonlyMap<string, McpToolCallContext['expectedTool']>;
  parentCallId: string;
  schedule: ReturnType<typeof createSessionToolScheduler>;
  assertLive: () => void;
  emit: (event: Payload) => Promise<void>;
}) {
  const definitions = new Map(input.tools.map((tool) => [tool.name, tool]));
  return async (
    call: ToolCall,
    signal: AbortSignal,
    onData?: ToolExecutionContext['onStreamData']
  ): Promise<ToolExecutionResult> => {
    input.assertLive();
    const definition = definitions.get(call.name);
    if (!definition || !allowsToolCaller(definition, 'programmatic'))
      throw new AgentError(
        'MAR_AGENT_TOOL_NOT_AVAILABLE',
        'The requested nested tool is unavailable.'
      );
    return input.schedule(definition, async () => {
      input.assertLive();
      signal.throwIfAborted();
      const callId = call.callId ?? randomUUID();
      const identity = { toolName: call.name, callId, parentCallId: input.parentCallId };
      await input.emit({
        type: 'tool.started',
        ...identity,
        input:
          definition.eventInputFields === undefined
            ? call.arguments
            : publicToolEventInput(call.arguments, definition.eventInputFields)
      });
      try {
        input.assertLive();
        signal.throwIfAborted();
        const expected = input.expectations.get(call.name);
        const result = await executeRegisteredTool(
          call.name,
          call.arguments,
          callId,
          {
            ...input.context,
            emit: (event) =>
              event.type === 'tool.output' || event.type === 'tool.updated'
                ? input.emit(event)
                : input.context.emit(event),
            parentCallId: input.parentCallId,
            signal,
            ...(input.searchMcpTools
              ? {
                  searchMcpTools: (args, signal) =>
                    input.searchMcpTools!(args, signal, 'programmatic')
                }
              : {}),
            ...(expected ? { expectedMcpTool: expected } : {})
          },
          'programmatic',
          onData
        );
        const bounded = boundedModelToolOutput(call.name, result.content, result.data);
        const data =
          call.name === 'read' ||
          call.name === 'web_search' ||
          call.name === 'exec' ||
          call.name === 'exec_wait'
            ? structuredToolEventData(call.name, result.eventData ?? result.data)
            : result.eventData === undefined
              ? structuredToolEventData(call.name, result.data)
              : publicExtensionToolEventData(result.eventData);
        const preview = toolEventSummary(
          result.eventSummary === undefined
            ? result.content
            : typeof result.eventSummary === 'string'
              ? result.eventSummary
              : ''
        );
        const outputTruncation = publicOutputTruncation(call.name, data);
        input.assertLive();
        await input.emit({
          type: 'tool.completed',
          ...(result.resultExtensions ? { resultExtensions: result.resultExtensions } : {}),
          ...identity,
          summary: preview.summary,
          ...(preview.truncated ? { summaryTruncated: true } : {}),
          ...(outputTruncation ? { outputTruncation } : {}),
          ...(data === undefined ? {} : { data: publicEventOutputData(data) }),
          truncated: result.truncated === true || bounded.truncated,
          ...(result.artifacts ? { artifacts: result.artifacts } : {})
        });
        const { eventData: _eventData, eventSummary: _eventSummary, ...guestResult } = result;
        return {
          ...guestResult,
          ...((call.name === 'exec' || call.name === 'exec_wait') && data !== undefined
            ? { eventData: { ...data } }
            : {}),
          content: bounded.content,
          truncated: result.truncated === true || bounded.truncated
        };
      } catch (error) {
        // Retirement must not enqueue a failure event into the replacement Session epoch.
        try {
          input.assertLive();
        } catch {
          throw error;
        }
        const diagnostic = describeAgentError(error, 'MAR_AGENT_HOST_OPERATION_FAILED');
        const data = structuredToolFailureData(call.name, error);
        await input.emit({
          type: 'tool.failed',
          ...(failedToolResultExtensions(error)
            ? { resultExtensions: failedToolResultExtensions(error)! }
            : {}),
          ...identity,
          code: diagnostic.code,
          message: diagnostic.message,
          ...(permissionStopFromError(error)
            ? { permissionStop: permissionStopFromError(error)! }
            : {}),
          ...(data === undefined ? {} : { data })
        });
        throw error;
      }
    });
  };
}

import type { ModelMessage, ModelRequest, ModelToolDefinition } from '../model/contracts.js';
import type { SessionModelMessage, SessionModelRequest } from '../session/model-request.js';
import { modelResultBody } from '../session/code-observation-projection.js';

function projectTool(tool: ModelToolDefinition): ModelToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.nativeType === undefined ? {} : { nativeType: tool.nativeType }),
    ...(tool.inputMode === undefined ? {} : { inputMode: tool.inputMode })
  };
}

// Explicit protocol fields, not the rest of the durable Session message. Discovery
// receipts belong to contextual user messages, never to tool results.
const resultFields = [
  'callId',
  'name',
  'isError',
  'media',
  'images',
  'textBlocks',
  'contentParts',
  'provider',
  'providerModelId',
  'item',
  'inputMode'
] as const satisfies readonly (keyof ModelMessage)[];

function projectMessage(message: SessionModelMessage): ModelMessage {
  const {
    modelSwitch: _switch,
    calls: _calls,
    observations: _observations,
    observationId: _id,
    toolSearchTools,
    ...input
  }: SessionModelMessage = modelResultBody(message);
  const body =
    input.role === 'tool'
      ? {
          role: input.role,
          content: input.content,
          ...Object.fromEntries(
            resultFields.flatMap((key) => (input[key] === undefined ? [] : [[key, input[key]]]))
          )
        }
      : input;
  return {
    ...body,
    ...(toolSearchTools === undefined ? {} : { toolSearchTools: toolSearchTools.map(projectTool) })
  };
}

/** Project without mutating execution history, the captured request or its retry state. */
export function projectModelRequest(request: SessionModelRequest): ModelRequest {
  return {
    ...request,
    messages: request.messages.map(projectMessage),
    tools: request.tools.map(projectTool)
  };
}

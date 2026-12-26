import type { ClientToolDefinition } from '../tools/contracts.js';
import type { SessionModelMessage as ModelMessage } from '../session/model-request.js';
import type { SessionModelRequest as ModelRequest } from '../session/model-request.js';
import type { AgentModelConfiguration } from '../model/configuration.js';

import { discoveryDeliveries, projectSearchOutput } from './discovery-projection.js';
import { mediaEnabled, projectModelRequestTools } from '../model/tool-declarations.js';
import { normalizeMessagesForModel } from '../runtime/context/normalize.js';
import {
  insertContextualWorldState,
  type ContextualWorldState
} from '../runtime/context/world-state.js';
import { projectCodeModeTools } from '../tools/code-mode/index.js';
import { toolSearchCallIds } from '../tools/mcp/history.js';

/** Assemble captured round values only. Admission, Hooks and publication belong to Session. */
export function prepareSessionModelRequest(
  candidate: ModelRequest,
  model: Pick<AgentModelConfiguration, 'protocol' | 'inputCapabilities' | 'responsesNativeVideo'>,
  entries: ContextualWorldState['entries'],
  residentTools: readonly ClientToolDefinition[],
  autoPermission: boolean,
  discoveries?: ContextualWorldState['entries']
): ModelRequest {
  const codeMode = candidate.tools.some((tool) => tool.name === 'run_code');
  return {
    ...candidate,
    messages: projectSessionRequestMessages(
      candidate.messages,
      entries,
      model.inputCapabilities.includes('IMAGE'),
      codeMode,
      autoPermission,
      candidate.tools,
      mediaEnabled(model, 'video_read'),
      discoveries
    ),
    tools: projectSessionRequestTools(model, candidate.tools, residentTools, candidate.messages)
  };
}

/** Conversation and Compact keep identical Code Mode and native discovery tool prefixes. */
export function projectSessionRequestTools(
  model: Pick<AgentModelConfiguration, 'protocol'>,
  tools: readonly ClientToolDefinition[],
  residentTools: readonly ClientToolDefinition[],
  messages: readonly ModelMessage[] = []
): readonly ClientToolDefinition[] {
  return projectModelRequestTools(
    model,
    projectCodeModeTools(tools, residentTools),
    new Set([
      ...residentTools.map((tool) => tool.name),
      // There is no native provider call to pair with a programmatic discovery receipt.
      ...messages.flatMap((message) => message.mcpDiscovery?.names ?? [])
    ])
  );
}

/** The actual candidate and current Session view share the same side-effect-free projection. */
export function projectSessionRequestMessages(
  messages: readonly ModelMessage[],
  entries: ContextualWorldState['entries'],
  supportsImages: boolean,
  codeMode: boolean,
  autoPermission = false,
  tools: readonly ClientToolDefinition[] = [],
  supportsVideo = true,
  discoveries = discoveryDeliveries(messages, entries, tools, codeMode, autoPermission)
): ModelMessage[] {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const paired = toolSearchCallIds(messages);
  // The normalizer is the sole owner of the user-row barrier around native
  // tool batches. Internal receipts never cross that boundary as model content.
  const world = discoveries.length ? [...entries, ...discoveries] : entries;
  const history = insertContextualWorldState(messages, world).filter(
    (message) => !message.mcpDiscovery || message.contextualBlock
  );
  return normalizeMessagesForModel(history, { supportsImages, supportsVideo }).map((message) =>
    projectSearchOutput(message, paired, byName, codeMode, autoPermission)
  );
}

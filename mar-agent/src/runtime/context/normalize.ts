import type { SessionModelMessage as ModelMessage } from '../../session/model-request.js';
import { providerToolCallId } from './projection.js';

export interface NormalizeModelContextInput {
  supportsImages: boolean;
}

// Normalization only shapes the model-visible request for one invocation; it
// never writes back to JSONL or the recoverable session history.
export function normalizeMessagesForModel(
  messages: readonly ModelMessage[],
  input: NormalizeModelContextInput
): ModelMessage[] {
  const answered = new Set<string>();
  for (const message of messages)
    if (message.role === 'tool' && typeof message.callId === 'string') answered.add(message.callId);
  // A record committed during tool execution may precede its results in physical history.
  // Delay only user rows in the request projection; never reorder persisted events.
  const projected: ModelMessage[] = [];
  const deferred: ModelMessage[] = [];
  const pending = new Set<string>();
  for (const source of messages) {
    const callId = pendingToolCallId(source);
    // A partial attempt can leave the call in live context, even without journal recovery.
    if (callId && !answered.has(callId)) continue;
    const message = stripUnsupportedImages(source, input);
    if (message.role === 'user' && pending.size) {
      deferred.push(message);
      continue;
    }
    projected.push(message);
    if (callId) pending.add(callId);
    if (message.role === 'tool' && message.callId) pending.delete(message.callId);
    if (!pending.size && deferred.length) projected.push(...deferred.splice(0));
  }
  projected.push(...deferred);
  return projected;
}

function pendingToolCallId(message: ModelMessage): string | undefined {
  if (message.role === 'tool_call')
    return typeof message.callId === 'string' ? message.callId : undefined;
  return providerToolCallId(message);
}

function stripUnsupportedImages(
  message: ModelMessage,
  input: NormalizeModelContextInput
): ModelMessage {
  if (input.supportsImages || !message.images?.length) return message;
  const rest = { ...message };
  delete rest.images;
  return rest;
}

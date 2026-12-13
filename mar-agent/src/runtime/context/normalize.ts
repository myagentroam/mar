import type { SessionModelMessage as ModelMessage } from '../../session/model-request.js';
import { providerToolCallId, providerToolName } from './projection.js';

export interface NormalizeModelContextInput {
  supportsImages: boolean;
  supportsVideo?: boolean;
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
    // Downgrade both aliases and enqueue a single contextual note at the result.
    // The ordinary user-row barrier keeps that note outside other pending tool pairs.
    const hideVideo =
      input.supportsVideo === false &&
      (source.role === 'provider'
        ? !!callId && providerToolName(source) === 'video_read'
        : (source.role === 'tool_call' || source.role === 'tool') && source.name === 'video_read');
    if (hideVideo && source.role !== 'tool') continue;
    const message = hideVideo ? videoNote(source) : stripUnsupportedImages(source, input);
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

function videoNote(message: ModelMessage): ModelMessage {
  const clip = message.media?.find((m) => m.type === 'video_segment');
  return {
    role: 'user',
    contextKind: 'contextual',
    content: clip
      ? `Previous video observation (${clip.startSeconds}–${clip.endSeconds}s) omitted. Use a video-capable model to inspect it again.`
      : 'Previous video tool result omitted. Use a video-capable model to reopen the file.'
  };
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

import {
  conversationRuntimeSummarySchema,
  type Conversation,
  type ConversationRuntimeSummary,
  type ConversationSummary
} from '@myagentroam/protocol';

/** Join authorized runtime responses to Server-owned presentation fields, never to credentials. */
export type ReadConversationItem = (
  userId: number,
  nodeId: string,
  conversationId: string
) => Promise<Conversation | null>;

export function displaySummary(
  runtime: ConversationRuntimeSummary,
  item: Conversation | null
): ConversationSummary {
  if (!item || item.nodeId !== runtime.nodeId || item.id !== runtime.id)
    throw new Error('CONVERSATION_DIRECTORY_NOT_FOUND');
  const { title, titleSource, pinnedAt, projectId, agentCollaboration, directoryVersion } = item;
  return {
    ...runtime,
    title,
    titleSource,
    pinnedAt,
    projectId,
    agentCollaboration,
    directoryVersion
  };
}

export async function presentConversationResponse(
  read: ReadConversationItem,
  userId: number,
  target: { nodeId: string; conversationId: string },
  result: unknown
) {
  if (!record(result)) throw new Error('NODE_RESPONSE_INVALID');
  const parsed = conversationRuntimeSummarySchema.safeParse(result.conversation);
  if (
    !parsed.success ||
    parsed.data.nodeId !== target.nodeId ||
    parsed.data.id !== target.conversationId
  )
    throw new Error('NODE_RESPONSE_INVALID');
  const item = await read(userId, target.nodeId, target.conversationId);
  return { ...result, conversation: displaySummary(parsed.data, item) };
}

/** Only snapshots and summary-bearing events need a lookup. Turn deltas pass through. */
export async function presentConversationWatch(
  read: ReadConversationItem,
  userId: number,
  message: object
): Promise<object> {
  if (!record(message) || !record(message.event)) return message;
  const event = message.event;
  if (typeof event.nodeId !== 'string' || typeof event.conversationId !== 'string') return message;
  const target = { nodeId: event.nodeId, conversationId: event.conversationId };
  if (event.type === 'watch.conversation.snapshot') {
    return {
      ...message,
      event: {
        ...event,
        payload: await presentConversationResponse(read, userId, target, event.payload)
      }
    };
  }
  if (
    event.type !== 'watch.conversation.event' ||
    !record(event.event) ||
    !record(event.event.payload)
  )
    return message;
  const payload = event.event.payload;
  if (
    payload.kind !== 'configuration' &&
    payload.kind !== 'conversation' &&
    payload.kind !== 'upgrade'
  )
    return message;
  const presented =
    payload.kind === 'upgrade'
      ? {
          ...payload,
          upgrade: await presentConversationResponse(read, userId, target, payload.upgrade)
        }
      : await presentConversationResponse(read, userId, target, payload);
  return { ...message, event: { ...event, event: { ...event.event, payload: presented } } };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

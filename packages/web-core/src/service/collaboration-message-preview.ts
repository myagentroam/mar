import {
  CONVERSATION_INITIAL_SEGMENT_LIMIT,
  CONVERSATION_SEGMENT_PAGE_SIZE,
  conversationPayload
} from '../util/conversation-history.js';
import { parseConversationSegmentPage } from '../util/conversation-segments.js';
import { agentSessionPathId } from '../util/workbench-presentation.js';

export type CollaborationMessagePreview =
  | { readonly kind: 'message'; readonly text: string; readonly at: number | undefined }
  | { readonly kind: 'empty' | 'window-exhausted' };

/** Reads one selected session's preview without owning a Pane or its history/Watch lifecycle. */
export async function readCollaborationMessagePreview(
  request: (path: string, init: RequestInit) => Promise<unknown>,
  nodeId: string,
  sessionId: string,
  signal: AbortSignal
): Promise<CollaborationMessagePreview> {
  let cursor: string | null = null;
  // At most one earlier page: a tool-heavy tail must not turn the inspector into a history crawl.
  for (const limit of [CONVERSATION_INITIAL_SEGMENT_LIMIT, CONVERSATION_SEGMENT_PAGE_SIZE]) {
    signal.throwIfAborted();
    const params = new URLSearchParams({ nodeId, limit: String(limit), unit: 'SEGMENT' });
    if (cursor !== null) params.set('cursor', cursor);
    const response = await request(
      `/api/agent-sessions/${agentSessionPathId(sessionId)}/turns?${params}`,
      {
        signal
      }
    );
    signal.throwIfAborted();
    const page = parseConversationSegmentPage(response);
    if (page === undefined || page.turns.some((turn) => turn.sessionId !== sessionId))
      throw new Error('The collaboration message preview did not return the selected history.');

    for (let index = page.turns.length - 1; index >= 0; index--) {
      const turn = page.turns[index]!;
      for (let itemIndex = turn.items.length - 1; itemIndex >= 0; itemIndex--) {
        const item = turn.items[itemIndex]!;
        if (item.kind !== 'assistant_message' || item.parentItemId != null) continue;
        const text = conversationPayload(item.payload)?.text;
        if (typeof text !== 'string' || !text.trim()) continue;
        const at = [item.startedAt, item.completedAt, turn.startedAt, turn.completedAt].find(
          (value): value is number => typeof value === 'number' && value > 0 && value <= 8.64e15
        );
        return { kind: 'message', text, at };
      }
    }
    cursor = page.nextCursor;
    if (cursor === null) return { kind: 'empty' };
  }
  return { kind: 'window-exhausted' };
}

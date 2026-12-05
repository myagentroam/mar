import { createConversationProjectionService } from '../../../src/service/conversation-projection-service.js';
import { createConversationScrollService } from '../../../src/service/conversation-scroll-service.js';
import { limitConversationHistory } from '../../../src/util/conversation-history.js';

export function conversationProjectionFixture(turns: unknown, nextCursor: unknown) {
  return createConversationProjectionService({
    turns: turns as never,
    nextCursor: nextCursor as never,
    onRecentWindowOverflow: () => undefined,
    limitHistory: limitConversationHistory
  });
}

export function pagingAnchor(element?: HTMLElement): () => () => void {
  const scroll = createConversationScrollService();
  scroll.setElement(
    element === undefined
      ? undefined
      : Object.assign(element, {
          ownerDocument: { elementFromPoint: () => null },
          getBoundingClientRect: () => ({ top: 0, left: 0, width: 100, height: 100 })
        })
  );
  return scroll.capturePrependAnchor;
}

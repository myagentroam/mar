import { createConversationProjectionService } from '../../../src/service/conversation-projection-service.js';
import { createConversationScrollService } from '../../../src/service/conversation-scroll-service.js';
import { limitConversationHistory } from '../../../src/util/conversation-history.js';

export function conversationProjectionFixture(turns: unknown, nextCursor: unknown) {
  const state = turns as { value: import('../../../src/model/workbench.js').ConversationTurn[] };
  const boundary = nextCursor as { value: string | null };
  return createConversationProjectionService({
    currentWindow: () => ({ turns: state.value, nextCursor: boundary.value }),
    publishWindow: (page) => {
      state.value = [...page.turns];
      boundary.value = page.nextCursor;
    },
    onRecentWindowOverflow: () => undefined,
    limitHistory: limitConversationHistory
  });
}

/** Geometry fixture: the visible element can move independently of total scroll height. */
export function pagingAnchor(
  element?: { scrollTop: number; readonly scrollHeight: number },
  anchorOffset?: () => number | undefined
): () => () => void {
  const scroll = createConversationScrollService();
  if (element !== undefined) {
    const anchor = {
      getBoundingClientRect: () => ({ top: (anchorOffset?.() ?? 0) - element.scrollTop })
    };
    scroll.setElement(
      Object.assign(element, {
        ownerDocument: { elementFromPoint: () => (anchorOffset?.() === undefined ? null : anchor) },
        contains: (candidate: unknown) => candidate === anchor && anchorOffset?.() !== undefined,
        getBoundingClientRect: () => ({ top: 0, left: 0, width: 100, height: 100 })
      }) as unknown as HTMLElement
    );
  }
  return scroll.capturePrependAnchor;
}

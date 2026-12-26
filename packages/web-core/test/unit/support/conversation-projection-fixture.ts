import { vi } from 'vitest';
import { createConversationProjectionService } from '../../../src/service/conversation-projection-service.js';
import type { ConversationTurn } from '../../../src/model/workbench.js';

export function turn(status = 'RUNNING'): ConversationTurn {
  return {
    id: 'turn-1',
    sessionId: 'session-1',
    runId: 'run-1',
    status,
    items: []
  };
}

export function state(initial: ConversationTurn[] = [turn()], onRecentWindowOverflow = vi.fn()) {
  const turns = { value: initial };
  const nextCursor = { value: null as string | null };
  const controller = createConversationProjectionService({
    currentWindow: () => ({ turns: turns.value, nextCursor: nextCursor.value }),
    publishWindow: (page) => {
      turns.value = [...page.turns];
      nextCursor.value = page.nextCursor;
    },
    onRecentWindowOverflow,
    limitHistory: (values) => [...values]
  });
  return { turns, nextCursor, controller };
}

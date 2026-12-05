import type { Ref } from 'vue';
import type { ConversationTurn, ConversationTurnPage } from '../model/workbench.js';

interface ConversationWindow {
  readonly turns: readonly ConversationTurn[];
  readonly nextCursor: string | null;
}

export type ConversationSnapshotMode = 'initial' | 'refresh' | 'reset';

export function createWorkbenchConversationSnapshotService(options: {
  readonly selectedSessionId: Readonly<Ref<string | undefined>>;
  readonly replaceCurrent: (page: ConversationTurnPage) => boolean;
  readonly mergeCurrent: (page: ConversationTurnPage) => boolean;
  readonly reconcileInitial: (page: ConversationTurnPage) => boolean | undefined;
  readonly resetCurrent?: (mode: 'initial' | 'reset') => void;
  readonly currentWindow: () => ConversationWindow;
  readonly replaceCached: (sessionId: string, page: ConversationWindow) => void;
}) {
  function apply(
    sessionId: string,
    page: ConversationTurnPage,
    mode: ConversationSnapshotMode = 'initial'
  ): boolean {
    if (sessionId !== options.selectedSessionId.value) {
      options.replaceCached(sessionId, page);
      return false;
    }
    let changed = mode === 'initial' ? options.reconcileInitial(page) : undefined;
    if (changed === undefined) {
      if (mode !== 'refresh') options.resetCurrent?.(mode);
      changed = mode === 'refresh' ? options.mergeCurrent(page) : options.replaceCurrent(page);
    }
    options.replaceCached(sessionId, { ...page, ...options.currentWindow() });
    return changed;
  }

  return { apply };
}

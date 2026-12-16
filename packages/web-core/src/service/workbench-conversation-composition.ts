import type { Ref } from 'vue';
import type { ConversationTurn, ConversationTurnPage } from '../model/workbench.js';
import type {
  ConversationSnapshotMode,
  ConversationWindow,
  createConversationProjectionService
} from './conversation-projection-service.js';
import { createWorkbenchConversationPagingService } from './workbench-conversation-paging-service.js';

type PagingOptions = Parameters<typeof createWorkbenchConversationPagingService>[0];

/** Connects the projection, cache and paging owners; a reset invalidates old reads before replacement. */
export function createWorkbenchConversationComposition(
  options: Pick<
    PagingOptions,
    | 'workspaceTarget'
    | 'selectedSessionId'
    | 'nextCursor'
    | 'loadingOlder'
    | 'capturePrependAnchor'
    | 'pageSize'
    | 'recentSegmentWindowSize'
    | 'request'
    | 'sessionPathId'
    | 'notice'
    | 'errorMessage'
  > & {
    readonly turns: Readonly<Ref<readonly ConversationTurn[]>>;
    readonly projection: ReturnType<typeof createConversationProjectionService>;
    readonly commitCached: (sessionId: string, window: ConversationWindow) => void;
    readonly onPrunedHistory?: (pruned: boolean) => void;
  }
) {
  const { projection, turns, commitCached, ...pagingOptions } = options;
  function rebaseConversation(): void {
    paging.resetWindow();
    projection.resetHistory();
    options.onPrunedHistory?.(false);
  }
  function applyWatchSnapshot(
    sessionId: string,
    page: ConversationTurnPage,
    mode: ConversationSnapshotMode = 'initial'
  ) {
    if (sessionId !== options.selectedSessionId.value) return { accepted: false, changed: false };
    const first = turns.value[0]?.id;
    const cursor = options.nextCursor.value;
    if (mode === 'reset') paging.resetWindow();
    const result = projection.applySnapshot(page, mode);
    if (result.accepted) {
      if (page.pruned === true) options.onPrunedHistory?.(true);
      else if (mode === 'reset') options.onPrunedHistory?.(false);
    }
    if (
      result.accepted &&
      mode !== 'reset' &&
      (turns.value[0]?.id !== first || options.nextCursor.value !== cursor)
    )
      paging.resetWindow();
    return result;
  }
  const paging = createWorkbenchConversationPagingService({
    ...pagingOptions,
    replaceRecent: (page) => {
      if (page.pruned === true) options.onPrunedHistory?.(true);
      return projection.replaceRecent(page);
    },
    mergeOlderPage: (page) => {
      if (page.pruned === true) options.onPrunedHistory?.(true);
      projection.mergeOlderPage(page);
    },
    recoverWindow: projection.recoverWindow,
    oldestSegmentId: () => turns.value[0]?.id
  });
  projection.onWindowCommit((window) => {
    const sessionId = options.selectedSessionId.value;
    if (sessionId !== undefined) commitCached(sessionId, window);
  });
  return {
    applyWatchSnapshot,
    applySnapshot: (
      sessionId: string,
      page: ConversationTurnPage,
      mode?: ConversationSnapshotMode
    ) => applyWatchSnapshot(sessionId, page, mode).changed,
    paging,
    rebaseConversation
  };
}

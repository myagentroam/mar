import type { MessageFeedback } from '../model/message-feedback.js';
import type { WorkspaceTarget } from '../model/workbench.js';
import { nextTick, ref, watch, type Ref } from 'vue';
import type { ConversationSegmentPage, ConversationTurnPage } from '../model/workbench.js';
import { translate } from './locale-preference-service.js';
import { segmentPageAsTurnPage } from '../util/conversation-segments.js';
import { ApiError, errorCode } from '../util/api-error.js';
import type { ConversationCursorRecovery } from './conversation-projection-service.js';

/** Owns HTTP requests and the reading anchor; only projection callbacks can commit a window. */
export function createWorkbenchConversationPagingService(options: {
  readonly workspaceTarget: Readonly<Ref<WorkspaceTarget | undefined>>;
  readonly selectedSessionId: Readonly<Ref<string | undefined>>;
  readonly nextCursor: Readonly<Ref<string | null>>;
  readonly oldestSegmentId?: () => string | undefined;
  readonly loadingOlder: Ref<boolean>;
  readonly capturePrependAnchor: () => () => void;
  readonly pageSize: number;
  readonly recentSegmentWindowSize: number;
  readonly onPrunedHistory?: (pruned: boolean) => void;
  readonly replaceRecent: (page: ConversationTurnPage) => boolean | void;
  readonly mergeOlderPage: (page: ConversationTurnPage) => void;
  readonly recoverWindow: (page: ConversationTurnPage) => ConversationCursorRecovery;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly sessionPathId: (sessionId: string) => string;
  readonly notice: MessageFeedback;
  readonly errorMessage: (error: unknown) => string;
}) {
  let refreshingRecent = false;
  let refreshQueued = false;
  let windowRevision = 0;
  const olderHistoryError = ref('');
  function acceptPageMetadata(page: ConversationTurnPage, revision: number): void {
    if (revision === windowRevision && page.pruned === true) options.onPrunedHistory?.(true);
  }
  function resetWindow(): void {
    windowRevision += 1;
    refreshingRecent = false;
    refreshQueued = false;
    options.loadingOlder.value = false;
    olderHistoryError.value = '';
  }
  watch([options.workspaceTarget, options.selectedSessionId], resetWindow, { flush: 'sync' });
  async function loadOlderConversationTurns(): Promise<void> {
    await loadOlderPage(options.pageSize);
  }

  async function loadOlderPage(limit: number): Promise<void> {
    const nodeId = options.workspaceTarget.value?.nodeId;
    const sessionId = options.selectedSessionId.value;
    const cursor = options.nextCursor.value;
    if (
      nodeId === undefined ||
      sessionId === undefined ||
      cursor === null ||
      options.loadingOlder.value ||
      refreshingRecent
    )
      return;
    const revision = windowRevision;
    const current = () => revision === windowRevision;
    const boundary = () => [options.nextCursor.value, options.oldestSegmentId?.()] as const;
    let [expectedCursor, expectedHead] = boundary();
    let retry: Extract<ConversationCursorRecovery, { outcome: 'retry' }> | undefined;
    const matchesBoundary = () =>
      current() &&
      options.nextCursor.value === expectedCursor &&
      options.oldestSegmentId?.() === expectedHead &&
      (retry?.isCurrent() ?? true);
    options.loadingOlder.value = true;
    olderHistoryError.value = '';
    try {
      let page: ConversationTurnPage;
      try {
        page = await requestOlderPage(nodeId, sessionId, limit, cursor);
      } catch (error) {
        if (errorCode(error) !== 'EVENT_CURSOR_INVALID') throw error;
        if (!matchesBoundary()) return;
        const recovery = await requestRecentPage(nodeId, sessionId);
        if (!matchesBoundary()) return;
        const restoreAnchor = options.capturePrependAnchor();
        const result = options.recoverWindow(recovery);
        if (result.outcome === 'stale')
          throw new ApiError(
            'EVENT_CURSOR_INVALID',
            'The recovered history window is out of date.'
          );
        if (!current()) return;
        acceptPageMetadata(recovery, revision);
        [expectedCursor, expectedHead] = boundary();
        if (result.outcome === 'retry') retry = result;
        await nextTick();
        if (!matchesBoundary()) return;
        restoreAnchor();
        if (result.outcome !== 'retry') return;
        page = await requestOlderPage(nodeId, sessionId, limit, result.cursor);
      }
      if (!matchesBoundary()) return;
      const restoreAnchor = options.capturePrependAnchor();
      (retry?.applyPage ?? options.mergeOlderPage)(page);
      acceptPageMetadata(page, revision);
      await nextTick();
      if (current()) restoreAnchor();
    } catch (error) {
      if (matchesBoundary())
        olderHistoryError.value = translate(
          'generated.workbenchConversationPagingService.unableToLoadEarlierConversationHistory',
          { value0: options.errorMessage(error) }
        );
    } finally {
      if (current()) options.loadingOlder.value = false;
    }
  }

  async function requestOlderPage(
    nodeId: string,
    sessionId: string,
    limit: number,
    cursor: string
  ): Promise<ConversationTurnPage> {
    const response = await options.request<ConversationTurnPage | ConversationSegmentPage>(
      `/api/agent-sessions/${options.sessionPathId(sessionId)}/turns?nodeId=${encodeURIComponent(nodeId)}&limit=${limit}&cursor=${encodeURIComponent(cursor)}&unit=SEGMENT`
    );
    return segmentPageAsTurnPage(response);
  }

  async function requestRecentPage(
    nodeId: string,
    sessionId: string
  ): Promise<ConversationTurnPage> {
    const response = await options.request<ConversationTurnPage | ConversationSegmentPage>(
      `/api/agent-sessions/${options.sessionPathId(sessionId)}/turns?nodeId=${encodeURIComponent(nodeId)}&limit=${options.recentSegmentWindowSize}&unit=SEGMENT`
    );
    return segmentPageAsTurnPage(response);
  }

  async function refreshRecentConversationTurns(): Promise<void> {
    const nodeId = options.workspaceTarget.value?.nodeId;
    const sessionId = options.selectedSessionId.value;
    if (nodeId === undefined || sessionId === undefined) return;
    if (refreshingRecent) {
      refreshQueued = true;
      return;
    }
    refreshingRecent = true;
    let revision = windowRevision;
    try {
      do {
        refreshQueued = false;
        revision = ++windowRevision;
        options.loadingOlder.value = false;
        olderHistoryError.value = '';
        const page = await requestRecentPage(nodeId, sessionId);
        if (windowRevision !== revision) return;
        if (!refreshQueued && options.replaceRecent(page) !== false)
          acceptPageMetadata(page, revision);
      } while (refreshQueued);
    } catch {
      // Keep the expanded window and its cursor intact; retry on a later new Turn or session open.
    } finally {
      if (windowRevision === revision) refreshingRecent = false;
    }
  }

  return {
    resetWindow,
    olderHistoryError,
    loadOlderConversationTurns,
    refreshRecentConversationTurns
  };
}

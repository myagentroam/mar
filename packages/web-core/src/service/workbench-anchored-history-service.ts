import { sessionHistoryWindowSchema, type SessionHistoryWindow } from '@myagentroam/protocol';
import {
  computed,
  getCurrentScope,
  nextTick,
  onScopeDispose,
  ref,
  shallowRef,
  watch,
  type Ref
} from 'vue';
import type {
  ConversationHistoryAnchor,
  ConversationHistoryReadingAnchor,
  ConversationHistoryReadingSnapshot,
  ConversationTurn,
  WorkspaceTarget
} from '../model/workbench.js';
import { conversationSegmentsAsTurns } from '../util/conversation-segments.js';
import { displayConversationItem } from '../util/conversation-domain.js';
import {
  conversationHistoryFits,
  limitConversationSegmentText
} from '../util/conversation-history.js';
import { ApiError, errorCode } from '../util/api-error.js';
import type { createConversationScrollService } from './conversation-scroll-service.js';

export type ConversationHistoryTarget = ConversationHistoryAnchor | { readonly messageRef: string };

export interface SessionOpenMessage {
  readonly anchor: ConversationHistoryTarget;
  readonly match?: string;
  readonly isCurrent?: () => boolean;
}

type Direction = 'older' | 'newer';
type ReadingWindow = ConversationHistoryReadingSnapshot['window'];

function anchorNotFound(): ApiError {
  return new ApiError(
    'SESSION_HISTORY_ANCHOR_NOT_FOUND',
    'The matched message is no longer available.'
  );
}

function displayTurns(segments: SessionHistoryWindow['segments']): readonly ConversationTurn[] {
  return conversationSegmentsAsTurns(segments)
    .map((turn) =>
      limitConversationSegmentText({
        ...turn,
        items: turn.items.filter((item) => displayConversationItem(item, turn.runId))
      })
    )
    .filter((turn) => turn.items.length > 0);
}

/** Owns the anchored window and its reading snapshot; the ordinary projection stays live. */
export function createWorkbenchAnchoredHistory(options: {
  readonly workspaceTarget: Readonly<Ref<WorkspaceTarget | undefined>>;
  readonly sessionId: Readonly<Ref<string | undefined>>;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly sessionPathId: (id: string) => string;
  readonly scroll: Pick<
    ReturnType<typeof createConversationScrollService>,
    | 'setHistoryReading'
    | 'revealHistoryItem'
    | 'captureHistoryPosition'
    | 'restoreHistoryPosition'
    | 'capturePrependAnchor'
    | 'scrollToLatestAfterLayout'
  >;
  readonly clearCachedReading: () => void;
  readonly refreshLatest: () => Promise<void>;
  readonly errorMessage: (error: unknown) => string;
}) {
  const scope = getCurrentScope();
  const window = shallowRef<ReadingWindow>();
  const restoringEntry = ref<string>();
  const anchor = shallowRef<ConversationHistoryReadingAnchor>();
  const paging = ref<Record<Direction, boolean>>({ older: false, newer: false });
  const errors = ref<Record<Direction, string>>({ older: '', newer: '' });
  const reading = computed(() => window.value !== undefined);
  const cacheable = computed(
    () => window.value !== undefined && conversationHistoryFits(window.value.turns)
  );
  let revision = 0;
  let pendingReveal: (WorkspaceTarget & { sessionId: string; invalidated: boolean }) | undefined;
  const requests = new Map<Direction, AbortController>();

  function cancelPaging() {
    for (const request of requests.values()) request.abort();
    requests.clear();
    paging.value = { older: false, newer: false };
  }

  function reset() {
    revision++;
    cancelPaging();
    if (reading.value) options.scroll.setHistoryReading(false);
    window.value = undefined;
    restoringEntry.value = undefined;
    anchor.value = undefined;
    errors.value = { older: '', newer: '' };
  }
  watch(
    [
      () => options.workspaceTarget.value?.nodeId,
      () => options.workspaceTarget.value?.workspaceId,
      options.sessionId
    ],
    reset,
    { flush: 'sync' }
  );
  if (scope !== undefined) onScopeDispose(reset);

  function current(version: number) {
    return scope?.active !== false && revision === version;
  }

  function enter(nextAnchor: ConversationHistoryReadingAnchor, nextWindow: ReadingWindow): number {
    const version = ++revision;
    cancelPaging();
    options.scroll.setHistoryReading(true);
    errors.value = { older: '', newer: '' };
    restoringEntry.value = undefined;
    anchor.value = nextAnchor;
    window.value = nextWindow;
    return version;
  }

  function capture(): ConversationHistoryReadingSnapshot | undefined {
    if (!window.value || !anchor.value || !cacheable.value) return undefined;
    // Keep the whole contiguous window or none of it, so its two cursors remain valid.
    return {
      window: window.value,
      anchor: anchor.value,
      position: options.scroll.captureHistoryPosition()
    };
  }

  function restore(snapshot: ConversationHistoryReadingSnapshot): () => void {
    const version = enter(snapshot.anchor, snapshot.window);
    // The saved reader can be far outside the window around the original hit.
    restoringEntry.value = snapshot.position?.entry?.key;
    return () => {
      if (!current(version)) return;
      if (snapshot.position === undefined) options.scroll.revealHistoryItem(snapshot.anchor, false);
      else options.scroll.restoreHistoryPosition(snapshot.position);
      restoringEntry.value = undefined;
    };
  }

  function discard(): boolean {
    const workspace = options.workspaceTarget.value;
    // Selection changes must allow a prepared cross-session hit to hand off; a history reset
    // for that hit's target must not let its pre-reset response reenter the reader.
    if (
      pendingReveal !== undefined &&
      pendingReveal.nodeId === workspace?.nodeId &&
      pendingReveal.workspaceId === workspace.workspaceId &&
      pendingReveal.sessionId === options.sessionId.value
    ) {
      pendingReveal.invalidated = true;
      pendingReveal = undefined;
    }
    const wasReading = reading.value;
    reset();
    options.clearCachedReading();
    return wasReading;
  }

  async function read(
    target: WorkspaceTarget,
    sessionId: string,
    select: ConversationHistoryTarget | { readonly cursor: string },
    signal?: AbortSignal
  ) {
    const id = options.sessionPathId(sessionId);
    const query = new URLSearchParams({ ...target, ...select });
    const response = await options.request<unknown>(
      `/api/agent-sessions/${id}/history/window?${query}`,
      signal === undefined ? undefined : { signal }
    );
    const page = sessionHistoryWindowSchema.safeParse(response);
    if (!page.success || page.data.segments.some((segment) => segment.sessionId !== sessionId))
      throw new ApiError('NODE_RESPONSE_INVALID', 'The Node returned an invalid history window.');
    return page.data;
  }

  // Resolve the hit before navigation. An expired hit must not replace the current reading window.
  async function prepare(
    workspace: WorkspaceTarget,
    sessionId: string,
    target: ConversationHistoryTarget,
    match?: string
  ) {
    const preparation = { ...workspace, sessionId, invalidated: false };
    pendingReveal = preparation;
    try {
      const page = await read(workspace, sessionId, target);
      if (preparation.invalidated) throw anchorNotFound();
      const resolved = 'messageRef' in target ? page.anchor : target;
      const turns = displayTurns(page.segments);
      if (
        resolved === undefined ||
        !turns.some(
          (turn) =>
            turn.id === resolved.segmentId && turn.items.some((item) => item.id === resolved.itemId)
        )
      )
        throw anchorNotFound();
      // Presentation context follows the resolved message, not the history-window request.
      const readingAnchor = match === undefined ? resolved : { ...resolved, match };
      return async (isCurrent: () => boolean) => {
        if (preparation.invalidated) throw anchorNotFound();
        if (pendingReveal !== preparation) return;
        pendingReveal = undefined;
        const version = enter(readingAnchor, {
          beforeCursor: page.beforeCursor,
          afterCursor: page.afterCursor,
          turns
        });
        await nextTick();
        if (current(version) && isCurrent()) options.scroll.revealHistoryItem(resolved);
      };
    } catch (error) {
      if (pendingReveal === preparation) pendingReveal = undefined;
      throw error;
    }
  }

  async function load(direction: Direction) {
    const previous = window.value;
    const cursor = direction === 'older' ? previous?.beforeCursor : previous?.afterCursor;
    if (!previous || !cursor || paging.value[direction]) return;
    const version = revision;
    paging.value[direction] = true;
    errors.value[direction] = '';
    const controller = new AbortController();
    requests.set(direction, controller);
    try {
      const page = await read(
        options.workspaceTarget.value!,
        options.sessionId.value!,
        { cursor },
        controller.signal
      );
      if (!current(version)) return;
      // Merge into the current window, which may already contain the opposite boundary's page.
      const displayed = window.value!;
      const nextCursor = direction === 'older' ? page.beforeCursor : page.afterCursor;
      const loaded = new Set(displayed.turns.map((turn) => turn.id));
      if (nextCursor === cursor || page.segments.some(({ id }) => loaded.has(id)))
        throw new ApiError('EVENT_CURSOR_INVALID', 'The history boundary has changed.');
      const turns = displayTurns(page.segments);
      const restore = direction === 'older' ? options.scroll.capturePrependAnchor() : undefined;
      window.value =
        direction === 'older'
          ? {
              ...displayed,
              beforeCursor: page.beforeCursor,
              turns: [...turns, ...displayed.turns]
            }
          : {
              ...displayed,
              afterCursor: page.afterCursor,
              turns: [...displayed.turns, ...turns]
            };
      await nextTick();
      if (current(version)) restore?.();
    } catch (error) {
      if (current(version)) {
        if (errorCode(error) === 'EVENT_CURSOR_INVALID') await latest();
        else errors.value[direction] = options.errorMessage(error);
      }
    } finally {
      if (current(version)) {
        requests.delete(direction);
        paging.value[direction] = false;
      }
    }
  }

  async function latest() {
    if (!reading.value) return;
    discard();
    const version = revision;
    const scrolling = options.scroll.scrollToLatestAfterLayout(() => current(version));
    await options.refreshLatest();
    await scrolling;
  }

  function captureReturnToLatest() {
    if (!reading.value) return undefined;
    const version = revision;
    return () => {
      if (current(version)) void latest();
    };
  }

  return {
    anchor,
    restoringEntry,
    reading,
    turns: computed(() => window.value?.turns),
    hasOlder: computed(() => Boolean(window.value?.beforeCursor)),
    hasNewer: computed(() => Boolean(window.value?.afterCursor)),
    loadingOlder: computed(() => paging.value.older),
    loadingNewer: computed(() => paging.value.newer),
    olderError: computed(() => errors.value.older),
    newerError: computed(() => errors.value.newer),
    prepare,
    reset,
    capture,
    restore,
    discard,
    loadOlder: () => load('older'),
    loadNewer: () => load('newer'),
    captureReturnToLatest,
    latest
  };
}

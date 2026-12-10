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
import type { ConversationTurn, WorkspaceTarget } from '../model/workbench.js';
import { conversationSegmentsAsTurns } from '../util/conversation-segments.js';
import { displayConversationItem } from '../util/conversation-domain.js';
import { limitConversationSegmentText } from '../util/conversation-history.js';
import { ApiError } from '../util/api-error.js';
import type { createConversationScrollService } from './conversation-scroll-service.js';

export interface ConversationHistoryAnchor {
  readonly segmentId: string;
  readonly itemId: string;
}
export type ConversationHistoryTarget = ConversationHistoryAnchor | { readonly messageRef: string };

type Direction = 'older' | 'newer';
type ReadingWindow = Pick<SessionHistoryWindow, 'beforeCursor' | 'afterCursor'> & {
  readonly turns: readonly ConversationTurn[];
};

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

/** Owns the transient reading window. The ordinary conversation projection remains the live tail. */
export function createWorkbenchAnchoredHistory(options: {
  readonly workspaceTarget: Readonly<Ref<WorkspaceTarget | undefined>>;
  readonly sessionId: Readonly<Ref<string | undefined>>;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly sessionPathId: (id: string) => string;
  readonly scroll: Pick<
    ReturnType<typeof createConversationScrollService>,
    'setHistoryReading' | 'revealHistoryItem' | 'capturePrependAnchor' | 'scrollToLatestAfterLayout'
  >;
  readonly refreshLatest: () => Promise<void>;
  readonly errorMessage: (error: unknown) => string;
}) {
  const scope = getCurrentScope();
  const window = shallowRef<ReadingWindow>();
  const anchor = shallowRef<ConversationHistoryAnchor>();
  const paging = ref<Record<Direction, boolean>>({ older: false, newer: false });
  const errors = ref<Record<Direction, string>>({ older: '', newer: '' });
  const reading = computed(() => window.value !== undefined);
  let revision = 0;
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
    target: ConversationHistoryTarget
  ) {
    const page = await read(workspace, sessionId, target);
    const resolved = 'messageRef' in target ? page.anchor : target;
    const turns = displayTurns(page.segments);
    if (
      resolved === undefined ||
      !turns.some(
        (turn) =>
          turn.id === resolved.segmentId && turn.items.some((item) => item.id === resolved.itemId)
      )
    )
      throw new ApiError(
        'SESSION_HISTORY_ANCHOR_NOT_FOUND',
        'The matched message is no longer available.'
      );
    return async (isCurrent: () => boolean) => {
      const version = ++revision;
      cancelPaging();
      options.scroll.setHistoryReading(true);
      errors.value = { older: '', newer: '' };
      anchor.value = resolved;
      window.value = {
        beforeCursor: page.beforeCursor,
        afterCursor: page.afterCursor,
        turns
      };
      await nextTick();
      if (current(version) && isCurrent()) options.scroll.revealHistoryItem(resolved);
    };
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
      if (current(version)) errors.value[direction] = options.errorMessage(error);
    } finally {
      if (current(version)) {
        requests.delete(direction);
        paging.value[direction] = false;
      }
    }
  }

  async function latest() {
    if (!reading.value) return;
    reset();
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
    loadOlder: () => load('older'),
    loadNewer: () => load('newer'),
    captureReturnToLatest,
    latest
  };
}

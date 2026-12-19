import {
  historySearchHitKey,
  newestHistoryHitFirst,
  sessionHistorySearchPageSchema,
  type SessionHistorySearchHit
} from '@myagentroam/protocol';
import { readonly, ref, shallowRef, watch, type Ref } from 'vue';
import type { WorkspaceTarget } from '../model/workbench.js';
import { ApiError } from '../util/api-error.js';
import type { ScopedHttpService } from './scoped-http-service.js';

export const WORKSPACE_HISTORY_SEARCH_DISPLAY_LIMIT = 100;
export type WorkspaceHistorySearchScope = 'session' | 'workspace';
type SearchTarget = WorkspaceTarget & { readonly sessionId?: string };

/** Owns one range's history search state; transport and batch merging are identical for both ranges. */
export function createWorkspaceSessionHistorySearchService(options: {
  readonly http: ScopedHttpService;
  readonly workspace: Readonly<Ref<WorkspaceTarget | undefined>>;
  readonly ready: Readonly<Ref<boolean>>;
  readonly supported?: Readonly<Ref<boolean>>;
  readonly sessionId?: Readonly<Ref<string | undefined>>;
}) {
  const searchQuery = ref('');
  const hasSearched = ref(false);
  const matches = shallowRef<readonly SessionHistorySearchHit[]>([]);
  const nextCursor = ref<string | null>(null);
  const loading = ref(false);
  const loadingMore = ref(false);
  const scanning = ref(false);
  const truncated = ref(false);
  const error = shallowRef<unknown>();
  const loadMoreError = shallowRef<unknown>();
  let generation = 0;
  let active:
    | {
        target: SearchTarget;
        query: string;
        id: string;
        controller: AbortController;
      }
    | undefined;

  function cancelScan(): void {
    const previous = active;
    active = undefined;
    scanning.value = false;
    if (!previous) return;
    previous.controller.abort();
    // The Node can already be scanning even if no response has reached this browser yet.
    void requestPage(previous.target, previous.query, {
      scan: { id: previous.id, cancel: true }
    }).catch(() => undefined); // A disconnected client leaves only the short Node lease.
  }

  function setSearchQuery(value: string): void {
    if (searchQuery.value === value) return;
    clearResults(value);
  }

  function reset(): void {
    clearResults('');
  }

  function interrupt(): void {
    generation += 1;
    cancelScan();
    loading.value = false;
    loadingMore.value = false;
  }

  function clearResults(query: string): void {
    interrupt();
    searchQuery.value = query;
    hasSearched.value = false;
    matches.value = [];
    nextCursor.value = null;
    truncated.value = false;
    error.value = undefined;
    loadMoreError.value = undefined;
  }

  function requestIsCurrent(
    requestGeneration: number,
    target: SearchTarget,
    query: string
  ): boolean {
    const current = options.workspace.value;
    return (
      requestGeneration === generation &&
      options.ready.value &&
      current?.nodeId === target.nodeId &&
      current.workspaceId === target.workspaceId &&
      options.sessionId?.value === target.sessionId &&
      searchQuery.value === query
    );
  }

  async function requestPage(
    target: SearchTarget,
    query: string,
    optionsInput: {
      cursor?: string;
      scan?: { id: string; offset?: number; cancel?: true };
      signal?: AbortSignal;
    } = {}
  ): Promise<ReturnType<typeof sessionHistorySearchPageSchema.parse>> {
    const { cursor, scan, signal } = optionsInput;
    const sessionPath =
      target.sessionId === undefined ? '' : `/${encodeURIComponent(target.sessionId)}`;
    const result = await options.http.request<unknown>(
      `/api/workspaces/${encodeURIComponent(target.workspaceId)}/session-history${sessionPath}/search`,
      {
        method: 'POST',
        ...(signal === undefined ? {} : { signal }),
        body: JSON.stringify({
          nodeId: target.nodeId,
          query,
          ...(cursor === undefined ? {} : { cursor }),
          ...(scan === undefined ? {} : { scan })
        })
      }
    );
    const parsed = sessionHistorySearchPageSchema.safeParse(result);
    if (
      !parsed.success ||
      (target.sessionId !== undefined &&
        (parsed.data.scan === undefined ||
          parsed.data.matches.some((hit) => hit.sessionId !== target.sessionId)))
    )
      throw new Error('NODE_RESPONSE_INVALID');
    return parsed.data;
  }

  async function search(value: string): Promise<void> {
    const query = value.trim();
    const workspace = options.workspace.value;
    const sessionId = options.sessionId?.value;
    if (
      !options.ready.value ||
      workspace === undefined ||
      (options.sessionId && sessionId === undefined)
    ) {
      return;
    }
    if (query === '') {
      reset();
      return;
    }
    if (query.length > 256) {
      reset();
      error.value = new ApiError(
        'SESSION_HISTORY_INPUT_INVALID',
        'Enter a valid history query or message location.'
      );
      return;
    }

    const requestGeneration = ++generation;
    cancelScan();
    const target = { ...workspace, ...(sessionId === undefined ? {} : { sessionId }) };
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, '0')
    ).join('');
    const scan = { target, query, id, controller: new AbortController() };
    active = scan;
    const refreshing = hasSearched.value && query === searchQuery.value;
    if (query !== searchQuery.value) error.value = undefined;
    searchQuery.value = query;
    if (!refreshing) {
      hasSearched.value = false;
      matches.value = [];
      nextCursor.value = null;
    }
    loading.value = true;
    loadingMore.value = false;
    // Retain a failed read during retry so the Aside can keep the same control and focus.
    loadMoreError.value = undefined;
    try {
      let offset: number | undefined;
      const received = new Map<string, SessionHistorySearchHit>();
      do {
        const page = await requestPage(target, query, {
          signal: scan.controller.signal,
          scan: { id, ...(offset === undefined ? {} : { offset }) }
        });
        if (!requestIsCurrent(requestGeneration, target, query)) return;
        if (!page.scan) {
          if (offset !== undefined) throw new Error('NODE_RESPONSE_INVALID');
          matches.value = [...page.matches];
          nextCursor.value = page.nextCursor;
          truncated.value = false;
          hasSearched.value = true;
          error.value = undefined;
          return;
        }
        if (page.scan.offset !== (offset ?? 0) + page.matches.length)
          throw new Error('NODE_RESPONSE_INVALID');
        nextCursor.value = null;
        for (const hit of page.matches) received.set(historySearchHitKey(hit), hit);
        if (page.matches.length > 0 || page.scan.done) {
          const ordered = [...received.values()].sort(newestHistoryHitFirst);
          if (offset === undefined || !hasSearched.value || loading.value) truncated.value = false;
          // Honor upstream truncation even when it already reduced a whole window to 100 hits.
          truncated.value ||=
            page.scan.truncated === true || ordered.length > WORKSPACE_HISTORY_SEARCH_DISPLAY_LIMIT;
          for (const extra of ordered.slice(WORKSPACE_HISTORY_SEARCH_DISPLAY_LIMIT))
            received.delete(historySearchHitKey(extra));
          matches.value = ordered.slice(0, WORKSPACE_HISTORY_SEARCH_DISPLAY_LIMIT);
          hasSearched.value = true;
          error.value = undefined;
          loading.value = false;
        }
        scanning.value = !page.scan.done;
        if (page.scan.done) return;
        offset = page.scan.offset;
      } while (requestIsCurrent(requestGeneration, target, query));
    } catch (failure) {
      if (!requestIsCurrent(requestGeneration, target, query)) return;
      cancelScan();
      error.value = failure;
    } finally {
      if (requestGeneration === generation) {
        active = undefined;
        scanning.value = false;
        loading.value = false;
      }
    }
  }

  async function loadMore(): Promise<void> {
    if (options.sessionId !== undefined) return; // Scoped search only uses live scan offsets.
    const target = options.workspace.value;
    const query = searchQuery.value;
    const cursor = nextCursor.value;
    if (
      !options.ready.value ||
      target === undefined ||
      query === '' ||
      cursor === null ||
      loading.value ||
      loadingMore.value
    )
      return;

    const requestGeneration = ++generation;
    const targetSnapshot = { ...target };
    // Keep the failed boundary's identity during retry so its button retains focus.
    loadingMore.value = true;
    try {
      const page = await requestPage(targetSnapshot, query, { cursor });
      if (!requestIsCurrent(requestGeneration, targetSnapshot, query)) return;
      if (page.nextCursor === cursor) throw new Error('NODE_RESPONSE_INVALID');
      const known = new Set(matches.value.map(historySearchHitKey));
      const combined = [...matches.value];
      for (const match of page.matches) {
        const key = historySearchHitKey(match);
        if (known.has(key)) continue;
        known.add(key);
        combined.push(match);
      }
      // Legacy cursors preserve their append order. Stop once an extra hit confirms overflow.
      truncated.value = combined.length > WORKSPACE_HISTORY_SEARCH_DISPLAY_LIMIT;
      matches.value = combined.slice(0, WORKSPACE_HISTORY_SEARCH_DISPLAY_LIMIT);
      nextCursor.value = truncated.value ? null : page.nextCursor;
      loadMoreError.value = undefined;
    } catch (failure) {
      if (!requestIsCurrent(requestGeneration, targetSnapshot, query)) return;
      loadMoreError.value = failure;
    } finally {
      if (requestGeneration === generation) loadingMore.value = false;
    }
  }

  watch(
    [() => options.workspace.value?.nodeId, () => options.workspace.value?.workspaceId],
    () => reset(),
    { flush: 'sync' }
  );
  // An offline host pauses work without revoking the current scope or its results.
  const supported = options.supported ?? options.ready;
  watch(
    [options.ready, supported, () => options.sessionId?.value],
    ([ready, available, session], [, wasAvailable, previous]) => {
      if (available && wasAvailable && session === previous) {
        if (!ready) {
          // A live scan has no resumable cursor, even after publishing its first hits.
          if (active)
            error.value = new ApiError(
              'SESSION_HISTORY_SEARCH_INTERRUPTED',
              'The history search was interrupted by a disconnect.'
            );
          interrupt();
        }
        return;
      }
      // Session switches invalidate results, not the term the user was looking for.
      clearResults(options.sessionId === undefined ? '' : searchQuery.value);
    },
    { flush: 'sync' }
  );

  return {
    searchQuery: readonly(searchQuery),
    hasSearched: readonly(hasSearched),
    matches: readonly(matches),
    nextCursor: readonly(nextCursor),
    loading: readonly(loading),
    loadingMore: readonly(loadingMore),
    scanning: readonly(scanning),
    truncated: readonly(truncated),
    error: readonly(error),
    loadMoreError: readonly(loadMoreError),
    ready: options.ready,
    supported,
    setSearchQuery,
    search,
    loadMore,
    reset
  };
}

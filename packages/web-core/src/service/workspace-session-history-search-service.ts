import {
  sessionHistorySearchPageSchema,
  type SessionHistorySearchHit
} from '@myagentroam/protocol';
import { readonly, ref, shallowRef, watch, type Ref } from 'vue';
import type { WorkspaceTarget } from '../model/workbench.js';
import { ApiError } from '../util/api-error.js';
import type { ScopedHttpService } from './scoped-http-service.js';

/** Owns session-history search state for the current exact Workspace, separate from file search/cache. */
export function createWorkspaceSessionHistorySearchService(options: {
  readonly http: ScopedHttpService;
  readonly workspace: Readonly<Ref<WorkspaceTarget | undefined>>;
  readonly ready: Readonly<Ref<boolean>>;
}) {
  const searchQuery = ref('');
  const hasSearched = ref(false);
  const matches = shallowRef<readonly SessionHistorySearchHit[]>([]);
  const nextCursor = ref<string | null>(null);
  const partial = ref(false);
  const loading = ref(false);
  const loadingMore = ref(false);
  const error = shallowRef<unknown>();
  const loadMoreError = shallowRef<unknown>();
  let generation = 0;

  function setSearchQuery(value: string): void {
    if (searchQuery.value === value) return;
    generation += 1;
    searchQuery.value = value;
    hasSearched.value = false;
    matches.value = [];
    nextCursor.value = null;
    partial.value = false;
    loading.value = false;
    loadingMore.value = false;
    error.value = undefined;
    loadMoreError.value = undefined;
  }

  function reset(): void {
    generation += 1;
    searchQuery.value = '';
    hasSearched.value = false;
    matches.value = [];
    nextCursor.value = null;
    partial.value = false;
    loading.value = false;
    loadingMore.value = false;
    error.value = undefined;
    loadMoreError.value = undefined;
  }

  function requestIsCurrent(
    requestGeneration: number,
    target: WorkspaceTarget,
    query: string
  ): boolean {
    const current = options.workspace.value;
    return (
      requestGeneration === generation &&
      options.ready.value &&
      current?.nodeId === target.nodeId &&
      current.workspaceId === target.workspaceId &&
      searchQuery.value === query
    );
  }

  async function requestPage(
    target: WorkspaceTarget,
    query: string,
    cursor?: string
  ): Promise<ReturnType<typeof sessionHistorySearchPageSchema.parse>> {
    const result = await options.http.request<unknown>(
      `/api/workspaces/${encodeURIComponent(target.workspaceId)}/session-history/search`,
      {
        method: 'POST',
        body: JSON.stringify({
          nodeId: target.nodeId,
          query,
          ...(cursor === undefined ? {} : { cursor })
        })
      }
    );
    const parsed = sessionHistorySearchPageSchema.safeParse(result);
    if (!parsed.success) throw new Error('NODE_RESPONSE_INVALID');
    return parsed.data;
  }

  async function search(value: string): Promise<void> {
    const query = value.trim();
    if (!options.ready.value || options.workspace.value === undefined) {
      reset();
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
    const target = { ...options.workspace.value };
    const refreshing = hasSearched.value && query === searchQuery.value;
    searchQuery.value = query;
    if (!refreshing) {
      hasSearched.value = false;
      matches.value = [];
      nextCursor.value = null;
      partial.value = false;
    }
    loading.value = true;
    loadingMore.value = false;
    error.value = undefined;
    loadMoreError.value = undefined;
    try {
      const page = await requestPage(target, query);
      if (!requestIsCurrent(requestGeneration, target, query)) return;
      matches.value = [...page.matches];
      nextCursor.value = page.nextCursor;
      partial.value = page.partial;
      hasSearched.value = true;
    } catch (failure) {
      if (!requestIsCurrent(requestGeneration, target, query)) return;
      error.value = failure;
    } finally {
      if (requestGeneration === generation) loading.value = false;
    }
  }

  async function loadMore(): Promise<void> {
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
    loadingMore.value = true;
    loadMoreError.value = undefined;
    try {
      const page = await requestPage(targetSnapshot, query, cursor);
      if (!requestIsCurrent(requestGeneration, targetSnapshot, query)) return;
      if (page.nextCursor === cursor) throw new Error('NODE_RESPONSE_INVALID');
      const known = new Set(
        matches.value.map((match) => `${match.sessionId}\0${match.segmentId}\0${match.itemId}`)
      );
      matches.value = [
        ...matches.value,
        ...page.matches.filter(
          (match) => !known.has(`${match.sessionId}\0${match.segmentId}\0${match.itemId}`)
        )
      ];
      nextCursor.value = page.nextCursor;
      partial.value = page.partial;
    } catch (failure) {
      if (!requestIsCurrent(requestGeneration, targetSnapshot, query)) return;
      loadMoreError.value = failure;
    } finally {
      if (requestGeneration === generation) loadingMore.value = false;
    }
  }

  watch(
    [
      () => options.workspace.value?.nodeId,
      () => options.workspace.value?.workspaceId,
      options.ready
    ],
    () => reset(),
    { flush: 'sync' }
  );

  return {
    searchQuery: readonly(searchQuery),
    hasSearched: readonly(hasSearched),
    matches: readonly(matches),
    nextCursor: readonly(nextCursor),
    partial: readonly(partial),
    loading: readonly(loading),
    loadingMore: readonly(loadingMore),
    error: readonly(error),
    loadMoreError: readonly(loadMoreError),
    ready: options.ready,
    setSearchQuery,
    search,
    loadMore,
    reset
  };
}

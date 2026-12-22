import { computed, ref, watch, type Ref } from 'vue';
import { serializeComposerTag, type ComposerReference } from '@myagentroam/protocol';
import type { Session } from '../model/workbench.js';
import { sessionTitle } from '../util/session-presentation.js';
import { composerReferenceAtCursor } from '../util/composer-reference-query.js';
import { composerReferenceKey } from '../util/composer-reference.js';
import { normalizeComposerReferences, type FileReferenceEntry } from './file-reference-service.js';

export type ComposerReferenceCandidate =
  | { readonly type: 'file'; readonly key: string; readonly entry: FileReferenceEntry }
  | { readonly type: 'session'; readonly key: string; readonly session: Session };
export type ComposerRangeEdit = (start: number, end: number, text: string) => boolean;

interface FileMatches {
  readonly entries: readonly FileReferenceEntry[];
  readonly nextCursor?: string | null;
  readonly truncated?: boolean;
}
interface FileReferenceSource {
  readonly context: Readonly<Ref<string | undefined>>;
  readonly search: (query: string, signal: AbortSignal) => Promise<FileMatches>;
  readonly ready: () => boolean;
  readonly debounceMs?: number;
}
interface FileReferenceSearchOptions {
  readonly nodeId: Readonly<Ref<string | undefined>>;
  readonly workspaceId: Readonly<Ref<string | undefined>>;
  readonly ready: () => boolean;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly debounceMs?: number;
  readonly sessions?: {
    readonly ready: () => boolean;
    readonly currentSessionId: Readonly<Ref<string | undefined>>;
  };
}

function fileSource(source: FileReferenceSearchOptions | FileReferenceSource): FileReferenceSource {
  if ('search' in source) return source;
  const context = computed(() => {
    const nodeId = source.nodeId.value,
      workspaceId = source.workspaceId.value;
    return nodeId !== undefined && workspaceId !== undefined
      ? JSON.stringify([nodeId, workspaceId])
      : undefined;
  });
  return {
    context,
    ready: source.ready,
    async search(query, signal) {
      const nodeId = source.nodeId.value,
        workspaceId = source.workspaceId.value;
      if (nodeId === undefined || workspaceId === undefined) return { entries: [] };
      const parameters = new URLSearchParams({
        nodeId,
        q: query,
        includeDirectories: 'true',
        limit: '10'
      });
      const result = await source.request<{ files: FileMatches }>(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/files/search?${parameters.toString()}`,
        { signal }
      );
      return result.files;
    }
  };
}

export function createComposerReferenceService(
  input: Ref<string>,
  source?: FileReferenceSearchOptions | FileReferenceSource,
  selected: Ref<readonly ComposerReference[]> = ref([])
) {
  const searchOptions = source && 'workspaceId' in source ? source : undefined;
  const files = source && fileSource(source);
  const open = ref(false);
  const capacityExceeded = ref(false);
  const cursor = ref(input.value.length);
  const entries = ref<readonly FileReferenceEntry[]>([]);
  const sessions = ref<readonly Session[]>([]);
  const selectedIndex = ref(0);
  let selectionMoved = false;
  const activeIndex = computed({
    get: () => selectedIndex.value,
    set: (index: number) => {
      selectedIndex.value = index;
      selectionMoved = true;
    }
  });
  const loading = ref(false);
  const sessionLoading = ref(false);
  const fileError = ref(false);
  const sessionError = ref(false);
  const fileMore = ref(false);
  const sessionMore = ref(false);
  const match = computed(() =>
    composerReferenceAtCursor(input.value, cursor.value, searchOptions?.sessions !== undefined)
  );
  const candidates = computed<readonly ComposerReferenceCandidate[]>(() => [
    ...sessions.value.map((session) => ({
      type: 'session' as const,
      key: `session:${session.id}`,
      session
    })),
    ...entries.value.map((entry) => ({
      type: 'file' as const,
      key: `file:${entry.path}`,
      entry
    }))
  ]);
  let pickerQuery: string | undefined;
  let pickerStart: number | undefined;
  let pickerSessionOnly: boolean | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let searchGeneration = 0;
  let searchKey: string | undefined;
  let searchController: AbortController | undefined;

  function clearResults(): void {
    entries.value = [];
    sessions.value = [];
    fileError.value = false;
    sessionError.value = false;
    fileMore.value = false;
    sessionMore.value = false;
    selectedIndex.value = 0;
    selectionMoved = false;
  }

  function update(nextCursor = input.value.length): void {
    capacityExceeded.value = false;
    cursor.value = nextCursor;
    if (
      match.value?.query !== pickerQuery ||
      match.value?.start !== pickerStart ||
      match.value?.sessionOnly !== pickerSessionOnly
    ) {
      cancelSearch();
      clearResults();
    }
    open.value = match.value !== undefined;
    pickerQuery = match.value?.query;
    pickerStart = match.value?.start;
    pickerSessionOnly = match.value?.sessionOnly;
    if (!open.value) clearResults();
  }

  function close(): void {
    capacityExceeded.value = false;
    cancelSearch();
    open.value = false;
    clearResults();
    pickerQuery = undefined;
    pickerStart = undefined;
    pickerSessionOnly = undefined;
  }

  function cancelSearch(): void {
    if (searchTimer !== undefined) clearTimeout(searchTimer);
    searchController?.abort();
    searchController = undefined;
    searchTimer = undefined;
    searchKey = undefined;
    searchGeneration += 1;
    loading.value = false;
    sessionLoading.value = false;
  }

  function scheduleSearch(): void {
    const currentMatch = match.value;

    const searchFiles =
      files?.ready() === true && !currentMatch?.sessionOnly && !!currentMatch?.query;
    const searchSessions = searchOptions?.sessions?.ready() === true;
    if (
      files === undefined ||
      !open.value ||
      currentMatch === undefined ||
      files.context.value === undefined ||
      (!searchFiles && !searchSessions)
    ) {
      cancelSearch();
      clearResults();
      return;
    }
    const nextSearchKey = JSON.stringify([
      files.context.value,
      currentMatch.query,
      currentMatch.sessionOnly,
      searchFiles,
      searchSessions
    ]);
    if (nextSearchKey === searchKey) return;
    cancelSearch();
    clearResults();
    searchKey = nextSearchKey;
    const generation = searchGeneration;
    const controller = new AbortController();
    searchController = controller;
    loading.value = searchFiles;
    sessionLoading.value = searchSessions;
    searchTimer = setTimeout(() => {
      searchTimer = undefined;
      if (searchFiles) void search(files.search, currentMatch.query, generation, controller.signal);
      const nodeId = searchOptions?.nodeId.value,
        workspaceId = searchOptions?.workspaceId.value;
      if (searchSessions && nodeId !== undefined && workspaceId !== undefined)
        void searchSessionSource(
          nodeId,
          workspaceId,
          currentMatch.query,
          generation,
          controller.signal
        );
    }, source?.debounceMs ?? 120);
  }

  async function search(
    lookup: FileReferenceSource['search'],
    query: string,
    generation: number,
    signal: AbortSignal
  ): Promise<void> {
    try {
      const result = await lookup(query, signal);
      if (generation !== searchGeneration || match.value?.query !== query) return;
      retainSelection(() => {
        entries.value = result.entries.slice(0, 10);
      });
      fileMore.value =
        result.truncated === true || !!result.nextCursor || result.entries.length > 10;
    } catch {
      if (generation === searchGeneration) fileError.value = true;
    } finally {
      if (generation === searchGeneration) loading.value = false;
    }
  }
  function retainSelection(update: () => void): void {
    const key = selectionMoved ? candidates.value[selectedIndex.value]?.key : undefined;
    update();
    const index = candidates.value.findIndex((candidate) => candidate.key === key);
    selectedIndex.value = index < 0 ? 0 : index;
  }

  async function searchSessionSource(
    nodeId: string,
    workspaceId: string,
    query: string,
    generation: number,
    signal: AbortSignal
  ): Promise<void> {
    if (!searchOptions?.sessions) return;
    try {
      const parameters = new URLSearchParams({
        nodeId,
        workspaceId,
        registeredOnly: 'true',
        sessionGroup: 'MAIN',
        limit: '10'
      });
      if (query) parameters.set('query', query);
      const result = await searchOptions.request<{
        sessions: Session[];
        nextCursor: string | null;
      }>(`/api/agent-sessions?${parameters}`, { signal });
      if (
        generation !== searchGeneration ||
        searchOptions.nodeId.value !== nodeId ||
        searchOptions.workspaceId.value !== workspaceId
      )
        return;
      retainSelection(() => {
        sessions.value = result.sessions
          .filter((session) => session.id !== searchOptions.sessions?.currentSessionId.value)
          .slice(0, 10);
      });
      sessionMore.value = !!result.nextCursor || result.sessions.length > 10;
    } catch {
      if (generation === searchGeneration) sessionError.value = true;
    } finally {
      if (generation === searchGeneration) sessionLoading.value = false;
    }
  }

  function selectCandidate(
    candidate: ComposerReferenceCandidate,
    edit: ComposerRangeEdit
  ): boolean {
    const current = match.value;
    if (!open.value || !current || !candidates.value.includes(candidate)) return false;
    const token: ComposerReference =
      candidate.type === 'file'
        ? {
            type: candidate.entry.kind === 'DIRECTORY' ? 'directory' : 'file',
            path: candidate.entry.path,
            label: candidate.entry.name
          }
        : {
            type: 'session',
            sessionId: candidate.session.id,
            label: sessionTitle(candidate.session)
          };
    const key = composerReferenceKey(token);
    const exists = selected.value.some((value) => composerReferenceKey(value) === key);
    if (normalizeComposerReferences([token]).length === 0) return false;
    const next = exists ? selected.value : [...selected.value, token];
    try {
      serializeComposerTag('mar_references', { references: [...next] });
    } catch {
      capacityExceeded.value = true;
      return false;
    }
    if (!edit(current.start, current.end, '')) return false;
    if (!exists) selected.value = next;
    close();
    return true;
  }

  watch(() => [files?.context.value, searchOptions?.sessions?.currentSessionId.value], close, {
    flush: 'sync'
  });

  return {
    open,
    capacityExceeded,
    cursor,
    entries,
    sessions,
    candidates,
    activeIndex,
    loading,
    sessionLoading,
    fileError,
    sessionError,
    fileMore,
    sessionMore,
    match,
    selected,
    remove: (key: string) => {
      selected.value = selected.value.filter((value) => composerReferenceKey(value) !== key);
    },
    clear: () => {
      selected.value = [];
    },
    update,
    close,
    selectCandidate,
    navigate(event: KeyboardEvent) {
      if (
        !open.value ||
        event.shiftKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        !['ArrowDown', 'ArrowUp'].includes(event.key)
      )
        return false;
      const count = candidates.value.length;
      if (!count) return false;
      event.preventDefault();
      activeIndex.value =
        (activeIndex.value + (event.key === 'ArrowDown' ? 1 : -1) + count) % count;
      return true;
    },
    sessionAvailable: () => searchOptions?.sessions?.ready() === true,
    scheduleSearch,
    cancelSearch
  };
}

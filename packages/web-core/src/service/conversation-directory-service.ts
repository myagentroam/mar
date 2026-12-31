import { computed, reactive, ref } from 'vue';
import {
  personalAgentBindingSchema,
  type PersonalAgentBinding,
  type PersonalAgentChange,
  conversationActivityMessageSchema,
  conversationDirectoryMessageSchema,
  conversationDirectoryPageSchema,
  conversationLocationSchema,
  conversationProjectMessageSchema,
  conversationProjectPageSchema,
  conversationProjectSchema,
  type ConversationActivity,
  type Conversation,
  type ConversationLocation,
  type ConversationPinMove,
  type ConversationProject,
  type ConversationSummary
} from '@myagentroam/protocol';

export type ConversationDirectoryScope =
  | { readonly kind: 'search'; readonly query: string }
  | { readonly kind: 'ungrouped' }
  | { readonly kind: 'project'; readonly projectId: string };

export interface ConversationDirectoryRange {
  readonly scope: ConversationDirectoryScope;
  keys: Set<string>;
  nextCursor: string | null;
  loaded: boolean;
  stale: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: unknown;
  generation: number;
}

type PersonalAgentBindingState = PersonalAgentBinding & { autoPreferenceSupported: boolean };

export function conversationDirectoryScopeKey(scope: ConversationDirectoryScope): string {
  return scope.kind === 'project' ? `project:${scope.projectId}` : scope.kind;
}

export function createConversationDirectoryService(options: {
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly pageSize: number;
  readonly onRemoved?: (nodeId: string, conversationId: string) => void;
}) {
  const { pageSize } = options;
  // Ranges own page membership, never copies of a conversation. A location lookup
  // can therefore resolve a selection without inserting it into an unrelated page.
  const ranges = ref(new Map<string, ConversationDirectoryRange>());
  // One transient search range shares the page loader but never advances a normal branch.
  const searchRange = computed(() => ranges.value.get('search'));
  const searchItems = computed(() =>
    searchRange.value ? directoryItems(searchRange.value.scope) : []
  );
  let searchRequest: AbortController | undefined;
  async function searchDirectory(query: string) {
    const previous = searchRange.value;
    if (previous) {
      invalidateRange(previous.scope);
      // Keep the loaded prefix through a refresh, but never show it for a different query.
      if (previous.scope.kind === 'search' && previous.scope.query !== query)
        ranges.value.delete('search');
    }
    if (query) await loadDirectoryPage({ kind: 'search', query });
  }
  const entries = reactive(new Map<string, Conversation>());
  // Directory reads may straddle a connection reset. Keep their metadata but not
  // activity from an earlier Node version domain.
  let readClock = 0;
  let resetAllAt = 0;
  const resetAt = new Map<string, number>();
  // A null push also represents lost access. Only a later authorized read can
  // restore the same version. A confirmed local delete cannot be restored.
  const removed = new Map<string, { version: number; revision: number }>();
  // Only buffer activity while a conversation has no directory entry.
  const pendingActivity = reactive(new Map<string, ConversationActivity>());
  const rangeRevision = ref(0);
  let session = 0;
  const binding = ref<PersonalAgentBindingState>();
  let bindingRequest = 0,
    appliedBindingRequest = 0;
  const personalAgent = computed(() => {
    const item = binding.value?.item;
    return item && findConversation(item.nodeId, item.id);
  });
  // A binding is a separate address, not an extra page or a pin mutation.
  async function readBinding(change?: PersonalAgentChange) {
    const epoch = session,
      request = ++bindingRequest,
      revision = readClock;
    const value = await options.request<unknown>(
      '/api/personal-agent',
      change ? { method: 'PUT', body: JSON.stringify(change) } : undefined
    );
    if (epoch !== session) return;
    const parsed = personalAgentBindingSchema.safeParse(value);
    if (!parsed.success) throw responseInvalid();
    const raw =
      typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
    const next: PersonalAgentBindingState = {
      ...parsed.data,
      autoPreferenceSupported:
        raw !== undefined &&
        Object.prototype.hasOwnProperty.call(raw, 'autoHandle') &&
        typeof raw.autoHandle === 'boolean' &&
        Object.prototype.hasOwnProperty.call(raw, 'autoRevision') &&
        typeof raw.autoRevision === 'number'
    };
    const previous = binding.value;
    // Access can change without a binding revision. On ties, prefer the newer request.
    const preferencesComparable =
      previous?.autoPreferenceSupported === true && next.autoPreferenceSupported;
    const stalePreference =
      previous !== undefined &&
      (preferencesComparable
        ? next.autoRevision < previous.autoRevision ||
          (next.autoRevision === previous.autoRevision && request < appliedBindingRequest)
        : request < appliedBindingRequest);
    if (
      previous &&
      (next.revision < previous.revision ||
        (next.revision === previous.revision && stalePreference))
    )
      return;
    appliedBindingRequest = request;
    if (next.item) applyDirectoryItem(next.item, revision, 'lookup');
    binding.value = next;
    // Only an unchanged binding identifies the now-inaccessible directory item.
    if (next.bound && !next.item && previous?.revision === next.revision && previous.item) {
      const { nodeId, id } = previous.item;
      const cached = findConversation(nodeId, id);
      if (cached) remove(nodeId, id, cached.directoryVersion);
    }
  }
  function refreshBinding() {
    void readBinding().catch(() => {
      /* Keep the directory usable when the binding endpoint is unavailable. */
    });
  }
  async function setPersonalAgent(change: PersonalAgentChange) {
    try {
      await readBinding(change);
    } catch (error) {
      refreshBinding();
      throw error;
    }
  }
  // A draft or a loaded child range can outlive the page containing its project.
  const projectEntries = reactive(new Map<string, ConversationProject>());
  const projectPageIds = ref<string[]>([]);
  const deletedProjectIds = reactive(new Set<string>());
  function findProject(id: string) {
    return projectEntries.get(id);
  }
  const projects = computed(() => projectPageIds.value.map((id) => projectEntries.get(id)!));
  const projectsCursor = ref<string | null>(null);
  const projectsLoaded = ref(false),
    projectsStale = ref(false),
    loadingProjects = ref(false),
    loadingMoreProjects = ref(false);
  const projectsError = ref<unknown>();
  const projectRevision = ref(0);
  function isProjectDeleted(id: string) {
    return deletedProjectIds.has(id);
  }
  function responseInvalid() {
    return new Error('CONVERSATION_RESPONSE_INVALID');
  }
  function findConversation(nodeId: string, id: string) {
    return entries.get(targetKey(nodeId, id));
  }
  function getRange(scope: ConversationDirectoryScope): ConversationDirectoryRange {
    const key = conversationDirectoryScopeKey(scope);
    let range = ranges.value.get(key);
    if (range !== undefined) return range;
    range = reactive({
      scope,
      keys: new Set<string>(),
      nextCursor: null,
      loaded: false,
      stale: false,
      loading: false,
      loadingMore: false,
      error: undefined,
      generation: 0
    });
    ranges.value.set(key, range);

    return range;
  }

  function directoryItems(scope: ConversationDirectoryScope): Conversation[] {
    const result: Conversation[] = [];
    for (const key of getRange(scope).keys) {
      const item = entries.get(key);
      if (item && matchesScope(item, scope)) result.push(item);
    }
    return result;
  }
  const loadedConversations = computed(() =>
    [...ranges.value.values()]
      .filter((r) => r.scope.kind !== 'search' && r.loaded && !r.stale)
      .flatMap((r) => directoryItems(r.scope))
  );
  function invalidateRange(scope: ConversationDirectoryScope) {
    const range = ranges.value.get(conversationDirectoryScopeKey(scope));
    if (!range) return;
    range.generation++;
    if (scope.kind === 'search') searchRequest?.abort();
    range.nextCursor = null;
    range.stale = true;
    range.loading = range.loadingMore = false;
    range.error = undefined;
    rangeRevision.value++;
  }
  // Keep loaded prefixes and let the view decide which ranges are visible.
  function invalidateHistory() {
    invalidateProjectList();
    for (const range of ranges.value.values())
      if (range.scope.kind !== 'search') invalidateRange(range.scope);
  }
  function invalidateProjectList() {
    // Search pages own their project labels even when the project list is collapsed.
    if (searchRange.value) invalidateRange(searchRange.value.scope);
    projectsCursor.value = null;
    projectsStale.value = true;
    loadingProjects.value = loadingMoreProjects.value = false;
    projectsError.value = undefined;
    projectRevision.value++;
  }
  function applyDirectoryItem(
    item: Conversation,
    readRevision?: number,
    source: 'page' | 'lookup' | 'change' = 'change'
  ) {
    const key = targetKey(item.nodeId, item.id);
    const previous = entries.get(key);
    const removal = removed.get(key);
    if (readRevision !== undefined && readRevision < (resetAt.get(item.nodeId) ?? resetAllAt))
      item = {
        ...item,
        activity: previous?.activity ?? { status: 'IDLE', version: 0, updatedAt: 0 }
      };
    if (removal) {
      if (
        item.directoryVersion < removal.version ||
        (item.directoryVersion === removal.version &&
          (readRevision === undefined || readRevision < removal.revision))
      )
        return false;
    }
    if (previous && previous.directoryVersion > item.directoryVersion) {
      if (item.activity.version > previous.activity.version)
        entries.set(key, { ...previous, activity: item.activity });
      return false;
    }
    if (item.projectId !== null && isProjectDeleted(item.projectId)) return false;
    if (removal) removed.delete(key);
    const activity = previous?.activity ?? pendingActivity.get(key);
    if (activity && activity.version > item.activity.version) item = { ...item, activity };
    pendingActivity.delete(key);
    entries.set(key, item);
    // A page owns its own cursor. A lookup can reveal a missed change, but
    // merely locating a previously unseen chat does not change pagination.
    const moved = previous !== undefined && previous.projectId !== item.projectId;
    if (moved) invalidateRange(scopeForProject(previous.projectId));
    const orderChanged = previous
      ? moved ||
        previous.pinnedAt !== item.pinnedAt ||
        (item.pinnedAt === null && previous.lastActivityAt !== item.lastActivityAt)
      : source === 'change';
    if (source !== 'page' && searchRange.value && (orderChanged || previous?.title !== item.title))
      invalidateRange(searchRange.value.scope);
    if (source !== 'page' && orderChanged) invalidateRange(scopeForProject(item.projectId));
    return true;
  }
  function remove(nodeId: string, id: string, version = Infinity) {
    const key = targetKey(nodeId, id),
      previous = entries.get(key);
    if ((removed.get(key)?.version ?? -1) >= version) return;
    removed.set(key, { version, revision: ++readClock });
    if (binding.value?.item && targetKey(binding.value.item.nodeId, binding.value.item.id) === key)
      refreshBinding();
    entries.delete(key);
    if (searchRange.value) invalidateRange(searchRange.value.scope);
    pendingActivity.delete(key);
    if (previous) invalidateRange(scopeForProject(previous.projectId));
    options.onRemoved?.(nodeId, id);
  }
  function directoryPageUrl(scope: ConversationDirectoryScope, cursor?: string | null): string {
    const query = new URLSearchParams({ limit: String(pageSize) });
    if (scope.kind === 'search') {
      query.set('query', scope.query);
    }
    if (scope.kind === 'ungrouped') query.set('scope', 'ungrouped');
    if (scope.kind === 'project') {
      query.set('scope', 'project');
      query.set('projectId', scope.projectId);
    }
    if (cursor !== undefined && cursor !== null) query.set('cursor', cursor);
    return `/api/conversations?${query.toString()}`;
  }

  async function loadDirectoryPage(
    scope: ConversationDirectoryScope,
    append = false
  ): Promise<void> {
    const range = getRange(scope);
    if (append && range.loading) return;
    // An explicit refresh supersedes older reads; automatic paging never re-enters.
    if (!append) range.generation++;
    let cursor: string | null = append ? range.nextCursor : null;
    if (append && cursor === null) return;
    const pages = !append && range.stale ? Math.max(1, Math.ceil(range.keys.size / pageSize)) : 1;
    if (scope.kind === 'search') searchRequest = new AbortController();
    const generation = range.generation;
    const readRevision = readClock;

    range.loading = true;
    range.loadingMore = append;
    range.error = undefined;
    try {
      // Publish a refreshed prefix only after its last page, keeping deep rows mounted.
      const items: Conversation[] = [];
      const labels: ConversationProject[] = [];
      for (let pageIndex = 0; pageIndex < pages; pageIndex++) {
        const parsed = conversationDirectoryPageSchema.safeParse(
          await options.request<unknown>(
            directoryPageUrl(scope, cursor),
            scope.kind === 'search' ? { signal: searchRequest!.signal } : undefined
          )
        );
        if (generation !== range.generation) return;
        if (!parsed.success || parsed.data.items.some((item) => !matchesScope(item, scope)))
          throw responseInvalid();
        if (cursor && parsed.data.nextCursor === cursor)
          throw new Error('SESSION_PAGINATION_NO_PROGRESS');
        if (scope.kind === 'search') labels.push(...(parsed.data.projects ?? []));
        items.push(...parsed.data.items);
        cursor = parsed.data.nextCursor;
        if (cursor === null) break;
      }
      for (const project of labels) {
        if (!isProjectDeleted(project.id)) projectEntries.set(project.id, project);
      }
      if (!append) range.keys.clear();
      for (const item of items) {
        applyDirectoryItem(item, readRevision, 'page');
        range.keys.add(targetKey(item.nodeId, item.id));
      }
      range.nextCursor = cursor;
      range.loaded = true;
      range.stale = false;
      range.error = undefined;
    } catch (error) {
      if (generation !== range.generation) return;
      range.error = error;
      if (!append) throw error;
    } finally {
      if (generation === range.generation) {
        range.loading = false;
        range.loadingMore = false;
      }
    }
  }

  async function loadMoreDirectory(scope: ConversationDirectoryScope): Promise<void> {
    const range = getRange(scope);
    if (range.loading || range.nextCursor === null) return;
    await loadDirectoryPage(scope, true);
  }

  function parseProject(value: unknown): ConversationProject {
    const parsed = conversationProjectSchema.safeParse(value);
    if (!parsed.success) throw responseInvalid();
    return parsed.data;
  }

  async function loadProjects(append = false): Promise<void> {
    const pages =
      !append && projectsStale.value
        ? Math.max(1, Math.ceil(projectPageIds.value.length / pageSize))
        : 1;
    let cursor: string | null = append ? projectsCursor.value : null;
    if (loadingProjects.value || loadingMoreProjects.value || (append && cursor === null)) return;
    const revision = projectRevision.value;
    const loading = append ? loadingMoreProjects : loadingProjects;
    loading.value = true;
    projectsError.value = undefined;
    const query = new URLSearchParams({ limit: String(pageSize) });
    try {
      const items: ConversationProject[] = [];
      for (let pageIndex = 0; pageIndex < pages; pageIndex++) {
        if (cursor) query.set('cursor', cursor);
        const page = conversationProjectPageSchema.safeParse(
          await options.request<unknown>(`/api/conversation-projects?${query}`)
        );
        if (revision !== projectRevision.value) return;
        if (!page.success) throw responseInvalid();
        if (cursor && page.data.nextCursor === cursor)
          throw new Error('SESSION_PAGINATION_NO_PROGRESS');
        items.push(...page.data.items);
        cursor = page.data.nextCursor;
        if (cursor === null) break;
      }
      const ids = new Set(append ? projectPageIds.value : []);
      for (const project of items) {
        if (isProjectDeleted(project.id)) continue;
        projectEntries.set(project.id, project);
        ids.add(project.id);
      }
      projectPageIds.value = [...ids];
      projectsCursor.value = cursor;
      projectsLoaded.value = true;
      projectsStale.value = false;
    } catch (error) {
      if (revision !== projectRevision.value) return;
      projectsError.value = error;
      if (!append) throw error;
    } finally {
      if (revision === projectRevision.value) loading.value = false;
    }
  }
  function loadMoreProjects() {
    return loadProjects(true);
  }
  function upsertProject(project: ConversationProject) {
    if (isProjectDeleted(project.id)) return;
    projectEntries.set(project.id, project);
    projectPageIds.value = [...projects.value.filter((p) => p.id !== project.id), project]
      .sort(compareProjects)
      .map((p) => p.id);
  }
  async function movePin(move: ConversationPinMove) {
    const current = session;
    const range =
      move.kind === 'conversation' ? getRange(scopeForProject(move.projectId)) : undefined;
    await options.request('/api/conversation-pins', {
      method: 'PATCH',
      body: JSON.stringify(move)
    });
    if (current !== session) return;
    // Rebuild the loaded prefix with fresh cursors, including moves across a page boundary.
    if (!range) {
      invalidateProjectList();
      await loadProjects();
    } else if (ranges.value.get(conversationDirectoryScopeKey(range.scope)) === range) {
      invalidateRange(range.scope);
      await loadDirectoryPage(range.scope);
    }
  }
  async function createProject(name: string): Promise<ConversationProject> {
    const normalizedName = name.trim();
    if (normalizedName.length < 1 || normalizedName.length > 128)
      throw new Error('CONVERSATION_PROJECT_NAME_INVALID');
    const project = parseProject(
      await options.request<unknown>('/api/conversation-projects', {
        method: 'POST',
        body: JSON.stringify({ name: normalizedName })
      })
    );
    upsertProject(project);
    invalidateProjectList();

    return project;
  }

  async function updateProject(
    projectId: string,
    patch: { readonly name?: string; readonly pinned?: boolean }
  ): Promise<ConversationProject> {
    const body: { name?: string; pinned?: boolean } = {};
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (name.length < 1 || name.length > 128)
        throw new Error('CONVERSATION_PROJECT_NAME_INVALID');
      body.name = name;
    }
    if (patch.pinned !== undefined) body.pinned = patch.pinned;
    if (Object.keys(body).length === 0) throw new Error('CONVERSATION_PROJECT_PATCH_EMPTY');
    const project = parseProject(
      await options.request<unknown>(
        `/api/conversation-projects/${encodeURIComponent(projectId)}`,
        { method: 'PATCH', body: JSON.stringify(body) }
      )
    );
    if (project.id !== projectId) throw responseInvalid();
    upsertProject(project);
    invalidateProjectList();
    return project;
  }

  async function deleteProject(projectId: string): Promise<void> {
    await options.request<unknown>(`/api/conversation-projects/${encodeURIComponent(projectId)}`, {
      method: 'DELETE',
      body: '{}'
    });

    forgetProject(projectId);
  }
  function forgetProject(projectId: string) {
    if (isProjectDeleted(projectId)) return;
    deletedProjectIds.add(projectId);
    projectPageIds.value = projectPageIds.value.filter((id) => id !== projectId);
    projectEntries.delete(projectId);
    const scope = { kind: 'project', projectId } as const;
    invalidateRange(scope);
    ranges.value.delete(conversationDirectoryScopeKey(scope));
    for (const [key, item] of entries)
      if (item.projectId === projectId) entries.set(key, { ...item, projectId: null });
    invalidateRange({ kind: 'ungrouped' });
    invalidateProjectList();
  }
  // Initial selection is independent of project expansion, pin order and range cursors.
  async function loadLatestConversation(): Promise<Conversation | undefined> {
    const epoch = session;
    const readRevision = readClock;
    const result = conversationDirectoryPageSchema.safeParse(
      await options.request<unknown>('/api/conversations?scope=latest&limit=1')
    );
    if (epoch !== session) return;
    if (!result.success || result.data.items.length > 1 || result.data.nextCursor !== null)
      throw responseInvalid();
    const [item] = result.data.items;
    if (!item) return;
    applyDirectoryItem(item, readRevision, 'lookup');
    return findConversation(item.nodeId, item.id);
  }

  async function locateConversation(
    nodeId: string,
    conversationId: string
  ): Promise<ConversationLocation> {
    const epoch = session;
    const readRevision = readClock;
    const parsed = conversationLocationSchema.safeParse(
      await options.request<unknown>(
        `/api/conversations/${encodeURIComponent(nodeId)}/${encodeURIComponent(conversationId)}`
      )
    );
    if (
      !parsed.success ||
      parsed.data.conversation.nodeId !== nodeId ||
      parsed.data.conversation.id !== conversationId ||
      (parsed.data.conversation.projectId === null) !== (parsed.data.project === null) ||
      (parsed.data.project !== null &&
        parsed.data.conversation.projectId !== parsed.data.project.id)
    )
      throw responseInvalid();

    if (epoch !== session) throw new Error('CONVERSATION_DIRECTORY_NOT_FOUND');
    applyDirectoryItem(parsed.data.conversation, readRevision, 'lookup');
    const conversation = findConversation(nodeId, conversationId);
    if (!conversation) throw new Error('CONVERSATION_DIRECTORY_NOT_FOUND');
    const project =
      conversation.projectId === null
        ? null
        : (findProject(conversation.projectId) ?? parsed.data.project);
    if ((project?.id ?? null) !== conversation.projectId) throw responseInvalid();
    if (project) projectEntries.set(project.id, project);
    return { conversation, project };
  }
  function rememberConversation(summary: ConversationSummary) {
    const { sessionId, activeVersionId, status, modelId, ...item } = summary;
    applyDirectoryItem(item);
  }
  function applyDirectoryMessage(value: unknown): boolean {
    if (!value || typeof value !== 'object' || !('type' in value)) return false;
    switch (value.type) {
      case 'conversation.personal-agent':
        refreshBinding();
        return true;
      case 'conversation.directory':
        return applyEntryMessage(value);
      case 'conversation.project':
        return applyProjectMessage(value);
      case 'conversation.activity':
        return applyActivityMessage(value);
      default:
        return false;
    }
  }
  function applyEntryMessage(value: unknown): boolean {
    const parsed = conversationDirectoryMessageSchema.safeParse(value);
    if (!parsed.success) return false;
    const message = parsed.data;
    if (
      message.item !== null &&
      (message.item.nodeId !== message.nodeId ||
        message.item.id !== message.conversationId ||
        message.item.directoryVersion !== message.directoryVersion)
    )
      return false;

    const previous = findConversation(message.nodeId, message.conversationId);
    if (previous && previous.directoryVersion >= message.directoryVersion) return true;
    if (message.item === null)
      remove(message.nodeId, message.conversationId, message.directoryVersion);
    else applyDirectoryItem(message.item);
    return true;
  }
  function applyProjectMessage(value: unknown) {
    const parsed = conversationProjectMessageSchema.safeParse(value);
    if (!parsed.success) return false;
    if (parsed.data.operation === 'deleted') forgetProject(parsed.data.projectId);
    else invalidateProjectList();
    return true;
  }
  function applyActivityMessage(value: unknown): boolean {
    const parsed = conversationActivityMessageSchema.safeParse(value);
    if (!parsed.success) return false;
    const message = parsed.data;
    const key = targetKey(message.nodeId, message.conversationId);

    const entry = entries.get(key);
    const current = entry?.activity ?? pendingActivity.get(key);
    if (removed.has(key) || (current && current.version >= message.activity.version)) return true;
    if (entry) entries.set(key, { ...entry, activity: message.activity });
    else pendingActivity.set(key, message.activity);
    return true;
  }
  // Activity versions belong to a live Node connection, not the durable directory.
  function clearActivity(nodeId?: string) {
    if (nodeId === undefined) {
      resetAllAt = ++readClock;
      resetAt.clear();
    } else resetAt.set(nodeId, ++readClock);
    for (const key of pendingActivity.keys())
      if (nodeId === undefined || key.startsWith(`${nodeId}\0`)) pendingActivity.delete(key);
    for (const [key, entry] of entries) {
      if (nodeId !== undefined && entry.nodeId !== nodeId) continue;
      entries.set(key, { ...entry, activity: { status: 'IDLE', version: 0, updatedAt: 0 } });
    }
  }

  function conversationHasActiveRun(conversation: Pick<Conversation, 'activity'>): boolean {
    return (
      conversation.activity.status === 'RUNNING' || conversation.activity.status === 'CANCELLING'
    );
  }

  function clear() {
    session++;
    searchRequest?.abort();
    binding.value = undefined;
    for (const range of ranges.value.values()) range.generation++;
    ranges.value.clear();
    entries.clear();
    removed.clear();
    pendingActivity.clear();
    resetAt.clear();
    deletedProjectIds.clear();
    invalidateProjectList();
    projectPageIds.value = [];
    projectEntries.clear();
    projectsLoaded.value = projectsStale.value = false;
    rangeRevision.value++;
  }
  return {
    clear,
    clearActivity,
    invalidateHistory,
    binding,
    personalAgent,
    refreshBinding,
    setPersonalAgent,
    ranges,
    searchRange,
    searchItems,
    searchDirectory,
    projects,
    projectsCursor,
    projectsLoaded,
    projectsStale,
    loadingProjects,
    loadingMoreProjects,
    projectsError,
    projectRevision,
    rangeRevision,
    isProjectDeleted,
    findProject,
    loadedConversations,
    directoryItems,
    getRange,
    findConversation,
    loadProjects,
    loadMoreProjects,
    loadDirectoryPage,
    loadMoreDirectory,
    createProject,
    movePin,
    updateProject,
    deleteProject,
    loadLatestConversation,
    locateConversation,
    applyDirectoryMessage,
    conversationRunning(nodeId: string, id: string) {
      const activity =
        findConversation(nodeId, id)?.activity ?? pendingActivity.get(targetKey(nodeId, id));
      return !!activity && conversationHasActiveRun({ activity });
    },
    conversationHasActiveRun,
    readRevision: () => readClock,
    upsertDirectoryItem: applyDirectoryItem,
    upsertConversation: rememberConversation,
    remove
  };
}

function matchesScope(item: Conversation, scope: ConversationDirectoryScope): boolean {
  if (scope.kind === 'search') return true;
  if (scope.kind === 'ungrouped') return item.projectId === null;
  return item.projectId === scope.projectId;
}

function scopeForProject(projectId: string | null): ConversationDirectoryScope {
  return projectId === null ? { kind: 'ungrouped' } : { kind: 'project', projectId };
}

function compareProjects(left: ConversationProject, right: ConversationProject): number {
  return (
    Number(right.pinnedAt !== null) - Number(left.pinnedAt !== null) ||
    (right.pinnedAt ?? right.createdAt) - (left.pinnedAt ?? left.createdAt) ||
    (left.id === right.id ? 0 : left.id < right.id ? 1 : -1)
  );
}

/** Directory changes must never replace the runtime binding or model. */
export function mergeDirectoryMetadata(
  item: Conversation,
  current: ConversationSummary
): ConversationSummary {
  if (item.directoryVersion < current.directoryVersion) return current;
  const { title, titleSource, pinnedAt, projectId, agentCollaboration, directoryVersion } = item;
  return {
    ...current,
    title,
    titleSource,
    pinnedAt,
    projectId,
    directoryVersion,
    agentCollaboration,
    updatedAt: Math.max(current.updatedAt, item.updatedAt),
    lastActivityAt: Math.max(current.lastActivityAt, item.lastActivityAt)
  };
}

export function mergeConversationSummary(
  incoming: ConversationSummary,
  current: ConversationSummary
): ConversationSummary {
  const summary =
    incoming.updatedAt < current.updatedAt || incoming.lastActivityAt < current.lastActivityAt
      ? current
      : incoming;
  // A newer Run snapshot does not imply a newer project, title or pin.
  const other = summary === current ? incoming : current;
  const merged =
    other.directoryVersion > summary.directoryVersion
      ? mergeDirectoryMetadata(other, summary)
      : summary;
  return other.activity.version > merged.activity.version
    ? { ...merged, activity: other.activity }
    : merged;
}

export function targetKey(nodeId: string, conversationId: string): string {
  return `${nodeId}\0${conversationId}`;
}

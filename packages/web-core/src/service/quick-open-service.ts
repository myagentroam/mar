import { reactive, ref, shallowRef } from 'vue';
import {
  QUICK_OPEN_SESSION_QUERY_LIMIT,
  QUICK_OPEN_SCORE,
  quickOpenScorer,
  quickOpenSessionResultSchema,
  type ConversationSummary,
  type SessionGroup,
  conversationDirectoryPageSchema,
  type WorkspaceFileList
} from '@myagentroam/protocol';
import type { NodeSummary, Workspace, WorkspaceTab, WorkspaceTarget } from '../model/workbench.js';
import type { ScopedHttpService } from './scoped-http-service.js';
import { ApiError } from '../util/api-error.js';
import { workspaceFileTarget } from '../util/file-preview.js';

export interface QuickOpenWorkspaceCandidate {
  readonly kind: 'WORKSPACE';
  readonly key: string;
  readonly nodeId: string;
  readonly nodeLabel: string;
  readonly workspaceId: string;
  readonly workspaceLabel: string;
  readonly path: string;
  readonly openTabIndex?: number;
  readonly stableIndex: number;
}

export interface QuickOpenFileCandidate {
  readonly kind: 'FILE';
  readonly key: string;
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly path: string;
  readonly name: string;
  readonly score?: number;
  readonly line?: number;
  readonly column?: number;
  readonly stableIndex: number;
}

export interface QuickOpenConversationCandidate extends Pick<
  ConversationSummary,
  'id' | 'nodeId' | 'title' | 'titleSource'
> {
  readonly kind: 'CONVERSATION';
  readonly score?: number;
  readonly key: string;
  readonly project: string | undefined;
  readonly stableIndex: number;
}

export interface QuickOpenSessionCandidate {
  readonly kind: 'SESSION';
  readonly key: string;
  readonly sessionId: string;
  readonly score?: number;
  readonly title: string;
  readonly runner: string;
  readonly stableIndex: number;
}

export type QuickOpenCandidate =
  | QuickOpenWorkspaceCandidate
  | QuickOpenFileCandidate
  | QuickOpenConversationCandidate
  | QuickOpenSessionCandidate;

export function quickOpenScore(values: readonly string[], query: string): number | undefined {
  return quickOpenScorer(query)(values);
}

// The directory already confirmed the hit. Only literal phrase matches earn a bonus.
function directoryHitScore(title: string, query: string): number {
  if (!query) return 0;
  const phrase = query.toLowerCase();
  const text = title.toLowerCase();
  if (text === phrase) return QUICK_OPEN_SCORE.exact;
  return text.startsWith(phrase) ? QUICK_OPEN_SCORE.prefix : QUICK_OPEN_SCORE.substring;
}

function candidateRanker(query: string) {
  const phrase = query.trim().toLowerCase();
  const score = quickOpenScorer(query);
  return (candidate: QuickOpenCandidate) => {
    const names =
      candidate.kind === 'WORKSPACE'
        ? [candidate.workspaceLabel]
        : candidate.kind === 'FILE'
          ? [candidate.name, candidate.path]
          : [candidate.title];
    const points = ('score' in candidate ? candidate.score : undefined) ?? score(names);
    if (points === undefined) return [];
    // A sum of term scores can exceed a full phrase score from another source.
    const exact = phrase !== '' && names.some((name) => name.toLowerCase() === phrase);
    return [{ candidate, score: points, exact }];
  };
}

function typeRank(candidate: QuickOpenCandidate, conversationFirst: boolean): number {
  if (candidate.kind === 'CONVERSATION') return conversationFirst ? -1 : 3;
  if (candidate.kind === 'WORKSPACE') return 0;
  if (candidate.kind === 'SESSION') return 1;
  return 2;
}

export function sortQuickOpenCandidates(
  candidates: readonly QuickOpenCandidate[],
  query: string,
  fileQuery = query,
  conversationFirst = false
): QuickOpenCandidate[] {
  const rank = candidateRanker(query);
  // Line and column suffixes are location syntax only for files.
  const rankFile = fileQuery === query ? rank : candidateRanker(fileQuery);
  return candidates
    .flatMap((candidate) => (candidate.kind === 'FILE' ? rankFile(candidate) : rank(candidate)))
    .sort((left, right) => {
      if (left.exact !== right.exact) return left.exact ? -1 : 1;
      if (left.score !== right.score) return right.score - left.score;
      const typeOrder =
        typeRank(left.candidate, conversationFirst) - typeRank(right.candidate, conversationFirst);
      if (typeOrder !== 0) return typeOrder;
      if (left.candidate.kind === 'WORKSPACE' && right.candidate.kind === 'WORKSPACE') {
        const openRank =
          (left.candidate.openTabIndex ?? Number.MAX_SAFE_INTEGER) -
          (right.candidate.openTabIndex ?? Number.MAX_SAFE_INTEGER);
        if (openRank !== 0) return openRank;
      }
      return left.candidate.stableIndex - right.candidate.stableIndex;
    })
    .map(({ candidate }) => candidate);
}

export function openWorkspaceTabIndex(
  tabs: readonly WorkspaceTab[],
  nodeId: string,
  workspaceId: string
): number | undefined {
  const index = tabs.findIndex((tab) => tab.nodeId === nodeId && tab.workspaceId === workspaceId);
  return index < 0 ? undefined : index;
}

export type QuickOpenTab = 'ALL' | QuickOpenCandidate['kind'];
export type QuickOpenQueryPhase =
  'IDLE' | 'SEARCHING' | 'READY' | 'FAILED' | 'UNAVAILABLE' | 'TIMED_OUT';
export interface QuickOpenSourceStatus {
  phase: QuickOpenQueryPhase;
  error: unknown;
  truncated: boolean;
}

interface SessionSearch {
  readonly group: SessionGroup | undefined;
  readonly untitled: string;
}
interface QuickOpenQueryOptions {
  readonly sessionSearch?: () => SessionSearch | undefined;
  readonly canSearch: () => boolean;
  readonly query: () => string;
  readonly tab: () => QuickOpenTab;
  readonly nodeId: () => string | undefined;
  readonly workspaceId: () => string | undefined;
  readonly filesReady: () => boolean;
  readonly nodes: () => readonly NodeSummary[];
  readonly workspaceTabs: () => readonly WorkspaceTab[];
  readonly origin: () => string;
  readonly http: ScopedHttpService;
  readonly deadlineMs?: number;
}

interface QueryScope {
  readonly sessionSearch: SessionSearch | undefined;
  readonly controller: AbortController;
  readonly nodeId: string | undefined;
  readonly workspaceId: string | undefined;
  readonly query: string;
  readonly tab: QuickOpenTab;
  deadline?: ReturnType<typeof setTimeout>;
  pending: number;
}

type FileSearchResult = Omit<WorkspaceFileList, 'entries'> & {
  readonly entries: readonly (WorkspaceFileList['entries'][number] & { readonly score?: number })[];
  readonly indexState?: 'BUILDING' | 'READY';
};

/** Owns foreground query cancellation; it does not create a Workspace Watch. */
export function createQuickOpenQueryService(options: QuickOpenQueryOptions) {
  const sessions = shallowRef<QuickOpenSessionCandidate[]>();
  const workspaces = shallowRef<QuickOpenWorkspaceCandidate[]>([]);
  const files = shallowRef<QuickOpenFileCandidate[]>([]);
  const conversations = shallowRef<QuickOpenConversationCandidate[]>([]);
  const fileCursor = ref<string | null>(null);
  const status = () =>
    reactive<QuickOpenSourceStatus>({ phase: 'IDLE', error: undefined, truncated: false });
  const workspaceStatus = status();
  const fileStatus = status();
  const sessionStatus = status();
  const conversationStatus = status();
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let scope: QueryScope | undefined;
  let workspaceController: AbortController | undefined;
  let workspaceDeadline: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const workspaceCache = new Map<string, { at: number; entries: readonly Workspace[] }>();

  function reset(source: QuickOpenSourceStatus, retainSnapshot = false): void {
    source.phase = 'IDLE';
    source.error = undefined;
    if (!retainSnapshot) source.truncated = false;
  }

  function sameSessionSearch(a: SessionSearch | undefined, b: SessionSearch | undefined) {
    return a?.group === b?.group && a?.untitled === b?.untitled;
  }

  function current(value: QueryScope): boolean {
    return (
      !disposed &&
      scope === value &&
      !value.controller.signal.aborted &&
      options.canSearch() &&
      value.query === options.query().trim() &&
      value.tab === options.tab() &&
      sameSessionSearch(value.sessionSearch, options.sessionSearch?.()) &&
      value.nodeId === options.nodeId() &&
      value.workspaceId === options.workspaceId()
    );
  }

  function pause(value: QueryScope, milliseconds: number): Promise<boolean> {
    if (!current(value)) return Promise.resolve(false);
    return new Promise((resolve) => {
      const signal = value.controller.signal;
      const finish = (continued: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', aborted);
        resolve(continued && current(value));
      };
      const aborted = () => finish(false);
      const timer = setTimeout(() => finish(true), milliseconds);
      signal.addEventListener('abort', aborted, { once: true });
    });
  }

  function cancelQuery(): void {
    if (debounce !== undefined) clearTimeout(debounce);
    debounce = undefined;
    if (scope !== undefined) {
      clearTimeout(scope.deadline);
      scope.controller.abort();
      scope = undefined;
    }
  }

  function cancel({ preserveStatus = false } = {}): void {
    cancelQuery();
    workspaceController?.abort();
    workspaceController = undefined;
    if (workspaceDeadline !== undefined) clearTimeout(workspaceDeadline);
    workspaceDeadline = undefined;
    if (preserveStatus) return;
    [workspaceStatus, sessionStatus, fileStatus, conversationStatus].forEach((source) =>
      reset(source)
    );
  }

  function timedOut(value: QueryScope): void {
    if (!current(value)) return;
    for (const source of [sessionStatus, fileStatus, conversationStatus]) {
      if (source.phase === 'SEARCHING') source.phase = 'TIMED_OUT';
    }
    value.controller.abort();
  }

  async function run(value: QueryScope, operation: () => Promise<void>): Promise<void> {
    value.pending += 1;
    try {
      await operation();
    } finally {
      value.pending -= 1;
      if (value.pending === 0) clearTimeout(value.deadline);
    }
  }

  function scheduleSearch(): void {
    const tab = options.tab();
    const query = options.query().trim();
    const nodeId = options.nodeId();
    const workspaceId = options.workspaceId();
    const sessionSearch = options.sessionSearch?.();
    const retain =
      scope !== undefined &&
      scope.query === query &&
      scope.nodeId === nodeId &&
      scope.workspaceId === workspaceId &&
      sameSessionSearch(scope.sessionSearch, sessionSearch) &&
      scope.tab === tab;
    cancelQuery();
    const target =
      nodeId !== undefined && workspaceId !== undefined ? { nodeId, workspaceId } : undefined;
    const available = !disposed && options.canSearch();
    const active = available && query !== '';
    const wantsConversation = available && (tab === 'CONVERSATION' || tab === 'ALL');
    const searchConversation = wantsConversation && query.length <= 256;
    const wantsFile = tab === 'FILE' || (tab === 'ALL' && target !== undefined);
    const wantsSession =
      active &&
      target !== undefined &&
      sessionSearch !== undefined &&
      (tab === 'ALL' || tab === 'SESSION');
    const searchSession = wantsSession && query.length <= QUICK_OPEN_SESSION_QUERY_LIMIT;
    const searchFile = active && wantsFile && target !== undefined && options.filesReady();
    // A same-scope retry keeps the snapshot and its limits, not a disabled source.
    if (!retain || !searchFile) {
      files.value = [];
      fileCursor.value = null;
    }
    if (!retain || !searchConversation) conversations.value = [];
    if (!retain || !searchSession) sessions.value = undefined;
    reset(sessionStatus, retain && searchSession);
    reset(fileStatus, retain && searchFile);
    reset(conversationStatus, retain && searchConversation);
    if (!available) return;
    if (searchConversation) conversationStatus.phase = 'SEARCHING';
    else if (wantsConversation) {
      conversationStatus.phase = 'READY';
      conversationStatus.truncated = true;
    }
    // In All, only an applicable source can block a confirmed empty result.
    if (searchSession) sessionStatus.phase = 'SEARCHING';
    else if (wantsSession) {
      // A long file path is still a valid query; don't truncate it to fit a title request.
      sessionStatus.phase = 'READY';
      sessionStatus.truncated = true;
    }
    if (active && wantsFile) fileStatus.phase = searchFile ? 'SEARCHING' : 'UNAVAILABLE';
    if (!searchSession && !searchFile && !searchConversation) return;
    // Own the replacement scope throughout debounce so another retry can retain the same snapshot.
    const value: QueryScope = {
      controller: new AbortController(),
      nodeId,
      workspaceId,
      query,
      tab,
      sessionSearch,
      pending: 0
    };
    scope = value;
    debounce = setTimeout(() => {
      debounce = undefined;
      if (!current(value)) return;
      value.deadline = setTimeout(() => timedOut(value), options.deadlineMs ?? 30_000);
      if (searchFile) void run(value, () => searchFiles(value, target));
      if (searchConversation) void run(value, () => searchConversations(value));
      if (searchSession) void run(value, () => searchSessions(value, sessionSearch, target));
    }, 120);
  }

  // A bounded directory read never changes sidebar filters, expansion or paging.
  async function searchConversations(value: QueryScope): Promise<void> {
    const params = new URLSearchParams({ limit: '20' });
    params.set('scope', value.query ? 'quick-open' : 'recent');
    if (value.query) params.set('query', value.query);
    try {
      const result = await options.http.request<unknown>(`/api/conversations?${params}`, {
        signal: value.controller.signal
      });
      if (!current(value)) return;
      const parsed = conversationDirectoryPageSchema.safeParse(result);
      if (!parsed.success)
        throw new ApiError(
          'SERVER_RESPONSE_INVALID',
          'The Server returned an invalid conversation directory.'
        );
      const { items, projects, nextCursor } = parsed.data;
      const labels = new Map(projects?.map((project) => [project.id, project.name]));
      conversations.value = items.map(
        ({ id, nodeId, title, titleSource, projectId, score }, stableIndex) => ({
          kind: 'CONVERSATION',
          key: `conversation\0${nodeId}\0${id}`,
          id,
          nodeId,
          title,
          titleSource,
          score: score ?? directoryHitScore(title, value.query),
          project: projectId === null ? undefined : labels.get(projectId),
          stableIndex
        })
      );
      conversationStatus.phase = 'READY';
      conversationStatus.truncated = nextCursor !== null && value.query !== '';
    } catch (error) {
      if (current(value)) {
        conversationStatus.phase = 'FAILED';
        conversationStatus.error = error;
      }
    }
  }

  async function searchSessions(
    value: QueryScope,
    source: SessionSearch,
    { nodeId, workspaceId }: WorkspaceTarget
  ): Promise<void> {
    const parameters = new URLSearchParams({
      nodeId,
      workspaceId,
      query: value.query,
      view: 'quick-open',
      untitled: source.untitled
    });
    if (source.group !== undefined) parameters.set('sessionGroup', source.group);
    try {
      // A slow Runner must not hide confirmed hits. Join discovery once under
      // the same cancellation scope, replacing (not appending to) the ranking.
      for (const settle of [false, true]) {
        if (settle) parameters.set('discovery', 'settle');
        const result = await options.http.request<unknown>(`/api/agent-sessions?${parameters}`, {
          signal: value.controller.signal
        });
        if (!current(value)) return;
        const parsed = quickOpenSessionResultSchema.safeParse(result);
        if (!parsed.success)
          throw new ApiError(
            'NODE_RESPONSE_INVALID',
            'The Node returned an invalid session search result.'
          );
        const { matches, partial, truncated, pending } = parsed.data;
        sessions.value = matches.map(({ id, title, runner, score }, stableIndex) => ({
          kind: 'SESSION',
          key: `session\0${id}`,
          sessionId: id,
          title,
          runner,
          score,
          stableIndex
        }));
        sessionStatus.truncated = truncated;
        if (!settle && pending) continue;
        sessionStatus.truncated = partial || truncated;
        sessionStatus.phase = 'READY';
        return;
      }
    } catch (error) {
      if (current(value)) {
        sessionStatus.phase = 'FAILED';
        sessionStatus.error = error;
      }
    }
  }

  async function searchFiles(
    value: QueryScope,
    { nodeId, workspaceId }: WorkspaceTarget
  ): Promise<void> {
    const location = workspaceFileTarget(value.query, undefined, options.origin());
    const parameters = new URLSearchParams({
      nodeId,
      q: location?.path ?? value.query
    });
    parameters.set('waitForIndex', 'false');
    try {
      for (let attempt = 0; current(value); attempt += 1) {
        const result = await options.http.request<{ files: FileSearchResult }>(
          `/api/workspaces/${encodeURIComponent(workspaceId)}/files/search?${parameters}`,
          { signal: value.controller.signal }
        );
        if (!current(value)) return;
        if (!Array.isArray(result.files?.entries))
          throw new ApiError(
            'NODE_RESPONSE_INVALID',
            'The Node returned an invalid file search result.'
          );
        if (result.files.indexState === 'BUILDING') {
          // BUILDING only acknowledges the shared scan. Avoid adding up to two
          // seconds after it finishes.
          if (!(await pause(value, attempt === 0 ? 250 : 500))) return;
          continue;
        }
        files.value = result.files.entries.flatMap((entry, index) =>
          entry.kind === 'FILE'
            ? [
                {
                  kind: 'FILE' as const,
                  key: `file\0${nodeId}\0${workspaceId}\0${entry.path}`,
                  nodeId,
                  workspaceId,
                  path: entry.path,
                  name: entry.name,
                  ...(entry.score === undefined ? {} : { score: entry.score }),
                  ...(location?.line === undefined ? {} : { line: location.line }),
                  ...(location?.column === undefined ? {} : { column: location.column }),
                  stableIndex: index
                }
              ]
            : []
        );
        fileCursor.value = result.files.nextCursor ?? null;
        fileStatus.truncated = result.files.truncated === true || fileCursor.value !== null;
        fileStatus.phase = 'READY';
        return;
      }
    } catch (error) {
      if (current(value)) {
        fileStatus.phase = 'FAILED';
        fileStatus.error = error;
      }
    }
  }

  function workspaceCandidate(
    node: NodeSummary,
    workspace: Pick<Workspace, 'id' | 'displayName' | 'path'>,
    stableIndex: number
  ): QuickOpenWorkspaceCandidate {
    const openTabIndex = openWorkspaceTabIndex(options.workspaceTabs(), node.id, workspace.id);
    return {
      kind: 'WORKSPACE',
      key: `workspace\0${node.id}\0${workspace.id}`,
      nodeId: node.id,
      nodeLabel: node.displayName?.trim() || node.registeredAddress || node.id,
      workspaceId: workspace.id,
      workspaceLabel: workspace.displayName?.trim() || workspace.path,
      path: workspace.path,
      ...(openTabIndex === undefined ? {} : { openTabIndex }),
      stableIndex
    };
  }

  function workspaceNodes() {
    return options.nodes().filter((node) => node.connected && !node.disabled);
  }

  async function loadWorkspaces(): Promise<void> {
    workspaceController?.abort();
    if (workspaceDeadline !== undefined) clearTimeout(workspaceDeadline);
    if (disposed || !options.canSearch()) return;
    reset(workspaceStatus);
    const nodes = workspaceNodes();
    const nodesById = new Map(nodes.map((node) => [node.id, node]));
    for (const id of workspaceCache.keys()) if (!nodesById.has(id)) workspaceCache.delete(id);
    const candidates = new Map<string, QuickOpenWorkspaceCandidate>();
    options.workspaceTabs().forEach((tab, index) => {
      const node = nodesById.get(tab.nodeId);
      if (node !== undefined) {
        const candidate = workspaceCandidate(
          node,
          { id: tab.workspaceId, displayName: tab.label, path: tab.label },
          index
        );
        candidates.set(candidate.key, candidate);
      }
    });
    function merge(node: NodeSummary, entries: readonly Workspace[], nodeIndex: number): void {
      entries.forEach((entry, index) => {
        const candidate = workspaceCandidate(
          node,
          entry,
          options.workspaceTabs().length + nodeIndex * 100_000 + index
        );
        const previous = candidates.get(candidate.key);
        candidates.set(
          candidate.key,
          previous?.openTabIndex === undefined
            ? candidate
            : { ...candidate, stableIndex: previous.stableIndex }
        );
      });
      workspaces.value = [...candidates.values()];
    }
    const missing: Array<{ node: NodeSummary; index: number }> = [];
    nodes.forEach((node, index) => {
      const cached = workspaceCache.get(node.id);
      if (cached !== undefined && Date.now() - cached.at < 30_000)
        merge(node, cached.entries, index);
      else missing.push({ node, index });
    });
    workspaces.value = [...candidates.values()];
    if (missing.length === 0) {
      workspaceStatus.phase = 'READY';
      return;
    }
    const controller = new AbortController();
    workspaceController = controller;
    const live = () =>
      !disposed &&
      workspaceController === controller &&
      !controller.signal.aborted &&
      options.canSearch();
    workspaceStatus.phase = 'SEARCHING';
    workspaceDeadline = setTimeout(() => {
      if (!live()) return;
      workspaceStatus.phase = 'TIMED_OUT';
      controller.abort();
    }, options.deadlineMs ?? 30_000);
    let cursor = 0;
    const worker = async () => {
      while (live()) {
        const target = missing[cursor++];
        if (target === undefined) return;
        try {
          const result = await options.http.request<{ workspaces: Workspace[] }>(
            `/api/workspaces?nodeId=${encodeURIComponent(target.node.id)}`,
            { signal: controller.signal }
          );
          if (!live()) return;
          if (!Array.isArray(result.workspaces))
            throw new ApiError(
              'NODE_RESPONSE_INVALID',
              'The Node returned an invalid Workspace list.'
            );
          workspaceCache.delete(target.node.id);
          workspaceCache.set(target.node.id, { at: Date.now(), entries: result.workspaces });
          if (workspaceCache.size > 32) workspaceCache.delete(workspaceCache.keys().next().value!);
          merge(target.node, result.workspaces, target.index);
        } catch (error) {
          if (live()) workspaceStatus.error = error;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, missing.length) }, worker));
    if (workspaceController === controller) {
      clearTimeout(workspaceDeadline);
      workspaceDeadline = undefined;
      if (live()) workspaceStatus.phase = workspaceStatus.error === undefined ? 'READY' : 'FAILED';
    }
  }

  function dispose(): void {
    disposed = true;
    cancel();
    workspaceCache.clear();
  }

  return {
    workspaces,
    sessions,
    sessionStatus,
    files,
    conversations,
    fileCursor,
    workspaceStatus,
    fileStatus,
    conversationStatus,
    scheduleSearch,
    workspaceNodeKey: () =>
      workspaceNodes()
        .map((node) => node.id)
        .join('\0'),
    loadWorkspaces,
    cancel,
    dispose
  };
}

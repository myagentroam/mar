import { reactive, ref, shallowRef } from 'vue';
import { isNavigationSymbol } from '@myagentroam/code-navigation';
import {
  QUICK_OPEN_SESSION_QUERY_LIMIT,
  quickOpenScorer,
  quickOpenSessionResultSchema,
  type SessionGroup,
  workspaceSymbolDefinitionSchema,
  type WorkspaceFileList,
  type WorkspaceSymbolDefinition
} from '@myagentroam/protocol';
import type { NodeSummary, Workspace, WorkspaceTab } from '../model/workbench.js';
import type { ScopedHttpService } from './scoped-http-service.js';
import { ApiError, apiErrorFromResponse } from '../util/api-error.js';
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

export interface QuickOpenSymbolCandidate {
  readonly kind: 'SYMBOL';
  readonly source: 'DEFINITION' | 'REFERENCE';
  readonly key: string;
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly symbol: string;
  readonly path: string;
  readonly line: number;
  readonly column?: number;
  readonly detail?: string | undefined;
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
  | QuickOpenSymbolCandidate
  | QuickOpenSessionCandidate;

export function quickOpenScore(values: readonly string[], query: string): number | undefined {
  return quickOpenScorer(query)(values);
}

function candidateScore(
  candidate: QuickOpenCandidate,
  score: ReturnType<typeof quickOpenScorer>
): number | undefined {
  if (candidate.kind === 'WORKSPACE') return score([candidate.workspaceLabel]);
  if (candidate.kind === 'SYMBOL') return score([candidate.symbol, candidate.path]);
  if (candidate.kind === 'SESSION') return candidate.score ?? score([candidate.title]);
  return candidate.score ?? score([candidate.name, candidate.path]);
}

function typeRank(candidate: QuickOpenCandidate): number {
  if (candidate.kind === 'WORKSPACE') return 0;
  if (candidate.kind === 'SESSION') return 1;
  if (candidate.kind === 'FILE') return 2;
  return 3;
}

export function sortQuickOpenCandidates(
  candidates: readonly QuickOpenCandidate[],
  query: string,
  fileQuery = query
): QuickOpenCandidate[] {
  const match = quickOpenScorer(query);
  const matchFile = fileQuery === query ? match : quickOpenScorer(fileQuery);
  return candidates
    .flatMap((candidate) => {
      // A file location's line and column are not search syntax for other sources.
      const score = candidateScore(candidate, candidate.kind === 'FILE' ? matchFile : match);
      return score === undefined ? [] : [{ candidate, score }];
    })
    .sort((left, right) => {
      if (left.score !== right.score) return right.score - left.score;
      const rank = typeRank(left.candidate) - typeRank(right.candidate);
      if (rank !== 0) return rank;
      if (left.candidate.kind === 'WORKSPACE' && right.candidate.kind === 'WORKSPACE') {
        const openRank =
          (left.candidate.openTabIndex ?? Number.MAX_SAFE_INTEGER) -
          (right.candidate.openTabIndex ?? Number.MAX_SAFE_INTEGER);
        if (openRank !== 0) return openRank;
      }
      if (
        left.candidate.kind === 'SYMBOL' &&
        right.candidate.kind === 'SYMBOL' &&
        left.candidate.source !== right.candidate.source
      )
        return left.candidate.source === 'DEFINITION' ? -1 : 1;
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

export type QuickOpenTab = 'ALL' | 'WORKSPACE' | 'SESSION' | 'SYMBOL' | 'FILE';
export type QuickOpenQueryPhase =
  'IDLE' | 'SEARCHING' | 'READY' | 'FAILED' | 'UNAVAILABLE' | 'LIMITED' | 'TIMED_OUT' | 'INVALID';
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
  readonly symbolsReady: () => boolean;
  readonly nodes: () => readonly NodeSummary[];
  readonly workspaceTabs: () => readonly WorkspaceTab[];
  readonly origin: () => string;
  readonly http: ScopedHttpService;
  readonly deadlineMs?: number;
}

interface QueryScope {
  readonly sessionSearch: SessionSearch | undefined;
  readonly controller: AbortController;
  readonly nodeId: string;
  readonly workspaceId: string;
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
  const symbols = shallowRef<QuickOpenSymbolCandidate[]>([]);
  const fileCursor = ref<string | null>(null);
  const status = () =>
    reactive<QuickOpenSourceStatus>({ phase: 'IDLE', error: undefined, truncated: false });
  const workspaceStatus = status();
  const fileStatus = status();
  const sessionStatus = status();
  const symbolStatus = status();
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
    [workspaceStatus, sessionStatus, fileStatus, symbolStatus].forEach((source) => reset(source));
  }

  function timedOut(value: QueryScope): void {
    if (!current(value)) return;
    for (const source of [sessionStatus, fileStatus, symbolStatus]) {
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
    const hasTarget = nodeId !== undefined && workspaceId !== undefined;
    const active = !disposed && options.canSearch() && query !== '';
    const validSymbol = isNavigationSymbol('.', query);
    const wantsFile = tab === 'FILE' || (tab === 'ALL' && hasTarget);
    const wantsSymbol = tab === 'SYMBOL' || (tab === 'ALL' && hasTarget && validSymbol);
    const wantsSession =
      active && hasTarget && sessionSearch !== undefined && (tab === 'ALL' || tab === 'SESSION');
    const searchSession = wantsSession && query.length <= QUICK_OPEN_SESSION_QUERY_LIMIT;
    const searchFile = active && wantsFile && hasTarget && options.filesReady();
    const searchSymbol =
      active && wantsSymbol && hasTarget && validSymbol && options.symbolsReady();
    // A same-scope retry keeps the snapshot and its limits, not a disabled source.
    if (!retain || !searchFile) {
      files.value = [];
      fileCursor.value = null;
    }
    if (!retain || !searchSymbol) {
      symbols.value = [];
    }
    if (!retain || !searchSession) sessions.value = undefined;
    reset(sessionStatus, retain && searchSession);
    reset(fileStatus, retain && searchFile);
    reset(symbolStatus, retain && searchSymbol);
    if (!active) return;
    // In All, only an applicable source can block a confirmed empty result.
    if (searchSession) sessionStatus.phase = 'SEARCHING';
    else if (wantsSession) {
      // A long file path is still a valid query; don't truncate it to fit a title request.
      sessionStatus.phase = 'READY';
      sessionStatus.truncated = true;
    }
    if (wantsFile) fileStatus.phase = searchFile ? 'SEARCHING' : 'UNAVAILABLE';
    if (wantsSymbol)
      symbolStatus.phase = searchSymbol ? 'SEARCHING' : validSymbol ? 'UNAVAILABLE' : 'INVALID';
    if (!hasTarget || (!searchSession && !searchFile && !searchSymbol)) return;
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
      if (searchFile) void run(value, () => searchFiles(value));
      if (searchSymbol) void run(value, () => searchSymbols(value));
      if (searchSession) void run(value, () => searchSessions(value, sessionSearch));
    }, 120);
  }

  async function searchSessions(value: QueryScope, source: SessionSearch): Promise<void> {
    const parameters = new URLSearchParams({
      nodeId: value.nodeId,
      workspaceId: value.workspaceId,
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

  async function searchFiles(value: QueryScope): Promise<void> {
    const location = workspaceFileTarget(value.query, undefined, options.origin());
    const parameters = new URLSearchParams({
      nodeId: value.nodeId,
      q: location?.path ?? value.query
    });
    parameters.set('waitForIndex', 'false');
    try {
      for (let attempt = 0; current(value); attempt += 1) {
        const result = await options.http.request<{ files: FileSearchResult }>(
          `/api/workspaces/${encodeURIComponent(value.workspaceId)}/files/search?${parameters}`,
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
          // seconds after it finishes; symbol retries also revalidate hits.
          if (!(await pause(value, attempt === 0 ? 250 : 500))) return;
          continue;
        }
        files.value = result.files.entries.flatMap((entry, index) =>
          entry.kind === 'FILE'
            ? [
                {
                  kind: 'FILE' as const,
                  key: `file\0${value.nodeId}\0${value.workspaceId}\0${entry.path}`,
                  nodeId: value.nodeId,
                  workspaceId: value.workspaceId,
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

  function definitionCandidates(
    value: QueryScope,
    result: WorkspaceSymbolDefinition
  ): QuickOpenSymbolCandidate[] {
    return result.targets.map((target, index) => ({
      kind: 'SYMBOL',
      source: 'DEFINITION',
      key: `symbol\0definition\0${target.path}\0${target.line}\0${value.query}`,
      nodeId: value.nodeId,
      workspaceId: value.workspaceId,
      symbol: value.query,
      path: target.path,
      line: target.line,
      detail: [target.kind, target.scope].filter(Boolean).join(' · ') || target.preview,
      stableIndex: index
    }));
  }

  function applySymbols(value: QueryScope, result: WorkspaceSymbolDefinition): void {
    const definitions = definitionCandidates(value, result);
    symbolStatus.truncated = result.truncated || result.referenceTruncated;
    symbols.value = [
      ...definitions,
      ...result.references.map((reference, index): QuickOpenSymbolCandidate => ({
        kind: 'SYMBOL',
        source: 'REFERENCE',
        key: `symbol\0reference\0${reference.path}\0${reference.line}\0${reference.column}\0${value.query}`,
        nodeId: value.nodeId,
        workspaceId: value.workspaceId,
        symbol: value.query,
        path: reference.path,
        line: reference.line,
        column: reference.column,
        detail: reference.preview,
        stableIndex: definitions.length + index
      }))
    ];
  }

  function definitionFailure(
    source: QuickOpenSourceStatus,
    result: WorkspaceSymbolDefinition
  ): boolean {
    if (result.state === 'UNAVAILABLE') {
      source.phase = 'UNAVAILABLE';
      return true;
    }
    if (result.state !== 'FAILED') return false;
    if (result.failureCode === 'SYMBOL_INDEX_LIMIT_EXCEEDED') {
      source.phase = 'LIMITED';
      return true;
    }
    source.phase = 'FAILED';
    source.error = apiErrorFromResponse(
      { error: result.failureCode ?? 'SYMBOL_INDEX_BUILD_FAILED' },
      503
    );
    return true;
  }

  async function requestDefinition(value: QueryScope): Promise<WorkspaceSymbolDefinition> {
    const parameters = new URLSearchParams({
      nodeId: value.nodeId,
      path: '.',
      symbol: value.query,
      references: 'indexed'
    });
    const result = await options.http.request<{ definition: unknown }>(
      `/api/workspaces/${encodeURIComponent(value.workspaceId)}/symbols/definition?${parameters}`,
      { signal: value.controller.signal }
    );
    const parsed = workspaceSymbolDefinitionSchema.safeParse(result?.definition);
    if (!parsed.success)
      throw new ApiError('NODE_RESPONSE_INVALID', 'The Node returned an invalid symbol result.');
    return parsed.data;
  }

  async function searchSymbols(value: QueryScope): Promise<void> {
    try {
      for (let attempt = 0; current(value); attempt += 1) {
        const result = await requestDefinition(value);
        if (!current(value)) return;
        if (definitionFailure(symbolStatus, result)) {
          // Only a revalidated partial generation replaces the current candidates.
          if (result.failureCode === 'SYMBOL_INDEX_LIMIT_EXCEEDED' && result.truncated)
            applySymbols(value, result);
          return;
        }
        // One snapshot supplies both kinds; only a verified snapshot can withdraw hits.
        if (result.state !== 'BUILDING') applySymbols(value, result);
        if (result.state === 'READY') {
          symbolStatus.phase = 'READY';
          return;
        }
        if (!(await pause(value, Math.min(250 * 2 ** attempt, 2_000)))) return;
      }
    } catch (error) {
      if (current(value)) {
        symbolStatus.phase = 'FAILED';
        symbolStatus.error = error;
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

  async function loadWorkspaces(): Promise<void> {
    workspaceController?.abort();
    if (workspaceDeadline !== undefined) clearTimeout(workspaceDeadline);
    if (disposed || !options.canSearch()) return;
    reset(workspaceStatus);
    const nodes = options.nodes().filter((node) => node.connected && !node.disabled);
    const nodesById = new Map(nodes.map((node) => [node.id, node]));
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
    symbols,
    fileCursor,
    workspaceStatus,
    fileStatus,
    symbolStatus,
    scheduleSearch,
    loadWorkspaces,
    cancel,
    dispose
  };
}

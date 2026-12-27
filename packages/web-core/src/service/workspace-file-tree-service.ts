import { ref, toRaw } from 'vue';
import { isComposerAttachmentResourcePath } from '@myagentroam/protocol';
import { errorCode } from '../util/api-error.js';
import type { FileTreeViewMode } from './file-tree-view-preference-service.js';

export interface WorkspaceFileTreeEntry {
  readonly path: string;
  readonly name: string;
  readonly kind: 'FILE' | 'DIRECTORY';
  readonly size: number | null;
}

export interface WorkspaceFileTreePage {
  readonly entries: readonly WorkspaceFileTreeEntry[];
  readonly nextCursor: string | null;
  readonly workspace?: WorkspaceFileTreeWorkspace;
  readonly descendantPages?: readonly {
    readonly path: string;
    readonly entries: readonly WorkspaceFileTreeEntry[];
    readonly nextCursor: string | null;
  }[];
}

export interface WorkspaceFileTreeWorkspace {
  readonly id: string;
  readonly path: string;
  readonly kind: 'DIRECTORY' | 'GIT_WORKSPACE';
  readonly gitSummary?: { readonly branch: string | null };
}

export interface WorkspaceFileTreeNode extends WorkspaceFileTreeEntry {
  name: string;
  children: WorkspaceFileTreeNode[];
  expanded: boolean;
  loaded: boolean;
  loading: boolean;
  failedAppend?: boolean | undefined;
  failure?: unknown;
  nextCursor: string | null;
  placeholder: boolean;
}

export interface WorkspaceFileTreeVisibleRow {
  readonly node: WorkspaceFileTreeNode;
  readonly depth: number;
  readonly loadMore: boolean;
  readonly compactedFrom?: string;
  readonly segments?: readonly WorkspaceFileTreeNode[];
}

export interface WorkspaceFileTreeWindow {
  readonly start: number;
  readonly end: number;
  readonly offset: number;
  readonly totalHeight: number;
}

export interface WorkspaceFileTreeSnapshot {
  readonly root: WorkspaceFileTreeNode;
  readonly selectedPath?: string;
}

interface WorkspaceFileTreeOptions {
  readonly workspaceName: () => string;
  readonly list: (
    path: string,
    cursor?: string,
    followSingleChild?: true
  ) => Promise<WorkspaceFileTreePage>;
}

// Explicit expansion opens the whole returned chain; refresh restores only paths in its snapshot.
type DirectoryChainScope = true | ReadonlySet<string>;
type DirectoryRead = Promise<WorkspaceFileTreePage | undefined>;
type DirectoryReadCompletion = PromiseWithResolvers<void>;

/** Owns the visible tree and stages refreshes without interrupting directory navigation. */
export function createWorkspaceFileTreeService(options: WorkspaceFileTreeOptions) {
  const root = ref(createRoot(options.workspaceName()));
  const selectedPath = ref<string>();
  const refreshError = ref<{ readonly cause: unknown }>();
  let generation = 0;
  let rootRevision = 0;
  const pendingLoads = new WeakMap<WorkspaceFileTreeNode, DirectoryRead>();
  const firstPageGeneration = new WeakMap<WorkspaceFileTreeNode, number>();
  let activeRefreshReads: Map<WorkspaceFileTreeNode, DirectoryReadCompletion> | undefined;

  function advanceGeneration(): number {
    if (activeRefreshReads !== undefined) {
      for (const completion of activeRefreshReads.values()) completion.resolve();
      activeRefreshReads.clear();
      activeRefreshReads = undefined;
    }
    return ++generation;
  }

  async function load(
    node: WorkspaceFileTreeNode,
    append = false,
    chain?: DirectoryChainScope
  ): Promise<WorkspaceFileTreePage | undefined> {
    const pending = pendingLoads.get(node);
    if (pending !== undefined) return pending;
    const completion = activeRefreshReads === undefined ? undefined : Promise.withResolvers<void>();
    if (completion !== undefined) activeRefreshReads?.set(node, completion);
    const request = loadPage(node, append, chain);
    pendingLoads.set(node, request);
    try {
      return await request;
    } finally {
      if (pendingLoads.get(node) === request) pendingLoads.delete(node);
      completion?.resolve();
    }
  }

  async function loadPage(
    node: WorkspaceFileTreeNode,
    append: boolean,
    chain?: DirectoryChainScope,
    current = generation
  ): Promise<WorkspaceFileTreePage | undefined> {
    if (current !== generation || node.kind !== 'DIRECTORY' || node.loading) return undefined;
    const rootRequest = node === root.value ? rootRevision : undefined;
    const ownsLoading = () => rootRequest === undefined || rootRequest === rootRevision;
    const valid = () => current === generation && ownsLoading();
    node.loading = true;
    try {
      const page = chain
        ? await options.list(node.path, undefined, true)
        : await options.list(node.path, append ? (node.nextCursor ?? undefined) : undefined);
      if (!valid()) return undefined;
      node.children = mergeChildren(append ? node.children : [], page.entries);
      node.nextCursor = page.nextCursor;
      node.loaded = true;
      node.failedAppend = undefined;
      node.failure = undefined;
      node.placeholder = false;
      if (!append) firstPageGeneration.set(toRaw(node), current);
      if (chain) applyDirectoryChain(node, page.descendantPages ?? [], chain, current);
      return page;
    } catch (error) {
      if (valid()) {
        node.failedAppend = append;
        node.failure = error;
      }
      return undefined;
    } finally {
      // A failed refresh can keep this node visible after invalidating its results.
      // Finish its spinner unless a newer root page already took over the load.
      if (ownsLoading()) node.loading = false;
    }
  }

  function applyDirectoryChain(
    start: WorkspaceFileTreeNode,
    pages: NonNullable<WorkspaceFileTreePage['descendantPages']>,
    scope: DirectoryChainScope,
    current: number
  ): void {
    let parent = start;
    for (const page of pages) {
      const child = parent.children[0];
      if (
        parent.nextCursor !== null ||
        parent.children.length !== 1 ||
        child?.kind !== 'DIRECTORY' ||
        child.path !== page.path ||
        child.path !== `${parent.path}/${child.name}` ||
        (scope !== true && !scope.has(child.path))
      )
        break;
      child.children = mergeChildren([], page.entries);
      child.nextCursor = page.nextCursor;
      child.loaded = true;
      child.expanded = true;
      firstPageGeneration.set(toRaw(child), current);
      parent = child;
    }
  }

  async function toggle(node: WorkspaceFileTreeNode, followSingleChild?: true): Promise<void> {
    if (node.kind !== 'DIRECTORY') return;
    node.expanded = !node.expanded;
    if (node.expanded && !node.loaded)
      await load(node, false, node.path === '.' ? undefined : followSingleChild);
  }

  function reset(): void {
    advanceGeneration();
    root.value = createRoot(options.workspaceName());
    selectedPath.value = undefined;
    refreshError.value = undefined;
  }

  async function refresh(
    mode: FileTreeViewMode = 'tree'
  ): Promise<WorkspaceFileTreePage | undefined> {
    // Refresh reads the live tree without subscribing to every cached descendant.
    const visibleRoot = toRaw(root.value);
    const loadedCounts = new Map<string, number>();
    const expanded = new Set(
      expandedDirectories(visibleRoot, loadedCounts).map(({ path }) => path)
    );
    const chainStarts = new Set<string>();
    if (mode === 'compact') {
      // Request a chain only when it could satisfy at least one previously expanded child.
      for (const path of expanded) {
        const separator = path.lastIndexOf('/');
        if (separator > 0) chainStarts.add(path.slice(0, separator));
      }
    }
    const current = advanceGeneration();
    const readFirstPageDuringRefresh = (node: WorkspaceFileTreeNode) =>
      firstPageGeneration.get(toRaw(node)) === current;
    const visibleReads = new Map<WorkspaceFileTreeNode, DirectoryReadCompletion>();
    activeRefreshReads = visibleReads;
    const nextRoot = createRoot(options.workspaceName());
    const failed = (node: WorkspaceFileTreeNode) => {
      if (current === generation) refreshError.value = { cause: node.failure };
      return undefined;
    };
    try {
      const rootPage = await loadPage(nextRoot, false, undefined, current);
      if (rootPage === undefined) return failed(nextRoot);
      if (!(await loadToCount(nextRoot, loadedCounts.get('.') ?? 0, current)))
        return failed(nextRoot);
      for (const path of expanded) {
        if (path === '.') continue;
        const node = findNode(nextRoot, path);
        if (node?.kind !== 'DIRECTORY') continue;
        node.expanded = true;
        const chain = chainStarts.has(path) ? expanded : undefined;
        if (!node.loaded && (await loadPage(node, false, chain, current)) === undefined)
          return failed(node);
        if (!(await loadToCount(node, loadedCounts.get(path) ?? 0, current))) return failed(node);
      }

      // Foreground reads can extend the visible range, and reopening a cached directory may
      // start no read at all. Reconcile both before committing, with the replacement's cursors.
      while (current === generation) {
        const reads = [...visibleReads];
        if (reads.length > 0) await Promise.all(reads.map(([, completion]) => completion.promise));
        if (current !== generation) return undefined;
        for (const [visible, completion] of reads) {
          if (visibleReads.get(visible) !== completion) continue;
          visibleReads.delete(visible);
          const count = visible.children.length;
          if (count <= (loadedCounts.get(visible.path) ?? 0)) continue;
          const staged = findNode(nextRoot, visible.path);
          if (staged?.loaded && staged.nextCursor !== null && staged.children.length < count) {
            loadedCounts.set(visible.path, count);
            if (!(await loadToCount(staged, count, current))) return failed(staged);
          }
        }

        let backfilled = false;
        for (const visible of expandedDirectories(visibleRoot)) {
          if (!visible.expanded || !visible.loaded || readFirstPageDuringRefresh(visible)) continue;
          const staged = findNode(nextRoot, visible.path);
          if (staged?.kind !== 'DIRECTORY' || staged.loaded) continue;
          const count = visible.children.length;
          if ((await loadPage(staged, false, undefined, current)) === undefined)
            return failed(staged);
          loadedCounts.set(visible.path, count);
          if (!(await loadToCount(staged, count, current))) return failed(staged);
          backfilled = true;
        }
        if (!backfilled && visibleReads.size === 0) break;
      }
      if (current !== generation) return undefined;
      preserveDirectoryView(nextRoot, visibleRoot, readFirstPageDuringRefresh);
      const selected = selectedPath.value;
      // Workspace metadata can arrive while the replacement tree is loading.
      nextRoot.name = options.workspaceName();
      root.value = nextRoot;
      refreshError.value = undefined;
      selectedPath.value =
        selected !== undefined && findNode(nextRoot, selected) ? selected : undefined;
      return rootPage;
    } finally {
      if (activeRefreshReads === visibleReads) activeRefreshReads = undefined;
    }
  }

  async function loadToCount(
    node: WorkspaceFileTreeNode,
    count: number,
    current: number
  ): Promise<boolean> {
    while (node.children.length < count && node.nextCursor !== null) {
      const cursor = node.nextCursor;
      if ((await loadPage(node, true, undefined, current)) === undefined) return false;
      if (node.nextCursor === cursor) break;
    }
    return true;
  }

  async function reveal(path: string, needed: () => boolean = () => true): Promise<void> {
    const normalized = workspaceTreePath(path);
    if (normalized === undefined || !needed()) return;
    root.value.expanded = true;
    const currentRoot = root.value;
    if (!currentRoot.loaded && (await load(currentRoot)) === undefined) {
      if (
        currentRoot === root.value &&
        needed() &&
        errorCode(currentRoot.failure) === 'PERMISSION_DENIED'
      )
        throw currentRoot.failure;
      if (currentRoot !== root.value || !currentRoot.loaded) return;
    }
    if (!needed()) return;
    const segments = normalized.split('/');
    let parent = root.value;
    let current = '';
    for (const segment of segments.slice(0, -1)) {
      current = current === '' ? segment : `${current}/${segment}`;
      if (!findChild(parent, current))
        parent.children = sortNodes([...parent.children, placeholderNode(current, 'DIRECTORY')]);
      const directory = findChild(parent, current);
      if (directory === undefined) throw new Error('FILE_TREE_NODE_INVALID');
      directory.expanded = true;
      if (!directory.loaded && (await load(directory)) === undefined) {
        if (
          currentRoot === root.value &&
          needed() &&
          errorCode(directory.failure) === 'PERMISSION_DENIED'
        )
          throw directory.failure;
        return;
      }
      if (!needed()) return;
      parent = directory;
    }
    if (!findChild(parent, normalized))
      parent.children = sortNodes([...parent.children, placeholderNode(normalized, 'FILE')]);
  }

  function select(node: WorkspaceFileTreeNode): void {
    selectedPath.value = node.path;
  }

  function selectPath(path: string): void {
    const normalized = workspaceTreePath(path);
    if (normalized !== undefined && findNode(root.value, normalized) !== undefined)
      selectedPath.value = normalized;
  }

  function applyRootPage(page: WorkspaceFileTreePage): void {
    rootRevision += 1;
    pendingLoads.delete(root.value);
    // The root revision invalidates any pending response. Keep the completed range available
    // to the refresh, but don't wait for a superseded transport to settle.
    activeRefreshReads?.get(root.value)?.resolve();
    root.value.children = mergeChildren(root.value.children, page.entries);
    root.value.nextCursor = page.nextCursor;
    root.value.loaded = true;
    root.value.loading = false;
    root.value.failedAppend = undefined;
    root.value.failure = undefined;
  }

  function setRootName(name: string): void {
    root.value.name = name;
  }

  function uploadDirectory(): string {
    const selected =
      selectedPath.value === undefined ? undefined : findNode(root.value, selectedPath.value);
    if (selected === undefined) return '.';
    if (selected.kind === 'DIRECTORY') return selected.path;
    const separator = selected.path.lastIndexOf('/');
    return separator < 0 ? '.' : selected.path.slice(0, separator);
  }

  function snapshot(): WorkspaceFileTreeSnapshot {
    return {
      // Snapshotting runs in the Workspace Tab switch path. The recursive clone unwraps every node
      // so loaded or paginated descendants do not pay Vue's deep reactive proxy cost.
      root: cloneNode(root.value),
      ...(selectedPath.value === undefined ? {} : { selectedPath: selectedPath.value })
    };
  }

  function restore(value: WorkspaceFileTreeSnapshot): void {
    advanceGeneration();
    root.value = cloneNode(value.root);
    selectedPath.value = value.selectedPath;
    refreshError.value = undefined;
  }

  return {
    root,
    selectedPath,
    refreshError,
    applyRootPage,
    loadMore: (node: WorkspaceFileTreeNode) => load(node, node.failedAppend ?? true),
    refresh,
    reset,
    restore,
    reveal,
    select,
    selectPath,
    setRootName,
    snapshot,
    toggle,
    uploadDirectory
  };
}

export function matchesWorkspaceDisplayFilter(value: string, query: string): boolean {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  return normalizedQuery.length === 0 || value.toLocaleLowerCase().includes(normalizedQuery);
}

export function visibleWorkspaceFileTreeRows(
  root: WorkspaceFileTreeNode,
  query: string,
  mode: FileTreeViewMode = 'tree',
  stopCompactionAt?: string
): WorkspaceFileTreeVisibleRow[] {
  const rows: WorkspaceFileTreeVisibleRow[] = [];
  const visit = (start: WorkspaceFileTreeNode, depth: number) => {
    let node = start;
    let segments: WorkspaceFileTreeNode[] | undefined;
    if (mode === 'compact' && start !== root) {
      // Only an authoritative, fully read parent can hide an intermediate level.
      while (
        node.path !== stopCompactionAt &&
        node.kind === 'DIRECTORY' &&
        node.expanded &&
        node.loaded &&
        !node.loading &&
        !node.placeholder &&
        node.nextCursor === null &&
        node.failedAppend === undefined &&
        node.children.length === 1
      ) {
        const child = node.children[0];
        if (child?.kind !== 'DIRECTORY' || child.placeholder) break;
        node = child;
        (segments ??= [start]).push(node);
      }
    }
    rows.push({
      node,
      depth,
      loadMore: false,
      ...(segments === undefined ? {} : { compactedFrom: start.path, segments })
    });
    if (node.kind !== 'DIRECTORY' || !node.expanded) return;
    for (const child of node.children) visit(child, depth + 1);
    if (
      node.nextCursor !== null ||
      node.failedAppend !== undefined ||
      (node.loading && !node.loaded)
    )
      rows.push({ node, depth: depth + 1, loadMore: true });
  };
  visit(root, 0);

  const normalizedQuery = query.trim();
  if (normalizedQuery.length === 0) return rows;
  const includedPaths = new Set<string>(['.']);
  for (const row of rows) {
    if (row.loadMore || !matchesWorkspaceDisplayFilter(row.node.path, normalizedQuery)) continue;
    let path = row.node.path;
    includedPaths.add(path);
    while (path !== '.') {
      const separator = path.lastIndexOf('/');
      path = separator < 0 ? '.' : path.slice(0, separator);
      includedPaths.add(path);
    }
  }
  return rows.filter((row) => includedPaths.has(row.node.path));
}

export function workspaceFileTreeRowRepresentsPath(
  row: WorkspaceFileTreeVisibleRow,
  path: string | undefined
): boolean {
  const { node, compactedFrom } = row;
  return (
    !row.loadMore &&
    path !== undefined &&
    (node.path === path ||
      (compactedFrom !== undefined &&
        (path === compactedFrom || path.startsWith(`${compactedFrom}/`)) &&
        node.path.startsWith(`${path}/`)))
  );
}

export function workspaceFileTreeWindow(
  rowCount: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  overscan: number
): WorkspaceFileTreeWindow {
  const safeRowCount = Math.max(0, Math.floor(rowCount));
  const safeRowHeight = Math.max(1, rowHeight);
  const safeViewportHeight = Math.max(0, viewportHeight);
  const totalHeight = safeRowCount * safeRowHeight;
  const maximumScrollTop = Math.max(0, totalHeight - safeViewportHeight);
  const boundedScrollTop = Math.max(0, Math.min(scrollTop, maximumScrollTop));
  const visibleStart = Math.floor(boundedScrollTop / safeRowHeight);
  const visibleEnd = Math.ceil((boundedScrollTop + safeViewportHeight) / safeRowHeight);
  const buffer = Math.max(0, Math.floor(overscan));
  const start = Math.max(0, visibleStart - buffer);
  const end = Math.min(safeRowCount, visibleEnd + buffer);
  return { start, end, offset: start * safeRowHeight, totalHeight };
}

function createRoot(name: string): WorkspaceFileTreeNode {
  return {
    path: '.',
    name,
    kind: 'DIRECTORY',
    size: null,
    children: [],
    expanded: true,
    loaded: false,
    loading: false,
    nextCursor: null,
    placeholder: false
  };
}

function placeholderNode(path: string, kind: 'FILE' | 'DIRECTORY'): WorkspaceFileTreeNode {
  return {
    path,
    name: path.split('/').at(-1) ?? path,
    kind,
    size: null,
    children: [],
    expanded: false,
    loaded: false,
    loading: false,
    nextCursor: null,
    placeholder: true
  };
}

function mergeChildren(
  current: readonly WorkspaceFileTreeNode[],
  entries: readonly WorkspaceFileTreeEntry[]
): WorkspaceFileTreeNode[] {
  const existing = new Map(current.map((node) => [node.path, node]));
  for (const entry of entries) {
    const node = existing.get(entry.path);
    if (node === undefined)
      existing.set(entry.path, {
        ...placeholderNode(entry.path, entry.kind),
        ...entry,
        placeholder: false
      });
    else {
      node.placeholder = false;
      Object.assign(node, entry);
    }
  }
  return sortNodes([...existing.values()]);
}

function sortNodes(nodes: WorkspaceFileTreeNode[]): WorkspaceFileTreeNode[] {
  return nodes.sort(
    (left, right) =>
      Number(right.kind === 'DIRECTORY') - Number(left.kind === 'DIRECTORY') ||
      left.name.localeCompare(right.name)
  );
}

function findChild(node: WorkspaceFileTreeNode, path: string): WorkspaceFileTreeNode | undefined {
  // Compare immutable paths without wrapping every sibling, but return the live node.
  const children = node.children;
  const index = toRaw(children).findIndex((child) => child.path === path);
  return index < 0 ? undefined : children[index];
}

function findNode(root: WorkspaceFileTreeNode, path: string): WorkspaceFileTreeNode | undefined {
  if (path === root.path) return root;
  // Refresh resolves every expanded path. Never rewalk unrelated loaded subtrees.
  let parent = root;
  for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1)) {
    const child = findChild(parent, path.slice(0, slash));
    if (!child) return undefined;
    parent = child;
  }
  return findChild(parent, path);
}

function expandedDirectories(
  root: WorkspaceFileTreeNode,
  loadedCounts?: Map<string, number>
): WorkspaceFileTreeNode[] {
  const directories: WorkspaceFileTreeNode[] = [];
  const visit = (entry: WorkspaceFileTreeNode) => {
    const node = toRaw(entry);
    if (node.kind !== 'DIRECTORY') return;
    if (node.expanded) directories.push(node);
    const children = toRaw(node.children);
    loadedCounts?.set(node.path, children.length);
    children.forEach(visit);
  };
  visit(root);
  return directories;
}

function preserveDirectoryView(
  staged: WorkspaceFileTreeNode,
  visible: WorkspaceFileTreeNode,
  readFirstPageDuringRefresh: (node: WorkspaceFileTreeNode) => boolean
): void {
  staged.expanded = visible.expanded;
  if (!staged.loaded) {
    if (visible.expanded) {
      // A settled foreground first page is already fresh. An append to an old cache isn't.
      if (readFirstPageDuringRefresh(visible)) {
        staged.children = toRaw(visible.children);
        staged.loaded = visible.loaded;
        staged.nextCursor = visible.nextCursor;
      }
      staged.failedAppend = visible.failedAppend;
      staged.failure = visible.failure;
    }
    return;
  }
  const visibleDirectories = new Map(
    visible.children
      .filter((child) => child.kind === 'DIRECTORY')
      .map((child) => [child.path, child])
  );
  for (const child of staged.children) {
    if (child.kind !== 'DIRECTORY') continue;
    const previous = visibleDirectories.get(child.path);
    if (previous !== undefined) preserveDirectoryView(child, previous, readFirstPageDuringRefresh);
  }
}

function cloneNode(node: WorkspaceFileTreeNode): WorkspaceFileTreeNode {
  const raw = toRaw(node);
  return { ...raw, loading: false, children: toRaw(raw.children).map(cloneNode) };
}

function normalizePath(path: string): string {
  return path
    .replaceAll('\\', '/')
    .replace(/^\.\//, '')
    .replace(/^\/+|\/+$/g, '');
}

function workspaceTreePath(path: string): string | undefined {
  const slashed = path.replaceAll('\\', '/');
  if (isComposerAttachmentResourcePath(slashed)) return undefined;
  if (slashed.startsWith('/') || /^[a-z]:/iu.test(slashed)) return undefined;
  const normalized = normalizePath(slashed);
  if (normalized === '' || normalized.split('/').some((segment) => segment === '..'))
    return undefined;
  return normalized;
}

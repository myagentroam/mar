import { computed, onScopeDispose, shallowReactive, watch } from 'vue';
import type {
  ConversationFileProjection,
  ConversationFiles,
  ConversationFilesInput
} from '@myagentroam/protocol';
import { errorCode } from '../util/api-error.js';
import { conversationFileForPath } from './conversation-workspace-service.js';
import type { ConversationFileTreeNode } from './conversation-file-tree-service.js';

type Query = Omit<ConversationFilesInput, 'conversationId'>;
interface Page {
  pageCount: number;
  // Only an explicit Load more sets this target. A successful replacement consumes it.
  requestedPages?: number;
  nodes: readonly ConversationFileTreeNode[];
  loading: boolean;
  cursor?: string | undefined;
  error?: unknown;
  retryRefresh?: boolean;
}
// One cache per selected chat. A publication invalidates outstanding reads, not expansion intent.
export function useConversationFilePages(options: {
  target: () => string | undefined;
  publication: () => readonly ConversationFileProjection[] | undefined;
  visible: () => boolean;
  expanded: (path: string) => boolean;
  read: (query: Query, signal: AbortSignal) => Promise<ConversationFiles>;
}) {
  // The parked window owns its files publication. Releasing it also releases its
  // directory pages; requests and lookup URLs never travel between selections.
  const parked = new WeakMap<
    readonly ConversationFileProjection[],
    { target: string; pages: Map<string, Page> }
  >();
  const pages = shallowReactive(new Map<string, Page>());
  const links = shallowReactive(new Map<string, ConversationFileProjection | null>());
  const pendingLinks = new Map<string, Promise<ConversationFileProjection | undefined>>();
  let controller = new AbortController();
  // Replacing the tree supersedes only another replacement, not a user's
  // in-flight pagination, directory expansion or linked-file lookup.
  let replacement: AbortController | undefined;
  let dirty = false;
  const foreground = new Set<Promise<void>>();
  let viewRevision = 0;
  function retire() {
    replacement?.abort();
    replacement = undefined;
    controller.abort();
    controller = new AbortController();
    foreground.clear();
    links.clear();
    pendingLinks.clear();
  }
  function page(path: string) {
    return pages.get(path);
  }
  function visible(path: string) {
    if (!options.visible()) return false;
    while (path) {
      if (!options.expanded(path)) return false;
      path = path.slice(0, Math.max(0, path.lastIndexOf('/')));
    }
    return true;
  }
  async function readPage(
    path: string,
    signal: AbortSignal,
    refresh: boolean,
    previous?: Page
  ): Promise<Page> {
    const data = await options.read({ path, cursor: previous?.cursor, refresh }, signal);
    const nodes: ConversationFileTreeNode[] = [...(previous?.nodes ?? [])];
    for (const child of data.directories ?? [])
      nodes.push({
        kind: 'DIRECTORY',
        directoryRevision: data.directoryRevision,
        path: child,
        name: child.split('/').at(-1)!,
        children: []
      });
    for (const file of data.files)
      nodes.push({ kind: 'FILE', name: file.displayName, path: file.relativePath, file });
    return {
      nodes,
      pageCount: (previous?.pageCount ?? 0) + 1,
      loading: false,
      cursor: data.nextCursor
    };
  }
  async function readRange(path: string, signal: AbortSignal, refresh: boolean, staged?: Page) {
    let result = staged ?? (await readPage(path, signal, refresh));
    // Page sizes vary with the byte limit. Restore both the requested depth and
    // the visible range, following only cursors from the replacement tree.
    const current = page(path);
    while (
      !signal.aborted &&
      result.cursor &&
      current &&
      (result.pageCount < (current.requestedPages ?? 0) ||
        result.nodes.length < current.nodes.length)
    ) {
      const cursor = result.cursor;
      result = await readPage(path, signal, false, result);
      if (result.cursor === cursor) break;
    }
    return result;
  }
  // As in Work, publish a replacement tree only after its expanded branches are ready.
  async function stage(
    path: string,
    signal: AbortSignal,
    next: Map<string, Page>,
    refresh = false
  ) {
    const result = await readRange(path, signal, refresh, next.get(path));
    if (signal.aborted) return;
    next.set(path, result);
    for (const node of result.nodes) {
      if (signal.aborted) return;
      if (node.kind === 'DIRECTORY' && visible(node.path)) await stage(node.path, signal, next);
    }
  }
  async function replaceTree(refresh: boolean, background: boolean) {
    replacement?.abort();
    replacement = new AbortController();
    const { signal } = replacement;
    const next = new Map<string, Page>();
    const root = page('')!;
    if (!background) pages.set('', { ...root, loading: true, error: undefined });
    try {
      // A foreground expansion or pagination can finish after stage passed that
      // directory. Revisit only missing ranges, never the old tree's cursors.
      while (!signal.aborted) {
        const revision = viewRevision;
        await stage('', signal, next, refresh);
        if (signal.aborted) return;
        if (foreground.size) await Promise.all(foreground);
        if (signal.aborted) return;
        if (revision !== viewRevision || foreground.size) continue;
        if (!options.visible()) {
          dirty = true;
          if (!background) pages.set('', root);
          return;
        }
        if (refresh) retire();
        pages.clear();
        for (const [key, value] of next) pages.set(key, value);
        return;
      }
    } catch (error) {
      if (signal.aborted) return;
      if (foreground.size) await Promise.all(foreground);
      if (!signal.aborted)
        pages.set('', {
          ...page('')!,
          cursor: undefined,
          loading: false,
          error,
          retryRefresh: refresh
        });
    } finally {
      if (replacement?.signal === signal) replacement = undefined;
    }
  }
  function load(path: string, more = false, refresh = false) {
    const previous = page(path);
    if (!options.target() || previous?.loading || !visible(path)) return;
    const cursor = more ? previous?.cursor : undefined;
    refresh = refresh || !!previous?.retryRefresh;
    if (path === '' && !cursor && previous) {
      return replaceTree(refresh, false);
    }
    const { signal } = controller;
    const pageCount = previous?.pageCount ?? 0;
    const pending: Page = {
      ...previous,
      pageCount,
      ...(cursor ? { requestedPages: pageCount + 1 } : {}),
      nodes: previous?.nodes ?? [],
      loading: true,
      error: undefined
    };
    pages.set(path, pending);
    const read = cursor
      ? readPage(path, signal, refresh, previous)
      : readRange(path, signal, refresh);
    const task = read
      .then(
        (result) => {
          if (signal.aborted) return;
          viewRevision += 1;
          pages.set(path, cursor ? { ...result, requestedPages: result.pageCount } : result);
          openChildren(result.nodes);
        },
        (error) => {
          if (signal.aborted) return;
          const conflict = errorCode(error) === 'CONVERSATION_FILE_CONFLICT';
          // An expired cursor invalidates the continuation, not the requested range.
          // Let an active replacement revisit it; otherwise keep the inline retry.
          const replay = conflict && !!cursor && replacement !== undefined;
          if (replay) viewRevision += 1;
          pages.set(path, {
            ...(conflict ? pending : previous),
            pageCount,
            nodes: pending.nodes,
            loading: false,
            error: replay ? undefined : error,
            cursor: conflict ? undefined : cursor,
            retryRefresh: refresh
          });
        }
      )
      .finally(() => foreground.delete(task));
    foreground.add(task);
    return task;
  }
  function openChildren(nodes: readonly ConversationFileTreeNode[]) {
    for (const node of nodes)
      if (node.kind === 'DIRECTORY' && options.expanded(node.path)) open(node.path);
  }
  function open(path: string) {
    viewRevision += 1;
    const current = page(path);
    if (!current || current.error) void load(path, !!current?.cursor);
    else openChildren(current.nodes);
  }
  function reload() {
    dirty = !options.visible();
    if (dirty) return;
    if (page('')) void replaceTree(false, true);
    else void load('');
  }
  watch(
    [options.target, options.publication, options.visible],
    ([target, publication, shown], [oldTarget, oldPublication]) => {
      // Selection and visibility can change together. Restore before opening any page.
      if (target === oldTarget && publication === oldPublication) {
        if (shown && target) {
          if (dirty) reload();
          else open('');
        }
        return;
      }
      retire();
      for (const [path, value] of pages) {
        if (!value.loading) continue;
        if (value.nodes.length) pages.set(path, { ...value, cursor: undefined, loading: false });
        else pages.delete(path);
      }
      if (target !== oldTarget) {
        if (oldTarget && oldPublication && pages.has(''))
          parked.set(oldPublication, { target: oldTarget, pages: new Map(pages) });
        pages.clear();
        dirty = false;
        if (!target || !publication) return;
        const cached = parked.get(publication);
        if (cached?.target === target) {
          parked.delete(publication);
          for (const [path, value] of cached.pages) pages.set(path, value);
          // The incoming Watch snapshot will publish fresh files. Don't read twice.
          return;
        }
      }
      if (target) reload();
    },
    { immediate: true }
  );
  onScopeDispose(retire);
  function lookup(path: string) {
    if (!options.target() || links.has(path)) return Promise.resolve(links.get(path) ?? undefined);
    const existing = pendingLinks.get(path);
    if (existing) return existing;
    const { signal } = controller;
    const task = options
      .read({ path, view: 'lookup' }, signal)
      .then((result) => {
        if (signal.aborted) return;
        const file = conversationFileForPath(result.files, path);
        links.set(path, file ?? null);
        return file;
      })
      .finally(() => {
        if (!signal.aborted) pendingLinks.delete(path);
      });
    pendingLinks.set(path, task);
    return task;
  }
  function image(path: string) {
    if (!links.has(path)) void lookup(path).catch(() => {});
    return links.get(path) ?? undefined;
  }
  return {
    page,
    open,
    load,
    refresh: () => load('', false, true),
    lookup,
    image,
    root: computed(() => page('')?.nodes ?? [])
  };
}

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
  nodes: readonly ConversationFileTreeNode[];
  loading: boolean;
  cursor?: string | undefined;
  error?: unknown;
  retryRefresh?: boolean;
}
// One cache per selected chat. A publication invalidates outstanding reads, not expansion intent.
export function useConversationFilePages(options: {
  target: () => string | undefined;
  publication: () => unknown;
  visible: () => boolean;
  expanded: (path: string) => boolean;
  read: (query: Query, signal: AbortSignal) => Promise<ConversationFiles>;
}) {
  const pages = shallowReactive(new Map<string, Page>());
  const links = shallowReactive(new Map<string, ConversationFileProjection | null>());
  const pendingLinks = new Map<string, Promise<ConversationFileProjection | undefined>>();
  let controller = new AbortController();
  let dirty = false;
  function retire() {
    controller.abort();
    controller = new AbortController();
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
  async function load(path: string, more = false, refresh = false) {
    const previous = page(path);
    if (!options.target() || previous?.loading || !visible(path)) return;
    const cursor = more ? previous?.cursor : undefined;
    refresh = refresh || !!previous?.retryRefresh;
    const { signal } = controller;
    pages.set(path, { ...previous, nodes: previous?.nodes ?? [], loading: true, error: undefined });
    try {
      const data = await options.read({ path, cursor, refresh }, signal);
      if (signal.aborted) return;
      const nodes: ConversationFileTreeNode[] = cursor ? [...(previous?.nodes ?? [])] : [];
      for (const child of data.directories ?? [])
        nodes.push({
          kind: 'DIRECTORY',
          path: child,
          name: child.split('/').at(-1)!,
          children: []
        });
      for (const file of data.files)
        nodes.push({ kind: 'FILE', name: file.displayName, path: file.relativePath, file });
      // Keep the current tree usable until the rescan succeeds. Only then retire
      // descendant reads and image URLs tied to the previous publication.
      if (refresh) {
        retire();
        pages.clear();
      }
      pages.set(path, { nodes, loading: false, cursor: data.nextCursor });
      for (const child of data.directories ?? []) if (options.expanded(child)) open(child);
    } catch (error) {
      if (!signal.aborted)
        pages.set(path, {
          nodes: previous?.nodes ?? [],
          loading: false,
          error,
          cursor: errorCode(error) === 'CONVERSATION_FILE_CONFLICT' ? undefined : cursor,
          retryRefresh: refresh
        });
    }
  }
  function open(path: string) {
    const current = page(path);
    if (!current || current.error) void load(path, !!current?.cursor);
    else
      for (const node of current.nodes)
        if (node.kind === 'DIRECTORY' && options.expanded(node.path)) open(node.path);
  }
  function invalidate() {
    retire();
    pages.clear();
    dirty = !options.visible();
    return load('');
  }
  watch(
    [options.target, options.publication],
    () => {
      void invalidate();
    },
    { immediate: true }
  );
  watch(options.visible, (shown) => {
    if (!shown || !options.target()) return;
    if (dirty) void invalidate();
    else open('');
  });
  onScopeDispose(() => controller.abort());
  async function branch(path: string, isCurrent: () => boolean) {
    const files: ConversationFileProjection[] = [];
    const { signal } = controller;
    let cursor: string | undefined;
    do {
      const data = await options.read({ path, view: 'branch', cursor }, signal);
      if (signal.aborted || !isCurrent()) throw new Error('CONVERSATION_FILE_CONFLICT');
      if (
        data.files.some((file) => !file.relativePath.startsWith(path + '/')) ||
        (data.nextCursor &&
          (data.nextCursor === cursor || (!data.files.length && !data.directories?.length)))
      )
        throw new Error('CONVERSATION_RESPONSE_INVALID');
      files.push(...data.files);
      cursor = data.nextCursor;
    } while (cursor);
    return files;
  }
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
    branch,
    lookup,
    image,
    root: computed(() => page('')?.nodes ?? [])
  };
}

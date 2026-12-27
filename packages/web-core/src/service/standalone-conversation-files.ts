import { conversationFileSourceSchema } from '@myagentroam/protocol';
import { showMessage } from './message-feedback-service.js';
import { filePreviewErrorMessage } from '../util/error-presentation.js';
import { ref, shallowRef, watch } from 'vue';
import type { ScopedHttpService } from './scoped-http-service.js';
import type { AdminState } from './admin-auth-service.js';
import { createConversationFileDownloadService } from './conversation-file-download-service.js';
import {
  createConversationFileReader,
  describeConversationLink
} from './conversation-file-service.js';
import { createStandaloneFileConnection } from './standalone-file-connection.js';
import {
  createConversationFileWindow,
  conversationPreviewUrl,
  type ConversationFileLocation
} from './conversation-file-window.js';
import {
  createStandaloneFileWindowService,
  CHAT_FILES_READY,
  STANDALONE_FILE_OPEN_EVENT
} from './standalone-file-window-service.js';
import { captureMobileLayerRoute } from './mobile-layer-history-service.js';
import { isHtmlFile } from '../util/file-preview.js';
import type { ConversationFileReference } from '../util/conversation-file-reference.js';

function parseTarget(url: string) {
  const parsed = new URL(url, location.href);
  const q = parsed.searchParams;
  const nodeId = q.get('nodeId');
  if (
    parsed.origin !== location.origin ||
    parsed.pathname !== location.pathname ||
    !nodeId ||
    q.get('source') !== 'conversation' ||
    q.get('standaloneFile') !== '1' ||
    q.has('htmlPreview') ||
    q.has('markdownPreview') ||
    q.get('workspaceId') !== q.get('conversationId')
  )
    return;
  const source = conversationFileSourceSchema.safeParse({
    conversationId: q.get('conversationId'),
    ...(q.has('logicalPath') ? { path: q.get('logicalPath') } : {}),
    ...(q.has('fileId') ? { fileId: q.get('fileId') } : {})
  });
  if (!source.success) return;
  const line = Number(q.get('line')),
    column = Number(q.get('column'));
  return {
    nodeId,
    conversationId: source.data.conversationId,
    reference: 'path' in source.data ? { path: source.data.path } : source.data.fileId,
    location: {
      line: line > 0 ? line : undefined,
      column: column > 0 ? column : undefined,
      heading: q.get('heading') ?? undefined
    }
  };
}

/** A connection is bound to a Node and a conversation generation. Never retarget a live carrier. */
function readerFor(
  http: ScopedHttpService,
  nodeId: string,
  conversationId: string,
  activeWorker: () => Promise<ServiceWorker | undefined>,
  onDownloadsIdle: () => void
) {
  let connection: ReturnType<typeof createStandaloneFileConnection> | undefined;
  const context = { nodeId, conversationId };
  let activeDownloads = 0;
  const downloads = createConversationFileDownloadService({
    http,
    activeWorker,
    retainDownload() {
      activeDownloads++;
      return () => {
        if (--activeDownloads === 0) onDownloadsIdle();
      };
    },
    openStream: (id, request, signal) => {
      connection ??= createStandaloneFileConnection({ http, ...context });
      return connection.connections.openStream(id, request, signal);
    }
  });
  return {
    ...createConversationFileReader({ downloads, requireContext: () => context }),
    selectedConversationId: { value: conversationId },
    hasDownloads: () => activeDownloads > 0,
    close: () => {
      connection?.close();
      connection = undefined;
    }
  };
}

export function createStandaloneConversationFiles(
  http: ScopedHttpService,
  activeWorker: () => Promise<ServiceWorker | undefined>
) {
  const failure = shallowRef<unknown>();
  const report = (error: unknown) =>
    showMessage(filePreviewErrorMessage(error, ''), 'error', error);
  const owner = createConversationFileWindow(report);
  const windows = createStandaloneFileWindowService();
  const readers = new Map<string, ReturnType<typeof readerFor>>();
  const key = (nodeId: string, conversationId: string) => JSON.stringify([nodeId, conversationId]);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const account = ref('');
  let userId: number | undefined;
  let restoring = true;
  const loading = ref(true);
  function reset() {
    restoring = true;
    owner.clear();
    for (const reader of readers.values()) reader.close();
    readers.clear();
    userId = undefined;
    account.value = '';
  }
  async function confirmAccount(intent: 'resume' | 'open' = 'resume') {
    const user = await http.request<AdminState>('/api/auth/me', { signal }).catch((error) => {
      reset();
      throw error;
    });
    signal.throwIfAborted();
    if (!user.authenticated || user.mustChangePassword || typeof user.userId !== 'number') {
      reset();
      throw new Error('UNAUTHENTICATED');
    }
    if (userId !== undefined && userId !== user.userId) {
      // Only a fresh opener request may start a new account's window. Never carry
      // an old tab, a relative link or a restore target across this boundary.
      reset();
      if (intent !== 'open') throw new Error('UNAUTHENTICATED');
    }
    userId = user.userId;
    account.value = String(userId);
  }
  // Store references, not projections, credentials or content. History belongs to this
  // browsing context even when a new window inherits a copy of sessionStorage.
  function saveHistory(urls: string[], index: number) {
    const query = urls[index];
    history.replaceState(
      { ...history.state, chatFiles: query ? { userId, urls, index } : undefined },
      '',
      query ? '?' + query : location.href
    );
    captureMobileLayerRoute();
  }
  function persist() {
    if (restoring || userId === undefined) return;
    const tabs = owner.tabs.tabs.value;
    const urls = tabs.map((tab) => {
      const frame = owner.frames.get(tab.id)!;
      return conversationPreviewUrl(tab.nodeId, frame.file, frame.location.value).split('?')[1]!;
    });
    const index = tabs.findIndex((tab) => tab.id === owner.tabs.activeTabId.value);
    saveHistory(urls, index);
    releaseUnusedReaders();
  }
  function releaseUnusedReaders() {
    const used = new Set(owner.tabs.tabs.value.map((tab) => key(tab.nodeId, tab.workspaceId)));
    for (const [id, reader] of readers)
      if (!used.has(id) && !reader.hasDownloads()) {
        reader.close();
        readers.delete(id);
      }
  }
  watch(
    () =>
      owner.tabs.tabs.value.map((tab) => [
        tab.id,
        owner.tabs.activeTabId.value === tab.id,
        owner.frames.get(tab.id)?.location.value
      ]),
    persist,
    { flush: 'post' }
  );
  async function open(
    nodeId: string,
    conversationId: string,
    reference: ConversationFileReference,
    target: ConversationFileLocation,
    link = false
  ) {
    const id = key(nodeId, conversationId);
    const reader =
      readers.get(id) ??
      readerFor(http, nodeId, conversationId, activeWorker, releaseUnusedReaders);
    const file = link
      ? await describeConversationLink(reader, reference, signal)
      : await reader.describeFile(reference, signal);
    if (!file) return;
    signal.throwIfAborted();
    if (link && isHtmlFile(file.relativePath)) {
      windows.open(conversationPreviewUrl(nodeId, file, {}, 'html'));
      return;
    }
    readers.set(id, reader);
    return owner.open(nodeId, file, reader, target);
  }
  async function openUrl(url: string) {
    const target = parseTarget(url);
    if (!target) throw new Error('CONVERSATION_FILE_INVALID');
    return open(target.nodeId, target.conversationId, target.reference, target.location);
  }
  async function restore() {
    await confirmAccount();
    const saved = history.state?.chatFiles;
    if (saved && saved.userId !== userId) {
      reset();
      throw new Error('UNAUTHENTICATED');
    }
    if (
      saved?.userId === userId &&
      Array.isArray(saved.urls) &&
      saved.urls[saved.index] === location.search.slice(1)
    ) {
      let active: number | undefined;
      let failed: unknown;
      for (const [index, query] of saved.urls.entries()) {
        if (typeof query !== 'string') continue;
        try {
          const id = await openUrl('?' + query);
          if (index === saved.index) active = id;
        } catch (error) {
          signal.throwIfAborted();
          failed = error;
        }
      }
      if (active !== undefined) owner.tabs.activate(active);
      if (failed) {
        if (!owner.frames.size) throw failed;
        report(failed);
      }
    } else await openUrl(location.href);
    restoring = false;
    persist();
  }
  // Preserve click order when a second intent arrives during account or metadata lookup.
  let pending = Promise.resolve();
  function enqueue(operation: () => Promise<unknown>) {
    pending = pending.then(async () => {
      if (signal.aborted) return;
      failure.value = undefined;
      try {
        await operation();
      } catch (error) {
        if (!signal.aborted) {
          if (owner.frames.size) report(error);
          else failure.value = error;
        }
      } finally {
        loading.value = false;
      }
    });
  }
  function receive(event: Event) {
    const url = (event as CustomEvent).detail?.url;
    if (typeof url !== 'string' || !parseTarget(url)) return;
    event.preventDefault();
    enqueue(async () => {
      await confirmAccount('open');
      if (!owner.frames.size) {
        // Pin the new intent before metadata loading so Retry cannot replay the previous account.
        restoring = true;
        saveHistory([new URL(url, location.href).search.slice(1)], 0);
      }
      await openUrl(url);
      if (restoring) {
        restoring = false;
        persist();
      }
    });
  }
  function link(id: number, path: string) {
    const frame = owner.frames.get(id);
    if (frame)
      enqueue(async () => {
        await confirmAccount();
        if (owner.frames.get(id) === frame)
          await open(frame.nodeId, frame.file.conversationId, { path }, {}, true);
      });
  }
  function render(id: number, kind: 'html' | 'markdown') {
    const frame = owner.frames.get(id);
    if (frame) windows.open(conversationPreviewUrl(frame.nodeId, frame.file, {}, kind));
  }
  function start() {
    window.addEventListener(STANDALONE_FILE_OPEN_EVENT, receive, { signal });
    document.addEventListener(
      'visibilitychange',
      () => {
        if (!document.hidden && owner.frames.size) enqueue(confirmAccount);
      },
      { signal }
    );
    enqueue(restore);
    window.dispatchEvent(new Event(CHAT_FILES_READY));
  }
  function dispose() {
    lifetime.abort();
    reset();
  }
  return {
    owner,
    account,
    loading,
    failure,
    start,
    dispose,
    render,
    link,
    retry: () => enqueue(restore),
    close: () => {
      persist();
      dispose();
      window.close();
    }
  };
}

import { createComposerSendHistory } from '../../src/service/composer-send-history-service.js';
import { createAccountStorage } from '../../src/service/account-storage-service.js';
import { h, reactive, ref } from 'vue';
import { createTooltipApp } from './tooltip-app.js';
import ConversationEntryPage from '../../src/view/conversation/ConversationEntryPage.vue';
import ConversationMessageComposer from '../../src/view/conversation/ConversationMessageComposer.vue';
import ConversationWorkspacePage from '../../src/view/conversation/ConversationWorkspacePage.vue';
import type { ConversationSnapshot, ConversationSummary } from '@myagentroam/protocol';
import { ApiError } from '../../src/util/api-error.js';
import { createConversationEntryService } from '../../src/service/conversation-entry-service.js';
import { createConversationWorkspaceService } from '../../src/service/conversation-workspace-service.js';
import { createWorkbenchNodeConnectionService } from '../../src/service/workbench-node-connection-service.js';
import { createConversationFileDownloadService } from '../../src/service/conversation-file-download-service.js';
import { sendFileUploadBody } from '../../src/service/workspace-upload-stream.js';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { themePreferenceService } from '../../src/service/theme-preference-service.js';
import { consoleKeyboardShortcutService } from '../../src/service/console-keyboard-shortcut-service.js';
import '../../src/styles.css';

document.addEventListener('keydown', consoleKeyboardShortcutService.handle, { capture: true });
localePreferenceService().setLocale('en-US');
themePreferenceService().setTheme(
  new URL(location.href).searchParams.get('theme') === 'daylight' ? 'daylight' : 'dark'
);

// The page and domain services are real; Playwright supplies HTTP responses and Watch frames.
const existing = new URL(location.href).searchParams.has('existing');
const workspacePage = new URL(location.href).searchParams.has('workspace-page');
const unreadId = new URL(location.href).searchParams.get('unread');
const connected = ref(true);
if (workspacePage) {
  window.addEventListener('offline', () => (connected.value = false));
  window.addEventListener('online', () => (connected.value = true));
}
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const value = await response.json();
  if (!response.ok)
    throw new ApiError(
      value.error?.code ?? `REQUEST_FAILED_${response.status}`,
      value.error?.message ?? 'Hosted entry fixture request failed.',
      {},
      value.error?.details,
      value.error?.requestId
    );
  if (existing && path.endsWith('/watch') && init?.method === 'POST') {
    const body = JSON.parse(String(init.body));
    if (body.mode === 'initial') {
      const snapshot = await request<ConversationSnapshot>('/api/hosted-template-fixture/current');
      queueMicrotask(() =>
        workspace.handleWatchEvent({
          type: 'watch.conversation.snapshot',
          workbenchConnectionId: 'fixture-connection',
          watchId: body.watchId,
          nodeGeneration: 'fixture-generation',
          nodeId: snapshot.conversation.nodeId,
          conversationId: snapshot.conversation.id,
          revision: 1,
          snapshotSequence: snapshot.snapshotSequence,
          expiresAt: Date.now() + 30_000,
          payload: snapshot
        })
      );
    }
  }
  return value as T;
}

const nodeConnections = createWorkbenchNodeConnectionService({ http: { request } });
const composerSendHistory = createComposerSendHistory({ canUseNode: () => false });
composerSendHistory.bindStorage(createAccountStorage(localStorage, 1));
const workspace = createConversationWorkspaceService({
  composerSendHistory,
  downloads: createConversationFileDownloadService({
    http: { request },
    openStream: nodeConnections.openStream
  }),
  sendUploadBody: async ({ nodeId, conversationId, uploadId }, file, signal, onProgress) =>
    sendFileUploadBody(
      await nodeConnections.openStream(
        nodeId,
        { kind: 'conversation-file-upload', conversationId, uploadId },
        signal
      ),
      file,
      signal,
      onProgress
    ),
  request,
  workbenchConnectionId: () => (existing ? 'fixture-connection' : undefined),
  heartbeatMs: 30000,
  requestTimeoutMs: 5000,
  confirmationTimeoutMs: 5000
});
workspace.composerDraft.bindStorage(createAccountStorage(sessionStorage, 1));
if (new URL(location.href).searchParams.has('watch-events')) {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') workspace.handleVisibility();
    else void workspace.beginSelectedConversationWatch();
  });
  window.addEventListener('fixture-hosted-watch', (event) => {
    if (event instanceof CustomEvent && !workspace.applyDirectoryMessage(event.detail))
      workspace.handleWatchEvent(event.detail);
  });
}
const entry = createConversationEntryService(request, {
  submission: {
    onProjectFallback: () => {
      throw new Error('Unexpected project fallback in ungrouped fixture');
    },
    workspace,
    select: async (snapshot) => {
      workspace.selectConversation(
        snapshot.conversation.nodeId,
        snapshot.conversation.id,
        snapshot
      );
      await workspace.beginSelectedConversationWatch();
    }
  }
});

if (existing) {
  const snapshot = await request<ConversationSnapshot>('/api/hosted-template-fixture/current');
  if (workspacePage) await workspace.loadDirectoryPage({ kind: 'ungrouped' });
  workspace.selectConversation(
    snapshot.conversation.nodeId,
    snapshot.conversation.id,
    new URL(location.href).searchParams.has('initial-empty') ? undefined : snapshot
  );
  const watch = workspace.beginSelectedConversationWatch();
  if (new URL(location.href).searchParams.has('watch-pending')) void watch.catch(() => undefined);
  else await watch;
}

import WorkbenchSidebarPanel from '../../src/view/workbench/WorkbenchSidebarPanel.vue';
const strip = reactive({
  tabs: [],
  draft: false,
  startDraft() {
    this.draft = true;
  },
  newChat() {
    this.draft = true;
    workspace.clearSelectedConversation();
  },
  capturePromotion: () => () => {
    strip.draft = false;
  }
});
createTooltipApp({
  render: () =>
    workspacePage
      ? h(
          'main',
          {
            // Hosted content occupies the workbench, beside its fixed desktop sidebar.
            style: matchMedia('(max-width: 767px)').matches
              ? 'display:flex;height:100dvh'
              : 'display:flex;height:calc(100dvh - 18px);margin:9px 9px 9px var(--mar-workbench-sidebar-total-width)'
          },
          [
            h(
              WorkbenchSidebarPanel,
              {
                collapsed: location.search.includes('sidebar-collapsed'),
                ...(matchMedia('(max-width:767px)').matches
                  ? {
                      style:
                        'position:fixed;left:0;bottom:0;width:77vw;top:var(--mar-sidebar-header-height);z-index:10;' +
                        (location.search.includes('history-open') ? '' : 'display:none;')
                    }
                  : {})
              },
              () => h('div', { id: 'work-conversation-directory', style: 'height:100%' })
            ),
            h(ConversationWorkspacePage, {
              workspace,
              request,
              connected: connected.value,
              nodeOffline: new URL(location.href).searchParams.has('node-offline'),
              mobileViewport: matchMedia('(max-width: 767px)').matches,
              mobileFilesOpen: new URL(location.href).searchParams.has('files-open'),
              mobileHistoryOpen: new URL(location.href).searchParams.has('history-open'),
              active: true,
              strip,
              directoryOpen: !location.search.includes('sidebar-collapsed'),
              asideWidth: () => 320,
              restoringRoute: false,
              routeTarget: undefined,
              conversationUnreadKind: (_nodeId: string, id: string) =>
                id === unreadId ? 'unread' : undefined,
              selectConversation: async (conversation: ConversationSummary) => {
                strip.draft = false;
                workspace.selectConversation(conversation.nodeId, conversation.id);
                await workspace.restartSelectedConversationWatch();
              }
            })
          ]
        )
      : existing
        ? h('main', { style: 'padding: 1rem; max-width: 54rem; margin: 6rem auto;' }, [
            h(ConversationMessageComposer, {
              workspace,
              readonly: false,
              connected: true,
              mobileViewport: matchMedia('(max-width: 767px)').matches
            })
          ])
        : h(ConversationEntryPage, {
            request,
            workspace,
            entry,
            mobileViewport: matchMedia('(max-width: 767px)').matches,
            connected: true
          })
})
  .use(i18n)
  .mount('#app');

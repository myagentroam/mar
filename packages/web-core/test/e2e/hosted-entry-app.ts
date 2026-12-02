import { h } from 'vue';
import { createTooltipApp } from './tooltip-app.js';
import HostedConversationEntryPage from '../../src/view/conversation/HostedConversationEntryPage.vue';
import HostedConversationComposer from '../../src/view/conversation/HostedConversationComposer.vue';
import HostedConversationWorkspacePage from '../../src/view/conversation/HostedConversationWorkspacePage.vue';
import type { HostedConversationSnapshot, HostedConversationSummary } from '@myagentroam/protocol';
import { ApiError } from '../../src/util/api-error.js';
import { createHostedConversationEntryService } from '../../src/service/hosted-conversation-entry-service.js';
import { createHostedConversationWorkspaceService } from '../../src/service/hosted-conversation-workspace-service.js';
import { createWorkbenchNodeConnectionService } from '../../src/service/workbench-node-connection-service.js';
import { createHostedFileDownloadService } from '../../src/service/hosted-file-download-service.js';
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
      const snapshot = await request<HostedConversationSnapshot>(
        '/api/hosted-template-fixture/current'
      );
      queueMicrotask(() =>
        workspace.handleWatchEvent({
          type: 'watch.hosted-conversation.snapshot',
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
const workspace = createHostedConversationWorkspaceService({
  downloads: createHostedFileDownloadService({
    http: { request },
    openStream: nodeConnections.openStream
  }),
  sendUploadBody: async ({ nodeId, conversationId, uploadId }, file, signal, onProgress) =>
    sendFileUploadBody(
      await nodeConnections.openStream(
        nodeId,
        { kind: 'hosted-file-upload', conversationId, uploadId },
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
if (new URL(location.href).searchParams.has('watch-events')) {
  window.addEventListener('fixture-hosted-watch', (event) => {
    if (event instanceof CustomEvent && !workspace.projectActivityMessage(event.detail))
      workspace.handleWatchEvent(event.detail);
  });
}
const entry = createHostedConversationEntryService(request, {
  submission: {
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
  const snapshot = await request<HostedConversationSnapshot>(
    '/api/hosted-template-fixture/current'
  );
  if (workspacePage) await workspace.loadConversations();
  workspace.selectConversation(
    snapshot.conversation.nodeId,
    snapshot.conversation.id,
    new URL(location.href).searchParams.has('initial-empty') ? undefined : snapshot
  );
  const watch = workspace.beginSelectedConversationWatch();
  if (new URL(location.href).searchParams.has('watch-pending')) void watch.catch(() => undefined);
  else await watch;
}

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
            h(HostedConversationWorkspacePage, {
              workspace,
              request,
              connected: true,
              mobileViewport: matchMedia('(max-width: 767px)').matches,
              mobileHistoryOpen: new URL(location.href).searchParams.has('history-open'),
              sidebarCollapsed: new URL(location.href).searchParams.has('sidebar-collapsed'),
              restoringRoute: false,
              routeTarget: undefined,
              conversationUnreadKind: () => undefined,
              clearConversation: workspace.clearSelectedConversation,
              selectConversation: async (conversation: HostedConversationSummary) => {
                workspace.selectConversation(conversation.nodeId, conversation.id);
                await workspace.restartSelectedConversationWatch();
              }
            })
          ]
        )
      : existing
        ? h('main', { style: 'padding: 1rem; max-width: 54rem; margin: 6rem auto;' }, [
            h(HostedConversationComposer, {
              workspace,
              readonly: false,
              readonlyReason: '',
              connected: true,
              mobileViewport: matchMedia('(max-width: 767px)').matches
            })
          ])
        : h(HostedConversationEntryPage, {
            request,
            workspace,
            entry,
            mobileViewport: matchMedia('(max-width: 767px)').matches,
            connected: true
          })
})
  .use(i18n)
  .mount('#app');

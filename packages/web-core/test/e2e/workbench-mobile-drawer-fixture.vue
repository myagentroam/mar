<script setup lang="ts">
import FilePreviewSurface from '../../src/view/workspace/FilePreviewSurface.vue';
import WorkspaceFormatFilePage from '../../src/view/workspace/WorkspaceFormatFilePage.vue';
import { startFileDownload } from '../../src/service/file-download-action.js';
import { mountFileTransfers } from '../../src/service/mobile-file-transfer.js';
import { MarDialog, dismissMarDialogs } from '@myagentroam/mar-ui/dialog';
import { nextTick, onBeforeUnmount, provide, reactive, ref, watch } from 'vue';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../src/service/mobile-dialog-return-service.js';
import { MarMessageBox } from '../../src/service/message-box-service.js';
import { DOCUMENTATION_AVAILABLE_KEY } from '../../src/service/documentation-availability.js';
import ImagePreviewDialogs from '../../src/view/conversation/ImagePreviewDialogs.vue';
import WorkbenchNavigation from '../../src/view/workbench/WorkbenchNavigation.vue';
import QuickOpenDialog from '../../src/view/workspace/QuickOpenDialog.vue';
import WorkspaceTabs from '../../src/view/workspace/WorkspaceTabs.vue';
import { createWorkspaceTreeService } from '../../src/service/workspace-tree-service.js';
import { createWorkbenchNavigationService } from '../../src/service/workbench-navigation-service.js';
import { captureMobileLayerRoute } from '../../src/service/mobile-layer-history-service.js';
import { createMobileMenuHistoryService } from '../../src/service/mobile-menu-history-service.js';
import { mountWorkbenchServices } from '../../src/service/workbench-services.js';
import { createWorkbenchNotificationService } from '../../src/service/workbench-notification-service.js';
import type { WorkspaceUploadTask } from '../../src/service/workspace-upload-service.js';
import { createWebPerformanceDiagnostics } from '../../src/service/web-performance-diagnostic-service.js';
import type { WorkbenchView } from '../../src/util/workbench-route.js';
import type { SettingsSection } from '../../src/model/settings.js';
import type {
  ComposerAttachment,
  NodeSummary,
  WorkspaceTarget
} from '../../src/model/workbench.js';
import { translate } from '../../src/service/locale-preference-service.js';

const navigation = createWorkbenchNavigationService({
  initialView: 'nodes' as WorkbenchView,
  initialSettingsSection: 'account' as const,
  initialManagementSection: 'system',
  opensMobileSidebar: (view) => view !== 'conversations'
});
navigation.start();
function syncRoute(): void {
  const url = new URL(location.href);
  url.searchParams.set('view', navigation.view.value);
  history.replaceState(history.state, '', url);
  captureMobileLayerRoute();
}
const menuHistory = createMobileMenuHistoryService({
  isOpen: () => navigation.mobileViewport.value && navigation.mobileSidebarOpen.value,
  close: navigation.closeMobileSidebar,
  syncRoute
});
syncRoute();
menuHistory.start();
const notification = {
  id: 'notification-1',
  kind: 'run',
  title: 'Workspace: Session',
  message: 'Task completed',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  expiresAt: Date.now() + 600_000,
  read: false,
  target: {
    targetType: 'WORKSPACE_SESSION',
    nodeId: 'node',
    workspaceId: 'workspace',
    sessionId: 'session'
  }
};
const params = new URL(location.href).searchParams;
provide(DOCUMENTATION_AVAILABLE_KEY, !params.has('without-docs'));
const startedAt = Date.now() - 138_000;
const mixedRuns = [
  ['Personal Agent 设计分析与落地方案', '修正审批流程，补充回归测试'],
  ['MAR', '这里有缺漏，没按我方案做完'],
  ['修复连续 Commit 审查', 'review fix loop again, 有问题额外 review 一轮'],
  ['移动端文件树间距', '截图我看'],
  ['对话模式记忆框架', '检查上下文恢复和消息顺序'],
  ['工作台布局', '对比手机和桌面的效果'],
  ['monitor#UAT 会话', '分析最近 24 小时的活动记录'],
  ['最近运行', '检查不同来源的状态标签'],
  ['对话定时任务与调度支持', '核对审批与通知流程']
].map(([sessionTitle, userMessage], i) => {
  const start = startedAt + (i === 1 ? 105000 : -i * 360000);
  return {
    nodeId: 'node',
    runId: 'run-' + i,
    sessionTitle,
    userMessage,
    runner: 'mar-agent',
    ...(i % 2
      ? { targetType: 'CONVERSATION', conversationId: 'chat-' + i }
      : {
          workspaceId: 'workspace',
          workspaceName: i === 6 ? 'MyAgentRoam / Enterprise / Workspace' : 'MyAgentRoam',
          sessionId: 'session-' + i
        }),
    ...(i === 0 ? { pendingAttention: 'APPROVAL' } : {}),
    status: i < 2 ? 'RUNNING' : 'SUCCEEDED',
    createdAt: start,
    startedAt: start,
    completedAt: i < 2 ? null : start + 60000,
    sortAt: start,
    updatedAt: start,
    version: 1
  };
});
let notificationsRead = params.has('read');
let priorityNotificationRead = false;
const previews: (typeof notification & { label?: string })[] = [];
function addPreview(kind: string, title: string, message: string, label?: string) {
  const id = 'preview-' + previews.length;
  const item = {
    ...notification,
    id,
    kind,
    title,
    message,
    label,
    target: { ...notification.target, sessionId: id }
  };
  previews.unshift(item);
  service.projectServerMessage({ type: 'notification.created', notification: item });
}
let runPreview: typeof notification | undefined;
const longNotification = params.has('long-notification');
const priorityNotification =
  params.has('priority-notifications') || longNotification
    ? {
        ...notification,
        id: 'urgent-notification',
        kind: 'agent',
        label: 'urgent',
        title: longNotification
          ? `Review completed: ${'LongReference'.repeat(12)}`
          : 'Urgent workbench notification',
        message: longNotification
          ? '第一段通知正文\n第二段通知正文\n第三段通知正文\nEnd of notification'
          : notification.message,
        createdAt: notification.createdAt - 1000,
        target: {
          ...notification.target,
          sessionId: 'urgent-session',
          ...(longNotification ? { sessionName: 'Review session' } : {})
        }
      }
    : undefined;
const notificationCount = params.has('many-notifications')
  ? 120
  : params.has('one-notification')
    ? 1
    : priorityNotification
      ? 2
      : 30;
const service = createWorkbenchNotificationService(ref('fixture-user'), {
  onNotificationClick: async (item, begin) => {
    if ((await dismissMarDialogs(document, () => true)) === 'closed' && begin())
      opened.value = item.id;
  },
  request: async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/notifications/read-all' && init?.method === 'POST') notificationsRead = true;
    return {
      notifications: [
        ...previews.map((item) => ({ ...item, read: notificationsRead })),
        ...(runPreview ? [{ ...runPreview, read: notificationsRead }] : []),
        ...(priorityNotification
          ? [{ ...priorityNotification, read: notificationsRead || priorityNotificationRead }]
          : []),
        ...Array.from(
          { length: params.has('empty-activity') ? 0 : notificationCount },
          (_, index) => ({
            ...notification,
            id: `notification-${index}`,
            read: notificationsRead
          })
        )
      ],
      recentRuns: params.has('mixed-runs')
        ? mixedRuns
        : Array.from({ length: params.has('empty-activity') ? 0 : 30 }, (_, index) => ({
            nodeId: 'node',
            runId: `run-${index}`,
            workspaceId: 'workspace',
            workspaceName: 'Project',
            sessionId: `session-${index}`,
            ...(params.has('child-run') && index === 1 ? { sessionGroup: 'CHILD' } : {}),
            sessionTitle: `Session ${index}`,
            userMessage: `Review task ${index}`,
            runner: 'mar-agent',
            status: index === 0 && !params.has('stopped') ? 'RUNNING' : 'SUCCEEDED',
            createdAt: startedAt,
            startedAt,
            updatedAt: startedAt,
            completedAt: index === 0 && !params.has('stopped') ? null : startedAt + 40_000,
            sortAt: startedAt,
            version: 1
          }))
    } as T;
  }
});
mountWorkbenchServices(ref('fixture-user'), { notifications: service, translate, watch });
const fixtureLifetime = new AbortController();
window.addEventListener('fixture:read-all', service.markAllRead, {
  signal: fixtureLifetime.signal
});
if (params.has('file-transfers')) void service.start();
else void service.load();
const diagnostics = createWebPerformanceDiagnostics();
const opened = ref('');
const uploads = reactive<WorkspaceUploadTask[]>(
  params.has('uploads')
    ? (['FAILED', 'UPLOADING'] as const).map((status) => ({
        id: status,
        nodeId: 'node',
        workspaceId: 'workspace',
        directory: '.',
        overwrite: false,
        file: new File(['fixture'], 'report.txt'),
        name: 'report.txt',
        size: params.has('large-upload') ? 1024 ** 3 - 10240 : 7,
        receivedBytes: status === 'UPLOADING' ? 3 : 0,
        ...(status === 'FAILED' ? { error: 'UPLOAD_INTERRUPTED' } : {}),
        status,
        cancelled: false
      }))
    : []
);
const filePreview = ref(params.has('share-preview'));
const fileBusy = ref(false);
const sample = { path: 'Videos/Workshop.mp4', size: 5775360 };
const shareId = Symbol();
let failOnce = params.has('fail-once');
if (params.has('file-transfers') || filePreview.value) {
  mountFileTransfers(ref('fixture-user'), ref(window.innerWidth < 768), service);
  if (!filePreview.value)
    window.addEventListener('start-transfer', () => void transferFile(false), {
      signal: fixtureLifetime.signal
    });
}
async function transferFile(share = false) {
  const name = filePreview.value ? 'Workshop.mp4' : 'report.docx';
  const size = filePreview.value ? sample.size : 8 * 1024 * 1024;
  fileBusy.value = true;
  try {
    await startFileDownload(
      [name],
      async (deliver) =>
        deliver({
          fileName: name,
          size,
          async download(sink, signal) {
            const first = filePreview.value ? Math.ceil(size * 0.64) : size / 2;
            await sink.write(new Uint8Array(first));
            await new Promise<void>((resolve, reject) => {
              signal!.throwIfAborted();
              window.addEventListener('finish-transfer', () => resolve(), {
                once: true,
                signal: signal!
              });
              signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
            });
            if (failOnce) {
              failOnce = false;
              throw new Error('interrupted');
            }
            await sink.write(new Uint8Array(size - first));
            await sink.close();
          }
        }),
      { name, sharePreview: share ? shareId : undefined }
    );
  } finally {
    fileBusy.value = false;
  }
}
const activeUpload = uploads.find((task) => task.status === 'UPLOADING');
const quickOpen = ref(false);
let quickOpenOrigin: HTMLElement | undefined;
function showQuickOpen(): void {
  quickOpenOrigin =
    document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  quickOpen.value = true;
}
function closeQuickOpen(selected = false): void {
  quickOpen.value = false;
  // Mirror the workbench's explicit focus return for pointer dismissal.
  if (!selected) void nextTick(() => quickOpenOrigin?.focus());
}
const detailsOpen = ref(false);
const imageOpen = ref(false);
const draft = ref('Keep this draft');
const previewQuery = new URLSearchParams(location.search);
const treeRevealFixture = previewQuery.has('tree-reveal');
const settingsItems: { id: SettingsSection; label: string }[] = [
  { id: 'account', label: 'Account' }
];
if (previewQuery.has('sidebar-scroll')) {
  settingsItems.push(
    { id: 'usage', label: 'Usage' },
    { id: 'appearance', label: 'Appearance' },
    { id: 'my-apps', label: 'My apps' },
    { id: 'notifications', label: 'Notifications' },
    { id: 'quick-prompts', label: 'Quick prompts' },
    { id: 'personal-instructions', label: 'Personal instructions' },
    { id: 'git', label: 'Git' },
    { id: 'shortcuts', label: 'Shortcuts' },
    { id: 'about', label: 'About' }
  );
}
const treeGroupName = previewQuery.get('tree-group-name') ?? 'Team';
const tree = createWorkspaceTreeService({ persist: () => undefined });
const treeTarget = ref<WorkspaceTarget>({ nodeId: 'node', workspaceId: 'plain' });
const treeNodes = ['node', 'other'].map(
  (id) => ({ id, connected: true, disabled: false }) as NodeSummary
);
if (previewQuery.has('tree-owners')) {
  treeNodes[0] = { ...treeNodes[0]!, ownership: { ownerType: 'PERSONAL', ownerUserId: 1 } };
  treeNodes[1] = {
    ...treeNodes[1]!,
    ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 }
  };
}
tree.cacheWorkspaces('node', [
  { id: 'plain', path: '/plain', kind: 'DIRECTORY' },
  ...Array.from({ length: 35 }, (_, index) => ({
    id: `folder-${index}`,
    path: `/folder-${index}`,
    kind: 'DIRECTORY' as const
  })),
  { id: 'shared', path: '/target', kind: 'DIRECTORY', groupName: treeGroupName },
  { id: 'second', path: '/second-target', kind: 'DIRECTORY', groupName: 'Second team' }
]);
tree.cacheWorkspaces('other', [
  { id: 'shared', path: '/remote', kind: 'DIRECTORY', groupName: 'Other team' }
]);
const treeTabs = [
  { id: 'plain', nodeId: 'node', workspaceId: 'plain', label: 'Plain', lastActiveAt: 0 },
  { id: 'target', nodeId: 'node', workspaceId: 'shared', label: 'Target', lastActiveAt: 0 },
  { id: 'remote', nodeId: 'other', workspaceId: 'shared', label: 'Remote', lastActiveAt: 0 },
  { id: 'second', nodeId: 'node', workspaceId: 'second', label: 'Second', lastActiveAt: 0 }
];
function activateTreeTarget(target: WorkspaceTarget): void {
  treeTarget.value = { nodeId: target.nodeId, workspaceId: target.workspaceId };
  tree.revealWorkspace(target);
}
const attachmentPreview = previewQuery.has('attachment');
const imageSize = previewQuery.get('image');
const [imageWidth, imageHeight] =
  imageSize === 'landscape' ? [1600, 900] : imageSize === 'portrait' ? [200, 2000] : [40, 40];
const image = {
  name: 'Sample image',
  url: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${imageWidth}" height="${imageHeight}"><rect width="100%" height="100%" fill="blue"/></svg>`)}`
};
const imageAttachment: ComposerAttachment = {
  id: 'preview-image',
  file: new File([], image.name, { type: 'image/svg+xml' }),
  previewUrl: image.url,
  nodeId: 'node',
  workspaceId: 'workspace',
  receivedBytes: 0,
  status: 'COMPLETED'
};
async function closeDetails(done: () => void): Promise<void> {
  try {
    await MarMessageBox.confirm('Discard draft?', 'Confirm discard');
    done();
  } catch {
    /* Cancellation retains the draft. */
  }
}
async function messageBox(variant: 'alert' | 'prompt'): Promise<void> {
  try {
    await MarMessageBox[variant]('Message', 'Notice');
    opened.value = 'confirmed';
  } catch {
    opened.value = 'cancelled';
  }
}
function selectView(view: WorkbenchView): void {
  const collapse =
    navigation.view.value === view &&
    navigation.mobileSidebarOpen.value &&
    navigation.mobileUtilityPanel.value === undefined;
  navigation.selectView(view);
  if (collapse) navigation.closeMobileSidebar();
  syncRoute();
}
function confirmPriorityNotificationRead(): void {
  if (!priorityNotification) return;
  priorityNotificationRead = true;
  service.projectServerMessage({
    type: 'notification.session-read',
    nodeId: priorityNotification.target.nodeId,
    workspaceId: priorityNotification.target.workspaceId,
    sessionId: priorityNotification.target.sessionId,
    notificationIds: [priorityNotification.id],
    readAt: Date.now()
  });
}

function preview(): void {
  if (params.get('preview') === 'run') {
    runPreview = {
      ...notification,
      id: runPreview ? 'next-preview' : 'run-preview',
      title: params.get('preview-title') ?? 'Workspace: Background session',
      message: params.get('preview-message') ?? notification.message
    };
    service.projectServerMessage({ type: 'notification.created', notification: runPreview });
    return;
  }
  service.notify({
    id: 'preview',
    kind: 'web-update',
    title: 'New version',
    message: 'Reload to update',
    version: '0.10.2',
    action: 'RELOAD_PAGE'
  });
}
onBeforeUnmount(() => {
  menuHistory.dispose();
  navigation.dispose();
  fixtureLifetime.abort();
  service.dispose();
});
</script>

<template>
  <main class="console-shell">
    <input
      v-if="activeUpload"
      v-model.number="activeUpload.receivedBytes"
      type="number"
      hidden
      aria-label="Received bytes"
    />
    <WorkbenchNavigation
      web-version="0.10.1"
      :view="navigation.view.value"
      :navigation-items="[
        { id: 'nodes', label: translate('navigation.nodes') },
        { id: 'automations', label: translate('generated.automation.panelTitle') },
        { id: 'management', label: translate('navigation.management') },
        { id: 'settings', label: translate('navigation.settings') }
      ]"
      settings-section="account"
      :settings-items="settingsItems"
      management-section="system"
      :management-items="[{ id: 'system', label: 'System', icon: 'system' }]"
      :sidebar-collapsed="navigation.sidebarCollapsed.value"
      :mobile-sidebar-open="navigation.mobileSidebarOpen.value"
      :mobile-utility-panel="navigation.mobileUtilityPanel.value"
      :sidebar-content-visible="
        !navigation.sidebarCollapsed.value || navigation.mobileSidebarOpen.value
      "
      :nodes="treeRevealFixture ? treeNodes : []"
      :expanded-node-ids="tree.expandedNodeIds.value"
      :workspace-target="treeRevealFixture ? treeTarget : undefined"
      :workspace-tree-reveal-target="tree.revealTarget.value"
      :dragging-workspace="undefined"
      :loading="false"
      :node-label="(node) => node.id"
      :workspace-label="(workspace) => workspace.path"
      :workspaces="tree.workspacesForNode"
      :mobile-viewport="navigation.mobileViewport.value"
      :notification-service="service"
      :performance-diagnostics="diagnostics"
      :uploads="uploads"
      :upload-status-label="
        (task) =>
          translate(
            task.status === 'UPLOADING'
              ? 'generated.workspaceUploadService.uploading'
              : 'generated.workspaceUploadService.failed'
          )
      "
      @select-navigation="selectView"
      @select-mobile-utility-panel="navigation.selectMobileUtilityPanel"
      @close-mobile-sidebar="navigation.closeMobileSidebar"
      @open-recent-run="opened = $event.sessionId"
      @open-notification="service.openNotification"
      @retry-upload="opened = `retry:${$event.id}`"
      @remove-upload="opened = `remove:${$event.id}`"
      @cancel-upload="opened = `cancel:${$event.id}`"
      @toggle-node="tree.toggleNode"
    />
    <FilePreviewSurface
      v-if="filePreview"
      overlay
      label="Workshop.mp4"
      :request-dismiss="
        async () => {
          filePreview = false;
        }
      "
    >
      <WorkspaceFormatFilePage
        :file="sample"
        kind="video"
        :downloading="fileBusy"
        share-enabled
        fullscreen
        content-url="/test-video.mp4"
        @download="transferFile"
        @close="filePreview = false"
      />
    </FilePreviewSurface>
    <section class="fixture-workspace" :class="{ 'tree-reveal-fixture': treeRevealFixture }">
      <template v-if="treeRevealFixture">
        <WorkspaceTabs
          placement="body"
          :tabs="treeTabs"
          :active-tab-id="
            treeTabs.find(
              (tab) =>
                tab.nodeId === treeTarget.nodeId && tab.workspaceId === treeTarget.workspaceId
            )?.id
          "
          :node-label="(tab) => tab.nodeId"
          :direct-available="() => false"
          :direct-description="() => undefined"
          :run-activity="() => undefined"
          :unread-kind="() => undefined"
          @activate="activateTreeTarget"
        />
        <button
          type="button"
          @click="navigation.sidebarCollapsed.value = !navigation.sidebarCollapsed.value"
        >
          Toggle resource sidebar
        </button>
        <button
          type="button"
          @click="
            activateTreeTarget(treeTabs[1]!);
            activateTreeTarget(treeTabs[2]!);
          "
        >
          Switch targets quickly
        </button>
        <button type="button" @click="tree.cacheWorkspaces('other', [])">
          Unload remote resources
        </button>
        <button
          type="button"
          @click="
            tree.cacheWorkspaces('other', [
              { id: 'shared', path: '/remote', kind: 'DIRECTORY', groupName: 'Other team' }
            ])
          "
        >
          Load remote resources
        </button>
      </template>
      <template v-if="params.has('stack')">
        <button
          @click="addPreview('agent', '发布检查', '发现两项阻塞问题，请查看检查结果。', 'urgent')"
        >
          Urgent preview
        </button>
        <button @click="addPreview('approval', '工作台：更新依赖', '需要审批，点击打开会话。')">
          Approval preview
        </button>
        <button @click="addPreview('run', '工作台：导出报告', '任务已完成，点击查看报告。')">
          Ordinary preview
        </button>
        <button
          @click="
            addPreview('agent', '设计评审', '新版首页已准备好，请查看。', 'review_requested');
            addPreview('user-input', '工作台：整理文档', '需要你选择文档的输出格式。');
          "
        >
          Batch previews
        </button>
      </template>
      <input aria-label="Background input" />
      <button v-if="priorityNotification" type="button" @click="confirmPriorityNotificationRead">
        Confirm notification read
      </button>
      <button type="button" @click="preview">Preview notification</button>
      <button type="button" @click="showQuickOpen">Open quick open</button>
      <button type="button" @click="detailsOpen = true">Open guarded details</button>
      <button type="button" @click="imageOpen = true">Open image preview</button>
      <button type="button" @click="messageBox('alert')">Open alert</button>
      <button type="button" @click="messageBox('prompt')">Open prompt</button>
      <output aria-label="Opened target">{{ opened }}</output>
    </section>
    <MarDialog
      v-if="detailsOpen"
      v-model="detailsOpen"
      title="Guarded details"
      :close-locked="params.has('locked')"
      :before-close="closeDetails"
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
    >
      <input v-model="draft" aria-label="Draft" />
    </MarDialog>
    <ImagePreviewDialogs
      :attachment-open="attachmentPreview && imageOpen"
      :attachment="attachmentPreview ? imageAttachment : undefined"
      :conversation="image"
      :conversation-open="!attachmentPreview && imageOpen"
      @update:attachment-open="imageOpen = $event"
      @update:conversation-open="imageOpen = $event"
    />
    <QuickOpenDialog
      v-if="quickOpen"
      :open="quickOpen"
      :node-id="undefined"
      :workspace-id="undefined"
      :files-ready="false"
      :nodes="[]"
      :sessions="[]"
      :session-title="(session) => session.id"
      :workspace-tabs="[]"
      @close="closeQuickOpen"
    />
  </main>
</template>

<style scoped>
.fixture-workspace {
  margin: 96px 72px;
}
@media (min-width: 768px) {
  .tree-reveal-fixture {
    margin-left: calc(var(--mar-workbench-sidebar-total-width) + 24px);
  }
}
.sidebar-scrim {
  position: fixed;
  z-index: 7;
  inset: var(--mar-sidebar-header-height) 0 0;
  border: 0;
  background: var(--mar-overlay-backdrop);
}
</style>

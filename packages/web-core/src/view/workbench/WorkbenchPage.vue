<script setup lang="ts" generic="ManagementSection extends string, RegistrationContext">
import { showMessage } from '../../service/message-feedback-service.js';
import { transferUploadsKey } from '../../service/mobile-file-transfer.js';
import {
  quickOpenKeys,
  shortcutKeysLabel,
  shortcutTooltip
} from '../../service/console-shortcut-keys.js';
import { desktopHost, publishAppearance } from '../../service/desktop-host.js';
import { paletteRevision } from '../../service/theme-preference-service.js';
import { settingsNavigationKey } from '../../service/settings-navigation.js';
import DesktopDownloads from './DesktopDownloads.vue';
import OperatorStatus from './OperatorStatus.vue';
import ExtensionPreviewBar from '../mini-apps/ExtensionPreviewBar.vue';
import { vMarLoading } from '@myagentroam/mar-ui/loading';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarButton } from '@myagentroam/mar-ui/button';
import LoginPage from '../../view/LoginPage.vue';
import AuthenticationUnavailable from '../../view/AuthenticationUnavailable.vue';
import logoIcon from '../../assets/logo-icon.png';
import QuickOpenDialog from '../../view/workspace/QuickOpenDialog.vue';
import WorkbenchNavigation from '../../view/workbench/WorkbenchNavigation.vue';
import MiniAppLauncher from '../mini-apps/MiniAppLauncher.vue';
import PasswordGate from '../../view/PasswordGate.vue';
import ImagePreviewDialogs from '../../view/conversation/ImagePreviewDialogs.vue';
import type { WorkbenchShellView, WorkbenchSurfaceView } from '../workbench-contract.js';
import FilePreviewLoading from '../workspace/FilePreviewLoading.vue';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import WorkbenchSurface from './WorkbenchSurface.vue';
import { useI18n } from 'vue-i18n';

import WorkspaceGroupMoveDialog from '../workspace/WorkspaceGroupMoveDialog.vue';
import { workspaceMenuKey } from '../workspace/workspace-menu.js';
import { createMobileLayerHistoryService } from '../../service/mobile-layer-history-service.js';
import { onMounted, onBeforeUnmount, computed, provide, ref, watchEffect } from 'vue';
import { observeWorkbenchViewport } from '../../service/workbench-viewport.js';
import NodeDetailsDialogs from '../settings/NodeDetailsDialogs.vue';
import type { NodeDetailsData, WorkspaceDetailsData } from '../../model/node-details.js';
import type { NodeSummary, Workspace } from '../../model/workbench.js';
const props = defineProps<{
  page: WorkbenchShellView<ManagementSection, RegistrationContext>;
  surface: WorkbenchSurfaceView<ManagementSection, RegistrationContext>;
}>();
const emit = defineEmits<{ openWorkspaceDetails: [nodeId: string, workspace: Workspace] }>();
const { t } = useI18n();
const sections = props.page.application.sections;
provide(settingsNavigationKey, sections);
const contextHistory = createMobileLayerHistoryService({
  isOpen: () => !gated.value && props.page.application.canReturn,
  close: () => props.page.application.returnContext()
});
onMounted(() => contextHistory.start());
onBeforeUnmount(() => contextHistory.dispose());
const shell = ref<HTMLElement>();
const gated = computed(
  () =>
    !props.page.identity.adminLoaded ||
    !props.page.identity.admin.authenticated ||
    props.page.identity.locked
);
const host = desktopHost();
provide(
  transferUploadsKey,
  computed(() => props.page.uploads.workspaceUploadTasks)
);
const integrated = computed(
  () =>
    host?.platform === 'win32' &&
    !gated.value &&
    !props.page.layout.mobileViewport &&
    !props.page.files.standaloneFileMode
);
const frameVersions = computed(() => {
  const desktop = host?.desktopVersion;
  const server = props.page.resources.serverVersion;
  return [
    desktop && t('navigation.desktopVersion', { version: desktop }),
    server && t('navigation.serverVersion', { version: server.replace(/^v/i, '') })
  ]
    .filter(Boolean)
    .join(' · ');
});
if (host) {
  const stopResults = host.watchNodeResult?.((success) => {
    if (!gated.value)
      showMessage(
        t(success ? 'navigation.nodeInstalled' : 'navigation.nodeInstallFailed'),
        success ? 'success' : 'error'
      );
  });
  onBeforeUnmount(() => stopResults?.());
  watchEffect(() => host.overlay(integrated.value), { flush: 'post' });
  watchEffect(
    () => {
      if (gated.value) {
        host.appearance(null);
        return;
      }
      void paletteRevision.value;
      publishAppearance(host);
    },
    { flush: 'post' }
  );
  onBeforeUnmount(() => {
    host.overlay(false);
    host.appearance(null);
  });
}
watchEffect((cleanup) => {
  if (shell.value && !gated.value && props.page.layout.mobileViewport) {
    cleanup(observeWorkbenchViewport(shell.value));
  }
});
const panelStyle = computed(() => {
  const sidebar = props.page.layout.panelWidths.sidebar;
  const inspector = props.page.layout.panelWidths.compact;
  return {
    ...(sidebar === undefined
      ? {}
      : {
          '--mar-workbench-sidebar-width': `min(${sidebar}px, var(--mar-sidebar-available-width))`,
          '--mar-workbench-sidebar-total-width':
            'calc(var(--mar-activity-rail-width) + var(--mar-workbench-sidebar-width))'
        }),
    ...(inspector === undefined ? {} : { '--mar-inspector-width': `${inspector}px` })
  };
});
const workspaceDetails = ref<{ readonly nodeId: string; readonly workspace: Workspace }>();
const workspaceDetailsOpen = ref(false);
const nodeDetailsRefreshing = ref(false);
function openWorkspaceDetails(nodeId: string, workspace: Workspace): void {
  emit('openWorkspaceDetails', nodeId, workspace);
  workspaceDetails.value = { nodeId, workspace };
  workspaceDetailsOpen.value = true;
}
const groupTarget = ref<{ nodeId: string; workspace: Workspace }>();
// The shell survives authentication changes, but dialog targets belong to the current user.
watchEffect(() => {
  if (!gated.value && !props.page.identity.authenticationUnknown) return;
  workspaceDetailsOpen.value = false;
  workspaceDetails.value = undefined;
  groupTarget.value = undefined;
});
function requestWorkspaceGroupMove(nodeId: string, workspace: Workspace): void {
  groupTarget.value = { nodeId, workspace };
}
function saveGroup(groupName: string | null): void {
  const target = groupTarget.value;
  if (!target) return;
  groupTarget.value = undefined;
  void props.page.tree.moveWorkspaceGroup(target.nodeId, target.workspace, groupName);
}
provide(workspaceMenuKey, {
  get current() {
    const { resources, selection, identity } = props.page;
    const target = selection.workspaceTarget;
    const workspace = resources.selectedWorkspace;
    if (!target || !workspace || workspace.id !== target.workspaceId) return undefined;
    const node = resources.nodes.find((candidate) => candidate.id === target.nodeId);
    return node && { node, workspace, loading: identity.loading };
  },
  details: openWorkspaceDetails,
  rename: (nodeId, workspace) => props.page.tree.renameWorkspace(nodeId, workspace),
  moveGroup: requestWorkspaceGroupMove
});
function workspaceDetailsNode(): NodeSummary | undefined {
  return props.page.resources.nodes.find(
    (candidate) => candidate.id === workspaceDetails.value?.nodeId
  );
}
function workspaceDetailsNodeLabel(): string | undefined {
  const node = workspaceDetailsNode();
  return node === undefined ? undefined : props.page.resources.nodeLabel(node);
}
const nodeDetailsData = computed<NodeDetailsData | undefined>(() => {
  const details = props.page.resources.nodeDetails;
  if (details === undefined) return undefined;
  const node =
    props.page.resources.nodes.find((candidate) => candidate.id === details.id) ?? details;
  return { ...node, label: props.page.resources.nodeLabel(node) };
});
async function refreshNodeDetails(): Promise<void> {
  if (nodeDetailsRefreshing.value || props.page.resources.nodeDetails === undefined) return;
  nodeDetailsRefreshing.value = true;
  try {
    await props.page.resources.refreshNodes();
  } finally {
    nodeDetailsRefreshing.value = false;
  }
}
const workspaceDetailsData = computed<WorkspaceDetailsData | undefined>(() => {
  const workspace = workspaceDetails.value?.workspace;
  if (workspace === undefined) return undefined;
  return { ...workspace, label: workspace.displayName || workspace.path };
});
function closeStandaloneFileWindow(): void {
  window.close();
}
</script>
<template>
  <main
    ref="shell"
    :inert="page.identity.signingOut"
    class="console-shell"
    :style="panelStyle"
    :class="{ 'console-shell--gate': gated, 'desktop-frame': integrated }"
  >
    <div
      v-if="!page.identity.adminLoaded"
      class="mar-page-loading-state"
      role="status"
      aria-busy="true"
      :aria-label="t('common.loading')"
    >
      <MarBusyIndicator />
    </div>
    <AuthenticationUnavailable
      v-else-if="page.identity.authenticationUnknown"
      :loading="page.identity.authenticationRestoring"
      :logo-url="logoIcon"
      @retry="page.identity.refreshAdmin"
    />
    <LoginPage
      v-else-if="!page.identity.admin.authenticated"
      :loading="page.identity.loading"
      :logo-url="logoIcon"
      @login="page.identity.login"
    >
      <template #identity-extension><slot name="identity-extension" /></template>
    </LoginPage>

    <PasswordGate
      v-else-if="page.identity.locked"
      v-model:password="page.identity.newPassword"
      :validation-error="page.identity.passwordValidationError"
      :loading="page.identity.loading"
      @clear-error="page.identity.passwordValidationError = ''"
      @submit="page.identity.changePassword"
    />

    <template v-else>
      <input
        :ref="
          (element) => (page.uploads.workspaceUploadRecoveryInput = element as HTMLInputElement)
        "
        class="workspace-upload-input"
        type="file"
        :aria-label="t('workbench.recoverUpload')"
        @change="page.uploads.recoverWorkspaceUpload"
      />
      <div v-if="integrated" class="desktop-titlebar" role="toolbar" aria-label="MAR Desktop">
        <div class="desktop-brand">
          <a href="/" :aria-label="t('navigation.home')"><img :src="logoIcon" alt="" /></a>
          <div>
            <strong>{{ t('common.productName') }}</strong
            ><span v-if="frameVersions">{{ frameVersions }}</span>
          </div>
        </div>
        <MarButton
          text
          class="desktop-quick-open"
          aria-haspopup="dialog"
          @click="page.interactions.showQuickOpen"
        >
          <MarIcon class="desktop-search-icon" name="search" aria-hidden="true" />
          <span class="desktop-quick-label">{{ t('generated.quickOpenDialog.quickOpen') }}</span>
          <kbd v-if="quickOpenKeys.length" aria-hidden="true">{{
            shortcutKeysLabel(quickOpenKeys)
          }}</kbd>
        </MarButton>
        <div class="desktop-actions">
          <DesktopDownloads
            v-if="host?.showDownloads"
            :watch-downloads="host.watchDownloads"
            @open="host.showDownloads()"
          />
          <MarButton
            v-if="host?.showMenu"
            text
            icon="more"
            class="desktop-menu mar-icon-action"
            aria-haspopup="menu"
            :aria-label="t('navigation.desktopMenu')"
            v-tooltip="shortcutTooltip(t('navigation.desktopMenu'), [{ key: 'Alt' }])"
            aria-keyshortcuts="Alt"
            @click="host.showMenu($event.detail === 0)"
          />
        </div>
      </div>
      <WorkbenchNavigation
        :aria-hidden="page.files.standaloneFileMode || undefined"
        :inert="page.files.standaloneFileMode"
        :web-version="page.application.webVersion"
        :view="page.application.view"
        :schedule-section="page.application.scheduleLocation?.section"
        :schedule-session-scoped="page.application.scheduleLocation?.session !== undefined"
        :navigation-items="page.application.navigationItems"
        v-model:directory="page.selection.strip.directory"
        :settings-section="page.application.settingsSection"
        :settings-items="page.application.settingsItems"
        :management-section="page.application.managementSection"
        :management-items="page.application.managementItems"
        :sidebar-collapsed="page.layout.sidebarCollapsed"
        :mobile-sidebar-open="page.layout.mobileSidebarOpen"
        :sidebar-content-visible="page.layout.sidebarContentVisible"
        :nodes="page.tree.orderedNodes"
        :refreshing-tree="page.tree.refreshingTree"
        :workspace-startup-status="page.tree.startupStatus"
        :mobile-viewport="page.layout.mobileViewport"
        :mobile-utility-panel="page.layout.mobileUtilityPanel"
        :mobile-files-open="page.conversation.conversationMobileFilesOpen"
        :expanded-node-ids="page.tree.expandedNodeIds"
        :workspace-tree-reveal-target="page.tree.workspaceTreeRevealTarget"
        :workspace-target="page.selection.workspaceTarget"
        :dragging-workspace="page.tree.draggingWorkspace"
        :loading="page.identity.loading"
        :can-register-node="page.identity.admin.managementWritable === true"
        :notification-service="page.notifications"
        :performance-diagnostics="page.application.webPerformanceDiagnostics"
        :uploads="page.uploads.workspaceUploadTasks"
        :upload-status-label="page.uploads.workspaceUploadStatusLabel"
        :node-label="page.resources.nodeLabel"
        :workspace-label="page.selection.workspaceTabLabel"
        :workspaces="page.tree.orderedWorkspaces"
        @resize-sidebar="page.layout.setPanelWidth('sidebar', $event)"
        @select-navigation="
          (target) =>
            target === page.application.view
              ? page.application.selectPrimaryNavigation(target)
              : sections.request(() => page.application.selectPrimaryNavigation(target))
        "
        @select-schedule-section="page.application.selectScheduleSection"
        @select-mobile-utility-panel="page.layout.selectMobileUtilityPanel"
        @close-mobile-sidebar="page.layout.closeMobileSidebar"
        @select-settings="
          (section) =>
            section === page.application.settingsSection
              ? page.application.selectSettingsSection(section)
              : sections.request(() => page.application.selectSettingsSection(section))
        "
        @select-management="
          (section) =>
            section === page.application.managementSection
              ? page.application.selectManagementSection(section)
              : sections.request(() => page.application.selectManagementSection(section))
        "
        @move-node="page.tree.moveNode"
        @move-workspace="page.tree.moveTreeWorkspace"
        @toggle-node="page.tree.toggleNodeExpansion"
        @refresh-node-workspaces="page.tree.refreshNodeWorkspaces"
        @refresh-workspace-tree="page.tree.refreshWorkspaceTree"
        @register-node="page.registration.openNodeRegistrationFromTree"
        @add-workspace="page.tree.addWorkspaceForNode"
        @open-node-details="page.resources.showNodeDetails"
        @open-workspace="page.tree.openWorkspaceFromTree"
        @start-workspace-drag="page.tree.startWorkspaceDrag"
        @end-workspace-drag="page.tree.endWorkspaceDrag"
        @reorder-workspace="page.tree.reorderWorkspace"
        @move-workspace-to-group="page.tree.moveWorkspaceToGroup"
        @remove-workspace="page.tree.removeWorkspace"
        @open-notification="page.application.openWorkbenchNotification"
        @open-recent-run="page.application.openRecentRun"
        @open-session-target="page.selection.openSessionGroupTarget"
        @retry-upload="page.uploads.retryWorkspaceUpload"
        @cancel-upload="page.uploads.cancelWorkspaceUpload"
        @remove-upload="page.uploads.deleteWorkspaceUpload"
      >
        <template #mini-apps="{ pinSlots }">
          <MiniAppLauncher
            :user-id="String(page.identity.admin.userId)"
            :pin-slots="pinSlots"
            v-if="page.identity.admin.userId !== undefined && !page.files.standaloneFileMode"
            :mobile="page.layout.mobileViewport"
          />
        </template>
      </WorkbenchNavigation>
      <Transition name="workspace-scrim">
        <button
          v-if="page.layout.mobileViewport && page.layout.mobileWorkspaceSurface !== 'conversation'"
          class="workspace-surface-scrim"
          :aria-label="t('workbench.closeWorkspaceTools')"
          type="button"
          @click="page.layout.closeMobileWorkspaceSurface"
        ></button>
      </Transition>
      <slot name="surface">
        <WorkbenchSurface
          :page="surface"
          :aria-hidden="page.files.standaloneFileMode || undefined"
          :inert="page.files.standaloneFileMode"
        />
      </slot>
      <div
        v-if="
          page.files.standaloneFileMode &&
          (page.files.standaloneFileLoading || page.files.standaloneFileError)
        "
        class="standalone-file-loading"
        :aria-busy="page.files.standaloneFileLoading"
        aria-live="polite"
      >
        <template v-if="page.files.standaloneFileError">
          <p>{{ t('generated.standaloneFilePreviewPage.unableToReadTheFileCheckYour') }}</p>
          <MarButton @click="closeStandaloneFileWindow">
            {{ t('generated.filePreviewDialog.closePreview') }}
          </MarButton>
        </template>
        <FilePreviewLoading v-else variant="page" />
      </div>
      <WorkspaceGroupMoveDialog
        v-if="groupTarget"
        :workspace="groupTarget.workspace"
        :workspaces="page.tree.orderedWorkspaces(groupTarget.nodeId)"
        @save="saveGroup"
        @close="groupTarget = undefined"
      />
      <slot name="resource-details">
        <NodeDetailsDialogs
          v-model:node-open="page.resources.nodeDetailsDialogOpen"
          v-model:workspace-open="workspaceDetailsOpen"
          v-model:usage-open="page.resources.runnerUsageDialogOpen"
          :node="nodeDetailsData"
          :workspace="workspaceDetailsData"
          :workspace-node-id="workspaceDetailsNode()?.id"
          :workspace-node-connected="workspaceDetailsNode()?.connected"
          :workspace-git-manageable="workspaceDetails?.workspace.manageable"
          :workspace-secret-manageable="workspaceDetails?.workspace.manageable"
          :workspace-node-label="workspaceDetailsNodeLabel()"
          :usage="page.resources.runnerUsageDetails"
          :usage-loading="page.resources.runnerUsageLoading"
          :usage-disabled-reason="page.resources.runnerUsageDisabledReason"
          :node-refreshable="page.resources.nodeDetails !== undefined"
          :node-refreshing="nodeDetailsRefreshing"
          :secret-writable="true"
          :request="page.identity.request"
          @refresh-node="refreshNodeDetails"
          @usage="page.resources.showRunnerUsage"
        />
      </slot>
    </template>
    <ImagePreviewDialogs
      v-model:attachment-open="page.interactions.attachmentPreviewOpen"
      v-model:conversation-open="page.interactions.conversationImagePreviewOpen"
      :attachment="page.interactions.attachmentPreview"
      :conversation="page.interactions.conversationImagePreview"
      @clear-attachment="page.interactions.attachmentPreview = undefined"
      @clear-conversation="page.interactions.conversationImagePreview = undefined"
      @conversation-close="page.interactions.invalidateConversationFilePreview"
      @conversation-error="page.interactions.handleConversationImagePreviewError"
    />
    <QuickOpenDialog
      :session-search-ready="page.sessionList.quickOpenSessionSearchReady"
      :session-group="page.sessionList.workspaceSessionGroup"
      :open="page.interactions.quickOpenVisible"
      :node-id="page.selection.workspaceTarget?.nodeId"
      :workspace-id="page.selection.workspaceTarget?.workspaceId"
      :files-ready="page.files.filesReady"
      :conversation-first="page.application.view === 'conversations'"
      :nodes="page.resources.nodes"
      :sessions="page.sessionList.sessions"
      :session-title="page.sessionList.sessionTitle"
      :workspace-tabs="page.selection.workspaceTabs"
      @close="page.interactions.closeQuickOpen"
      @select="page.interactions.openQuickTarget"
    />
    <p class="sr-only" data-testid="web-health">{{ t('common.webReady') }}</p>
  </main>
  <OperatorStatus v-if="!gated" />
  <ExtensionPreviewBar v-if="!gated" />
  <Teleport to="body">
    <div
      v-if="page.identity.signingOut"
      v-mar-loading:page="true"
      class="sign-out-mask"
      role="status"
      :aria-label="t('common.loading')"
    />
  </Teleport>
</template>

<style scoped>
.sign-out-mask {
  position: fixed;
  inset: 0;
  z-index: 50;
}
.console-shell {
  --mar-sidebar-available-width: max(
    220px,
    calc(
      100vw - var(--mar-activity-rail-width) - var(--mar-session-sidebar-width) - 360px -
        var(--mar-inspector-min-width)
    )
  );
}

@media (max-width: 1180px) {
  .console-shell {
    --mar-sidebar-available-width: max(
      220px,
      calc(100vw - var(--mar-activity-rail-width) - 242px - 340px)
    );
  }
}

.console-shell {
  min-height: 100vh;
  min-height: 100dvh;
  background: var(--mar-bg-page);
}

.console-shell:not(.console-shell--gate) {
  display: flow-root;
  height: 100vh;
  height: 100dvh;
  min-height: 0;
  overflow: clip;
}

.console-shell--gate {
  display: grid;
  height: 100vh;
  height: 100dvh;
  place-items: center;
  overflow: auto;
  padding: 1rem;
}

@media (min-width: 768px) {
  .console-shell:not(.console-shell--gate) {
    isolation: isolate;
  }

  .console-shell:not(.console-shell--gate)::before {
    content: '';
    position: fixed;
    z-index: -1;
    inset: calc(8px + var(--mar-titlebar-height, 0px)) 8px 8px
      calc(var(--mar-activity-rail-width) + 8px);
    border: 1px solid var(--mar-border-subtle);
    border-radius: var(--mar-radius-surface);
    background: var(--mar-bg-panel);
    pointer-events: none;
  }
}

.workspace-upload-input {
  display: none;
}

.standalone-file-loading {
  position: fixed;
  z-index: 49;
  inset: 0;
  display: grid;
  place-items: center;
  background: var(--mar-bg-page);
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
  text-align: center;
}

.standalone-file-loading p {
  margin: 0;
}

.sr-only {
  position: absolute;
  overflow: hidden;
  width: 1px;
  height: 1px;
  padding: 0;
  border: 0;
  margin: -1px;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
}

@media (max-width: 767px) {
  .console-shell:not(.console-shell--gate) {
    --mar-safe-top: env(safe-area-inset-top, 0px);
    --mar-shell-top: calc(var(--mar-safe-top) + var(--mar-viewport-offset, 0px));
    --mar-sidebar-header-height: calc(var(--mar-mobile-header-height) + var(--mar-shell-top));
    position: relative;
    display: flex;
    flex-direction: column;
  }

  .sidebar-scrim {
    position: fixed;
    z-index: 7;
    inset: var(--mar-sidebar-header-height) 0 0;
    border: 0;
    background: var(--mar-overlay-scrim);
    cursor: pointer;
  }

  .workspace-surface-scrim {
    position: fixed;
    z-index: 11;
    inset: var(--mar-sidebar-header-height) 0 0;
    border: 0;
    background: var(--mar-overlay-scrim);
    cursor: pointer;
  }
}
/* Reserve one row on the existing theme canvas. The native caption buttons own the right edge. */
:global(body:has(.desktop-frame > .desktop-titlebar)) {
  /* Body also owns dialogs teleported outside the workbench. */
  --mar-ui-dialog-inset-top: 40px;
}
.desktop-frame {
  /* The toolbar occupies the existing top gutter, not an extra row above it. */
  --desktop-gutter: 8px;
  --mar-titlebar-height: calc(var(--mar-ui-dialog-inset-top, 40px) - var(--desktop-gutter));
}
.desktop-frame :deep(.workbench-header) {
  background: transparent;
}
.desktop-titlebar {
  height: calc(var(--mar-titlebar-height) + var(--desktop-gutter));
  margin-block-end: calc(-1 * var(--desktop-gutter));
  display: grid;
  grid-template-columns: 1fr min(36vw, 420px) 1fr;
  align-items: center;
  color: var(--mar-text-primary);
  -webkit-app-region: drag;
}
.desktop-titlebar button {
  -webkit-app-region: no-drag;
}
.desktop-frame :deep(.workbench-brand) {
  display: none;
}
.desktop-frame :deep(.activity-rail) {
  top: calc(var(--mar-titlebar-height) + var(--desktop-gutter));
}
.desktop-frame :deep(.activity-rail nav) {
  padding-top: 0;
}
.desktop-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-inline: 12px;
  min-width: 0;
  color: var(--mar-text-primary);
  white-space: nowrap;
}
.desktop-brand a {
  display: flex;
  flex: none;
  -webkit-app-region: no-drag;
  border-radius: var(--mar-ui-radius-control);
}
.desktop-brand img {
  width: 28px;
  height: 28px;
  object-fit: contain;
}
.desktop-brand div {
  min-width: 0;
}
.desktop-brand strong,
.desktop-brand span {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
}
.desktop-brand strong {
  font-size: 13px;
  line-height: 16px;
  font-weight: 600;
}
.desktop-brand span {
  font-size: 11px;
  line-height: 14px;
  color: var(--mar-text-secondary);
  font-variant-numeric: tabular-nums;
}
.desktop-actions {
  grid-column: 3;
  justify-self: end;
  display: flex;
  gap: 4px;
  /* Keep the native caption buttons interactive. */
  margin-inline-end: 146px;
}
.desktop-actions .mar-icon-action {
  margin: 0;
  padding: 0;
  width: 32px;
  height: 32px;
  font-size: 16px;
}
.desktop-titlebar .desktop-quick-open {
  grid-column: 2;
  position: relative;
  width: 100%;
  height: 24px;
  font-size: 12px;
  border: 1px solid var(--mar-border-subtle);
  border-radius: var(--mar-radius-control);
  background-color: color-mix(in srgb, var(--mar-bg-panel) 65%, transparent);
}
.desktop-search-icon,
.desktop-quick-open kbd {
  position: absolute;
  inset-block-start: 50%;
  transform: translateY(-50%);
}
.desktop-search-icon {
  inset-inline-start: 10px;
}
.desktop-quick-open kbd {
  inset-inline-end: 10px;
  color: var(--mar-text-secondary);
  font: inherit;
}
</style>

<style scoped>
.workspace-surface-scrim {
  transition: opacity var(--mar-motion-duration-collapse) var(--mar-motion-easing-collapse);
}
.workspace-scrim-enter-from,
.workspace-scrim-leave-to {
  opacity: 0;
}
@media (prefers-reduced-motion: reduce) {
  .workspace-surface-scrim {
    transition: none;
  }
}
</style>

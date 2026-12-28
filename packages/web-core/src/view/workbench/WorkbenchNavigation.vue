<script setup lang="ts" generic="ManagementSection extends string">
import PreviewShareDialog from './PreviewShareDialog.vue';
import MobileTransferProgress from './MobileTransferProgress.vue';
import { MarSegmented } from '@myagentroam/mar-ui/segmented';
import { MarLink } from '@myagentroam/mar-ui/link';
import {
  MarDropdown,
  MarDropdownItem,
  MarDropdownMenu,
  type MarDropdownInstance
} from '@myagentroam/mar-ui/dropdown';
import { MarIcon, marIcon, type MarIconName } from '@myagentroam/mar-ui/icons';
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue';
import { createMobileSurfaceFocusService } from '../../service/mobile-surface-focus-service.js';
import logoIcon from '../../assets/logo-icon.png';
import { useDocumentationAvailability } from '../../service/documentation-availability.js';
import {
  localizedDocsPath,
  translate,
  localePreferenceService
} from '../../service/locale-preference-service.js';
import type {
  WorkbenchNotificationView,
  WorkbenchNotification
} from '../../service/workbench-notification-service.js';
import type { WorkspaceUploadTask } from '../../service/workspace-upload-service.js';
import type { RecentRun } from '../../service/workbench-notification-service.js';
import WorkbenchActivityCenter from './WorkbenchActivityCenter.vue';
import WebPerformanceIndicator from './WebPerformanceIndicator.vue';
import type { createWebPerformanceDiagnostics } from '../../service/web-performance-diagnostic-service.js';
import WorkspaceTree from '../workspace/WorkspaceTree.vue';
import WorkbenchSidebarPanel from './WorkbenchSidebarPanel.vue';
import WorkbenchSidebarResize from './WorkbenchSidebarResize.vue';
import { type MobileUtilityPanel } from '../../service/workbench-layout-service.js';
import type { NodeSummary, Workspace, WorkspaceTarget } from '../../model/workbench.js';

import type { SettingsSection } from '../../model/settings.js';
import type { WorkbenchView } from '../../util/workbench-route.js';
import { isSupportContextMenu, preventNativeContextMenu } from '../../util/context-menu.js';
import { automationSections, type AutomationSection } from '../automation/automation-navigation.js';

function menuGroups<T extends { readonly groupKey?: string | undefined; readonly id: string }>(
  items: readonly T[]
) {
  const groups: { key: string; items: T[] }[] = [];
  for (const item of items) {
    const key = item.groupKey ?? '';
    const last = groups.at(-1);
    if (last?.key === key) last.items.push(item);
    else groups.push({ key, items: [item] });
  }
  return groups;
}
const settingsIcons = {
  'my-apps': 'mini-apps',
  'model-order': 'model',
  account: 'user',
  'api-keys': 'key',
  usage: 'bar-chart',
  memory: 'document',
  developer: 'settings',
  appearance: 'sun',
  notifications: 'notification',
  'quick-prompts': 'quick-prompt',
  'personal-instructions': 'document',
  git: 'branch',
  browser: 'web',
  shortcuts: 'keyboard',
  about: 'info'
} as const satisfies Record<SettingsSection, MarIconName>;

const scheduleIcons = {
  mine: 'automation',
  history: 'clock'
} as const satisfies Record<AutomationSection, MarIconName>;

const documentationAvailable = useDocumentationAvailability();
const locale = localePreferenceService().locale;
const brand = ref<HTMLElement>();
const mobilePerformanceOpen = ref(false);
const sidebarPanel = ref<InstanceType<typeof WorkbenchSidebarPanel>>();
const sidebarElement = computed(() => sidebarPanel.value?.element);
const mobilePanelTarget = ref<HTMLElement>();
const sidebarId = 'workbench-secondary-sidebar';

const props = defineProps<{
  readonly webVersion: string;
  readonly view: WorkbenchView;
  readonly scheduleSection?: AutomationSection | undefined;
  readonly scheduleSessionScoped?: boolean;
  readonly navigationItems: readonly { readonly id: WorkbenchView; readonly label: string }[];
  readonly settingsSection: SettingsSection;
  readonly settingsItems: readonly {
    readonly id: SettingsSection;
    readonly groupKey?: string;
    readonly label: string;
  }[];
  readonly managementSection: ManagementSection;
  readonly managementItems: readonly {
    readonly id: ManagementSection;
    readonly groupKey?: string | undefined;
    readonly label: string;
    readonly icon: MarIconName;
  }[];
  readonly sidebarCollapsed: boolean;
  readonly mobileSidebarOpen: boolean;
  readonly sidebarContentVisible: boolean;
  readonly nodes: readonly NodeSummary[];
  readonly refreshingTree?: boolean;
  readonly workspaceStartupStatus?: 'loading' | 'failed' | 'ready';
  readonly expandedNodeIds: readonly string[];
  readonly workspaceTreeRevealTarget?: WorkspaceTarget | undefined;
  readonly workspaceTarget: WorkspaceTarget | undefined;
  readonly draggingWorkspace: { readonly nodeId: string; readonly workspaceId: string } | undefined;
  readonly loading: boolean;
  readonly canRegisterNode?: boolean;
  readonly nodeLabel: (node: NodeSummary) => string;
  readonly workspaceLabel: (workspace: Workspace) => string;
  readonly workspaces: (nodeId: string) => readonly Workspace[];
  readonly mobileViewport: boolean;
  readonly mobileUtilityPanel?: MobileUtilityPanel | undefined;
  readonly mobileFilesOpen?: boolean;
  readonly notificationService: WorkbenchNotificationView;
  readonly performanceDiagnostics: ReturnType<typeof createWebPerformanceDiagnostics>;
  readonly uploads: readonly WorkspaceUploadTask[];
  readonly uploadStatusLabel: (task: WorkspaceUploadTask) => string;
}>();

const directory = defineModel<'nodes' | 'conversations'>('directory', { default: 'nodes' });
const sidebarView = computed(() => (props.view === 'conversations' ? 'nodes' : props.view));
const version = computed(() => `v${props.webVersion}`);
const mobileVersionLabel = computed(() =>
  translate('navigation.brandVersion', { version: version.value })
);
const docsPath = computed(() => localizedDocsPath(locale.value, 'getting-started/overview'));
watch(
  () => props.mobileViewport,
  (mobile) => {
    if (!mobile) mobilePerformanceOpen.value = false;
  }
);

const viewIcons = {
  nodes: 'workspace',
  conversations: 'conversation',
  automations: 'automation',
  management: 'administration',
  settings: 'settings'
} as const satisfies Record<WorkbenchView, string>;
const currentMode = computed(() =>
  props.navigationItems.find((item) => item.id === sidebarView.value)
);
type BrandCommand = WorkbenchView | 'reload' | 'performance' | 'help';
function runBrandCommand(command: BrandCommand): void {
  switch (command) {
    default:
      emit('selectNavigation', command);
      break;
    case 'reload':
      window.location.reload();
      break;
    case 'performance':
      mobilePerformanceOpen.value = true;
      break;
    case 'help':
      if (documentationAvailable) window.open(docsPath.value, '_blank', 'noopener,noreferrer');
      break;
  }
}
const displayView = ref(sidebarView.value);
const displayUtility = ref(props.mobileUtilityPanel);
let scrolledRevealTarget: WorkspaceTarget | undefined;
function claimRevealScroll(target: WorkspaceTarget): boolean {
  if (scrolledRevealTarget === target) return false;
  scrolledRevealTarget = target;
  return true;
}
const scrollPositions = new Map<string, number>();
const displayKey = computed(() => displayUtility.value ?? displayView.value);
const workspaceStartupBlocked = computed(
  () => props.workspaceStartupStatus === 'loading' || props.workspaceStartupStatus === 'failed'
);
const mobileMenuOpen = computed(() => props.mobileSidebarOpen);
const sidebarVisible = computed(() =>
  props.mobileViewport ? mobileMenuOpen.value : props.sidebarContentVisible
);
const directoryVisible = computed(
  () => displayUtility.value === undefined && displayView.value === 'nodes'
);
function finishMenuLeave(): void {
  displayView.value = sidebarView.value;
  displayUtility.value = props.mobileUtilityPanel;
}
watch(
  [sidebarView, () => props.mobileUtilityPanel, sidebarVisible],
  async ([, , visible], [, , wasVisible]) => {
    const body = sidebarElement.value;
    if (body && wasVisible) scrollPositions.set(displayKey.value, body.scrollTop);
    if (props.mobileViewport && !visible) return;
    displayView.value = sidebarView.value;
    displayUtility.value = props.mobileUtilityPanel;
    if (!visible) return;
    await nextTick();
    if (sidebarElement.value)
      sidebarElement.value.scrollTop = scrollPositions.get(displayKey.value) ?? 0;
  }
);

const emit = defineEmits<{
  resizeSidebar: [width: number];
  moveNode: [nodeId: string, targetIndex: number];
  moveWorkspace: [nodeId: string, workspaceId: string, direction: -1 | 1];
  selectNavigation: [view: WorkbenchView];
  selectScheduleSection: [section: AutomationSection];
  selectMobileUtilityPanel: [panel: MobileUtilityPanel | undefined];
  closeMobileSidebar: [];
  selectSettings: [section: SettingsSection];
  selectManagement: [section: ManagementSection];
  toggleNode: [nodeId: string];
  refreshNodeWorkspaces: [nodeId: string];
  refreshWorkspaceTree: [];
  registerNode: [];
  addWorkspace: [nodeId: string];
  openNodeDetails: [node: NodeSummary];
  openWorkspace: [nodeId: string, workspaceId: string];
  startWorkspaceDrag: [event: DragEvent, nodeId: string, workspaceId: string];
  endWorkspaceDrag: [];
  reorderWorkspace: [nodeId: string, workspace: Workspace, position: 'before' | 'after'];
  moveWorkspaceToGroup: [nodeId: string, groupName: string | null];
  removeWorkspace: [nodeId: string, workspace: Workspace];
  openNotification: [notification: WorkbenchNotification];
  openRecentRun: [run: RecentRun];
  retryUpload: [task: WorkspaceUploadTask];
  cancelUpload: [task: WorkspaceUploadTask];
  removeUpload: [task: WorkspaceUploadTask];
}>();

function setMobileUtilityPanel(panel: MobileUtilityPanel, open: boolean): void {
  if (open || props.mobileUtilityPanel === panel)
    emit('selectMobileUtilityPanel', open ? panel : undefined);
}

const menuLabel = computed(() =>
  translate(
    displayUtility.value === 'activity'
      ? 'activityCenter.title'
      : displayView.value === 'automations'
        ? 'generated.automation.panelTitle'
        : displayView.value === 'settings'
          ? 'navigation.settingsCategories'
          : displayView.value === 'management'
            ? 'navigation.managementCategories'
            : directory.value === 'conversations'
              ? 'conversations.historyTitle'
              : 'navigation.nodeWorkspace'
  )
);

const menuFocus = createMobileSurfaceFocusService({
  isOpen: () => props.mobileViewport && mobileMenuOpen.value,
  regions: () => [
    sidebarElement.value,
    brand.value,
    document.querySelector<HTMLElement>('.activity-rail')
  ],
  close: () => emit('closeMobileSidebar')
});
onBeforeUnmount(menuFocus.dispose);
const desktopAppsId = useId();
const mobileApps = ref<HTMLElement>();
const mobilePinSlots = ref(0);
// Measure only the space left after the brand and notification controls.
watch(mobileApps, (element, _, onCleanup) => {
  const rail = element?.parentElement;
  const nav = rail?.querySelector('nav');
  if (!element || !rail || !nav) return;
  const observer = new ResizeObserver(() => {
    if (!props.mobileViewport) return;
    const style = getComputedStyle(rail);
    const size = parseFloat(style.getPropertyValue('--mobile-nav-button-size'));
    const available = rail.clientWidth - nav.offsetWidth - parseFloat(style.columnGap);
    mobilePinSlots.value = Math.max(0, Math.floor(available / size) - 1);
  });
  observer.observe(rail);
  observer.observe(nav);
  onCleanup(() => observer.disconnect());
});

const forwardOpenWorkspace = (nodeId: string, workspaceId: string) =>
  emit('openWorkspace', nodeId, workspaceId);
const forwardNodeMove = (nodeId: string, targetIndex: number) =>
  emit('moveNode', nodeId, targetIndex);
const forwardWorkspaceMove = (nodeId: string, workspaceId: string, direction: -1 | 1) =>
  emit('moveWorkspace', nodeId, workspaceId, direction);
const forwardWorkspaceDrag = (event: DragEvent, nodeId: string, workspaceId: string) =>
  emit('startWorkspaceDrag', event, nodeId, workspaceId);
const forwardWorkspaceTarget = (
  nodeId: string,
  workspace: Workspace,
  position: 'before' | 'after'
) => emit('reorderWorkspace', nodeId, workspace, position);
const forwardWorkspaceGroupTarget = (nodeId: string, groupName: string | null) =>
  emit('moveWorkspaceToGroup', nodeId, groupName);
const forwardWorkspaceRemoval = (nodeId: string, workspace: Workspace) =>
  emit('removeWorkspace', nodeId, workspace);
const blankMenu = ref<MarDropdownInstance>();
function openBlankMenu(event: MouseEvent): void {
  if (
    event.defaultPrevented ||
    !(event.target instanceof Element) ||
    (event.target !== sidebarElement.value &&
      !event.target.matches('.work-tree-scroll, .node-tree'))
  ) {
    blankMenu.value?.handleClose();
    return;
  }
  if (!sidebarVisible.value || !isSupportContextMenu() || !preventNativeContextMenu(event)) return;
  void blankMenu.value?.handleOpenAt(event, sidebarElement.value);
}
function runBlankMenuCommand(command: string): void {
  if (command === 'refresh') emit('refreshWorkspaceTree');
  if (command === 'register' && props.canRegisterNode) emit('registerNode');
}
</script>

<template>
  <div class="workbench-navigation-bar">
    <PreviewShareDialog />
    <MobileTransferProgress v-if="mobileViewport" :uploads="uploads" />
    <header ref="brand" class="workbench-brand" data-testid="workbench-brand">
      <!-- @vue-generic {BrandCommand} -->
      <MarDropdown
        v-if="mobileViewport"
        :persistent="false"
        placement="bottom-start"
        @command="runBrandCommand"
      >
        <button
          type="button"
          class="brand-menu-trigger mar-icon-action"
          :aria-label="$t('navigation.brandMenu')"
        >
          <img :src="logoIcon" alt="" />
          <span v-if="currentMode">{{ currentMode.label }}</span>
          <MarIcon name="chevron-down" aria-hidden="true" />
        </button>
        <template #dropdown>
          <MarDropdownMenu>
            <MarDropdownItem
              v-for="item in navigationItems"
              class="brand-mode-item"
              :key="item.id"
              :command="item.id"
              :icon="viewIcons[item.id]"
              :checked="item.id === sidebarView"
              >{{ item.label }}</MarDropdownItem
            >
            <MarDropdownItem
              divided
              command="reload"
              icon="tag"
              :aria-label="$t('navigation.reloadVersion', { version: mobileVersionLabel })"
              >{{ mobileVersionLabel }}</MarDropdownItem
            >
            <MarDropdownItem command="performance" icon="info">{{
              $t('performanceDiagnostics.title')
            }}</MarDropdownItem>
            <MarDropdownItem v-if="documentationAvailable" command="help" icon="help">{{
              $t('navigation.help')
            }}</MarDropdownItem>
          </MarDropdownMenu>
        </template>
      </MarDropdown>
      <a
        v-else
        v-tooltip="$t('common.productVersion', { version })"
        class="brand-home-link"
        href="/"
        :aria-label="$t('navigation.home')"
      >
        <img :src="logoIcon" :alt="$t('common.productName')" />
      </a>
    </header>
    <aside class="activity-rail" :aria-label="$t('navigation.main')">
      <nav :aria-label="$t('navigation.main')">
        <WorkbenchActivityCenter
          :service="notificationService"
          :uploads="uploads"
          :status-label="uploadStatusLabel"
          :mobile-mode="mobileViewport"
          :mobile-open="mobileUtilityPanel === 'activity'"
          :mobile-presented="displayUtility === 'activity'"
          :mobile-panel-target="mobilePanelTarget"
          :preview-suppressed="mobileViewport && (mobileSidebarOpen || mobileFilesOpen)"
          @update:mobile-open="setMobileUtilityPanel('activity', $event)"
          @open-recent-run="emit('openRecentRun', $event)"
          @open-notification="emit('openNotification', $event)"
          @retry-upload="emit('retryUpload', $event)"
          @cancel-upload="emit('cancelUpload', $event)"
          @remove-upload="emit('removeUpload', $event)"
        />
        <span v-if="!mobileViewport" class="activity-rail-divider" aria-hidden="true" />
        <template v-for="item in navigationItems" :key="item.id">
          <span
            v-if="!mobileViewport && $slots['mini-apps'] && item.id === 'management'"
            class="activity-rail-divider"
            aria-hidden="true"
          />
          <!-- Teleport retains its target while disabled, including on a mobile-first mount. -->
          <div
            v-if="$slots['mini-apps'] && item.id === 'management'"
            v-show="!mobileViewport"
            :id="desktopAppsId"
            class="desktop-apps"
          />
          <button
            v-if="!mobileViewport"
            v-tooltip="{ content: item.label, placement: 'right' }"
            :class="[
              'nav-menu-button',
              {
                active: sidebarView === item.id,
                utility: item.id === 'management' || item.id === 'settings'
              }
            ]"
            :aria-label="item.label"
            :aria-current="sidebarView === item.id ? 'page' : undefined"
            type="button"
            @click="emit('selectNavigation', item.id)"
          >
            <span class="nav-item-content">
              <MarIcon :name="viewIcons[item.id]" aria-hidden="true" />
            </span>
          </button>
        </template>
        <MarLink
          v-tooltip="$t('navigation.help')"
          v-if="!mobileViewport && documentationAvailable"
          class="documentation-link mar-icon-action mar-workbench-action"
          :href="docsPath"
          underline="never"
          target="_blank"
          rel="noopener noreferrer"
          :aria-label="$t('navigation.help')"
        >
          <span class="nav-item-content">
            <MarIcon class="documentation-icon" aria-hidden="true" name="help" />
          </span>
        </MarLink>
      </nav>
      <div
        v-if="$slots['mini-apps']"
        v-show="mobileViewport"
        ref="mobileApps"
        class="activity-rail-mini-apps"
      >
        <Teleport defer :to="`#${desktopAppsId}`" :disabled="mobileViewport"
          ><slot name="mini-apps" :pin-slots="mobilePinSlots"
        /></Teleport>
      </div>
      <div v-show="!mobileViewport" class="activity-rail-footer">
        <WebPerformanceIndicator
          v-model:mobile-open="mobilePerformanceOpen"
          :mobile="mobileViewport"
          :diagnostics="performanceDiagnostics"
        />
      </div>
    </aside>
  </div>
  <Transition name="mobile-menu-scrim">
    <button
      v-if="mobileViewport && mobileMenuOpen"
      class="sidebar-scrim"
      type="button"
      :aria-label="$t('workbench.closeSidebar')"
      tabindex="-1"
      @click="emit('closeMobileSidebar')"
    />
  </Transition>
  <Transition
    :name="mobileViewport ? 'mobile-menu' : 'desktop-menu'"
    @after-leave="finishMenuLeave"
  >
    <WorkbenchSidebarPanel
      :id="sidebarId"
      v-show="!mobileViewport || mobileMenuOpen"
      ref="sidebarPanel"
      :collapsed="sidebarCollapsed"
      class="workspace-tree"
      :class="{ 'mobile-open': mobileMenuOpen }"
      :inert="mobileViewport && !mobileMenuOpen"
      :aria-label="menuLabel"
      tabindex="-1"
      @contextmenu="
        sidebarView === 'nodes' &&
        directory === 'nodes' &&
        !workspaceStartupBlocked &&
        mobileUtilityPanel === undefined &&
        openBlankMenu($event)
      "
    >
      <div
        v-show="displayUtility === 'activity'"
        ref="mobilePanelTarget"
        class="mobile-menu-content"
      />
      <div v-show="directoryVisible" class="work-directory">
        <div class="work-directory-switch">
          <MarSegmented
            block
            class="mar-workbench-control"
            v-model="directory"
            :label="$t('navigation.nodes')"
            :options="[
              { value: 'nodes', label: $t('common.workspace') },
              { value: 'conversations', label: $t('navigation.conversations') }
            ]"
          >
            <template #prefix="{ value, selected }">
              <MarIcon
                :name="value === 'nodes' ? 'workspace' : 'conversation'"
                :size="16"
                :class="{ 'directory-active-icon': selected }"
                aria-hidden="true"
              />
            </template>
          </MarSegmented>
        </div>
        <div id="work-conversation-directory" v-show="directory === 'conversations'" />
        <div v-show="directory === 'nodes'" class="work-tree-scroll">
          <MarDropdown
            v-if="!workspaceStartupBlocked && sidebarVisible"
            ref="blankMenu"
            virtual-triggering
            :persistent="false"
            trigger="contextmenu"
            placement="bottom-start"
            :offset="2"
            @command="runBlankMenuCommand"
          >
            <template #dropdown>
              <MarDropdownMenu :aria-label="menuLabel">
                <MarDropdownItem
                  v-if="canRegisterNode"
                  command="register"
                  :icon="marIcon('plus')"
                  >{{ $t('generated.resourceSharingPage.registerNode') }}</MarDropdownItem
                >
                <MarDropdownItem
                  :disabled="refreshingTree"
                  command="refresh"
                  :icon="marIcon('refresh')"
                  >{{ $t('generated.workspaceTree.refreshWorkspaces') }}</MarDropdownItem
                >
              </MarDropdownMenu>
            </template>
          </MarDropdown>
          <WorkspaceTree
            v-if="directoryVisible"
            :nodes="nodes"
            :startup-status="workspaceStartupStatus"
            :expanded-node-ids="expandedNodeIds"
            :reveal-target="workspaceTreeRevealTarget"
            :claim-reveal-scroll="claimRevealScroll"
            :visible="directory === 'nodes' && sidebarVisible"
            :workspace-target="workspaceTarget"
            :dragging-workspace="draggingWorkspace"
            :mobile-viewport="mobileViewport"
            :loading="loading"
            :node-label="nodeLabel"
            :workspace-label="workspaceLabel"
            :workspaces="workspaces"
            @move-node="forwardNodeMove"
            @move-workspace="forwardWorkspaceMove"
            @toggle-node="emit('toggleNode', $event)"
            :refreshing="refreshingTree === true"
            @refresh-workspace-tree="emit('refreshWorkspaceTree')"
            @refresh-node-workspaces="emit('refreshNodeWorkspaces', $event)"
            @add-workspace="emit('addWorkspace', $event)"
            @open-node-details="emit('openNodeDetails', $event)"
            @open-workspace="forwardOpenWorkspace"
            @start-workspace-drag="forwardWorkspaceDrag"
            @end-workspace-drag="emit('endWorkspaceDrag')"
            @reorder-workspace="forwardWorkspaceTarget"
            @move-workspace-to-group="forwardWorkspaceGroupTarget"
            @remove-workspace="forwardWorkspaceRemoval"
          />
        </div>
      </div>
      <nav
        v-if="
          displayUtility !== 'activity' &&
          displayView === 'automations' &&
          (sidebarContentVisible || mobileViewport)
        "
        class="settings-nav"
        :aria-label="$t('generated.automation.panelTitle')"
      >
        <button
          v-for="section in automationSections"
          :key="section"
          :class="{ active: !scheduleSessionScoped && scheduleSection === section }"
          :aria-current="!scheduleSessionScoped && scheduleSection === section ? 'page' : undefined"
          type="button"
          @click="emit('selectScheduleSection', section)"
        >
          <MarIcon :name="scheduleIcons[section]" size="1rem" />
          <span>{{ $t(`generated.automation.${section}`) }}</span>
        </button>
      </nav>
      <template v-else-if="displayUtility === undefined">
        <nav
          v-if="(sidebarContentVisible || mobileViewport) && displayView === 'settings'"
          :key="displayView"
          class="settings-nav"
          :aria-label="$t('navigation.settingsMenu')"
        >
          <div
            class="section-group"
            v-for="group in menuGroups(settingsItems)"
            :key="group.key"
            role="group"
            :aria-label="group.key ? $t(group.key) : undefined"
          >
            <div v-if="group.key" class="section-label" aria-hidden="true">{{ $t(group.key) }}</div>
            <button
              v-for="item in group.items"
              :key="item.id"
              :class="{ active: settingsSection === item.id }"
              :aria-current="settingsSection === item.id ? 'page' : undefined"
              type="button"
              @click="emit('selectSettings', item.id)"
            >
              <MarIcon :name="settingsIcons[item.id]" size="1rem" />
              <span>{{ item.label }}</span>
            </button>
          </div>
        </nav>
        <nav
          v-else-if="(sidebarContentVisible || mobileViewport) && displayView === 'management'"
          :key="displayView"
          class="settings-nav"
          :aria-label="$t('navigation.managementMenu')"
        >
          <div
            class="section-group"
            v-for="group in menuGroups(managementItems)"
            :key="group.key"
            role="group"
            :aria-label="group.key ? $t(group.key) : undefined"
          >
            <div v-if="group.key" class="section-label" aria-hidden="true">{{ $t(group.key) }}</div>
            <button
              v-for="item in group.items"
              :key="item.id"
              :class="{ active: managementSection === item.id }"
              :aria-current="managementSection === item.id ? 'page' : undefined"
              type="button"
              @click="emit('selectManagement', item.id)"
            >
              <MarIcon :name="item.icon" size="1rem" />
              <span>{{ item.label }}</span>
            </button>
          </div>
        </nav>
      </template>
    </WorkbenchSidebarPanel>
  </Transition>
  <WorkbenchSidebarResize
    v-if="!mobileViewport && !sidebarCollapsed && sidebarVisible"
    :target="sidebarElement"
    :sidebar-id="sidebarId"
    :gesture-key="sidebarView"
    @resize="emit('resizeSidebar', $event)"
  />
</template>

<style scoped>
.work-directory {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.work-directory-switch {
  --mar-ui-compact-option-padding-inline: 2px;
  margin: 10px 10px 0;
  flex: none;
}
.work-directory-switch .mar-workbench-control {
  line-height: 1;
}
.directory-active-icon {
  color: var(--mar-link-text);
}
.work-tree-scroll,
#work-conversation-directory {
  flex: 1;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
}

.workbench-navigation-bar {
  display: contents;
}
.activity-rail {
  --mar-activity-rail-gap: 0.25rem;
  --mar-activity-rail-icon-size: 1.25rem;
  position: fixed;
  z-index: 4;
  inset: var(--mar-sidebar-header-height) auto 0 0;
  display: flex;
  width: var(--mar-activity-rail-width);
  flex-direction: column;
  align-items: center;
  gap: var(--mar-activity-rail-gap);
  background: var(--mar-bg-chrome);
}

.workbench-brand {
  position: fixed;
  z-index: 5;
  display: flex;
  height: var(--mar-sidebar-header-height);
  align-items: center;
  background: var(--mar-bg-chrome);
}

.brand-home-link {
  display: block;
  flex: 0 0 auto;
  border-radius: 5px;
}

.workbench-brand img {
  display: block;
  width: var(--mar-brand-logo-size);
  height: var(--mar-brand-logo-size);
  flex: 0 0 auto;
  object-fit: contain;
}

.activity-rail nav {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  width: 100%;
  gap: var(--mar-activity-rail-gap);
  padding: 0.5rem 0 0;
}

.activity-rail nav > .activity-rail-divider {
  flex: none;
  align-self: center;
  border: 0 solid var(--mar-workbench-divider);
  pointer-events: none;
}

.activity-rail-mini-apps,
.activity-rail-footer {
  display: grid;
  flex: none;
  width: 100%;
}

.activity-rail-footer {
  padding-bottom: 8px;
}

.activity-rail :deep(.nav-menu-button) {
  box-sizing: border-box;
  display: grid;
  min-height: var(--mar-rail-item-height);
  min-width: 0;
  width: calc(100% - 4px);
  place-items: center;
  gap: 2px;
  border: 0;
  border-radius: var(--mar-radius-selection);
  margin: 0 2px;
  padding: 3px 0;
  cursor: pointer;
}

.activity-rail :deep(button.nav-menu-button:not(.mar-icon-action)) {
  background: transparent;
  color: var(--mar-text-secondary);
}

.documentation-link {
  position: fixed;
  z-index: 7;
  top: calc((var(--mar-workbench-header-height) - var(--mar-workbench-control-size)) / 2);
  right: 8px;
  justify-content: center;
  --mar-ui-link-text-color: var(--mar-text-secondary);
  --mar-ui-link-hover-text-color: var(--mar-text-primary);
}

.activity-rail
  :deep(button.nav-menu-button:hover:not(:disabled, [aria-current='page'], .mar-icon-action)) {
  background: var(--mar-fill-row-hover);
  color: var(--mar-text-primary);
}

.documentation-icon {
  display: inline-flex;
  width: 22px;
  height: 22px;
  font-size: 22px;
}

.activity-rail nav button.active:not(:disabled),
.activity-rail-footer :deep(button.nav-menu-button[aria-expanded='true']:not(:disabled)) {
  background: var(--mar-fill-selection);
  color: var(--mar-text-primary);
}

.activity-rail :deep(.nav-menu-button:focus-visible) {
  outline-offset: -2px;
}

.nav-item-content {
  display: grid;
  place-items: center;
  gap: 2px;
}

.activity-rail nav button .nav-item-content {
  width: 100%;
}

.activity-rail :deep(button.nav-menu-button .mar-icon) {
  font-size: var(--mar-activity-rail-icon-size);
}

/* Lighten the main menu as a group; explicit strokes inside each SVG still take precedence. */
.activity-rail nav button.nav-menu-button .nav-item-content > :deep(svg.mar-icon),
.activity-rail nav :deep(.activity-center-trigger > svg.mar-icon),
.activity-rail :deep(button.nav-menu-button > svg.mar-icon) {
  stroke-width: 1.55;
}

.rail-label {
  width: 100%;
  white-space: nowrap;
  text-align: center;
  font-size: var(--mar-font-size-meta);
  line-height: 1.1;
}

.workspace-tree {
  overflow: auto;
  overscroll-behavior: contain;
  background: var(--mar-bg-panel);
}

.mobile-menu-content {
  min-width: 0;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
}
.workspace-tree:focus {
  outline: none;
}

@media (min-width: 768px) {
  .activity-rail nav > .activity-rail-divider {
    inline-size: 1.75rem;
    margin-block-end: 3px;
    border-block-start-width: 1px;
  }

  .documentation-icon {
    width: 16px;
    height: 16px;
    font-size: 16px;
  }

  .desktop-apps {
    display: grid;
    gap: var(--mar-activity-rail-gap);
    flex: none;
  }
  .activity-rail nav > .utility {
    margin-top: auto;
  }

  .activity-rail nav > .utility ~ .utility {
    margin-top: 0;
  }

  .activity-rail nav .nav-menu-button {
    flex-shrink: 0;
  }

  .activity-rail {
    top: calc(var(--mar-sidebar-header-height) + var(--mar-titlebar-height, 0px));
    --mar-rail-item-height: calc(var(--mar-activity-rail-width) - 8px);
    box-sizing: border-box;
    width: calc(var(--mar-activity-rail-width) + 9px);
    padding-inline: calc((9px + 4px) / 2);
    border-right: 0;
    background: transparent;
  }

  .workbench-brand {
    inset: calc(8px + var(--mar-titlebar-height, 0px)) auto auto 0;
    width: calc(var(--mar-activity-rail-width) + 9px);
    justify-content: center;
    border-right: 0;
    border-bottom: 0;
    background: transparent;
    padding: 0;
  }

  .documentation-link {
    top: calc(
      9px + var(--mar-titlebar-height, 0px) +
        (var(--mar-workbench-header-height) - var(--mar-workbench-control-size)) / 2
    );
    right: 16px;
  }
}

.workspace-tree.collapsed {
  width: 0;
  overflow: hidden;
  border-right: 0;
}

.settings-nav,
.settings-nav .section-group {
  display: grid;
  gap: 3px;
}

.settings-nav {
  padding: 8px 0;
}

.settings-nav button {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-height: var(--mar-settings-row-height);
  border: 0;
  border-radius: var(--mar-radius-control);
  background: transparent;
  color: var(--mar-text-secondary);
  width: calc(100% - 12px);
  margin: 0 6px;
  padding: 7px 10px;
  text-align: left;
  font: inherit;
  font-size: var(--mar-font-size-body);
  line-height: 1.35;
  overflow-wrap: anywhere;
  cursor: pointer;
}

.settings-nav .section-group {
  min-width: 0;
}
.settings-nav:has(.section-group) {
  gap: 12px;
}
.section-label {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 16px 1px;
  font-size: var(--mar-font-size-meta);
  font-weight: 600;
  line-height: 1.5;
  color: color-mix(in oklab, var(--mar-text-muted) 75%, var(--mar-text-secondary));
}
.section-label::after {
  content: '';
  flex: 1;
  height: 1px;
  background: linear-gradient(to right in oklab, var(--mar-border-medium), transparent);
}
.settings-nav .section-group button {
  font-size: var(--mar-font-size-navigation);
  font-weight: 400;
  border-radius: var(--mar-radius-selection);
  min-width: 0;
}
.section-group button > :first-child {
  flex-shrink: 0;
}
.settings-nav button:hover {
  background: var(--mar-fill-row-hover);
  color: var(--mar-text-primary);
}

.settings-nav button.active {
  background: var(--mar-fill-selection);
  color: var(--mar-text-primary);
  font-weight: 400;
}

.settings-nav button:focus-visible {
  outline-offset: -2px;
}

@media (max-width: 767px) {
  .workbench-navigation-bar {
    position: relative;
    display: flex;
    align-items: center;
    gap: 8px;
    box-sizing: border-box;
    flex: none;
    height: var(--mar-sidebar-header-height);
    padding: var(--mar-shell-top, 0px) 8px 0;
    background: var(--mar-bg-chrome);
    border-bottom: 1px solid var(--mar-border-default);
    --mobile-nav-button-size: 36px;
  }

  .brand-mode-item[aria-checked='true'] {
    font-weight: 600;
  }

  .brand-mode-item :deep([data-mar-icon='check']) {
    display: none;
  }

  .brand-menu-trigger {
    display: flex;
    width: auto;
    min-width: 0;
    max-width: 100%;
    height: var(--mobile-nav-button-size);
    align-items: center;
    justify-content: center;
    gap: 3px;
    box-sizing: border-box;
    border-radius: 8px;
    padding: 0 6px;
    color: var(--mar-text-primary);
    font: inherit;
    font-size: 0.9375rem;
    line-height: 1.2;
    font-weight: 500;
  }

  .brand-menu-trigger img {
    --mar-brand-logo-size: 24px;
    margin-inline-end: 3px;
  }

  .brand-menu-trigger[aria-expanded='true'] .mar-icon {
    transform: rotate(180deg);
  }

  .brand-menu-trigger .mar-icon {
    color: var(--mar-text-muted);
    font-size: 14px;
    stroke-width: 2.25;
  }

  .brand-menu-trigger span {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .workbench-brand {
    position: static;
    min-width: 0;
    height: auto;
  }
  .activity-rail {
    position: static;
    flex: 1;
    min-width: calc(3 * var(--mobile-nav-button-size) + var(--mar-activity-rail-gap));
    justify-content: flex-end;
    margin-inline-start: auto;
    width: auto;
    height: 100%;
    flex-direction: row;
    border: 0;
    background: transparent;
  }
  .activity-rail nav {
    flex: none;
    width: auto;
    flex-direction: row;
    align-items: center;
    padding: 0;
    overflow: visible;
  }
  .activity-rail-mini-apps {
    display: flex;
    width: auto;
    min-width: 0;
    align-items: center;
  }

  .activity-rail-mini-apps :deep(.nav-menu-button) {
    flex: none;
    width: var(--mobile-nav-button-size);
    height: var(--mobile-nav-button-size);
    min-height: 0;
    margin: 0;
    padding: 2px 6px;
  }
}

@media (max-width: 767px) {
  .workspace-tree {
    position: fixed;
    z-index: 8;
    inset: var(--mar-sidebar-header-height) auto 0 0;
    width: min(300px, calc(100vw - 48px));
    max-height: none;
    border-right: 1px solid var(--mar-workbench-divider);
    border-bottom: 0;
    box-shadow: 0 8px 24px var(--mar-shadow-medium);
    transform: translateX(0);
    transition: transform var(--mar-motion-duration-collapse) var(--mar-motion-easing-collapse);
  }
}

@media (max-width: 767px) {
  .workspace-tree.collapsed {
    display: block;
    width: min(300px, calc(100vw - 48px));
    max-height: none;
    overflow-y: auto;
    border-right: 1px solid var(--mar-workbench-divider);
    transform: translateX(0);
  }
}

@media (max-width: 767px) {
  .workspace-tree.mobile-menu-enter-from,
  .workspace-tree.mobile-menu-leave-to {
    transform: translateX(-100%);
  }
  .sidebar-scrim {
    position: fixed;
    inset: var(--mar-sidebar-header-height) 0 0;
    z-index: 7;
    border: 0;
    padding: 0;
    background: var(--mar-overlay-scrim);
    transition: opacity var(--mar-motion-duration-collapse) var(--mar-motion-easing-collapse);
  }
  .mobile-menu-scrim-enter-from,
  .mobile-menu-scrim-leave-to {
    opacity: 0;
  }
}
</style>

<style scoped>
@media (prefers-reduced-motion: reduce) {
  .workspace-tree,
  .sidebar-scrim {
    transition: none;
  }
}

@media (prefers-reduced-motion: no-preference) {
  .mobile-menu-content > :deep(*),
  .workspace-tree.mobile-open .settings-nav {
    animation: mobile-menu-content-in var(--mar-motion-duration-collapse)
      var(--mar-motion-easing-collapse);
  }
  .activity-rail :deep(button.nav-menu-button) {
    transition:
      background-color var(--mar-motion-duration-collapse) ease,
      color var(--mar-motion-duration-collapse) ease;
  }
}

@keyframes mobile-menu-content-in {
  from {
    opacity: 0.65;
    transform: translateY(2px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
</style>

<style scoped>
:global(.nav-item-content > .mar-icon) {
  font-size: 1rem;
  line-height: 1;
}
</style>

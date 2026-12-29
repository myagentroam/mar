<script setup lang="ts" generic="ManagementSection extends string, RegistrationContext">
import { MarButton } from '@myagentroam/mar-ui/button';
import { createMobileSurfaceFocusService } from '../../service/mobile-surface-focus-service.js';
import { shortcutTooltip, workspaceKeys } from '../../service/console-shortcut-keys.js';
import { errorSummary } from '../../util/error-presentation.js';
import { ApiError, errorCode } from '../../util/api-error.js';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarLoadingPanel } from '@myagentroam/mar-ui/loading-panel';
import { useSurfaceConnection } from '../../service/surface-connection.js';
import {
  automationExecutionApiVersion,
  conversationAutomationScope,
  isConversationAutomationScope
} from '@myagentroam/protocol';

import {
  computed,
  defineAsyncComponent,
  h,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  useId,
  watch
} from 'vue';
import type { Session, Workspace } from '../../model/workbench.js';
import type { WorkbenchSurfaceView } from '../workbench-contract.js';
import { errorMessage } from '../../util/workbench-presentation.js';
import WorkspaceFileWorkbench from '../workspace/WorkspaceFileWorkbench.vue';
import WorkspaceGitChanges from '../workspace/WorkspaceGitChanges.vue';
import WorkspaceGitHistory from '../workspace/WorkspaceGitHistory.vue';
import WorkspaceSearchPanel from '../workspace/WorkspaceSearchPanel.vue';
import WorkspaceFilesPanel from '../workspace/WorkspaceFilesPanel.vue';
import BrowserTabLabel from './BrowserTabLabel.vue';
import HtmlSiteBrowser from '../workspace/HtmlSiteBrowser.vue';
import { filePreviewErrorMessage } from '../../util/error-presentation.js';
import type { HtmlPresentation } from '../workspace/html-preview-document.js';
import WorkspaceNodeBrowser from './WorkspaceNodeBrowser.vue';
import BrowserClearDialog from '../settings/BrowserClearDialog.vue';
import BrowserSettings from '../settings/BrowserSettings.vue';
import BrowserHistoryDialog from './BrowserHistoryDialog.vue';
import WorkspaceSessionList from '../../view/workspace/WorkspaceSessionList.vue';
import WorkspaceSessionActionsMenu from '../workspace/WorkspaceSessionActionsMenu.vue';
import SessionPromptDialog from '../workspace/SessionPromptDialog.vue';
import AutomationsPanel from '../automation/AutomationsPanel.vue';
import SessionShareDialog from '../workspace/SessionShareDialog.vue';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import WorkspaceSessionCleanupDialog from '../../view/workspace/WorkspaceSessionCleanupDialog.vue';
import WorkspaceTabs from '../../view/workspace/WorkspaceTabs.vue';
import WorkspaceRegistrationPicker from '../workspace/WorkspaceRegistrationPicker.vue';
import WorkbenchSidebarToggle from './WorkbenchSidebarToggle.vue';
import WorkbenchHeader from '../../view/workbench/WorkbenchHeader.vue';
import TerminalDock from '../../view/terminal/TerminalDock.vue';
import ConversationWorkspacePage from '../../view/conversation/ConversationWorkspacePage.vue';
import { translate } from '../../service/locale-preference-service.js';
import { useManagementComposition } from '../../service/management-composition.js';
import WorkspaceSessionPane from './WorkspaceSessionPane.vue';
import WorkbenchAside from './WorkbenchAside.vue';
import WorkbenchAsideTransition from './WorkbenchAsideTransition.vue';
import WorkspaceCollaborationDialog from '../workspace/WorkspaceCollaborationDialog.vue';
import type {
  AsideSession,
  AsideTool,
  AsideWorkspace
} from '../../service/workbench-aside-service.js';
import {
  readBrowserLinkPreferences,
  routeWorkbenchBrowserLink,
  type WorkbenchBrowserLink
} from '../../service/browser-link-routing.js';
import {
  WORKBENCH_PANEL_LIMITS,
  webPageAsideMode
} from '../../service/workbench-layout-service.js';
import type { OpenSessionReference } from '../../util/session-reference.js';

const loadingComponent = {
  render: () =>
    h(MarLoadingPanel, {
      loading: true,
      variant: 'page',
      'aria-label': translate('common.loading')
    })
};

const SettingsContent = defineAsyncComponent({
  loader: () => import('../settings/SettingsContent.vue'),
  loadingComponent,
  delay: 0
});

const props = defineProps<{
  page: WorkbenchSurfaceView<ManagementSection, RegistrationContext>;
}>();
const navigateSession: OpenSessionReference = async (target, pane) => {
  try {
    const workspace = props.page.selection.workspaceTarget;
    if (workspace?.nodeId !== target.nodeId || workspace.workspaceId !== target.workspaceId)
      throw new ApiError('SESSION_WORKSPACE_MISMATCH', 'The reference is not in this workspace.');
    const anchor =
      target.messageRef !== undefined
        ? { messageRef: target.messageRef }
        : target.segmentId !== undefined
          ? { segmentId: target.segmentId, itemId: target.itemId }
          : undefined;
    await props.page.selection.openSession(target.sessionId, {
      pane,
      // Use the scoped Main opening path, not generic selection that can switch Workspaces.
      ...(pane === 'main' ? { markReadAfterOpen: true } : {}),
      ...(anchor === undefined ? {} : { message: { anchor } })
    });
  } catch (failure) {
    const summary =
      errorCode(failure) === 'SESSION_HISTORY_ANCHOR_NOT_FOUND'
        ? translate('errors.sessionReferenceUnavailable')
        : undefined;
    props.page.application.notice(errorMessage(failure, summary), 'error', failure);
  }
};
const schedules = computed(() =>
  props.page.application.view === 'automations'
    ? props.page.application.scheduleLocation
    : undefined
);
const browserData = ref<AsideWorkspace & { browserId: string; kind: 'cache' | 'history' }>();
const browserScopeLabel = computed(
  () =>
    props.page.resources.selectedWorkspace?.displayName ??
    props.page.resources.selectedWorkspace?.path ??
    browserData.value?.workspaceId ??
    ''
);
const browserDestination = props.page.browser.destination;
const browserCapability = computed(() => props.page.browserCapability());
function atBrowserScope(scope: AsideWorkspace | undefined): boolean {
  const current = props.page.selection.workspaceTarget;
  return (
    scope !== undefined &&
    current?.nodeId === scope.nodeId &&
    current.workspaceId === scope.workspaceId
  );
}
function openBrowserData(kind: 'cache' | 'history', browserId: string): void {
  const scope = props.page.selection.workspaceTarget;
  if (scope) browserData.value = { ...scope, browserId, kind };
}
watch(
  () => props.page.browser.presentation?.value,
  (target) => {
    if (
      target &&
      'workspaceId' in target &&
      props.page.application.view === 'nodes' &&
      atBrowserScope(target) &&
      browserCapability.value
    )
      props.page.aside.selectAsideTool({ ...target, id: 'node-browser' });
  },
  { flush: 'sync' }
);
function openInNodeBrowser(scope: AsideWorkspace | undefined, url: string): void {
  if (!scope || !atBrowserScope(scope)) return;
  if (!browserCapability.value) {
    props.page.application.notice(translate('browser.unavailable'), 'error');
    return;
  }
  props.page.application.selectNavigation('nodes');
  props.page.aside.selectAsideTool({ ...scope, id: 'node-browser' });
  props.page.browser.openDestination(scope, { url });
}
function openBrowserHistory(url: string): void {
  const scope = browserData.value;
  browserData.value = undefined;
  openInNodeBrowser(scope, url);
}
function routeBrowserLink(link: WorkbenchBrowserLink, alternate: boolean): boolean {
  if (!atBrowserScope(link.source)) return true;
  const route = routeWorkbenchBrowserLink(
    link,
    readBrowserLinkPreferences(props.page.identity.admin.userId),
    alternate
  );
  if (!route) return false;
  if (link.kind === 'html') {
    if (route.destination === 'external') props.page.application.openHtmlExternal(link.path);
    else props.page.aside.openHtmlAside(link.path);
  } else if (route.destination === 'mar') openInNodeBrowser(link.source, link.url);
  else window.open(link.url, '_blank', 'noopener,noreferrer');
  return true;
}
watch(
  () => props.page.application.view,
  (view) => {
    if (view !== 'nodes') browserData.value = undefined;
  }
);
watch(
  () => [
    props.page.selection.workspaceTarget?.nodeId,
    props.page.selection.workspaceTarget?.workspaceId,
    props.page.identity.admin.userId
  ],
  () => {
    browserData.value = undefined;
    props.page.browser.clearDestination();
  }
);
const workContent = ref<HTMLElement>();
const startupRetry = ref<InstanceType<typeof MarButton>>();
const workStartupBlocked = computed(
  () =>
    props.page.selection.workspaceStartupStatus === 'loading' ||
    props.page.selection.workspaceStartupStatus === 'failed'
);
const sidebarExpanded = computed(() => {
  const { layout, application } = props.page;
  if (!layout.mobileViewport) return !layout.sidebarCollapsed;

  if (application.view === 'automations') return layout.mobileUtilityPanel === 'automations';
  return layout.mobileSidebarOpen && layout.mobileUtilityPanel === undefined;
});
const workView = computed(
  () => props.page.application.view === 'nodes' || props.page.application.view === 'conversations'
);
const directoryOpen = computed(
  () =>
    workView.value &&
    props.page.selection.strip.directory === 'conversations' &&
    sidebarExpanded.value
);
// Keep the directory mounted across Work tabs, without mounting a second Watch owner.
const showTabs = computed(
  () =>
    workView.value && (!workStartupBlocked.value || props.page.application.view === 'conversations')
);
const chatMounted = ref(false);
watch(
  () => directoryOpen.value || props.page.application.view === 'conversations',
  (open) => {
    if (open) chatMounted.value = true;
  },
  { immediate: true }
);
function conversationRunning(node: string, id: string) {
  return (
    canShowWorkspaceTabMarkers(node) &&
    props.page.conversation.conversationWorkspace.conversationRunning(node, id)
  );
}
function toggleSidebar(): void {
  const { layout, application } = props.page;
  if (layout.mobileViewport) application.selectNavigation(application.view);
  else layout.sidebarCollapsed = !layout.sidebarCollapsed;
}
let restoreRetryFocus = false;
function retryWorkspaceStartup(event: MouseEvent): void {
  const button = event.currentTarget;
  restoreRetryFocus = event.detail === 0 && button === document.activeElement;
  if (restoreRetryFocus) workContent.value?.focus({ preventScroll: true });
  props.page.selection.retryWorkspaceStartup();
}
watch(
  [() => props.page.application.view, () => props.page.selection.workspaceStartupStatus],
  ([view, status]) => {
    if (view === 'nodes' && status === 'loading') return;
    if (
      restoreRetryFocus &&
      view === 'nodes' &&
      status === 'failed' &&
      document.activeElement === workContent.value
    )
      startupRetry.value?.focus({ preventScroll: true });
    restoreRetryFocus = false;
  },
  { flush: 'post' }
);
const managementComposition = useManagementComposition<ManagementSection>();
const managementPage = computed(() =>
  managementComposition.resolve(props.page.application.managementSection, props.page.identity.admin)
);
const cleanupDialogOpen = ref(false);
const workspaceGrid = ref<HTMLElement>();
const terminalMount = ref<HTMLElement>();
const workspaceTerminalTabs = computed(() =>
  props.page.selection.workspaceTabs.filter(props.page.aside.terminalTabOpen)
);
const asideSurfaceId = `workspace-aside-${useId()}`;
const asideAvailableWidth = ref(0);
const mainMinWidth = 360;
watch(
  () => (props.page.resources.selectedWorkspace ? workspaceGrid.value : undefined),
  (element, _previous, onCleanup) => {
    // A detached grid has no new measurement. Seed its next render with the last layout.
    if (element == null) return;
    const sidebar = element.querySelector<HTMLElement>('.conversation-sidebar');
    const measure = () => {
      const { width } = element.getBoundingClientRect();
      if (!width) return;
      const listWidth = props.page.layout.mobileViewport
        ? 0
        : (sidebar?.getBoundingClientRect().width ?? 0);
      asideAvailableWidth.value = Math.max(0, width - listWidth);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (sidebar) observer.observe(sidebar);
    measure();
    onCleanup(() => observer.disconnect());
  },
  { flush: 'post' }
);
const asideMode = computed(() => {
  const active = props.page.aside.asideState?.active;
  if (active?.kind === 'tool' && (active.id === 'node-browser' || active.id === 'html'))
    return webPageAsideMode(desktopAsideWidth('content'));
  return props.page.aside.asideViewMode(active);
});
const workspaceCapabilitiesLoading = computed(
  () => props.page.resources.nodeManifestLoading && props.page.resources.nodeManifest === undefined
);
const connection = useSurfaceConnection({
  target: () => {
    const { workspaceTarget, selectedSessionId } = props.page.selection;
    return (
      workspaceTarget &&
      JSON.stringify([workspaceTarget.nodeId, workspaceTarget.workspaceId, selectedSessionId])
    );
  },
  disconnected: () =>
    props.page.application.networkUnavailable || props.page.application.liveConnected === false,
  nodeOffline: () => props.page.resources.workspaceHost?.connected === false,
  synchronized: () => {
    const { resources, selection, mainPaneController, application } = props.page;
    return (
      !resources.nodeManifestLoading &&
      (resources.selectedWorkspace === undefined ||
        application.workspaceWatchTopicStatus.sessions !== 'loading') &&
      (selection.selectedSessionId === undefined || mainPaneController.sessionRecoverySettled.value)
    );
  }
});
const workspacePaused = computed(() => connection.value !== 'ready');
// Paused mobile panels are hidden. Close the layer so its scrim and back entry go too.
watch(
  () =>
    workspacePaused.value &&
    props.page.layout.mobileViewport &&
    props.page.layout.mobileWorkspaceSurface !== 'conversation',
  (hidden) => {
    if (hidden) props.page.layout.closeMobileWorkspaceSurface();
  },
  { immediate: true }
);
const retainedSession = computed(() => {
  const { page } = props;
  return (
    workspacePaused.value &&
    page.resources.selectedWorkspace !== undefined &&
    page.selection.selectedSessionId !== undefined &&
    page.mainPaneController.status.hasReadableSession()
  );
});
const checkingNodes = ref(false);
async function retryOfflineNode(): Promise<void> {
  if (checkingNodes.value || connection.value !== 'offline') return;
  checkingNodes.value = true;
  try {
    // Inventory and live events share the same Node recovery path.
    await props.page.resources.refreshNodes();
  } finally {
    checkingNodes.value = false;
  }
}
const workspaceRecoveryRetrying = ref(false);
watch(
  [
    () => props.page.application.view,
    () => props.page.selection.workspaceTarget,
    () => props.page.selection.workspaceSelectionLoading,
    workspacePaused
  ],
  ([view, target, loading, offline], [, previousTarget]) => {
    if (view !== 'nodes' || target !== previousTarget || !loading || offline)
      workspaceRecoveryRetrying.value = false;
  }
);
async function retryWorkspaceRecovery(): Promise<void> {
  if (workspaceRecoveryRetrying.value || props.page.selection.workspaceSelectionLoading) return;
  workspaceRecoveryRetrying.value = true;
  props.page.selection.retryWorkspaceSelection();
  await nextTick();
  if (!props.page.selection.workspaceSelectionLoading) workspaceRecoveryRetrying.value = false;
}
function canShowWorkspaceTabMarkers(nodeId: string): boolean {
  return (
    !props.page.application.networkUnavailable &&
    props.page.resources.nodes.some((node) => node.id === nodeId && node.connected)
  );
}
function workspaceTabRunActivity(nodeId: string, workspaceId: string) {
  return canShowWorkspaceTabMarkers(nodeId)
    ? props.page.notifications.workspaceRunActivity(nodeId, workspaceId)
    : undefined;
}
function workspaceTabUnreadKind(nodeId: string, workspaceId: string) {
  return canShowWorkspaceTabMarkers(nodeId)
    ? props.page.notifications.workspaceUnreadKind(nodeId, workspaceId)
    : undefined;
}
const workspaceFilesRestriction = computed(() => {
  const host = props.page.resources.workspaceHost;
  const capability = props.page.resources.nodeManifest?.files;
  if (host?.connected !== true || host.disabled === true || capability?.available !== false)
    return undefined;
  const fallback = translate('generated.workspaceInspector.filesUnsupported');
  return capability.reasonCode === null
    ? fallback
    : errorSummary(new ApiError(capability.reasonCode, fallback));
});
const narrowAside = computed(
  () =>
    !props.page.layout.mobileViewport &&
    asideAvailableWidth.value > 0 &&
    desktopAsideWidth('compact') === undefined
);
const narrowOpen = ref(false);
watch(
  [narrowAside, () => props.page.selection.workspaceTarget, () => props.page.application.view],
  () => {
    narrowOpen.value = false;
  }
);
const asideWidth = computed(() =>
  props.page.layout.mobileViewport || narrowAside.value
    ? asideAvailableWidth.value
    : desktopAsideWidth(asideMode.value)
);
// Once a user switches tabs, the overlay belongs to the surface, not its opening tab.
function selectAsideTab(target: AsideSession | (AsideWorkspace & { id: AsideTool })) {
  if (narrowAside.value) narrowOpen.value = true;
  if ('sessionId' in target) props.page.aside.openAsideSession(target);
  else props.page.aside.selectAsideTool(target);
}
function closeAsideSurface() {
  if (!narrowAside.value) return props.page.layout.closeMobileWorkspaceSurface();
  narrowOpen.value = false;
  const target = props.page.selection.workspaceTarget;
  const active = props.page.aside.asideState?.active;
  if (!target || active?.kind !== 'tool') return;
  if (active.id === 'node-browser') props.page.aside.closeAsideBrowser(target);
  if (active.id === 'html') props.page.aside.closeHtml(target);
}
function desktopAsideWidth(mode: 'compact' | 'content'): number | undefined {
  return props.page.aside.asideWidth(mode, asideAvailableWidth.value, mainMinWidth);
}
watch(
  [
    () => workspaceGrid.value != null && asideAvailableWidth.value > 0,
    () => desktopAsideWidth('compact') !== undefined,
    () => desktopAsideWidth('content') !== undefined
  ],
  ([measured, compact, content]) =>
    props.page.aside.setAsideLayoutFit(measured ? { compact, content } : undefined),
  { immediate: true }
);
const collaborationStatus = computed(() =>
  workspacePaused.value
    ? 'failed'
    : props.page.application.workspaceWatchTopicStatus.sessionNavigation
);
const collaborationEnabled = computed(() => props.page.sessionList.collaborationEnabled);
const automationEnabled = computed(
  () =>
    props.page.resources.nodeManifest?.automationExecution?.apiVersion ===
    automationExecutionApiVersion
);
// Keep the selected desktop panes mounted and readable, but suspend their live consumers.
const asideDisplayed = computed(
  () =>
    props.page.application.view === 'nodes' &&
    props.page.resources.selectedWorkspace !== undefined &&
    props.page.aside.asideState !== undefined &&
    asideWidth.value !== undefined &&
    asideWidth.value > 0 &&
    (props.page.layout.mobileViewport
      ? !workspacePaused.value &&
        (props.page.layout.mobileWorkspaceSurface === 'inspector' ||
          props.page.layout.mobileWorkspaceSurface === 'terminal')
      : narrowAside.value
        ? narrowOpen.value ||
          (!props.page.aside.asideState.collapsed &&
            props.page.aside.asideState.active?.kind === 'tool' &&
            ['node-browser', 'html'].includes(props.page.aside.asideState.active.id))
        : !props.page.aside.asideState.collapsed)
);
const asideInteractive = computed(() => !workspacePaused.value && asideDisplayed.value);
const workspaceGridStyle = computed(() => ({
  '--main-min-width': `${mainMinWidth}px`,
  '--aside-width': `${asideDisplayed.value && !narrowAside.value ? (asideWidth.value ?? 0) : 0}px`
}));
watch(asideInteractive, (visible) => props.page.aside.setAsideSurfaceVisible(visible), {
  immediate: true
});
onBeforeUnmount(() => {
  props.page.aside.setAsideSurfaceVisible(false);
  props.page.aside.setAsideLayoutFit(undefined);
});
const terminalVisible = computed(
  () =>
    asideDisplayed.value &&
    props.page.aside.asideState?.active?.kind === 'tool' &&
    props.page.aside.asideState.active.id === 'terminal'
);
function openPaneSurface(surface: 'sessions' | 'inspector' | 'terminal'): void {
  if (surface === 'terminal') props.page.aside.toggleAsideTerminal();
  else if (props.page.layout.mobileViewport) props.page.layout.openMobileWorkspaceSurface(surface);
  else if (surface === 'inspector' && narrowAside.value) narrowOpen.value = true;
  else if (surface === 'inspector') {
    const target = props.page.selection.workspaceTarget;
    if (target) props.page.aside.setAsideCollapsed(target, asideDisplayed.value);
  }
}
const htmlAvailable = computed(() => props.page.aside.asideState?.tools.includes('html') === true);
const htmlPath = computed(() => props.page.aside.asideState?.htmlPath);
const htmlKey = computed(() =>
  JSON.stringify([
    props.page.selection.workspaceTarget?.nodeId,
    props.page.selection.workspaceTarget?.workspaceId,
    htmlPath.value
  ])
);
const htmlBrowser = shallowRef<InstanceType<typeof HtmlSiteBrowser>>();
watch(
  () => props.page.aside.asideState?.htmlActivation,
  () => htmlBrowser.value?.activateEntry(),
  { flush: 'post' }
);
const htmlLabel = shallowRef<HtmlPresentation>({ label: '', loading: false });
watch(
  htmlKey,
  () => {
    htmlLabel.value = { label: htmlPath.value?.split('/').at(-1) ?? '', loading: false };
  },
  { immediate: true }
);
const asideTools = computed(() => [
  { id: 'html' as const, label: htmlLabel.value.label },
  { id: 'node-browser' as const, label: translate('browser.title') },
  { id: 'files' as const, label: translate('generated.workspaceInspector.files3') },
  {
    id: 'search' as const,
    label: translate('generated.workspaceInspector.search'),
    tooltip: props.page.files.contentSearchReady
      ? shortcutTooltip(translate('keyboardShortcuts.focusContentSearch'), workspaceKeys.search)
      : props.page.search.sessionHistorySearchReady
        ? shortcutTooltip(
            translate('keyboardShortcuts.focusSessionHistorySearch'),
            workspaceKeys.sessionHistorySearch
          )
        : undefined
  },
  {
    id: 'changes' as const,
    label: translate('generated.workspaceInspector.gitChanges'),
    tooltip:
      props.page.files.filesReady &&
      props.page.resources.selectedWorkspace?.kind === 'GIT_WORKSPACE'
        ? shortcutTooltip(translate('keyboardShortcuts.refreshGitChanges'), workspaceKeys.changes)
        : undefined
  },
  { id: 'history' as const, label: translate('generated.workspaceInspector.gitHistory') },
  {
    id: 'terminal' as const,
    label: translate('generated.terminalDock.workspaceTerminal'),
    tooltip: props.page.terminal.terminalReady
      ? shortcutTooltip(translate('keyboardShortcuts.toggleTerminal'), workspaceKeys.terminal)
      : undefined
  }
]);
const asideSessions = computed(() =>
  (props.page.aside.asideState?.sessions ?? []).map((sessionId) => {
    const session = props.page.aside.asideSessionMetadata.find((item) => item.id === sessionId);
    return {
      sessionId,
      title: session?.title ?? sessionId,
      active: session?.activity === 'RUNNING'
    };
  })
);
function activeTool(tool: AsideTool | undefined): AsideTool | null {
  const active = props.page.aside.asideState?.active;
  return !asideDisplayed.value ||
    active?.kind !== 'tool' ||
    active.id !== tool ||
    tool === 'terminal'
    ? null
    : tool;
}
const filesVisible = computed(
  () => (workspacePaused.value || props.page.files.filesReady) && activeTool('files') === 'files'
);
const searchVisible = computed(() => {
  const active = props.page.aside.asideState?.active;
  return (
    asideDisplayed.value &&
    (workspacePaused.value ||
      props.page.files.contentSearchReady ||
      props.page.search.sessionHistorySearchReady) &&
    active?.kind === 'tool' &&
    active.id === 'search'
  );
});
// Restore only the visible tool. Once opened, keep its local input and scroll
// state across Aside switches, but never carry a visit into another workspace.
const filesVisited = ref(false);
const searchVisited = ref(false);
watch(
  [() => props.page.selection.activeWorkspaceTabId, filesVisible, searchVisible],
  ([id, files, search], [previous]) => {
    filesVisited.value = files || (id === previous && filesVisited.value);
    searchVisited.value = search || (id === previous && searchVisited.value);
  },
  { immediate: true }
);
onMounted(() => props.page.files.mountSurface());
onBeforeUnmount(() => props.page.files.unmountSurface());
const cleanupTarget = ref<{ readonly nodeId: string; readonly workspace: Workspace }>();
const collaborationDialog = ref<{
  nodeId: string;
  workspaceId: string;
  sessionId: string;
  title: string;
}>();
function closeCollaboration(): void {
  if (!collaborationDialog.value) return;
  collaborationDialog.value = undefined;
  props.page.sessionList.setCollaborationAnchor(undefined);
}
function showCollaboration(sessionId: string, title: string): void {
  const target = props.page.selection.workspaceTarget;
  if (!target || !collaborationEnabled.value) return;
  collaborationDialog.value = { ...target, sessionId, title };
  props.page.sessionList.setCollaborationAnchor(sessionId);
}
function openAsideTarget(target: {
  nodeId: string;
  workspaceId: string;
  sessionId: string;
}): boolean {
  return props.page.aside.openAsideSession(target);
}
function sessionUnreadKind(sessionId: string) {
  const target = props.page.selection.workspaceTarget;
  return (
    target &&
    props.page.notifications.sessionUnreadKind(target.nodeId, target.workspaceId, sessionId)
  );
}
function openSessionInPane(sessionId: string, destination: 'aside' | 'main'): boolean {
  const workspace = props.page.selection.workspaceTarget;
  if (!workspace || !props.page.aside.asideSupported) return false;
  const target = { ...workspace, sessionId };
  if (destination === 'aside') return openAsideTarget(target);
  void props.page.selection.openSessionGroupTarget(target);
  return true;
}

// The workbench owns dialogs opened from either Chats or a conversation pane.
const sessionDialog = ref<{
  kind: 'share' | 'prompt';
  session: Session;
  nodeId: string;
  workspaceId: string;
}>();
function openSessionDialog(kind: 'share' | 'prompt' | 'schedule', session: Session): void {
  const target = props.page.selection.workspaceTarget;
  if (target?.workspaceId !== session.workspaceId) return;
  if (kind === 'schedule') {
    props.page.application.openSchedules({
      scope: { ...target, sessionId: session.externalSessionId ?? session.id },
      title: props.page.sessionList.sessionTitle(session)
    });
    return;
  }
  sessionDialog.value = { kind, session, ...target };
}
watch(
  () => [
    props.page.selection.workspaceTarget?.nodeId,
    props.page.selection.workspaceTarget?.workspaceId,
    props.page.application.view
  ],
  () => (sessionDialog.value = undefined)
);

function titleMenuBindings(session: Session) {
  const { sessionList, aside, resources } = props.page;
  return {
    session,
    automationEnabled: automationEnabled.value,
    canNavigate: aside.asideSupported,
    collaborationEnabled: collaborationEnabled.value,
    navigationDisabled: sessionList.mutationLoading || !resources.nodeReady,
    mutating: sessionList.mutationLoading,
    onRename: () => sessionList.renameSession(session),
    onDialog: (kind: 'share' | 'prompt' | 'schedule') => openSessionDialog(kind, session)
  };
}

function openSessionFromCollaboration(sessionId: string, destination: 'aside' | 'main'): void {
  const dialog = collaborationDialog.value;
  const current = props.page.selection.workspaceTarget;
  if (
    !dialog ||
    !collaborationEnabled.value ||
    current?.nodeId !== dialog.nodeId ||
    current.workspaceId !== dialog.workspaceId
  )
    return;
  if (openSessionInPane(sessionId, destination)) closeCollaboration();
}
watch(
  [
    () => props.page.selection.workspaceTarget?.nodeId,
    () => props.page.selection.workspaceTarget?.workspaceId,
    () => props.page.application.view,
    collaborationEnabled
  ],
  closeCollaboration
);
onBeforeUnmount(closeCollaboration);
function openWorkspaceSessionCleanupDialog(): void {
  const nodeId = props.page.selection.workspaceTarget?.nodeId;
  const workspace = props.page.resources.selectedWorkspace;
  if (nodeId === undefined || workspace === undefined) return;
  cleanupTarget.value = { nodeId, workspace };
  cleanupDialogOpen.value = true;
}

async function cleanupWorkspaceSessions(inactiveDays: number) {
  const target = cleanupTarget.value;
  if (target === undefined) return undefined;
  return props.page.sessionList.cleanupWorkspaceSessions(
    target.nodeId,
    target.workspace,
    inactiveDays
  );
}

function updateCleanupDialogOpen(value: boolean): void {
  cleanupDialogOpen.value = value;
  if (!value) cleanupTarget.value = undefined;
}

const mobileToolsFocus = createMobileSurfaceFocusService({
  isOpen: () =>
    !workspacePaused.value &&
    props.page.layout.mobileViewport &&
    props.page.layout.mobileWorkspaceSurface !== 'conversation',
  regions: () => [
    document.querySelector<HTMLElement>(
      props.page.layout.mobileWorkspaceSurface === 'sessions'
        ? '.workspace-grid.mobile-surface-sessions .conversation-sidebar'
        : '.workspace-grid .workspace-aside'
    ),
    document.querySelector<HTMLElement>('.workbench-brand'),
    document.querySelector<HTMLElement>('.activity-rail')
  ],
  close: () => props.page.layout.closeMobileWorkspaceSurface(),
  terminal: () => terminalVisible.value
});
onBeforeUnmount(mobileToolsFocus.dispose);
</script>

<template>
  <section
    :class="[
      'workbench',
      {
        settings: page.application.view === 'settings' || page.application.view === 'management',
        standalone: page.application.view === 'conversations',
        compact: page.layout.sidebarCollapsed
      }
    ]"
  >
    <template v-if="page.registration.workspaceRegistrationNodeId !== undefined">
      <slot name="workspace-registration">
        <WorkspaceRegistrationPicker
          open
          v-model:preserve-git-config="page.registration.workspacePreserveGitConfig"
          :directory="page.registration.workspaceDirectory"
          :selected-path="page.registration.selectedWorkspaceDirectoryPath"
          :pending-directory-name="page.registration.pendingWorkspaceDirectoryName"
          :loading-directory="page.registration.loadingWorkspaceDirectory"
          :loading="page.registration.registrationLoading"
          :node-ready="page.registration.workspaceRegistrationReady"
          :selected-path-valid="page.registration.selectedWorkspaceDirectorySelectable"
          @navigate="page.registration.loadWorkspaceDirectories"
          @select="page.registration.selectWorkspaceDirectory"
          @select-pending="page.registration.selectPendingWorkspaceDirectory"
          @discard-pending="page.registration.discardPendingWorkspaceDirectory"
          @register="page.registration.registerWorkspace"
          @close="page.registration.closeWorkspaceRegistration"
        />
      </slot>
    </template>
    <WorkbenchHeader
      v-if="!page.layout.mobileViewport || !showTabs || !page.selection.strip.tabs.length"
      :mobile-viewport="page.layout.mobileViewport"
      :view="page.application.view"
      :schedule-section="schedules?.section"
      :schedule-scope="
        schedules?.session
          ? isConversationAutomationScope(schedules.session.scope.workspaceId)
            ? 'chat'
            : 'session'
          : undefined
      "
      :sidebar-collapsed="!sidebarExpanded"
      :settings-section="page.application.settingsSection"
      :management-section="page.application.managementSection"
      :settings-items="page.application.settingsItems"
      :management-items="page.application.managementItems"
      :can-return="page.application.canReturn"
      @return-context="page.application.returnContext"
      @toggle-sidebar="toggleSidebar"
    >
      <template v-if="showTabs && !page.layout.mobileViewport" #workspace-tabs>
        <WorkspaceTabs
          placement="header"
          :tabs="page.selection.strip.tabs"
          :conversation-unread="page.notifications.conversationUnreadKind"
          :conversation-running="conversationRunning"
          :active-tab-id="page.selection.strip.activeId"
          :empty-label="
            page.resources.workspaceHost === undefined
              ? translate('workspaceTabs.newTab')
              : page.resources.nodeLabel(page.resources.workspaceHost)
          "
          :empty-context="translate('navigation.selectWorkspace')"
          :node-label="page.selection.workspaceTabNodeLabel"
          :direct-available="page.resources.workspaceDirectAvailable"
          :direct-description="page.resources.workspaceDirectDescription"
          :run-activity="workspaceTabRunActivity"
          :unread-kind="workspaceTabUnreadKind"
          @activate="page.selection.strip.activate"
          @close="page.selection.strip.close"
          @reorder="page.selection.strip.move"
          @pin="page.selection.strip.pin"
        />
      </template>
    </WorkbenchHeader>
    <WorkspaceTabs
      v-if="showTabs && page.layout.mobileViewport && page.selection.strip.tabs.length"
      placement="body"
      :tabs="page.selection.strip.tabs"
      :conversation-unread="page.notifications.conversationUnreadKind"
      :conversation-running="conversationRunning"
      :active-tab-id="page.selection.strip.activeId"
      :node-label="page.selection.workspaceTabNodeLabel"
      :direct-available="page.resources.workspaceDirectAvailable"
      :direct-description="page.resources.workspaceDirectDescription"
      :run-activity="workspaceTabRunActivity"
      :unread-kind="workspaceTabUnreadKind"
      @activate="page.selection.strip.activate"
      @close="page.selection.strip.close"
      @close-all="page.selection.strip.closeAll"
      @reorder="page.selection.strip.move"
      @pin="page.selection.strip.pin"
    >
      <template #leading>
        <WorkbenchSidebarToggle :expanded="sidebarExpanded" @toggle="toggleSidebar" />
      </template>
    </WorkspaceTabs>
    <AutomationsPanel
      v-if="schedules !== undefined"
      :key="JSON.stringify([page.identity.admin.userId, schedules.session?.scope])"
      :section="schedules.section"
      :ownership="schedules.ownership"
      :mobile="page.layout.mobileViewport"
      :session="schedules.session"
      :linked-task="schedules.link"
      :request="page.identity.request"
      :invalidation="page.application.scheduleInvalidation"
      @open-target="page.selection.openSessionGroupTarget"
      @update:ownership="page.application.selectScheduleSection('mine', $event)"
      @show-all-schedules="page.application.selectScheduleSection('mine', 'all')"
    />
    <section
      v-show="page.application.view === 'nodes'"
      ref="workContent"
      class="session-layout"
      tabindex="-1"
    >
      <div
        v-if="
          page.application.view === 'nodes' && page.selection.workspaceStartupStatus === 'loading'
        "
        class="mar-page-loading-state"
        role="progressbar"
        :aria-label="translate('generated.workbenchSurface.restoringWorkspace')"
      >
        <MarBusyIndicator />
      </div>
      <section
        v-else-if="
          page.application.view === 'nodes' && page.selection.workspaceStartupStatus === 'failed'
        "
        class="welcome-panel compact-welcome workspace-recovery-panel"
      >
        <div class="workspace-recovery-state">
          <p role="status">
            {{ translate('generated.workbenchSurface.nodeListUnavailable') }}
          </p>
          <MarButton ref="startupRetry" @click="retryWorkspaceStartup">
            {{ translate('common.retry') }}
          </MarButton>
        </div>
      </section>
      <section
        v-else-if="
          page.application.view === 'nodes' && page.selection.workspaceTarget === undefined
        "
        class="welcome-panel compact-welcome"
      >
        <h1>{{ translate('generated.workbenchSurface.selectAWorkspace') }}</h1>
        <p>
          {{ translate('generated.workbenchSurface.selectANodeInTheResourceExplorer') }}
        </p>
        <p class="workspace-selection-hint">
          {{ translate('generated.workbenchSurface.noNodeConnectedYetCreateARegistration') }}
          <MarButton link type="primary" @click="page.registration.openNodeRegistration">{{
            translate('generated.workbenchSurface.openNodeManagement')
          }}</MarButton>
        </p>
      </section>
      <template
        v-else-if="
          page.application.view === 'nodes' && page.selection.workspaceTarget !== undefined
        "
      >
        <section
          v-if="
            !workspacePaused &&
            !page.resources.nodeReady &&
            page.resources.selectedNodeStatus !== undefined
          "
          class="readonly-banner"
          role="status"
        >
          <MarIcon name="info" aria-hidden="true" />
          <span>{{ page.resources.selectedNodeStatus }}</span>
        </section>
        <section
          v-if="
            !workspacePaused &&
            page.selection.workspaceTarget !== undefined &&
            page.resources.selectedWorkspace === undefined
          "
          class="welcome-panel compact-welcome workspace-selection-panel workspace-recovery-panel"
        >
          <div
            v-if="page.selection.workspaceSelectionLoading && !workspaceRecoveryRetrying"
            class="mar-page-loading-state"
            role="status"
            :aria-label="translate('common.loading')"
          >
            <MarBusyIndicator />
          </div>
          <div
            v-else
            class="workspace-recovery-state"
            :class="{ 'is-retrying': workspaceRecoveryRetrying }"
          >
            <p role="status" :aria-hidden="workspaceRecoveryRetrying || undefined">
              {{ translate('generated.workbenchSurface.workspaceMetadataUnavailable') }}
            </p>
            <MarButton
              class="workspace-recovery-retry"
              link
              :aria-busy="workspaceRecoveryRetrying || undefined"
              :aria-disabled="workspaceRecoveryRetrying || undefined"
              :aria-label="workspaceRecoveryRetrying ? translate('common.loading') : undefined"
              @click="retryWorkspaceRecovery"
            >
              <MarBusyIndicator
                v-if="workspaceRecoveryRetrying"
                class="mar-read-loading-indicator"
              />
              <span class="workspace-recovery-retry-label">{{
                translate('common.loadFailedRetry')
              }}</span>
            </MarButton>
          </div>
        </section>
        <div
          ref="workspaceGrid"
          v-else-if="page.resources.selectedWorkspace !== undefined || workspacePaused"
          :class="[
            'workspace-grid',
            { 'workspace-columns': page.resources.selectedWorkspace !== undefined },
            `mobile-surface-${page.layout.mobileWorkspaceSurface}`
          ]"
          :style="workspaceGridStyle"
        >
          <WorkspaceSessionList
            v-if="page.resources.selectedWorkspace !== undefined"
            v-show="!workspacePaused || !page.layout.mobileViewport"
            :aside-supported="page.aside.asideSupported"
            :automation-enabled="automationEnabled"
            :has-automation="page.sessionList.hasAutomation"
            :has-upcoming-automation="page.sessionList.hasUpcomingAutomation"
            :collaboration-enabled="collaborationEnabled"
            @open-aside="openAsideTarget"
            :session-group="page.sessionList.workspaceSessionGroup"
            @select-group="page.sessionList.selectWorkspaceSessionGroup"
            @open-collaboration="showCollaboration"
            :sessions="page.sessionList.visibleWorkspaceSessions"
            :selected-session-id="page.selection.selectedSessionId"
            :mobile-viewport="page.layout.mobileViewport"
            :can-load-more="page.sessionList.canLoadMoreWorkspaceSessions"
            :loading-more="page.sessionList.loadingMoreWorkspaceSessions"
            :restoring-range="page.sessionList.restoringRange"
            :load-more-error="page.sessionList.loadMoreWorkspaceSessionsError"
            :active="
              (!page.layout.mobileViewport || page.layout.mobileWorkspaceSurface === 'sessions') &&
              !workspacePaused
            "
            :has-session-page="page.sessionList.hasSessionPage"
            :watch-status="page.application.workspaceWatchTopicStatus.sessions"
            :node-ready="page.resources.nodeReady"
            :loading="page.sessionList.mutationLoading"
            :workspace-kind="page.resources.selectedWorkspace?.kind"
            :workspace-kind-label="
              page.resources.workspaceKindLabel(page.resources.selectedWorkspace)
            "
            :workspace-branch="
              page.resources.workspaceBranchLabel(page.resources.selectedWorkspace)
            "
            :title="page.sessionList.sessionTitle"
            :runner-icon="page.application.runnerBrandIcon"
            :activity="page.sessionList.sessionActivity"
            :can-delete-session="page.sessionList.canDeleteSession"
            :activity-label="page.sessionList.sessionActivityLabel"
            :activity-date-time="page.sessionList.sessionActivityDateTime"
            :activity-title="page.sessionList.sessionActivityTitle"
            :relative-activity="page.sessionList.sessionRelativeActivity"
            :node-id="page.selection.workspaceTarget?.nodeId"
            :workspace-id="page.resources.selectedWorkspace.id"
            :skill-supported="true"
            :mcp-supported="true"
            :cleanup-sessions-supported="page.sessionList.cleanupSessionsEnabled"
            :search-supported="page.sessionList.workspaceSessionSearchEnabled"
            :search-query="page.sessionList.workspaceSessionSearchQuery"
            :searching="page.sessionList.searchingWorkspaceSessions"
            :search-ready="page.sessionList.workspaceSessionSearchReady"
            :refreshing="page.sessionList.refreshingWorkspaceSessions"
            :workspace-manageable="page.resources.selectedWorkspace.manageable !== false"
            :request="page.identity.request"
            :unread-kind="sessionUnreadKind"
            @create="page.selection.openNewSessionComposer"
            @open="page.selection.openSessionFromList"
            @open-main="(id) => openSessionInPane(id, 'main')"
            @open-dialog="openSessionDialog"
            @rename="page.sessionList.renameSession"
            @pin="page.sessionList.setSessionPinned"
            @move-pin="page.sessionList.movePinnedSession"
            @move-pin-to="page.sessionList.movePinnedSessionTo"
            @delete-session="page.sessionList.deleteSession"
            @cleanup-sessions="openWorkspaceSessionCleanupDialog"
            @load-more="page.sessionList.loadMoreWorkspaceSessions"
            @search="page.sessionList.searchWorkspaceSessions"
            @refresh="page.sessionList.refreshWorkspaceSessions"
          />
          <WorkspaceSessionCleanupDialog
            v-if="cleanupDialogOpen && cleanupTarget !== undefined"
            :model-value="cleanupDialogOpen"
            :cleanup="cleanupWorkspaceSessions"
            @update:model-value="updateCleanupDialogOpen"
          />
          <SessionShareDialog
            v-if="sessionDialog?.kind === 'share'"
            :key="sessionDialog.session.id"
            :target="{
              nodeId: sessionDialog.nodeId,
              workspaceId: sessionDialog.workspaceId,
              sessionId: sessionDialog.session.id
            }"
            :request="page.identity.request"
            @close="sessionDialog = undefined"
          />
          <SessionPromptDialog
            v-else-if="sessionDialog?.kind === 'prompt'"
            :key="sessionDialog.session.id"
            :node-id="sessionDialog.nodeId"
            :session-id="sessionDialog.session.id"
            :request="page.identity.request"
            @close="sessionDialog = undefined"
          />
          <section
            v-if="workspacePaused && !retainedSession"
            class="workspace-offline-placeholder"
            role="status"
          >
            <MarButton
              v-if="connection === 'offline'"
              class="workspace-offline-message"
              link
              :aria-disabled="checkingNodes"
              :aria-busy="checkingNodes"
              @click="retryOfflineNode"
              >{{ translate('common.nodeOfflineRetry') }}</MarButton
            >
            <span v-else class="workspace-offline-message">{{
              translate('generated.workbenchSurface.connectionOffline')
            }}</span>
          </section>
          <WorkspaceSessionPane
            v-if="page.resources.selectedWorkspace !== undefined"
            v-show="!workspacePaused || retainedSession"
            :inert="narrowAside && asideDisplayed"
            pane="main"
            :connection="connection"
            :controller="page.mainPaneController"
            :navigate-session="navigateSession"
            :is-current-workspace="atBrowserScope"
            :open-browser-link="routeBrowserLink"
            :aside-ready="page.aside.asideState?.active !== undefined"
            :aside-controls="asideSurfaceId"
            :aside-expanded="asideDisplayed"
            :aside-disabled="!page.layout.mobileViewport && asideWidth === undefined"
            :current-history-search-ready="page.search.currentSessionFindAvailable"
            :collaboration-enabled="collaborationEnabled"
            :collaboration-open-session-id="collaborationDialog?.sessionId"
            :collaboration-summaries="page.sessionList.sessionNavigationSummaries"
            :collaboration-status="collaborationStatus"
            @open-collaboration="showCollaboration"
            @open-surface="openPaneSurface"
            @open-history-search="page.search.openCurrentSessionFind?.()"
            @preview-attachment="page.interactions.openAttachmentPreview"
            @reload="page.sessionList.reloadSelectedSession"
          >
            <template #session-menu="{ session }">
              <WorkspaceSessionActionsMenu v-bind="titleMenuBindings(session)" />
            </template>
          </WorkspaceSessionPane>
          <WorkspaceFileWorkbench
            v-if="page.resources.selectedWorkspace !== undefined"
            :quote-target-for="page.files.quoteTargetFor"
            :key="`${page.selection.workspaceTarget?.nodeId}:${page.selection.workspaceTarget?.workspaceId}`"
            :ref="(instance) => (page.files.workspaceFileWorkbench = instance as never)"
            :node-id="page.selection.workspaceTarget?.nodeId"
            :workspace-id="page.selection.workspaceTarget?.workspaceId"
            :controller="page.files.fileWorkbench"
            :register-page="page.files.setWorkspaceFilePage"
            :adjacent-diff="page.files.adjacentWorkspaceDiff"
            :load-diff="page.files.loadWorkspaceDiff"
            :open-external="page.files.openWorkspaceFileExternal"
            :enabled="!workspacePaused && page.files.filesReady"
            :prediction-enabled="page.application.workPromptCompletion.enabled"
            :code-navigation-enabled="!workspacePaused && page.application.codeNavigationReady"
            :file-write-enabled="!workspacePaused && page.files.fileWriteReady"
            :standalone-file-mode="page.files.standaloneFileMode"
            :html-available="htmlAvailable"
            @open-html-preview="page.aside.openHtmlAside"
            @notice="page.application.notice"
          />
          <WorkbenchAsideTransition
            :enabled="
              page.layout.mobileViewport &&
              page.selection.workspaceTarget !== undefined &&
              !workspacePaused
            "
          >
            <div
              v-if="page.resources.selectedWorkspace !== undefined && page.aside.asideState"
              v-show="asideDisplayed"
              :inert="!asideInteractive"
              :id="asideSurfaceId"
              class="workspace-aside"
              :class="{
                'narrow-aside': narrowAside,
                'terminal-layout': terminalVisible && !page.layout.mobileViewport
              }"
              tabindex="-1"
              :aria-hidden="!asideDisplayed"
            >
              <WorkbenchAside
                :inert="!asideInteractive"
                :session-location="page.aside.asideSessionLocation"
                :workspace="page.selection.workspaceTarget!"
                :state="page.aside.asideState"
                :tools="asideTools"
                :sessions="asideSessions"
                :tab-label="translate('generated.workbenchAside.tabs')"
                :close-label="
                  (title) => translate('generated.workbenchAside.close', { value0: title })
                "
                :resize-label="translate('generated.workbenchAside.resize')"
                :width="asideWidth ?? WORKBENCH_PANEL_LIMITS[asideMode].min"
                :mobile="page.layout.mobileViewport || narrowAside"
                :close-surface-label="translate('workbench.closeWorkspaceTools')"
                :min-width="WORKBENCH_PANEL_LIMITS[asideMode].min"
                :max-width="
                  Math.max(
                    WORKBENCH_PANEL_LIMITS[asideMode].min,
                    Math.min(
                      WORKBENCH_PANEL_LIMITS[asideMode].max,
                      asideAvailableWidth - mainMinWidth
                    )
                  )
                "
                :mode="asideMode"
                @select-tool="selectAsideTab"
                @select-session="selectAsideTab"
                @close-session="page.aside.closeAsideSession"
                @close-html="page.aside.closeHtml"
                @close-browser="page.aside.closeAsideBrowser"
                @close-terminal="page.aside.closeAsideTerminal"
                @resize="page.layout.setPanelWidth(asideMode, $event)"
                @close-surface="closeAsideSurface"
              >
                <template #label="{ tab }">
                  <BrowserTabLabel v-if="tab.name === 'tool:html'" v-bind="htmlLabel" />
                  <span v-else class="workbench-aside-label mar-tab-label">{{ tab.label }}</span>
                </template>
                <template #tool="{ tool, visible }">
                  <HtmlSiteBrowser
                    v-if="tool === 'html' && htmlPath && !workspacePaused"
                    ref="htmlBrowser"
                    :key="htmlKey"
                    :entry="htmlPath"
                    :visible="visible && asideDisplayed && !workspacePaused"
                    :open="page.aside.openHtmlPreview"
                    :download="page.files.downloadWorkspaceFile"
                    :error-message="filePreviewErrorMessage"
                    @presentation="htmlLabel = $event"
                  />
                  <p
                    v-if="
                      (tool === 'node-browser' || tool === 'html') && visible && workspacePaused
                    "
                    class="workspace-tool-unavailable"
                  >
                    {{ translate('browser.disconnected') }}
                  </p>
                  <WorkspaceNodeBrowser
                    v-if="
                      tool === 'node-browser' &&
                      visible &&
                      asideInteractive &&
                      browserCapability &&
                      page.selection.workspaceTarget
                    "
                    :key="
                      JSON.stringify([
                        page.selection.workspaceTarget.nodeId,
                        page.selection.workspaceTarget.workspaceId,
                        browserCapability.nodeGeneration
                      ])
                    "
                    :scope="page.selection.workspaceTarget"
                    :capability="browserCapability"
                    :connected="page.browserConnectionReady()"
                    :direct-description="
                      page.resources.workspaceDirectDescription(
                        page.selection.workspaceTarget.nodeId
                      )
                    "
                    :browser="page.browser"
                    :quote-target="page.browserQuoteTarget()"
                    :requested="
                      atBrowserScope(browserDestination?.scope)
                        ? browserDestination?.target
                        : undefined
                    "
                    :restore-id="page.application.browserResume?.id"
                    @consumed="page.browser.clearDestination"
                    @restored="page.application.consumeBrowserResume"
                    @closed="page.aside.closeAsideBrowser"
                    @settings="page.application.openContextSettings('browser', $event)"
                    @data="openBrowserData"
                  />
                  <WorkspaceFilesPanel
                    :html-available="htmlAvailable"
                    v-if="
                      tool === 'files' &&
                      filesVisited &&
                      page.selection.workspaceTarget !== undefined
                    "
                    v-show="filesVisible"
                    :key="`${page.selection.workspaceTarget.nodeId}:${page.selection.workspaceTarget.workspaceId}`"
                    :ref="(instance) => page.files.setWorkspaceFilesPanel(instance as never)"
                    :service="page.files.workspaceFiles"
                    :visible="filesVisible"
                    :disabled="workspacePaused"
                    :watch-status="page.application.workspaceWatchTopicStatus.files"
                    :workspace-path="page.resources.selectedWorkspace?.path"
                    :local-file-manager-enabled="page.resources.workspaceLocalFileManagerAvailable"
                    :mobile-viewport="page.layout.mobileViewport"
                    @refresh="page.files.workspaceFiles.requestRefresh()"
                    @open="
                      (path, external, render) =>
                        external
                          ? page.files.openWorkspaceFileExternal(path, undefined, undefined, render)
                          : page.files.fileWorkbench.openFile(path)
                    "
                    @html="page.aside.openHtmlAside"
                    @download="page.files.downloadWorkspaceFile($event)"
                    @failure="
                      (error, action) => page.files.reportWorkspaceFileFailure(error, action)
                    "
                    @notice="(message, type) => page.application.notice(message, type)"
                    @retry-watch="page.application.retryWorkspaceWatch"
                  />
                  <WorkspaceSearchPanel
                    v-if="
                      tool === 'search' &&
                      searchVisited &&
                      page.selection.workspaceTarget !== undefined
                    "
                    :key="`${page.selection.workspaceTarget.nodeId}:${page.selection.workspaceTarget.workspaceId}`"
                    :ref="(instance) => page.files.setWorkspaceSearchPanel(instance as never)"
                    :visible="searchVisible"
                    :content-search="page.files.workspaceSearch"
                    :session-history-search="page.search.sessionHistory"
                    :active-segment="page.search.activeSegment"
                    :content-search-ready="page.files.contentSearchReady"
                    :paused="workspacePaused"
                    :current-history-search="page.search.currentHistory"
                    :current-history-session-id="page.search.currentHistorySessionId"
                    :history-scope="page.search.historyScope"
                    :node-id="page.selection.workspaceTarget?.nodeId"
                    :workspace-id="page.selection.workspaceTarget?.workspaceId"
                    :open-session="page.selection.openSession"
                    @select-segment="page.search.selectSegment"
                    @select-history-scope="page.search.selectHistoryScope?.($event)"
                    @open-file="
                      (path, line, column, external) =>
                        external
                          ? page.files.openWorkspaceFileExternal(path, line, column)
                          : page.files.fileWorkbench.openFile(path, line, column)
                    "
                  />
                  <p
                    v-if="
                      !workspacePaused &&
                      ((activeTool(tool) === 'files' && !page.files.filesReady) ||
                        (activeTool(tool) === 'search' &&
                          page.search.activeSegment === 'files' &&
                          !page.files.contentSearchReady)) &&
                      (workspaceCapabilitiesLoading || workspaceFilesRestriction !== undefined)
                    "
                    class="workspace-tool-unavailable"
                    :class="{
                      'workspace-tool-loading': workspaceCapabilitiesLoading
                    }"
                    :role="workspaceCapabilitiesLoading ? 'status' : undefined"
                  >
                    <MarIcon v-if="workspaceCapabilitiesLoading" name="loading-action" />
                    {{
                      workspaceCapabilitiesLoading
                        ? translate('generated.workspaceInspector.loading')
                        : workspaceFilesRestriction
                    }}
                  </p>
                  <section
                    v-if="activeTool(tool) === 'changes' || activeTool(tool) === 'history'"
                    :key="
                      JSON.stringify([
                        page.selection.workspaceTarget?.nodeId,
                        page.selection.workspaceTarget?.workspaceId
                      ])
                    "
                    class="workspace-git-panel"
                  >
                    <p
                      v-if="
                        !workspacePaused &&
                        !page.files.filesReady &&
                        (workspaceCapabilitiesLoading || workspaceFilesRestriction !== undefined)
                      "
                      class="mar-empty"
                      :class="{
                        'workspace-tool-loading': workspaceCapabilitiesLoading
                      }"
                      :role="workspaceCapabilitiesLoading ? 'status' : undefined"
                    >
                      <MarIcon v-if="workspaceCapabilitiesLoading" name="loading-action" />
                      {{
                        workspaceCapabilitiesLoading
                          ? translate('generated.workspaceInspector.loading')
                          : workspaceFilesRestriction
                      }}
                    </p>
                    <template v-else-if="workspacePaused || page.files.filesReady">
                      <WorkspaceGitChanges
                        v-if="activeTool(tool) === 'changes'"
                        :service="page.files.workspaceGit"
                        :target="page.selection.workspaceTarget"
                        :watch-status="page.application.workspaceWatchTopicStatus.changes"
                        @retry-watch="page.application.retryWorkspaceWatch()"
                        @open="page.files.openWorkspaceGitChange"
                        @notice="page.application.notice"
                      />
                      <WorkspaceGitHistory
                        v-else
                        :service="page.files.workspaceGit"
                        @open="page.files.openWorkspaceHistoryDiff"
                        @notice="page.application.notice"
                      />
                    </template>
                  </section>
                </template>
                <template #session>
                  <WorkspaceSessionPane
                    pane="aside"
                    :connection="connection"
                    :controller="page.aside.asidePaneController"
                    :navigate-session="navigateSession"
                    :is-current-workspace="atBrowserScope"
                    :open-browser-link="routeBrowserLink"
                    :collaboration-enabled="collaborationEnabled"
                    :collaboration-open-session-id="collaborationDialog?.sessionId"
                    :collaboration-summaries="page.sessionList.sessionNavigationSummaries"
                    :collaboration-status="collaborationStatus"
                    @open-collaboration="showCollaboration"
                    @preview-attachment="page.interactions.openAttachmentPreview"
                    @reload="page.aside.reloadAsideSession"
                  >
                    <template #session-menu="{ session }">
                      <WorkspaceSessionActionsMenu v-bind="titleMenuBindings(session)" />
                    </template>
                  </WorkspaceSessionPane>
                </template>
                <template #terminal>
                  <div ref="terminalMount" class="aside-terminal-mount" />
                </template>
              </WorkbenchAside>
            </div>
          </WorkbenchAsideTransition>
        </div>
      </template>
      <Teleport :to="terminalMount ?? 'body'" :disabled="terminalMount === undefined">
        <div
          v-for="tab in workspaceTerminalTabs"
          :key="tab.id"
          v-show="
            terminalMount &&
            terminalVisible &&
            tab.id === page.selection.activeWorkspaceTabId &&
            (workspacePaused || page.terminal.terminalReady)
          "
          tabindex="-1"
          :inert="workspacePaused || !terminalVisible"
          class="terminal-dock"
        >
          <TerminalDock
            :error-message="errorMessage"
            :open-browser-link="routeBrowserLink"
            embedded
            :ref="
              (instance) => {
                if (instance === null) page.terminal.terminalDocks.delete(tab.id);
                else
                  page.terminal.terminalDocks.set(
                    tab.id,
                    instance as unknown as {
                      release(): Promise<void>;
                      toggle(): Promise<void>;
                      closeAll(): Promise<boolean>;
                    }
                  );
              }
            "
            :node-id="tab.nodeId"
            :open-stream="page.terminal.openNodeStream"
            :workspace-id="tab.workspaceId"
            :csrf-token="page.identity.csrfToken"
            :renew-csrf-token="page.identity.renewCsrfToken"
            :enabled="
              page.application.view === 'nodes' &&
              tab.id === page.selection.activeWorkspaceTabId &&
              page.terminal.terminalReady
            "
            :capability="page.resources.nodeManifest?.terminal"
            :node-os-release="
              page.resources.nodes.find((node) => node.id === tab.nodeId)?.metadata?.osRelease
            "
            :visible="
              page.application.view === 'nodes' &&
              tab.id === page.selection.activeWorkspaceTabId &&
              page.terminal.terminalReady &&
              terminalVisible
            "
            :mobile-mode="page.layout.mobileViewport"
            :active="
              page.application.view === 'nodes' && tab.id === page.selection.activeWorkspaceTabId
            "
            @collapse="page.aside.terminalSessionsEnded(tab)"
            @notice="page.application.notice"
          />
        </div>
      </Teleport>
    </section>
    <ConversationWorkspacePage
      v-if="chatMounted"
      :active="page.application.view === 'conversations'"
      :directory-open="directoryOpen"
      :activity-now="page.conversation.sessionActivityClockNow"
      :strip="page.selection.strip"
      :browser="page.browser"
      :browser-connected="page.browserConnectionReady()"
      :browser-resume="
        page.application.view === 'conversations' ? page.application.browserResume : undefined
      "
      @browser-restored="page.application.consumeBrowserResume"
      @browser-settings="page.application.openContextSettings('browser', $event)"
      :aside-width="page.aside.asideWidth"
      @resize-aside="(width, mode) => page.layout.setPanelWidth(mode, width)"
      :connected="page.application.liveConnected && !page.application.networkUnavailable"
      :node-offline="
        page.resources.nodes.some(
          (node) =>
            node.id === page.conversation.conversationWorkspace.selectedNodeId.value &&
            !node.connected
        )
      "
      :workspace="page.conversation.conversationWorkspace"
      :automation-owner="page.identity.admin.userId"
      :automation-invalidation="page.application.scheduleInvalidation"
      :request="page.identity.request"
      :mobile-viewport="page.layout.mobileViewport"
      :mobile-history-open="page.layout.mobileSidebarOpen && directoryOpen"
      v-model:mobile-files-open="page.conversation.conversationMobileFilesOpen"
      @schedule="
        ({ nodeId, id, title }) =>
          page.identity.admin.userId !== undefined &&
          page.application.openSchedules({
            scope: {
              nodeId,
              workspaceId: conversationAutomationScope(page.identity.admin.userId),
              sessionId: id
            },
            title
          })
      "
      :select-conversation="page.conversation.selectConversation"
      :restoring-route="page.conversation.restoringConversationRoute"
      :conversation-unread-kind="page.notifications.conversationUnreadKind"
      @close-mobile-history="page.layout.closeMobileSidebar"
    />
    <template v-if="page.application.view === 'settings'" :key="page.identity.admin.userId">
      <BrowserSettings
        v-if="page.application.settingsSection === 'browser'"
        :user-id="page.identity.admin.userId"
        :request="page.identity.request"
      />
      <slot v-else name="settings">
        <SettingsContent
          :management-writable="page.identity.admin.managementWritable === true"
          :username="page.identity.admin.username"
          :web-version="page.application.webVersion"
          :server-version="page.resources.serverVersion"
          :pwa-state="page.application.pwaState"
          :checking-for-updates="page.application.checkingForUpdates"
          v-model:new-password="page.identity.newPassword"
          :section="page.application.settingsSection"
          :sessions="page.identity.adminSessions"
          :sessions-refreshing="page.identity.adminSessionsRefreshing"
          :sessions-manual-refresh="page.identity.adminSessionsManualRefresh"
          :sessions-read-state="page.identity.adminSessionsReadState"
          :session-revoking="page.identity.adminSessionRevoking"
          :password-validation-error="page.identity.passwordValidationError"
          :loading="page.identity.loading"
          :format-session-time="page.identity.formatSessionTime"
          :request="page.identity.request"
          :quick-prompts="page.settings.quickPrompts"
          :quick-prompts-loading="page.settings.quickPromptsLoading"
          :quick-prompts-failed="page.settings.quickPromptsFailed"
          :refresh-quick-prompts="page.settings.refreshQuickPrompts"
          :system-notifications="page.notifications.systemNotifications"
          @clear-password-error="page.identity.passwordValidationError = ''"
          @refresh-sessions="page.identity.refreshAdminSessions"
          @logout-session="page.identity.logoutAdminSession"
          :change-password="page.identity.changePassword"
          @logout="page.identity.logout"
          @check-for-updates="page.application.checkForUpdates"
          @apply-web-update="page.application.applyWebUpdate"
        />
      </slot>
    </template>
    <template v-else-if="page.application.view === 'management'">
      <slot name="management-notice" />
      <component
        :is="managementPage.component"
        :key="managementPage.id"
        v-bind="
          managementPage.props({
            admin: page.identity.admin,
            request: page.identity.request,
            nodes: page.resources.nodes,
            nodeUpgradeProgress: page.resources.nodeUpgradeProgress,
            onlineNodeCount: page.resources.onlineNodeCount,
            serverVersion: page.resources.serverVersion,
            openNodeRegistrationOnEntry: page.registration.openNodeRegistrationOnEntry === true
          })
        "
        @changed="page.resources.refreshNodes"
        @extension-changed="page.identity.refreshAdmin"
      />
    </template>
    <WorkspaceCollaborationDialog
      v-if="collaborationDialog"
      :key="collaborationDialog.sessionId"
      :anchor="collaborationDialog.sessionId"
      :title="collaborationDialog.title"
      :snapshot="page.sessionList.sessionNavigationSnapshot"
      :status="collaborationStatus"
      :can-retry="!workspacePaused && collaborationStatus === 'failed'"
      :read-message="page.sessionList.readCollaborationMessage"
      @close="closeCollaboration()"
      @open="openSessionFromCollaboration"
      @board="page.sessionList.setCollaborationBoard"
      @retry="page.application.retryWorkspaceWatch"
    />
    <BrowserClearDialog
      v-if="browserData?.kind === 'cache' && atBrowserScope(browserData)"
      :browser="page.browser"
      :scope="browserData"
      :expected-live-id="browserData.browserId"
      :scope-label="browserScopeLabel"
      :connected="page.browserConnectionReady()"
      @close="browserData = undefined"
      @cleared="page.application.notice(translate('browser.cleared'), 'success')"
    />
    <BrowserHistoryDialog
      v-if="browserData?.kind === 'history' && atBrowserScope(browserData)"
      :browser="page.browser"
      :scope="browserData"
      :expected-live-id="browserData.browserId"
      :scope-label="browserScopeLabel"
      :connected="page.browserConnectionReady()"
      @close="browserData = undefined"
      @open="openBrowserHistory"
    />
  </section>
</template>

<style scoped>
.session-layout {
  --workspace-layout-inset: 0px;
  display: flex;
  height: calc(100vh - var(--mar-workbench-header-height));
  min-height: 0;
  flex-direction: column;
  box-sizing: border-box;
  overflow: hidden;
  padding: 0;
}

.welcome-panel {
  display: grid;
  max-width: 560px;
  min-height: 260px;
  align-content: center;
  justify-items: start;
  gap: 0.35rem;
  border: 1px solid var(--mar-border-medium);
  border-radius: 5px;
  background: var(--mar-bg-panel);
  padding: 2rem;
}

.welcome-panel h1 {
  margin: 0;
}

.welcome-panel p {
  max-width: 430px;
  margin-bottom: 0.8rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
  line-height: 1.6;
}

.compact-welcome {
  flex: 1 1 auto;
  width: 100%;
  max-width: none;
  min-height: 0;
  margin: 0.45rem 0 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  overflow: auto;
  align-content: start;
  justify-items: stretch;
  padding: 1rem clamp(0.9rem, 1.6vw, 1.25rem);
}

.workspace-selection-panel > h1 {
  font-size: var(--mar-font-size-page-title);
}

.workspace-selection-panel > p {
  max-width: 720px;
  margin-bottom: 0.25rem;
}

.workspace-recovery-panel {
  align-content: center;
  justify-items: center;
  text-align: center;
}

.workspace-recovery-state {
  display: grid;
  justify-items: center;
  gap: 0.5rem;
}

.workspace-recovery-state > p {
  margin: 0;
}

.workspace-recovery-state.is-retrying :is(p, .workspace-recovery-retry-label) {
  visibility: hidden;
}

.workspace-recovery-retry {
  position: relative;
}

.workspace-recovery-retry .mar-read-loading-indicator {
  position: absolute;
  inset: 0;
  margin: auto;
}

.workspace-selection-hint {
  color: var(--mar-text-secondary) !important;
  font-size: var(--mar-font-size-meta) !important;
}

.readonly-banner {
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
  margin: 0.5rem 0.75rem 0;
  border: 1px solid var(--mar-border-subtle);
  border-radius: var(--mar-radius-control);
  padding: 0.5rem 0.625rem;
  color: var(--mar-text-secondary);
  background: var(--mar-bg-panel);
  font-size: var(--mar-font-size-meta);
  line-height: 1.5;
}

.readonly-banner .mar-icon {
  flex: 0 0 auto;
  margin-top: 0.1em;
}

.workspace-offline-placeholder {
  display: grid;
  min-width: 0;
  background: var(--mar-conversation-canvas);
  min-height: 0;
  flex: 1 1 auto;
  place-items: center;
  padding: 2rem 1.5rem;
  color: var(--mar-text-secondary);
  text-align: center;
}

.workspace-offline-message {
  max-width: 100%;
  font-size: var(--mar-font-size-meta);
  overflow-wrap: anywhere;
}

.workspace-columns {
  /* Reserve Main even while the sidebar moves faster than the animated Aside track. */
  grid-template-columns:
    var(--session-track, var(--mar-session-sidebar-width))
    minmax(var(--main-track-min, var(--main-min-width)), 1fr) var(--aside-width, 0px);
}

.workspace-aside.narrow-aside {
  position: absolute;
  inset: 0 0 0 auto;
  width: v-bind('asideAvailableWidth + "px"');
  z-index: 6;
}
.workspace-aside.narrow-aside :deep(.workbench-aside-resize) {
  display: none;
}
.workspace-grid {
  position: relative;
  display: grid;
  height: 0;
  width: 100%;
  max-width: 100%;
  min-height: 0;
  min-width: 0;
  flex: 1 1 auto;
  border: 0;
  border-bottom: 1px solid var(--mar-border-default);
  border-radius: 0;
  margin-top: 0;
  overflow: hidden;
}

.workspace-aside {
  display: flex;
  min-width: 0;
  min-height: 0;
}
@media (min-width: 768px) {
  .workspace-aside {
    /* The grid animates from zero. Reveal the selected file against the final pane width. */
    min-width: var(--aside-width, 0px);
  }
}
/* Terminal reflow can discard scrollback. Keep WorkbenchAside's explicit target
   width while its outer grid track is being restored, even without a transition. */
.workspace-aside:not(.terminal-layout) > :deep(.workbench-aside) {
  flex: 1;
  width: 100% !important;
}

.inspector-column {
  position: relative;
  border-left: 1px solid var(--mar-workbench-divider);
  background: var(--mar-bg-chrome);
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.inspector-resize {
  left: -4px;
}

.terminal-dock {
  flex: none;
  margin-top: 0;
  border: 0;
  border-radius: 0;
  overflow: hidden;
}

@media (max-width: 1180px) {
  .inspector-resize {
    display: none;
  }

  .workspace-columns {
    --main-track-min: min(var(--main-min-width), 100% - 184px);
    --session-track: min(
      var(--mar-session-sidebar-width),
      clamp(184px, 100% - var(--main-min-width), 242px)
    );
  }
}

@media (max-width: 1180px) {
  .inspector-column {
    grid-column: 1 / -1;
    max-height: 350px;
    border-top: 1px solid var(--mar-border-strong);
    border-left: 0;
  }
}

@media (max-width: 767px) {
  .workspace-columns {
    grid-template-columns: 1fr;
  }
  .workspace-grid {
    position: relative;
    height: 0;
    min-height: 0;
    border-bottom: 0;
    grid-template-rows: minmax(0, 1fr);
    flex: 1 1 auto;
    overflow: hidden;
  }
}

@media (max-width: 767px) {
  .session-layout {
    height: auto;
    min-height: 0;
    flex: 1 1 auto;
    overflow: hidden;
  }
}

@media (max-width: 767px) {
  .inspector-column {
    max-height: none;
    background: var(--mar-bg-chrome);
  }
}

@media (max-width: 767px) {
  .workspace-grid.mobile-surface-inspector .inspector-column {
    transform: translateX(0);
    visibility: visible;
    pointer-events: auto;
    transition:
      transform 0.16s ease,
      visibility 0s;
  }
}

@media (max-width: 767px) {
  .terminal-dock {
    display: flex;
    min-height: 0;
    flex-direction: column;
    background: var(--mar-bg-chrome);
  }
}
</style>

<style scoped>
.workspace-tool-loading {
  margin: 0.2rem 0.55rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}

.workspace-git-panel {
  display: flex;
  height: 100%;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  padding-block-end: 0.7rem;
}

.workbench {
  --workbench-leading-offset: var(--mar-workbench-sidebar-total-width);
  display: flex;
  height: 100vh;
  min-height: 100vh;
  flex-direction: column;
  margin-left: var(--workbench-leading-offset);
  overflow: clip;
  background: var(--mar-bg-panel);
}

.workbench.compact {
  --workbench-leading-offset: var(--mar-activity-rail-width);
}

@media (min-width: 768px) and (prefers-reduced-motion: no-preference) {
  .workbench {
    transition: margin-left var(--mar-motion-duration-collapse) var(--mar-motion-easing-collapse);
  }

  .console-shell > .workbench-sidebar-resize.dragging ~ .workbench {
    transition: none;
  }
}

@media (min-width: 768px) {
  .workbench {
    box-sizing: border-box;
    height: calc(100vh - 18px - var(--mar-titlebar-height, 0px));
    height: calc(100dvh - 18px - var(--mar-titlebar-height, 0px));
    min-height: 0;
    margin: 9px 9px 9px var(--workbench-leading-offset);
    border: 0;
    border-radius: 0 calc(var(--mar-radius-surface) - 1px) calc(var(--mar-radius-surface) - 1px) 0;
  }

  .workbench.compact {
    --workbench-leading-offset: calc(var(--mar-activity-rail-width) + 9px);
    border-radius: calc(var(--mar-radius-surface) - 1px);
  }

  .session-layout {
    height: auto;
    flex: 1 1 auto;
  }

  .workspace-grid {
    border-bottom: 0;
  }

  .workspace-grid > .conversation-panel {
    padding-block-end: 8px;
  }

  .workbench :deep(.workbench-header),
  .workbench :deep(.conversation-sidebar),
  .workbench :deep(.workbench-aside),
  .inspector-column {
    background: var(--mar-bg-panel);
  }
}

.workbench.settings :deep(.settings-content) {
  min-height: 0;
  flex: 1 1 auto;
  overflow: auto;
}

@media (max-width: 767px) {
  .workbench,
  .workbench.compact,
  .workbench.standalone,
  .workbench.standalone.compact,
  .workbench.settings,
  .workbench.settings.compact {
    display: flex;
    min-height: 0;
    flex: 1 1 auto;
    flex-direction: column;
    margin-left: 0;
  }

  .workspace-grid > .conversation-panel {
    grid-area: 1 / 1;
  }

  .workbench.settings :deep(.settings-content) {
    min-height: 0;
    flex: 1 1 auto;
    overflow: auto;
  }

  .conversation-sidebar,
  .inspector-column {
    position: fixed;
    z-index: 12;
    inset: var(--mar-sidebar-header-height) auto 0 0;
    width: min(300px, calc(100vw - 48px));
    border: 0;
    border-right: 1px solid var(--mar-workbench-divider);
    box-shadow: 10px 0 24px var(--mar-shadow-medium);
    transform: translateX(-104%);
    visibility: hidden;
    pointer-events: none;
    transition:
      transform 0.16s ease,
      visibility 0.16s step-end;
  }

  .workspace-grid.mobile-surface-sessions .conversation-sidebar {
    transform: translateX(0);
    visibility: visible;
    pointer-events: auto;
    transition:
      transform 0.16s ease,
      visibility 0s;
  }
}

@media (prefers-reduced-motion: reduce) {
  .workbench,
  .terminal-dock {
    transition: none;
  }
}
</style>

<style scoped>
:deep(.aside-terminal-mount),
.terminal-dock {
  display: flex;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
}
@media (max-width: 767px) {
  .workspace-aside {
    position: fixed;
    z-index: 12;
    inset: var(--mar-sidebar-header-height) 0 0;
    width: 100% !important;
    min-width: 0;
  }
  .terminal-dock {
    position: relative;
    inset: auto;
    width: 100%;
    height: 100%;
    padding: 0;
    border: 0;
    box-shadow: none;
    transform: none;
    visibility: visible;
    pointer-events: auto;
  }
}
:global(.workspace-selection-hint .mar-ui-button) {
  vertical-align: baseline;
}
</style>

<style scoped>
@media (prefers-reduced-motion: reduce) {
  .workspace-grid .conversation-sidebar,
  .workspace-grid.mobile-surface-sessions .conversation-sidebar,
  .workspace-grid .inspector-column,
  .workspace-grid.mobile-surface-inspector .inspector-column,
  .terminal-dock {
    transition: none;
  }
}
</style>

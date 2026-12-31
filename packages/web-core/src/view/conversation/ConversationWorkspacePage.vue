<script setup lang="ts">
import { useConversationFilePicker } from '../../service/conversation-file-picker.js';
import { useMessageBoxSignal } from '../../service/message-box-lifetime.js';
import { useSurfaceConnection } from '../../service/surface-connection.js';
import { type NotificationUnreadKind } from '../../util/notification-unread.js';
import NotificationUnreadBadge from '../session/NotificationUnreadBadge.vue';
import { usePersistentRowActions, useRowContextMenu } from '../overlays/row-context-menu.js';
import '../session/session-directory.css';
import './conversation-history.css';
import '../session/session-markers.css';
import { vMarLoading } from '@myagentroam/mar-ui/loading';
import { MarAlert } from '@myagentroam/mar-ui/alert';
import ConversationDirectoryStatus from './ConversationDirectoryStatus.vue';
import DirectorySearch from '../workbench/DirectorySearch.vue';
import { MarDropdown, MarDropdownMenu, MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import { MarButton } from '@myagentroam/mar-ui/button';
// Owns conversation workspace presentation, local upload batches and preview lifetimes.
// Domain state, requests and Watch ownership stay with the workspace services.
import { createUuid } from '../../util/uuid.js';
import {
  ACCOUNT_STORAGE_KEY,
  unboundAccountStorage
} from '../../service/account-storage-service.js';
import {
  conversationDirectoryScopeKey,
  type ConversationDirectoryRange,
  type ConversationDirectoryScope
} from '../../service/conversation-directory-service.js';
import { createMobileSurfaceFocusService } from '../../service/mobile-surface-focus-service.js';
import { showMessage } from '../../service/message-feedback-service.js';

import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import { useConversationPinOrder, vPinOrderFocus } from './conversation-pin-order.js';
import ConversationActionsMenu from './ConversationActionsMenu.vue';
import ConversationBranch from './ConversationBranch.vue';
import WorkbenchAside from '../workbench/WorkbenchAside.vue';
import WorkbenchAsideTransition from '../workbench/WorkbenchAsideTransition.vue';
import {
  WORKBENCH_PANEL_LIMITS,
  webPageAsideMode
} from '../../service/workbench-layout-service.js';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { conversationAttachmentId } from '@myagentroam/protocol';
import type {
  Conversation,
  ConversationFileProjection,
  ConversationProject,
  ConversationSnapshot,
  ConversationSummary
} from '@myagentroam/protocol';
import { MarMessageBox } from '../../service/message-box-service.js';
import {
  computed,
  inject,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch
} from 'vue';
import { createConversationImageService } from '../../service/conversation-image-service.js';
import { createConversationScrollService } from '../../service/conversation-scroll-service.js';
import {
  buildConversationFileTree,
  deletionAffectsPreview,
  type ConversationFileTreeNode
} from '../../service/conversation-file-tree-service.js';
import {
  createConversationFileWindow,
  conversationPreviewUrl,
  type ConversationFileLocation
} from '../../service/conversation-file-window.js';
import { createStandaloneFileWindowService } from '../../service/standalone-file-window-service.js';
import { useConversationWaterfall } from '../../service/conversation-waterfall.js';
import { translate } from '../../service/locale-preference-service.js';
import type { createConversationWorkspaceService } from '../../service/conversation-workspace-service.js';
import { errorCode } from '../../util/api-error.js';
import type {
  ConversationHistoryPosition,
  ConversationItem,
  ConversationTurn
} from '../../model/workbench.js';
import { conversationItemText } from '../../util/conversation-presentation.js';
import { formatRelativeSessionActivity } from '../../util/session-list.js';
import { absoluteSessionTime } from '../../util/time-presentation.js';
import '../session/session-list-title.css';
import { errorMessage } from '../../util/error-presentation.js';
import { describeConversationLink } from '../../service/conversation-file-service.js';
import type { ConversationFileReference } from '../../util/conversation-file-reference.js';
import { useConversationAside } from './conversation-aside.js';
import ConversationHtmlBrowser from './ConversationHtmlBrowser.vue';
import BrowserTabLabel from '../workbench/BrowserTabLabel.vue';
import { isHtmlFile } from '../../util/file-preview.js';
import { conversationTitle } from '../../util/conversation-title.js';
import type { WindowHistory, WindowTimeline } from './ConversationWindow.vue';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import ToolChangeReviewWindow from '../workspace/ToolChangeReviewWindow.vue';
import { createToolChangeReviewService } from '../../service/tool-change-review-service.js';
import type { FileChangeEntry } from '../../util/conversation-presentation.js';
import ConversationMessageComposer from '../../view/conversation/ConversationMessageComposer.vue';
import { conversationAutomationIndicators } from '../../service/automation-session-indicators.js';
import { automationClient, type AutomationInvalidation } from '../../service/automation-client.js';
import ConversationEntryPage from '../../view/conversation/ConversationEntryPage.vue';
import { useConversationFilePages } from '../../service/conversation-file-pages.js';
import ConversationFileTree from './ConversationFileTree.vue';
import { createConversationEntryService } from '../../service/conversation-entry-service.js';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import MemorySettings from '../settings/MemorySettings.vue';
import ConversationSwitchDialog from './ConversationSwitchDialog.vue';
import ImagePreviewDialogs from './ImagePreviewDialogs.vue';
import ConversationFileWindow from './ConversationFileWindow.vue';
import { conversationBrowserKey } from '@myagentroam/protocol';
import ConversationNodeBrowser from './ConversationNodeBrowser.vue';
import type { WorkbenchBrowserService } from '../../service/workbench-browser-service.js';

const props = defineProps<{
  readonly browser?: WorkbenchBrowserService;
  readonly browserResume?: { id: string | undefined } | undefined;
  readonly browserConnected?: boolean;
  readonly activityNow?: number;
  readonly automationOwner?: number | undefined;
  readonly automationInvalidation?: AutomationInvalidation | undefined;
  readonly connected?: boolean;
  readonly nodeOffline?: boolean;
  readonly workspace: ReturnType<typeof createConversationWorkspaceService>;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly mobileViewport: boolean;
  readonly mobileHistoryOpen: boolean;
  readonly active: boolean;
  readonly directoryOpen: boolean;
  readonly strip: Pick<
    import('../../service/workbench-tabs.js').WorkbenchStrip,
    'draft' | 'startDraft' | 'newChat' | 'capturePromotion' | 'tabs'
  >;
  readonly asideWidth: import('../../service/workbench-aside-service.js').WorkbenchAsideView['asideWidth'];
  readonly selectConversation: (
    conversation: Pick<ConversationSummary, 'nodeId' | 'id'>,
    initialSnapshot?: ConversationSnapshot,
    placement?: import('../../service/workbench-tab-collection.js').TabPlacement
  ) => Promise<void>;
  readonly restoringRoute: boolean;

  readonly conversationUnreadKind: (
    nodeId: string,
    conversationId: string
  ) => NotificationUnreadKind | undefined;
}>();

const standaloneFileWindow = createStandaloneFileWindowService();
const toolReview = createToolChangeReviewService(props.request);
const toolChangeEnabled = computed(() => interactionReady.value);
function openFileChange(entry: FileChangeEntry): void {
  const nodeId = props.workspace.selectedNodeId.value;
  const sessionId = props.workspace.selectedConversationId.value;
  if (!nodeId || !sessionId || !toolChangeEnabled.value) return;
  toolReview.open(entry, { nodeId, sessionId, workspaceId: '', scope: 'CONVERSATION' });
}
async function openChangeSourceFile(path: string): Promise<void> {
  const { current } = fileOperation();
  const file = await props.workspace
    .describeFile({ path }, relatedFilesController.signal)
    .catch(() => undefined);
  if (!current()) return;
  if (!file) {
    showMessage(translate('presentation.currentFileUnavailable'), 'error');
    return;
  }
  openRelatedFile(file, false);
  toolReview.clear();
}
const emit = defineEmits<{
  browserSettings: [id: string | undefined];
  browserRestored: [];
  schedule: [target: { nodeId: string; id: string; title: string }];
  resizeAside: [width: number, mode: 'compact' | 'content'];
  closeMobileHistory: [];
}>();
interface ConversationHistorySection {
  readonly key: string;
  readonly scope: ConversationDirectoryScope;
  readonly project?: ConversationProject;
  readonly items: readonly Conversation[];
  readonly expanded: boolean;
  readonly range?: ConversationDirectoryRange;
}

const filter = ref('');
const searchQuery = computed(() => filter.value.trim());
const searchRange = computed(() => props.workspace.searchRange.value);
watch(searchQuery, (query, _, cleanup) => {
  if (!query) return;
  const timer = setTimeout(() => void refreshSearch(), 250);
  cleanup(() => {
    clearTimeout(timer);
    void props.workspace.searchDirectory('');
  });
});
async function refreshSearch() {
  try {
    await props.workspace.searchDirectory(searchQuery.value);
  } catch {
    /* Search failures use the same inline retry as normal pages. */
  }
  await nextTick(advanceVisibleWaterfall);
}
const loadingDirectory = ref(false);
const historyList = ref<HTMLElement>();
const ungroupedScope: ConversationDirectoryScope = { kind: 'ungrouped' };
// Expansion belongs to this history view, not to the account's saved preferences.
const expandedProjectIds = ref(new Set<string>());
const projectDirectoryExpanded = ref(true);
const ungroupedExpanded = ref(true);
const dropTargetProjectId = ref<string | null>();
watch(
  () => [...expandedProjectIds.value].filter((id) => props.workspace.isProjectDeleted(id)),
  (deleted) => {
    if (!deleted.length) return;
    const next = new Set(expandedProjectIds.value);
    for (const id of deleted) next.delete(id);
    expandedProjectIds.value = next;
  },
  { immediate: true }
);
function projectScope(projectId: string): ConversationDirectoryScope {
  return { kind: 'project', projectId };
}
function projectExpanded(projectId: string): boolean {
  return expandedProjectIds.value.has(projectId);
}
function expandHistoryBranch(projectId: string | null): void {
  if (projectId === null) ungroupedExpanded.value = true;
  else if (!props.workspace.isProjectDeleted(projectId)) {
    projectDirectoryExpanded.value = true;
    if (!projectExpanded(projectId)) setProjectExpanded(projectId, true);
  }
}
function setProjectExpanded(projectId: string, expanded: boolean): void {
  const next = new Set(expandedProjectIds.value);
  if (expanded) next.add(projectId);
  else next.delete(projectId);
  expandedProjectIds.value = next;
}
const pins = useConversationPinOrder(
  (pin) => {
    if ('nodeId' in pin && isAssistant(pin)) return false;
    if (
      filter.value.trim() ||
      loadingDirectory.value ||
      mutatingConversationKey.value !== undefined
    )
      return false;
    if (!('nodeId' in pin))
      return !props.workspace.loadingProjects.value && !props.workspace.loadingMoreProjects.value;
    const range = props.workspace.getRange(
      pin.projectId === null ? ungroupedScope : projectScope(pin.projectId)
    );
    return !range.loading;
  },
  async (move) => {
    try {
      await props.workspace.movePin(move);
      scheduleVisibleDirectoryRefresh();
    } catch (error) {
      showMessage(conversationErrorMessage(error), 'error', error);
    }
  }
);
const conversationDragType = 'application/x-myagentroam-conversation';
function startConversationDrag(event: DragEvent, conversation: Conversation): void {
  if (!event.dataTransfer) return;
  pins.start(event, conversation);
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData(
    conversationDragType,
    JSON.stringify({ nodeId: conversation.nodeId, conversationId: conversation.id })
  );
}
function historyProjectId(section: ConversationHistorySection): string | null {
  return section.scope.kind === 'project' ? section.scope.projectId : null;
}
// The heading, including its action area, owns both the hit box and the drop marker.
function overHistoryHeading(event: DragEvent, section: ConversationHistorySection): void {
  if (filter.value.trim()) return;
  if (pins.projectDrag()) return pins.over(event, section.project);
  if (!event.dataTransfer?.types.includes(conversationDragType)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  dropTargetProjectId.value = historyProjectId(section);
}
function clearProjectDropTarget(event: DragEvent): void {
  const current = event.currentTarget;
  if (
    current instanceof HTMLElement &&
    event.relatedTarget instanceof Node &&
    current.contains(event.relatedTarget)
  )
    return;
  pins.clear();
  dropTargetProjectId.value = undefined;
}
function dropOnHistoryHeading(event: DragEvent, section: ConversationHistorySection): void {
  if (filter.value.trim()) return;
  if (pins.projectDrag()) return pins.drop(event, section.project);
  const projectId = historyProjectId(section);
  const payload = event.dataTransfer?.getData(conversationDragType);
  dropTargetProjectId.value = undefined;
  if (!payload) return;
  event.preventDefault();
  try {
    const parsed: unknown = JSON.parse(payload);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('nodeId' in parsed) ||
      typeof parsed.nodeId !== 'string' ||
      !('conversationId' in parsed) ||
      typeof parsed.conversationId !== 'string'
    )
      return;
    const conversation = props.workspace.findConversation(parsed.nodeId, parsed.conversationId);
    if (conversation !== undefined) void moveConversationToProject(conversation, projectId);
  } catch {
    // Ignore malformed browser drag data.
  }
}
const { setWaterfallMarker, retryWaterfallMarker, advanceVisibleWaterfall } =
  useConversationWaterfall(
    historyList,
    props.workspace,
    () => props.directoryOpen && (!loadingDirectory.value || !!searchQuery.value)
  );
function toggleProject(projectId: string): void {
  const expanded = !projectExpanded(projectId);
  setProjectExpanded(projectId, expanded);
  void nextTick(advanceVisibleWaterfall);
}
function toggleProjectDirectory(): void {
  projectDirectoryExpanded.value = !projectDirectoryExpanded.value;
  void nextTick(advanceVisibleWaterfall);
}
function toggleUngrouped(): void {
  ungroupedExpanded.value = !ungroupedExpanded.value;
  void nextTick(advanceVisibleWaterfall);
}
const openingConversationKey = ref<string>();
const openingFailure = shallowRef<{ readonly key: string; readonly error: unknown }>();
let openingConversationSequence = 0;
const waitingForSnapshot = computed(
  () =>
    props.connected !== false &&
    (props.workspace.watchLoading.value ||
      (props.workspace.watchFailureCode.value === undefined &&
        (openingConversationKey.value !== undefined || props.restoringRoute)))
);
const selectedConversationKey = computed(() =>
  conversationKey({
    nodeId: props.workspace.selectedNodeId.value ?? '',
    id: props.workspace.selectedConversationId.value ?? ''
  })
);
const conversationLoadFailure = computed(() => {
  const code = props.workspace.watchFailureCode.value;
  if (code !== undefined)
    return { code, error: props.workspace.watchFailure.value ?? new Error(code) };
  const opening = openingFailure.value;
  if (!props.workspace.watchReady.value && opening?.key === selectedConversationKey.value)
    return { code: errorCode(opening.error), error: opening.error };
  return undefined;
});
const conversationLoadFailed = computed(() => conversationLoadFailure.value !== undefined);
const mutatingConversationKey = ref<string>();
let deletingConversationKey: string | undefined;
const actionConversationKey = ref<string>();
const actionMenuVisible = ref(false);
const hoveredConversationKey = ref<string>();
const focusedConversationKey = ref<string>();
const draftingNewConversation = computed(() => props.strip.draft);
const entry = createConversationEntryService(props.request, {
  storage: inject(ACCOUNT_STORAGE_KEY, shallowRef(unboundAccountStorage)).value,
  submission: {
    workspace: props.workspace,
    capturePromotion: props.strip.capturePromotion,
    onProjectFallback: () => showMessage(translate('conversations.projectFallback'), 'warning'),
    select: (snapshot) => props.selectConversation(snapshot.conversation, snapshot)
  }
});
const mobileFilesOpen = defineModel<boolean>('mobileFilesOpen', { default: false });
const content = ref<HTMLElement>();
const available = ref(0);

const browserTarget = computed(() => {
  const snapshot = props.workspace.snapshot.value;
  if (
    !props.browser ||
    !snapshot?.browser ||
    conversationKey(snapshot.conversation) !== selectedConversationKey.value
  )
    return;
  const { nodeId, id, templateId } = snapshot.conversation;
  return {
    scope: { nodeId, workspaceId: conversationBrowserKey(id, templateId) },
    capability: snapshot.browser
  };
});
const aside = useConversationAside({
  selection: () => selectedConversationKey.value,
  conversation: () => {
    const chat = props.workspace.snapshot.value?.conversation;
    return chat && conversationKey(chat) === selectedConversationKey.value ? chat.id : undefined;
  },
  browserId: () => browserTarget.value?.scope.workspaceId,
  reveal: revealAside
});
const { html, active: activeTool, browserOpen, collapsed } = aside;
const htmlEntry = html.entry;
watch(
  () => props.workspace.snapshot.value,
  (snapshot) => {
    if (!snapshot) return;
    const { id, templateId } = snapshot.conversation;
    aside.reconcileBrowser(
      conversationKey(snapshot.conversation),
      snapshot.browser ? conversationBrowserKey(id, templateId) : undefined
    );
  }
);
function revealAside() {
  if (props.mobileViewport) {
    closeMobileHistory();
    mobileFilesOpen.value = true;
  } else if (narrowDesktop.value) narrowFilesOpen.value = true;
  else collapsed.value = false;
}
function selectAsideTool(tool: string) {
  aside.select(tool);
  if (narrowDesktop.value) narrowFilesOpen.value = true;
}
watch(
  () => props.browser?.presentation?.value,
  (target) => {
    if (
      !props.active ||
      !browserTarget.value ||
      !target ||
      !('conversationId' in target) ||
      target.nodeId !== browserTarget.value.scope.nodeId ||
      target.conversationId !== props.workspace.selectedConversationId.value
    )
      return;
    aside.select('node-browser');
    revealAside();
  },
  { flush: 'sync' }
);
const mainMinWidth = 360;
const asideMode = computed(() =>
  activeTool.value !== 'files'
    ? webPageAsideMode(props.asideWidth('content', available.value, mainMinWidth))
    : 'compact'
);
const width = computed(() => props.asideWidth(asideMode.value, available.value, mainMinWidth));
const narrowDesktop = computed(() => !props.mobileViewport && width.value === undefined);
// An explicit overlay is temporary; it must not overwrite the tab's split-pane preference.
const narrowFilesOpen = ref(false);
const asideToggle = ref<HTMLButtonElement>();
watch([selectedConversationKey, narrowDesktop, () => props.active], () => {
  narrowFilesOpen.value = false;
});
watch(
  () => props.browserResume,
  (resume) => {
    if (!resume || !props.active) return;
    if (!browserTarget.value || !browserOpen.value) {
      emit('browserRestored');
      return;
    }
    revealAside();
    if (!resume.id) emit('browserRestored');
  }
);
const filesVisible = computed(() => {
  if (!props.active) return false;
  if (props.mobileViewport) return mobileFilesOpen.value;
  return narrowDesktop.value ? narrowFilesOpen.value : !collapsed.value;
});
function closeAsideSurface() {
  if (props.mobileViewport) {
    mobileFilesOpen.value = false;
    return;
  }
  narrowFilesOpen.value = false;
  void nextTick(() => asideToggle.value?.focus({ preventScroll: true }));
}
const toggleLabel = computed(() =>
  translate(
    filesVisible.value
      ? 'generated.conversationHeader.collapseAside'
      : 'generated.conversationHeader.openAside'
  )
);
function asideElement() {
  return document.getElementById('conversation-aside');
}
function toggleFiles(event: MouseEvent) {
  if (props.mobileViewport) {
    closeMobileHistory();
    mobileFilesOpen.value = !mobileFilesOpen.value;
    return;
  }
  if (narrowDesktop.value) {
    narrowFilesOpen.value = true;
    if (event.detail === 0) void nextTick(() => asideElement()?.focus({ preventScroll: true }));
    return;
  }
  collapsed.value = !collapsed.value;
}
watch(content, (el, _, cleanup) => {
  if (!el) return;
  const observer = new ResizeObserver(() => {
    available.value = el.getBoundingClientRect().width;
  });
  observer.observe(el);
  cleanup(() => observer.disconnect());
});
const filesDragging = ref(false);
const uploadingDroppedFiles = ref(false);
const relatedFilesInput = ref<HTMLInputElement>();
const dialogSignal = useMessageBoxSignal(() => props.active, selectedConversationKey);
const relatedFilesController = new AbortController();
const deletingFiles = ref(false);
const refreshingFiles = ref(false);
let fileSelectionEpoch = 0;
const historyPending = ref(false);
const composer = ref<{
  restoreMessage(text: string): void;
  readonly quoteTarget: import('../../model/composer-quote.js').ComposerQuoteTarget;
}>();
const expandedFileDirectories = ref<ReadonlySet<string>>(new Set());
let directorySequence = 0;
let conversationResizeObserver: ResizeObserver | undefined;

const ungroupedRange = computed(() =>
  props.workspace.ranges.value.get(conversationDirectoryScopeKey(ungroupedScope))
);
const showUngrouped = computed(
  () =>
    !projectDirectoryExpanded.value ||
    (props.workspace.projectsLoaded.value && props.workspace.projectsCursor.value === null)
);
const assistant = computed(() => props.workspace.personalAgent.value);
const assistantBinding = computed(() => props.workspace.personalAgentBinding.value);
function isAssistant(item: Conversation) {
  return assistant.value && conversationKey(assistant.value) === conversationKey(item);
}
const assistantVisible = computed(
  () =>
    assistantBinding.value?.bound &&
    (!searchQuery.value || props.workspace.searchItems.value.some(isAssistant))
);
const selectedSummary = computed(
  () =>
    props.workspace.snapshot.value?.conversation ??
    (props.workspace.selectedNodeId.value === undefined ||
    props.workspace.selectedConversationId.value === undefined
      ? undefined
      : props.workspace.findConversation(
          props.workspace.selectedNodeId.value,
          props.workspace.selectedConversationId.value
        ))
);
// A located selection can precede its directory page. Keep it out of the page's keys and cursor.
const selectedHistoryItem = computed(() => {
  const item = selectedSummary.value;
  return item && !isAssistant(item) ? item : undefined;
});
function historyItems(scope: ConversationDirectoryScope): readonly Conversation[] {
  const items = props.workspace.directoryItems(scope).filter((item) => !isAssistant(item));
  const selected = selectedHistoryItem.value;
  if (
    selected &&
    selected.projectId === (scope.kind === 'project' ? scope.projectId : null) &&
    !items.some((item) => conversationKey(item) === conversationKey(selected))
  )
    items.push(selected);
  return items;
}
const historySections = computed<readonly ConversationHistorySection[]>(() => {
  if (searchQuery.value) {
    const groups = new Map<string | null, Conversation[]>();
    for (const item of props.workspace.searchItems.value) {
      if (isAssistant(item)) continue;
      const group = groups.get(item.projectId);
      if (group) group.push(item);
      else groups.set(item.projectId, [item]);
    }
    return Array.from(groups, ([id, items]) => {
      const scope = id === null ? ungroupedScope : projectScope(id);
      const project = id === null ? undefined : props.workspace.findProject(id);
      return {
        key: conversationDirectoryScopeKey(scope),
        scope,
        ...(project ? { project } : {}),
        items,
        expanded: true
      };
    });
  }
  const sections: ConversationHistorySection[] = [];
  const selected = selectedHistoryItem.value;
  if (projectDirectoryExpanded.value) {
    const projects = props.workspace.projects.value;
    const located = selected?.projectId
      ? props.workspace.findProject(selected.projectId)
      : undefined;
    const includeLocated = located && !projects.some((project) => project.id === located.id);
    for (const project of includeLocated ? [...projects, located] : projects) {
      const expanded = projectExpanded(project.id);
      const scope = projectScope(project.id);
      const range = expanded
        ? props.workspace.getRange(scope)
        : props.workspace.ranges.value.get(conversationDirectoryScopeKey(scope));
      sections.push({
        key: conversationDirectoryScopeKey(scope),
        scope,
        project,
        items: expanded ? historyItems(scope) : [],
        expanded,
        ...(range === undefined ? {} : { range })
      });
    }
  }
  if (showUngrouped.value) {
    const expanded = ungroupedExpanded.value;
    const range = expanded
      ? (ungroupedRange.value ?? props.workspace.getRange(ungroupedScope))
      : ungroupedRange.value;
    sections.push({
      key: conversationDirectoryScopeKey(ungroupedScope),
      scope: ungroupedScope,
      items: expanded ? historyItems(ungroupedScope) : [],
      expanded,
      ...(range === undefined ? {} : { range })
    });
  } else if (selected?.projectId === null) {
    // Show only the selection until project pagination reaches the ungrouped list.
    sections.push({
      key: conversationDirectoryScopeKey(ungroupedScope),
      scope: ungroupedScope,
      items: ungroupedExpanded.value ? [selected] : [],
      expanded: ungroupedExpanded.value
    });
  }
  return sections;
});
const assistantSections = computed<ConversationHistorySection[]>(() =>
  assistantVisible.value && assistant.value
    ? [
        {
          key: 'personal-agent',
          scope: ungroupedScope,
          items: [assistant.value],
          expanded: true
        }
      ]
    : []
);
const hasChatAutomation = conversationAutomationIndicators({
  owner: () => props.automationOwner,
  visible: () =>
    [...assistantSections.value, ...historySections.value]
      .filter((s) => s.expanded)
      .flatMap((section) => section.items),
  invalidation: () => props.automationInvalidation,
  read: automationClient(props.request).sessionIndicators
});
const projectPageNeedsMarker = computed(
  () =>
    filter.value.trim() === '' &&
    projectDirectoryExpanded.value &&
    (!props.workspace.projectsLoaded.value ||
      props.workspace.projectsStale.value ||
      props.workspace.projectsCursor.value !== null ||
      props.workspace.projectsError.value !== undefined)
);
const historyGroups = computed(() => [
  ...(assistantSections.value.length
    ? [{ key: 'assistant', open: true, sections: assistantSections.value }]
    : []),
  {
    key: 'projects',
    open: projectDirectoryExpanded.value || Boolean(filter.value.trim()),
    sections: historySections.value.filter((section) => section.scope.kind === 'project')
  },
  {
    key: 'chats',
    open: true,
    sections: historySections.value.filter((section) => section.scope.kind === 'ungrouped')
  }
]);
const directoryFirstRead = computed(
  () =>
    !searchQuery.value &&
    loadingDirectory.value &&
    !assistantVisible.value &&
    !props.workspace.projectsLoaded.value &&
    !ungroupedRange.value?.loaded
);
const draftProject = computed(() => {
  const projectId = entry.projectId.value;
  return projectId === null ? undefined : props.workspace.findProject(projectId);
});
const draftProjectUnavailable = computed(() => {
  const projectId = entry.projectId.value;
  return (
    entry.projectTargetUnavailable.value ||
    (projectId !== null && props.workspace.isProjectDeleted(projectId))
  );
});
const connection = useSurfaceConnection({
  target: () =>
    props.workspace.selectedConversationId.value ? selectedConversationKey.value : undefined,
  disconnected: () => props.connected === false,
  nodeOffline: () =>
    props.nodeOffline === true || props.workspace.watchFailureCode.value === 'NODE_OFFLINE',
  synchronized: () => props.workspace.watchReady.value || conversationLoadFailed.value
});
// Ordinary cached opens still allow local edits before remote actions are ready.
const draftEditable = computed(() => {
  const conversation = props.workspace.snapshot.value?.conversation;
  return (
    connection.value === 'ready' &&
    !conversationLoadFailed.value &&
    conversation !== undefined &&
    conversation.status === 'ACTIVE'
  );
});
const interactionReady = computed(() => draftEditable.value && props.workspace.watchReady.value);
const historyEnabled = computed(
  () =>
    interactionReady.value &&
    !historyPending.value &&
    !props.workspace.templateChanging.value &&
    !props.workspace.messageSubmitting.value &&
    !uploadingDroppedFiles.value &&
    props.workspace.snapshot.value?.conversation.activity.status === 'IDLE' &&
    props.workspace.snapshot.value !== undefined
);
const filesWritable = computed(
  () => interactionReady.value && !props.workspace.templateChanging.value
);
const canUploadFiles = computed(() => filesWritable.value && !uploadingDroppedFiles.value);
const filesDropActive = computed(() => filesDragging.value && canUploadFiles.value);
const pagedFiles = computed(() => props.workspace.snapshot.value?.fileListing === 'paged');
const filePages = useConversationFilePages({
  target: () => (pagedFiles.value ? selectedConversationKey.value : undefined),
  publication: () => props.workspace.snapshot.value?.files,
  visible: () => !draftingNewConversation.value && filesVisible.value,
  expanded: fileDirectoryExpanded,
  read: (query, signal) => props.workspace.readFilePage(query, signal)
});
const rootFilePage = computed(() => filePages.page(''));
const fileListReady = computed(() =>
  pagedFiles.value ? !!rootFilePage.value?.pageCount : !!props.workspace.snapshot.value
);
const fileReadPending = computed(() =>
  !props.workspace.snapshot.value
    ? waitingForSnapshot.value
    : rootFilePage.value?.loading === true && !refreshingFiles.value
);
const fileTree = computed(() =>
  pagedFiles.value
    ? filePages.root.value
    : buildConversationFileTree(props.workspace.snapshot.value?.files ?? [])
);
const deciding = ref<string>();
async function decideApproval(
  runId: string,
  approvalId: string,
  decision: 'APPROVED' | 'REJECTED'
) {
  if (!interactionReady.value || deciding.value) return;
  deciding.value = approvalId;
  try {
    await props.workspace.decideApproval(runId, approvalId, decision);
  } catch (error) {
    if (props.workspace.snapshot.value?.run?.id === runId)
      showMessage(conversationErrorMessage(error), 'error', error);
  } finally {
    deciding.value = undefined;
  }
}
const timelineTurns = computed(() => props.workspace.turns.value);
const conversationScrollService = createConversationScrollService(timelineTurns);
async function downloadRelatedFile(reference: ConversationFileReference) {
  const { selected } = fileOperation();
  try {
    await props.workspace.downloadFile(reference, relatedFilesController.signal);
  } catch (error) {
    if (selected()) showMessage(conversationErrorMessage(error), 'error', error);
  }
}
const conversationImages = createConversationImageService(props.workspace.selectedNodeId, {
  downloadFor(source) {
    if (!source.startsWith('/api/nodes/')) return;
    const path = new URL(source, window.location.origin).searchParams.get('path');
    if (!path || props.workspace.contentUrl({ path }) !== source) return;
    const { selected } = fileOperation();
    return async () => {
      if (selected()) await downloadRelatedFile({ path });
    };
  },
  sourceUrl: ({ nodeId, runId, imageSelector }) => {
    const conversationId = props.workspace.selectedConversationId.value;
    if (conversationId === undefined) return undefined;
    return `/api/nodes/${encodeURIComponent(nodeId)}/conversations/${encodeURIComponent(conversationId)}/runs/${encodeURIComponent(runId)}/images/${encodeURIComponent(imageSelector)}`;
  }
});
const fileWindow = createConversationFileWindow(
  (failure) => showMessage(conversationErrorMessage(failure), 'error', failure),
  standaloneFileWindow
);

function closeMobileHistory(): void {
  emit('closeMobileHistory');
}

function closeMobilePanels(): void {
  mobileFilesOpen.value = false;
  closeMobileHistory();
}

function fileDirectoryExpanded(path: string): boolean {
  return expandedFileDirectories.value.has(path);
}
function toggleFileDirectory(path: string): void {
  const next = new Set(expandedFileDirectories.value);
  if (next.has(path)) next.delete(path);
  else next.add(path);
  expandedFileDirectories.value = next;
  if (pagedFiles.value && next.has(path)) filePages.open(path);
}
function fileDirectoryActionLabel(path: string): string {
  return translate(
    fileDirectoryExpanded(path)
      ? 'conversations.collapseFileDirectory'
      : 'conversations.expandFileDirectory',
    { path }
  );
}

const canPageHistory = computed(
  () => connection.value === 'ready' && !conversationLoadFailed.value
);
function handleConversationScroll(): void {
  conversationScrollService.handleScroll(() => {
    if (canPageHistory.value && props.workspace.olderHistoryError.value === undefined)
      void loadOlderConversationHistory();
  });
}

function setConversationScrollElement(element: HTMLElement | undefined): void {
  conversationResizeObserver?.disconnect();
  conversationScrollService.setElement(element);
  if (element === undefined) return;
  conversationResizeObserver = new ResizeObserver(() => conversationScrollService.handleResize());
  conversationResizeObserver.observe(element);
  if (conversationScrollService.following.value)
    void conversationScrollService.scrollToLatestAfterLayout();
}

function loadOlderConversationHistory(): Promise<void> {
  return props.workspace.loadOlderHistory(conversationScrollService.capturePrependAnchor);
}

async function changeAssistant(item?: Conversation) {
  const binding = assistantBinding.value;
  if (!binding || mutatingConversationKey.value !== undefined) return;
  const clear = !item || isAssistant(item);
  const action = translate(clear ? 'conversations.unsetAssistant' : 'conversations.setAssistant');
  try {
    await MarMessageBox.confirm(
      translate(
        clear
          ? 'conversations.unsetAssistantConfirm'
          : binding.bound
            ? 'conversations.replaceAssistantConfirm'
            : 'conversations.setAssistantConfirm'
      ),
      action,
      {
        signal: dialogSignal(),
        confirmButtonText: clear ? translate('conversations.unsetAssistantAction') : action,
        cancelButtonText: translate('conversations.cancel')
      }
    );
  } catch {
    return;
  }
  mutatingConversationKey.value = item ? conversationKey(item) : 'personal-agent';
  try {
    await props.workspace.setPersonalAgent({
      revision: binding.revision,
      target: clear ? null : { nodeId: item.nodeId, conversationId: item.id }
    });
    scheduleVisibleDirectoryRefresh();
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
  } finally {
    mutatingConversationKey.value = undefined;
  }
}
const collaborationTarget = shallowRef<Conversation>();
const collaborationItem = computed(() => {
  const target = collaborationTarget.value;
  if (!target || isAssistant(target)) return;
  return props.workspace.findConversation(target.nodeId, target.id);
});
async function saveCollaboration(enabled: boolean) {
  const item = collaborationItem.value;
  if (!item || mutatingConversationKey.value !== undefined) return;
  mutatingConversationKey.value = conversationKey(item);
  try {
    await props.workspace.updateMetadata({ agentCollaboration: enabled }, item.nodeId, item.id);
    collaborationTarget.value = undefined;
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
  } finally {
    mutatingConversationKey.value = undefined;
  }
}
const settingsTarget = shallowRef<Conversation>();
// A directory removal can invalidate the target before the binding refresh returns.
watch([assistantBinding, assistant, settingsTarget], ([binding, , target]) => {
  if (target && (!binding?.bound || !binding.autoPreferenceSupported || !isAssistant(target)))
    settingsTarget.value = undefined;
});
async function saveAssistantSettings(enabled: boolean): Promise<void> {
  const conversation = settingsTarget.value;
  const binding = assistantBinding.value;
  if (
    !conversation ||
    !isAssistant(conversation) ||
    !binding?.bound ||
    !binding.autoPreferenceSupported ||
    mutatingConversationKey.value !== undefined ||
    enabled === binding.autoHandle
  )
    return;
  mutatingConversationKey.value = 'personal-agent-auto-handle';
  try {
    await props.workspace.setPersonalAgent({
      revision: binding.revision,
      target: { nodeId: conversation.nodeId, conversationId: conversation.id },
      autoHandle: enabled,
      autoRevision: binding.autoRevision
    });
    settingsTarget.value = undefined;
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
  } finally {
    mutatingConversationKey.value = undefined;
  }
}
async function loadDirectory(refresh = false): Promise<void> {
  const loaded = [...props.workspace.ranges.value.values()].filter((range) => range.loaded);
  const visibleProjects = loaded.filter(
    ({ scope }) =>
      scope.kind === 'project' && projectDirectoryExpanded.value && projectExpanded(scope.projectId)
  );
  if (refresh) props.workspace.invalidateHistory();
  props.workspace.refreshPersonalAgent();
  if (searchQuery.value) return refreshSearch();
  const sequence = ++directorySequence;
  loadingDirectory.value = true;
  try {
    await props.workspace.loadProjects();
    if (sequence !== directorySequence) return;
    for (const range of visibleProjects) {
      const { scope } = range;
      if (
        scope.kind !== 'project' ||
        !range.stale ||
        props.workspace.isProjectDeleted(scope.projectId)
      )
        continue;
      await props.workspace.loadDirectoryPage(scope).catch(() => {
        // The failed range has its own retry and must not block later groups.
      });
      if (sequence !== directorySequence) return;
    }
    if (ungroupedExpanded.value && showUngrouped.value)
      await props.workspace.loadDirectoryPage(ungroupedScope);
  } catch (error) {
    if (sequence === directorySequence)
      showMessage(conversationErrorMessage(error), 'error', error);
  } finally {
    if (sequence === directorySequence) loadingDirectory.value = false;
  }
  // A failed range has its own retry. It does not determine whether a chat exists.
  if (sequence === directorySequence) await selectLatestIfNeeded();
}

// The initial URL is not a permanent selection. Once restoration ends, only a
// live target or a draft can suppress fallback after a confirmed removal.
async function selectLatestIfNeeded(): Promise<void> {
  const canSelect = () =>
    props.active &&
    !props.restoringRoute &&
    !draftingNewConversation.value &&
    props.workspace.selectedConversationId.value === undefined;
  if (!canSelect()) return;
  if (
    entry.prompt.value ||
    entry.attachments.value.length ||
    entry.target.value ||
    entry.projectTargetLocked.value
  ) {
    props.strip.startDraft();
    return;
  }
  const sequence = directorySequence;
  let initial: Conversation | undefined;
  try {
    initial = await props.workspace.loadLatestConversation();
  } catch (error) {
    if (sequence === directorySequence && canSelect())
      showMessage(conversationErrorMessage(error), 'error', error);
    return;
  }
  if (sequence !== directorySequence || !canSelect()) return;
  if (initial) await openConversation(initial, 'resume');
  else {
    entry.resume();
    entry.setProjectTarget(null);
    props.strip.startDraft();
  }
}

function scheduleVisibleDirectoryRefresh(): void {
  void nextTick(advanceVisibleWaterfall);
}

async function openConversation(
  conversation: Pick<ConversationSummary, 'nodeId' | 'id'>,
  source: 'directory' | 'resume'
): Promise<void> {
  const key = conversationKey(conversation);
  if (openingConversationKey.value === key) return;
  const sequence = ++openingConversationSequence;
  openingConversationKey.value = key;
  // Keep the inline error mounted during an explicit retry, even with a cached timeline.
  if (openingFailure.value?.key !== key) openingFailure.value = undefined;
  entry.suspend();
  if (source === 'directory') closeMobilePanels();
  try {
    await props.selectConversation(
      conversation,
      undefined,
      source === 'directory' ? 'front' : 'preserve'
    );
    if (sequence === openingConversationSequence) openingFailure.value = undefined;
  } catch (error) {
    if (sequence === openingConversationSequence) openingFailure.value = { key, error };
  } finally {
    if (sequence === openingConversationSequence) openingConversationKey.value = undefined;
  }
}

function retryConversation(): void {
  const nodeId = props.workspace.selectedNodeId.value;
  const id = props.workspace.selectedConversationId.value;
  if (!nodeId || !id || waitingForSnapshot.value || props.connected === false) return;
  void openConversation({ nodeId, id }, 'resume');
}

function beginNewConversation(projectId: string | null = null): void {
  // The general entry also resumes a paused first send, even after its project disappears.
  const resumePending =
    projectId === null && (entry.target.value || entry.projectTargetLocked.value);
  try {
    if (!resumePending) entry.setProjectTarget(projectId);
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
    return;
  }
  if (projectId !== null) expandHistoryBranch(projectId);
  entry.resume();
  props.strip.newChat();
  closeMobilePanels();
}

function firstMessageStarted(): void {
  closeMobilePanels();
  scheduleVisibleDirectoryRefresh();
}

async function promptProjectName(
  prompt: string,
  title: string,
  initialValue = ''
): Promise<string | undefined> {
  try {
    const value = (
      await MarMessageBox.prompt(prompt, title, {
        inputValue: initialValue,
        inputPlaceholder: translate('conversations.projectName'),
        inputAriaLabel: translate('conversations.projectName'),
        inputValidator: (candidate) => {
          const length = candidate.trim().length;
          if (length === 0) return translate('conversations.projectNameRequired');
          return length <= 128 || translate('conversations.projectNameTooLong');
        },
        signal: dialogSignal(),
        confirmButtonText: translate(
          initialValue.length === 0 ? 'conversations.createProject' : 'common.save'
        ),
        cancelButtonText: translate('conversations.cancel')
      })
    ).value.trim();
    return value;
  } catch {
    return undefined;
  }
}

async function createProjectFromHistory(conversation?: Conversation): Promise<void> {
  if (mutatingConversationKey.value !== undefined) return;
  const name = await promptProjectName(
    translate('conversations.projectNamePrompt'),
    translate('conversations.newProject')
  );
  if (name === undefined) return;
  try {
    const project = await props.workspace.createProject(name);
    projectDirectoryExpanded.value = true;
    if (conversation !== undefined) await moveConversationToProject(conversation, project.id);
    scheduleVisibleDirectoryRefresh();
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
  }
}

async function moveConversationToProject(
  conversation: Conversation,
  projectId: string | null
): Promise<void> {
  if (mutatingConversationKey.value !== undefined || conversation.projectId === projectId) return;
  const key = conversationKey(conversation);
  mutatingConversationKey.value = key;
  try {
    await props.workspace.updateMetadata({ projectId }, conversation.nodeId, conversation.id);
    expandHistoryBranch(projectId);
    scheduleVisibleDirectoryRefresh();
    showMessage(translate('conversations.movedToProject'), 'success');
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
  } finally {
    if (mutatingConversationKey.value === key) mutatingConversationKey.value = undefined;
  }
}

const memoryProjectId = ref<string>();
const memoryProject = computed(() =>
  props.workspace.projects.value.find((p) => p.id === memoryProjectId.value)
);
watch(
  () => memoryProjectId.value && props.workspace.isProjectDeleted(memoryProjectId.value),
  (deleted) => {
    if (deleted) memoryProjectId.value = undefined;
  }
);
async function renameProject(project: ConversationProject): Promise<void> {
  const name = await promptProjectName(
    translate('conversations.projectNamePrompt'),
    translate('conversations.renameProject'),
    project.name
  );
  if (name === undefined || name === project.name) return;
  try {
    await props.workspace.updateProject(project.id, { name });
    scheduleVisibleDirectoryRefresh();
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
  }
}

async function setProjectPinned(project: ConversationProject, pinned: boolean): Promise<void> {
  try {
    await props.workspace.updateProject(project.id, { pinned });
    scheduleVisibleDirectoryRefresh();
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
  }
}

async function deleteProject(project: ConversationProject): Promise<void> {
  try {
    await MarMessageBox.confirm(
      translate('conversations.deleteProjectConfirmation', { name: project.name }),
      translate('conversations.deleteProjectTitle'),
      {
        type: 'danger',
        signal: dialogSignal(),
        confirmButtonText: translate('conversations.deleteProject'),
        cancelButtonText: translate('conversations.cancel')
      }
    );
  } catch {
    return;
  }
  try {
    await props.workspace.deleteProject(project.id);
    setProjectExpanded(project.id, false);
    scheduleVisibleDirectoryRefresh();
    showMessage(translate('conversations.projectDeleted'), 'success');
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
  }
}

async function editConversationTitle(conversation: Conversation): Promise<void> {
  if (mutatingConversationKey.value !== undefined) return;
  let title: string;
  try {
    title = (
      await MarMessageBox.prompt(
        translate('conversations.titlePrompt'),
        translate('conversations.editTitle'),
        {
          inputValue: conversationTitle(conversation),
          inputPlaceholder: translate('conversations.titlePlaceholder'),
          inputValidator: (candidate) => {
            const length = candidate.trim().length;
            if (length === 0) return translate('conversations.titleRequired');
            return length <= 160 || translate('conversations.titleTooLong');
          },
          signal: dialogSignal(),
          confirmButtonText: translate('common.save'),
          cancelButtonText: translate('common.cancel')
        }
      )
    ).value;
  } catch {
    return;
  }
  const key = conversationKey(conversation);
  mutatingConversationKey.value = key;
  try {
    await props.workspace.updateMetadata(
      { title: title.trim() },
      conversation.nodeId,
      conversation.id
    );
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
  } finally {
    if (mutatingConversationKey.value === key) mutatingConversationKey.value = undefined;
  }
}

async function setConversationPinned(conversation: Conversation, pinned: boolean): Promise<void> {
  if (mutatingConversationKey.value !== undefined) return;
  const key = conversationKey(conversation);
  mutatingConversationKey.value = key;
  try {
    await props.workspace.updateMetadata({ pinned }, conversation.nodeId, conversation.id);
    scheduleVisibleDirectoryRefresh();
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
  } finally {
    if (mutatingConversationKey.value === key) mutatingConversationKey.value = undefined;
  }
}

async function deleteConversation(conversation: Conversation): Promise<void> {
  if (mutatingConversationKey.value !== undefined) return;
  try {
    await MarMessageBox.confirm(
      translate('conversations.deleteConfirmation', {
        title: conversationTitle(conversation)
      }),
      translate('conversations.deleteTitle'),
      {
        type: 'danger',
        signal: dialogSignal(),
        confirmButtonText: translate('conversations.delete'),
        cancelButtonText: translate('conversations.cancel')
      }
    );
  } catch {
    return;
  }
  const key = conversationKey(conversation);
  mutatingConversationKey.value = key;
  deletingConversationKey = key;
  try {
    await props.workspace.deleteConversation(conversation.nodeId, conversation.id);
    scheduleVisibleDirectoryRefresh();
    showMessage(translate('conversations.deleted'), 'success');
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
  } finally {
    deletingConversationKey = undefined;
    if (mutatingConversationKey.value === key) mutatingConversationKey.value = undefined;
  }
}

function conversationKey(conversation: Pick<ConversationSummary, 'nodeId' | 'id'>): string {
  return `${conversation.nodeId}\0${conversation.id}`;
}

function historyActivityLabel(status: Conversation['activity']['status']): string | undefined {
  return status === 'IDLE'
    ? undefined
    : translate(`workbenchNotificationCenter.runStatus.${status}`);
}

const conversationActions = computed(() => ({
  projects: props.workspace.projects.value,
  pins,
  assistantAvailable: !!assistantBinding.value,
  settingsAvailable: !!(
    assistantBinding.value?.bound && assistantBinding.value.autoPreferenceSupported
  ),
  isAssistant: (item: Conversation) => !!isAssistant(item),
  changeAssistant,
  collaboration: (item: Conversation) => {
    collaborationTarget.value = item;
  },
  settings: (item: Conversation) => {
    settingsTarget.value = item;
  },
  setConversationPinned,
  schedule: (item: Conversation) =>
    emit('schedule', { nodeId: item.nodeId, id: item.id, title: conversationTitle(item) }),
  editConversationTitle,
  moveConversationToProject,
  createProjectFromHistory,
  deleteConversation
}));
const titleTarget = computed(() =>
  draftingNewConversation.value ? undefined : selectedSummary.value
);

const persistentRowActions = usePersistentRowActions();
const contextMenus = useRowContextMenu();

function conversationActionsVisible(key: string): boolean {
  return (
    persistentRowActions.value ||
    contextMenus.isPending(key) ||
    hoveredConversationKey.value === key ||
    focusedConversationKey.value === key ||
    (actionMenuVisible.value && actionConversationKey.value === key)
  );
}

async function clearConversationFocus(event: FocusEvent): Promise<void> {
  const row = event.currentTarget;
  if (!(row instanceof HTMLElement)) return;
  if (event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return;
  if (!event.relatedTarget) {
    // A keyed move can briefly blur the trigger before vPinOrderFocus restores it.
    const key = focusedConversationKey.value;
    await nextTick();
    if (focusedConversationKey.value !== key || row.contains(row.ownerDocument.activeElement))
      return;
  }
  focusedConversationKey.value = undefined;
}

function openConversationFromList(conversation: Conversation): void {
  // Search can expose the current chat even when its normal branch is collapsed.
  if (!isAssistant(conversation)) expandHistoryBranch(conversation.projectId);
  void openConversation(conversation, 'directory');
}

function setConversationActionMenuVisible(visible: boolean, key: string): void {
  if (visible) {
    actionConversationKey.value = key;
    actionMenuVisible.value = true;
  } else if (actionConversationKey.value === key) {
    actionMenuVisible.value = false;
    actionConversationKey.value = undefined;
  }
}

async function copyMessage(text: string, onSuccess: () => void): Promise<void> {
  try {
    if (navigator.clipboard?.writeText === undefined) throw new Error('CLIPBOARD_UNAVAILABLE');
    await navigator.clipboard.writeText(text);
    onSuccess();
  } catch {
    showMessage(translate('generated.conversationTimeline.copyMessageFailed'), 'error');
  }
}

async function changeHistory(
  action: 'fork' | 'rollback',
  turn: ConversationTurn,
  item: ConversationItem
): Promise<void> {
  const fork = action === 'fork';
  const user = item.kind === 'user_message';
  const key = selectedConversationKey.value;
  const watchId = props.workspace.selectedWatchId();
  const boundary = turn.rewind;
  function available() {
    if (
      !historyEnabled.value ||
      selectedConversationKey.value !== key ||
      props.workspace.selectedWatchId() !== watchId ||
      draftingNewConversation.value ||
      !boundary ||
      (fork && !props.workspace.snapshot.value?.template.available)
    )
      return false;
    const current = timelineTurns.value.find((candidate) => candidate.id === turn.id);
    return (
      current?.rewind?.before === boundary.before &&
      current.rewind.after === boundary.after &&
      ['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED', 'LOST'].includes(current.status) &&
      current.items.some(
        (candidate) =>
          candidate.id === item.id &&
          candidate.kind === item.kind &&
          candidate.status === 'COMPLETED'
      )
    );
  }
  if (!boundary || (!user && (!fork || item.kind !== 'assistant_message')) || !available()) return;
  const text = fork ? '' : conversationItemText(item.kind, item.payload);
  try {
    await MarMessageBox.confirm(
      translate(
        fork
          ? user
            ? 'conversations.forkBefore'
            : 'conversations.forkAfter'
          : 'conversations.rollbackConfirmation'
      ),
      translate(fork ? 'conversations.forkTitle' : 'conversations.rollbackTitle'),
      {
        ...(!fork && { type: 'danger' as const }),
        signal: dialogSignal(),
        confirmButtonText: translate(fork ? 'conversations.fork' : 'conversations.rollback'),
        cancelButtonText: translate('common.cancel')
      }
    );
  } catch {
    return;
  }
  if (!available()) return;
  historyPending.value = true;
  try {
    if (fork) {
      const branch = await props.workspace.fork(turn.id, item.id);
      if (selectedConversationKey.value !== key || draftingNewConversation.value) return;
      await props.selectConversation(branch.conversation, branch);
    } else {
      await props.workspace.rollback(turn.id, boundary.before, item.id);
      if (selectedConversationKey.value === key) {
        composer.value?.restoreMessage(text);
        if (props.active) conversationScrollService.scrollToLatest();
      }
    }
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
  } finally {
    historyPending.value = false;
  }
}

function updateFilesDropTarget(event: DragEvent): void {
  filesDragging.value = canUploadFiles.value && dragContainsFiles(event);
  if (event.dataTransfer !== null)
    event.dataTransfer.dropEffect = filesDragging.value ? 'copy' : 'none';
}

function handleFilesDragLeave(event: DragEvent): void {
  const pane = event.currentTarget as HTMLElement;
  if (event.relatedTarget instanceof Node && pane.contains(event.relatedTarget)) return;
  filesDragging.value = false;
}

async function handleFilesDrop(event: DragEvent): Promise<void> {
  filesDragging.value = false;
  await uploadRelatedFiles(event.dataTransfer?.files ?? []);
}

// A pending confirmation or batch belongs to one selection and subscription.
function fileOperation() {
  const epoch = fileSelectionEpoch;
  const watchId = props.workspace.selectedWatchId();
  return {
    current: () =>
      epoch === fileSelectionEpoch &&
      !relatedFilesController.signal.aborted &&
      watchId === props.workspace.selectedWatchId(),
    selected: () => epoch === fileSelectionEpoch
  };
}
const filePicker = useConversationFilePicker({
  failed: () => props.workspace.watchFailureCode?.value !== undefined,
  target: () =>
    JSON.stringify([
      selectedConversationKey.value,
      props.workspace.snapshot.value?.conversation.activeVersionId
    ]),
  watchId: () => props.workspace.selectedWatchId(),
  writable: () => canUploadFiles.value,
  accept: (files) => void uploadRelatedFiles(files)
});

async function uploadRelatedFiles(selectedFiles: Iterable<File>): Promise<void> {
  if (!canUploadFiles.value) return;
  const files = Array.from(selectedFiles);
  if (files.length === 0) return;
  const { current, selected } = fileOperation();
  uploadingDroppedFiles.value = true;
  let uploaded = 0;
  try {
    for (const file of files) {
      if (!current() || !filesWritable.value) break;
      try {
        await props.workspace.uploadFile(
          file,
          createUuid(),
          undefined,
          relatedFilesController.signal
        );
        uploaded += 1;
      } catch (error) {
        if (!current()) break;
        showMessage(
          translate('conversations.fileUploadFailed', {
            name: file.name,
            message: conversationErrorMessage(error)
          }),
          'error',
          error
        );
      }
    }
  } finally {
    if (selected()) uploadingDroppedFiles.value = false;
  }
  if (uploaded > 0 && current())
    showMessage(
      translate('conversations.filesUploaded', {
        count: uploaded
      }),
      'success'
    );
}

function dragContainsFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

async function refreshFiles(): Promise<void> {
  const epoch = fileSelectionEpoch;
  refreshingFiles.value = true;
  try {
    if (pagedFiles.value) await filePages.refresh();
    else await props.workspace.refreshFiles();
  } catch (error) {
    if (epoch === fileSelectionEpoch && !relatedFilesController.signal.aborted)
      showMessage(conversationErrorMessage(error), 'error', error);
  } finally {
    if (epoch === fileSelectionEpoch) refreshingFiles.value = false;
  }
}

async function deleteBranch(node: ConversationFileTreeNode): Promise<void> {
  if (!filesWritable.value || deletingFiles.value) return;
  const { current, selected } = fileOperation();
  const folder = node.kind === 'DIRECTORY';
  const name = folder ? node.path : node.file.displayName;
  if (folder && !node.directoryRevision) return;
  try {
    await MarMessageBox.confirm(
      folder
        ? translate('conversations.folderDeleteConfirmation', { name })
        : translate('conversations.fileDeleteConfirmation', { name }),
      translate(folder ? 'conversations.folderDeleteTitle' : 'conversations.fileDeleteTitle'),
      {
        type: 'danger',
        signal: dialogSignal(),
        confirmButtonText: translate(
          folder ? 'conversations.folderDelete' : 'conversations.fileDelete'
        ),
        cancelButtonText: translate('common.cancel')
      }
    );
  } catch {
    return;
  }
  if (!current() || deletingFiles.value) return;
  deletingFiles.value = true;
  try {
    if (!filesWritable.value) throw new Error('CONVERSATION_STATE_INVALID');
    const previews = [...fileWindow.frames.entries()];
    if (folder) await props.workspace.deleteDirectory(name, node.directoryRevision!);
    else await props.workspace.deleteFile(node.file);
    if (!current()) return;
    for (const [id, frame] of previews) {
      if (deletionAffectsPreview(node, frame.file, fileWindow.frames.get(id)?.file))
        fileWindow.close(id);
    }
    showMessage(
      folder
        ? translate('conversations.folderDeleted', { name })
        : translate('conversations.fileDeleted', { name }),
      'success'
    );
  } catch (error) {
    if (current())
      showMessage(
        folder
          ? translate('conversations.folderDeleteStopped', {
              reason: conversationErrorMessage(error)
            })
          : conversationErrorMessage(error),
        'error',
        error
      );
  } finally {
    if (selected()) deletingFiles.value = false;
  }
}

// Closing invalidates pending lookups. A slower successful lookup can still add a
// background tab, but cannot replace a more recent selection or its location.
let linkSequence = 0;
let nextOpen = 0;
let lastPresented = 0;
let externalHandoff = Promise.resolve();
function previewHtmlSource(id: number) {
  const frame = fileWindow.frames.get(id);
  if (frame && html.open(frame.file)) fileWindow.suspended.value = true;
}
function openRelatedFile(file: ConversationFileProjection, external: boolean) {
  openProjectedFile(file, external, false, {});
}
function openProjectedFile(
  file: ConversationFileProjection,
  external: boolean,
  webPage: boolean,
  location: ConversationFileLocation,
  order = ++nextOpen
) {
  const nodeId = props.workspace.selectedNodeId.value;
  if (!nodeId || file.conversationId !== props.workspace.selectedConversationId.value) return;
  if (external) {
    standaloneFileWindow.open(
      conversationPreviewUrl(
        nodeId,
        file,
        location,
        webPage && isHtmlFile(file.relativePath) ? 'html' : undefined
      )
    );
    return;
  }
  const foreground = order > lastPresented;
  if (foreground) lastPresented = order;
  if (webPage && isHtmlFile(file.relativePath)) {
    if (foreground && html.open(file) && fileWindow.frames.size) fileWindow.suspended.value = true;
    return;
  }
  fileWindow.open(nodeId, file, props.workspace, location, foreground);
}

async function openLinkedFile(
  path: string,
  line: number | undefined,
  column: number | undefined,
  external: boolean,
  _attachment?: unknown,
  heading?: string
): Promise<void> {
  const { current } = fileOperation();
  const sequence = linkSequence;
  const order = ++nextOpen;
  const attachmentId = conversationAttachmentId(path);
  const active = () => current() && (external || sequence === linkSequence);
  const lookup = describeConversationLink(
    props.workspace,
    attachmentId ?? { path },
    relatedFilesController.signal
  ).catch((error: unknown) => {
    if (active())
      showMessage(
        attachmentId && errorCode(error) === 'CONVERSATION_FILE_NOT_FOUND'
          ? translate('errors.attachmentExpired')
          : conversationErrorMessage(error),
        'error',
        error
      );
    return undefined;
  });
  const present = async () => {
    const file = await lookup;
    if (file && active())
      openProjectedFile(
        file,
        external,
        line === undefined && column === undefined,
        { line, column, heading },
        order
      );
  };
  if (!external) return present();
  // Resolve metadata concurrently, but hand off popup intents in click order.
  externalHandoff = externalHandoff.then(present, present);
  return externalHandoff;
}

function markdownResourceUrl(path: string): string {
  const attachmentId = conversationAttachmentId(path);
  if (attachmentId) return props.workspace.contentUrl(attachmentId);
  return props.workspace.contentUrl({ path });
}

function closeHtmlPreview(): void {
  // Closing wins over pending link lookups and source-to-preview handoffs.
  linkSequence++;
  if (narrowDesktop.value && activeTool.value === 'html') closeAsideSurface();
  aside.close('html');
}

function closeTransientPreviews(): void {
  linkSequence++;
  externalHandoff = Promise.resolve();
  fileWindow.clear();
  conversationImages.previewOpen.value = false;
  conversationImages.preview.value = undefined;
}

function conversationErrorMessage(error: unknown): string {
  const structured =
    typeof error === 'object' && error !== null && !Array.isArray(error)
      ? (error as Record<string, unknown>)
      : undefined;
  const code =
    errorCode(error) ?? (typeof structured?.code === 'string' ? structured.code : undefined);
  let summary: string | undefined;
  switch (code) {
    case 'NODE_OFFLINE':
      summary = translate('conversationActivity.nodeOffline');
      break;
    case 'CONVERSATION_HOSTING_STORAGE_FULL':
      summary = translate('conversations.storageFull');
      break;
    case 'CONVERSATION_FILE_RECONCILE_FAILED':
      summary = translate('conversations.fileProjectionFailed');
      break;
    case 'CONVERSATION_FILE_NOT_FOUND':
      summary = translate('conversations.fileNotFound');
      break;
    case 'CONVERSATION_FILE_CONFLICT':
    case 'CONVERSATION_FILE_INVALID':
      summary = translate('conversations.fileConflict');
      break;
    case 'CONVERSATION_UPGRADE_FAILED':
      summary = translate('conversations.upgradeFailed');
      break;
    case 'CONVERSATION_NOT_FOUND':
      summary = translate('conversations.notFound');
      break;
    case 'CONVERSATION_RUN_ACTIVE':
      summary = translate('conversations.runActive');
      break;
    case 'CONVERSATION_STATE_INVALID':
      summary = translate('conversations.stateInvalid');
      break;
    case 'CONVERSATION_ROLLBACK_TARGET_INVALID':
      summary = translate('conversations.rollbackTargetInvalid');
      break;
    case 'CONVERSATION_RESPONSE_INVALID':
      summary = translate('conversations.responseInvalid');
      break;
    case 'CONVERSATION_WATCH_INITIAL_FAILED':
    case 'CONVERSATION_WATCH_FAILED':
      summary = translate('conversations.watchFailed');
      break;
    default:
      summary =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : typeof structured?.message === 'string' && structured.message.trim().length > 0
            ? structured.message.trim()
            : translate('conversations.operationFailed');
  }
  return errorMessage(error, summary);
}

watch(
  () => props.restoringRoute,
  (restoring, wasRestoring) => {
    if (!restoring && wasRestoring) void loadDirectory();
  }
);
watch(
  [props.workspace.selectedNodeId, props.workspace.selectedConversationId],
  ([, id], [nodeId, previous]) => {
    if (
      id !== undefined ||
      previous === undefined ||
      nodeId === undefined ||
      props.restoringRoute ||
      draftingNewConversation.value
    )
      return;
    if (!props.active) return;
    // A directory push may confirm our deletion before the HTTP response.
    if (deletingConversationKey === conversationKey({ nodeId, id: previous })) {
      entry.resume();
      props.strip.startDraft();
    } else void selectLatestIfNeeded();
  }
);
watch(
  selectedConversationKey,
  () => {
    fileSelectionEpoch++;
    uploadingDroppedFiles.value = false;
    deletingFiles.value = false;
    refreshingFiles.value = false;
    closeTransientPreviews();
  },
  { flush: 'sync' }
);
// Watch identity and membership only: a manual collapse survives activity and title updates.
watch(
  [selectedConversationKey, () => selectedHistoryItem.value?.projectId],
  ([, projectId]) => {
    if (projectId !== undefined) expandHistoryBranch(projectId);
  },
  { immediate: true }
);
// Reveal the selected row only when it enters the visible directory, not on activity updates.
watch(
  [
    selectedConversationKey,
    () => props.directoryOpen,
    () =>
      historySections.value.some((section) =>
        section.items.some((item) => conversationKey(item) === selectedConversationKey.value)
      )
  ],
  () => {
    if (props.directoryOpen)
      historyList.value
        ?.querySelector<HTMLElement>('.conversation-history-row.selected')
        ?.scrollIntoView({ block: 'nearest' });
  },
  { flush: 'post' }
);
watch(selectedConversationKey, toolReview.clear);
watch(timelineTurns, (turns) => conversationImages.retain(turns), { immediate: true });
const restoringEntry = ref<string>();
const reading = new Map<
  string,
  {
    position: ConversationHistoryPosition | undefined;
    dirs: ReadonlySet<string>;
    version: string | number | undefined;
  }
>();
watch(
  [
    selectedConversationKey,
    () => props.active,
    () => props.workspace.snapshot.value?.historyVersion
  ],
  ([key, active, version], [old, wasActive, oldVersion]) => {
    // A new history epoch invalidates parked positions, not the active reader's
    // scroll intent. Run completion can prune history without changing chats.
    if (key === old && active === wasActive) return;
    if (wasActive && old) {
      reading.set(old, {
        position: conversationScrollService.following.value
          ? undefined
          : conversationScrollService.captureHistoryPosition(),
        dirs: expandedFileDirectories.value,
        version: oldVersion
      });
    }
    if (!active) {
      entry.suspend();
      closeTransientPreviews();
      mobileFilesOpen.value = false;
      return;
    }
    const cached = reading.get(key);
    reading.delete(key);
    const saved = cached?.version === version ? cached : undefined;
    expandedFileDirectories.value = saved?.dirs ?? new Set();
    const position = saved?.position;
    restoringEntry.value = position?.entry?.key;
    conversationScrollService.following.value = position === undefined;
    void nextTick(() => {
      if (key !== selectedConversationKey.value || !props.active) return;
      if (position) conversationScrollService.restoreHistoryPosition(position);
      else void conversationScrollService.scrollToLatestAfterLayout();
      restoringEntry.value = undefined;
    });
  }
);
// Release per-tab UI state after selection changes have parked the previous viewport.
watch(
  () => props.strip.tabs,
  (tabs) => {
    const retained = new Set(
      tabs.flatMap((tab) =>
        'conversationId' in tab
          ? [conversationKey({ nodeId: tab.nodeId, id: tab.conversationId })]
          : []
      )
    );
    for (const key of reading.keys()) if (!retained.has(key)) reading.delete(key);
    aside.retain(retained);
  },
  { flush: 'post' }
);
watch([() => props.strip.draft, () => props.active], ([draft, active]) => {
  if (draft && active) entry.resume();
  else entry.suspend();
});
watch(
  () => props.directoryOpen,
  (open) => {
    if (open) scheduleVisibleDirectoryRefresh();
  }
);
watch(
  () => props.mobileHistoryOpen,
  (open) => {
    if (open) mobileFilesOpen.value = false;
  }
);
watch(
  () => props.mobileViewport,
  (mobile) => {
    if (!mobile) {
      closeMobilePanels();
      return;
    }
    if (conversationScrollService.following.value)
      void conversationScrollService.scrollToLatestAfterLayout();
  }
);

const mobileFocus = createMobileSurfaceFocusService({
  isOpen: () => props.mobileViewport && mobileFilesOpen.value,
  regions: () => [
    asideElement(),
    document.querySelector<HTMLElement>('.workbench-brand'),
    document.querySelector<HTMLElement>('.activity-rail')
  ],
  close: closeMobilePanels
});
onBeforeUnmount(mobileFocus.dispose);
onBeforeUnmount(entry.dispose);

watch(
  () => props.connected,
  (connected, previous) => {
    if (
      connected &&
      previous === false &&
      !loadingDirectory.value &&
      (searchQuery.value || !props.workspace.projectsError.value)
    )
      void loadDirectory(true);
  }
);
onMounted(() => {
  if (!props.restoringRoute) void loadDirectory();
});
onBeforeUnmount(() => {
  directorySequence++;
  relatedFilesController.abort();
  conversationResizeObserver?.disconnect();
  fileWindow.clear();
});
const history = computed<WindowHistory>(() => {
  const { workspace } = props;
  return {
    contextKey: selectedConversationKey.value,
    historyPruned: workspace.historyPruned.value,
    hasOlder: workspace.historyNextCursor.value !== null,
    pagingBlocked: !canPageHistory.value,
    initialLoadFailed: props.connected !== false && conversationLoadFailed.value,
    initialNodeOffline: conversationLoadFailure.value?.code === 'NODE_OFFLINE',
    initialError: conversationLoadFailure.value
      ? conversationErrorMessage(conversationLoadFailure.value.error)
      : undefined,
    loadingOlder: workspace.loadingOlderHistory.value,
    olderError:
      workspace.olderHistoryError.value === undefined
        ? ''
        : conversationErrorMessage(workspace.olderHistoryError.value),
    hasTurns: timelineTurns.value.length > 0,
    following: conversationScrollService.following.value,
    emptyPrompt: draftEditable.value && !workspace.snapshot.value?.run ? 'conversation' : undefined,
    onScrollElement: setConversationScrollElement,
    onScroll: handleConversationScroll,
    onScrollIntent: conversationScrollService.stopFollowing,
    onLoadOlder: loadOlderConversationHistory,
    onReload: retryConversation,
    onLatest: conversationScrollService.jumpToLatest
  };
});
const timeline = computed<WindowTimeline | undefined>(() => {
  const snapshot = props.workspace.snapshot.value;
  if (!snapshot) return;
  return {
    runs: snapshot.run ? [snapshot.run] : [],
    performance: props.workspace.performance.value,
    turns: timelineTurns.value,
    workspaceRoot: undefined,
    loading: historyPending.value || !!deciding.value,
    onDecideApproval: decideApproval,
    initialRenderVersion: 0,
    restoringEntry: restoringEntry.value,
    captureRenderAnchor: conversationScrollService.captureRenderAnchor,
    imageAttachments: conversationImages.attachments,
    imageResourceUrl: markdownResourceUrl,
    userInputQuestions: () => [],
    userInputAnswer: () => '',
    userInputSubmitted: () => false,
    planContinuation: undefined,
    nodeReady: interactionReady.value,
    toolChangeEnabled: toolChangeEnabled.value,
    rewindEnabled: historyEnabled.value && snapshot.template.available,
    rollbackEnabled: historyEnabled.value,
    onRewind: (turn, item) => changeHistory('fork', turn, item),
    onRollback: (turn, item) => changeHistory('rollback', turn, item),
    onCopy: copyMessage,
    onOpenImage: conversationImages.open,
    onImageUnavailable: conversationImages.markUnavailable,
    onOpenFile: openLinkedFile,
    onOpenFileChange: openFileChange
  };
});
</script>

<template>
  <Teleport defer to="#work-conversation-directory">
    <section
      id="conversation-pane-history"
      class="conversation-history mar-session-directory"
      :aria-label="translate('conversations.historyTitle')"
    >
      <div class="history-controls">
        <DirectorySearch
          :maxlength="256"
          v-model="filter"
          class="history-search-row"
          :label="translate('conversations.searchHistory')"
          :refresh-label="translate('conversations.refreshHistory')"
          :disabled="searchQuery ? !searchRange : loadingDirectory"
          :refreshing="
            searchQuery
              ? searchRange?.loading === true
              : workspace.loadingProjects.value || ungroupedRange?.loading === true
          "
          @refresh="searchQuery ? refreshSearch() : loadDirectory(true)"
        />
      </div>
      <div
        ref="historyList"
        v-pin-order-focus="pins.saving.value"
        class="history-list"
        role="region"
        tabindex="0"
        :aria-label="translate('conversations.historyList')"
        :class="{ 'is-first-read': directoryFirstRead }"
        :aria-busy="directoryFirstRead || undefined"
      >
        <MarRegionStatus
          v-if="directoryFirstRead"
          class="history-first-read"
          placement="center"
          role="status"
          :aria-label="translate('common.loading')"
        >
          <MarBusyIndicator class="mar-read-loading-indicator" />
        </MarRegionStatus>
        <article
          v-if="assistantVisible && !assistant"
          class="conversation-history-row mar-session-list-row personal-agent-row"
        >
          <button
            class="history-open"
            type="button"
            disabled
            :aria-label="
              translate('conversations.assistant') +
              ' · ' +
              translate('conversations.assistantUnavailable')
            "
          >
            <span class="history-title-row mar-session-list-title">
              <MarIcon name="agent-session" class="history-assistant-indicator" />
              {{ translate('conversations.assistantUnavailable') }}
            </span>
          </button>
          <MarDropdown
            class="history-row-actions"
            trigger="click"
            placement="bottom-end"
            popper-class="session-action-menu"
            :disabled="mutatingConversationKey !== undefined"
          >
            <button
              class="history-more-button mar-icon-action mar-icon-action--inline"
              type="button"
              :aria-label="
                translate('conversations.moreActions', {
                  title: translate('conversations.assistant')
                })
              "
            >
              <MarIcon name="more" />
            </button>
            <template #dropdown>
              <MarDropdownMenu>
                <MarDropdownItem @click="changeAssistant()">
                  <MarIcon name="agent-session-off" />{{
                    translate('conversations.unsetAssistant')
                  }}
                </MarDropdownItem>
              </MarDropdownMenu>
            </template>
          </MarDropdown>
        </article>
        <template v-for="group in historyGroups" :key="group.key">
          <section
            v-if="group.key === 'projects' && (!searchQuery || group.sections.length)"
            class="conversation-project-directory"
          >
            <header class="conversation-project-directory-heading">
              <button
                v-if="!filter.trim()"
                class="conversation-project-directory-toggle"
                type="button"
                :aria-expanded="projectDirectoryExpanded"
                @click="toggleProjectDirectory"
              >
                <MarIcon name="chevron-right" class="history-chevron" />
                <MarIcon name="folder" :size="16" aria-hidden="true" />
                <strong>{{ translate('conversations.projectsTitle') }}</strong>
              </button>
              <h3 v-else>
                <MarIcon name="folder" :size="16" aria-hidden="true" /><strong>{{
                  translate('conversations.projectsTitle')
                }}</strong>
              </h3>
              <button
                type="button"
                class="mar-icon-action mar-icon-action--inline conversation-section-add"
                v-tooltip="translate('conversations.newProject')"
                :aria-label="translate('conversations.newProject')"
                @click="createProjectFromHistory()"
              >
                <MarIcon name="project-add" :size="19" />
              </button>
            </header>
          </section>
          <ConversationBranch :open="group.open">
            <p
              v-if="
                group.key === 'projects' &&
                workspace.projectsLoaded.value &&
                !workspace.projectsStale.value &&
                !workspace.projectsError.value &&
                group.sections.length === 0 &&
                !filter.trim()
              "
              class="history-empty-text"
            >
              {{ translate('conversations.noProjects') }}
            </p>
            <template v-for="(section, projectIndex) in group.sections" :key="section.key">
              <section
                class="conversation-directory-section"
                :class="
                  section.scope.kind === 'project'
                    ? 'conversation-project-group'
                    : 'conversation-ungrouped-group'
                "
              >
                <header
                  v-if="group.key !== 'assistant'"
                  class="conversation-directory-heading"
                  :class="[
                    pins.classes(section.project),
                    { 'is-drop-target': dropTargetProjectId === historyProjectId(section) }
                  ]"
                  @contextmenu="section.project && contextMenus.open(section.key, $event)"
                  @keydown="section.project && contextMenus.open(section.key, $event)"
                  @dragover="overHistoryHeading($event, section)"
                  @dragleave="clearProjectDropTarget"
                  @drop="dropOnHistoryHeading($event, section)"
                >
                  <template v-if="section.scope.kind === 'project'">
                    <button
                      v-if="!filter.trim()"
                      class="conversation-project-toggle"
                      type="button"
                      :aria-label="
                        translate('conversations.projectRow', {
                          name: section.project?.name ?? section.scope.projectId
                        })
                      "
                      :aria-expanded="section.expanded"
                      :draggable="!mobileViewport && pins.canMove(section.project)"
                      @dragstart="pins.start($event, section.project)"
                      @dragend="pins.end"
                      @click="toggleProject(section.scope.projectId)"
                    >
                      <MarIcon name="chevron-right" class="history-chevron" />
                      <MarIcon
                        :name="section.expanded ? 'folder-open' : 'folder'"
                        :size="16"
                        aria-hidden="true"
                      />
                      <strong>{{ section.project?.name ?? section.scope.projectId }}</strong>
                      <MarIcon
                        v-if="section.project && section.project.pinnedAt !== null"
                        name="pin"
                        class="history-pin-indicator"
                        role="img"
                        aria-hidden="false"
                        :aria-label="translate('conversations.pinnedLabel')"
                      />
                    </button>
                    <h3 v-else tabindex="-1">
                      <MarIcon name="folder-open" :size="16" aria-hidden="true" />
                      <strong>{{ section.project?.name ?? section.scope.projectId }}</strong>
                      <MarIcon
                        v-if="section.project && section.project.pinnedAt !== null"
                        name="pin"
                        class="history-pin-indicator"
                        role="img"
                        aria-hidden="false"
                        :aria-label="translate('conversations.pinnedLabel')"
                      />
                    </h3>
                    <button
                      v-if="section.project"
                      class="conversation-project-start mar-icon-action mar-icon-action--inline"
                      type="button"
                      v-tooltip="translate('conversations.create')"
                      :aria-label="
                        translate('conversations.newChatInProject', { name: section.project.name })
                      "
                      @click="beginNewConversation(section.project.id)"
                    >
                      <MarIcon name="session-add" :size="18" />
                    </button>
                    <MarDropdown
                      v-if="section.project"
                      :ref="contextMenus.bind(section.key)"
                      class="conversation-project-actions"
                      placement="bottom-end"
                      popper-class="conversation-project-action-menu"
                      trigger="click"
                    >
                      <button
                        class="conversation-project-more-button mar-icon-action mar-icon-action--inline"
                        type="button"
                        :aria-label="
                          translate('conversations.projectMoreActions', {
                            name: section.project.name
                          })
                        "
                      >
                        <MarIcon name="more" />
                      </button>
                      <template #dropdown>
                        <MarDropdownMenu>
                          <MarDropdownItem
                            @click="
                              setProjectPinned(section.project!, section.project!.pinnedAt === null)
                            "
                          >
                            <MarIcon
                              :name="section.project.pinnedAt === null ? 'pin' : 'pin-off'"
                            />
                            {{
                              translate(
                                section.project.pinnedAt === null
                                  ? 'conversations.pinProject'
                                  : 'conversations.unpinProject'
                              )
                            }}
                          </MarDropdownItem>
                          <template v-if="pins.canMove(section.project)"
                            ><MarDropdownItem
                              :disabled="!pins.canMove(workspace.projects.value[projectIndex - 1])"
                              @click="
                                pins.move(
                                  section.project,
                                  workspace.projects.value[projectIndex - 1],
                                  'before'
                                )
                              "
                              ><MarIcon name="chevron-up" />{{
                                translate('generated.workspaceSessionList.moveUp')
                              }}</MarDropdownItem
                            ><MarDropdownItem
                              :disabled="!pins.canMove(workspace.projects.value[projectIndex + 1])"
                              @click="
                                pins.move(
                                  section.project,
                                  workspace.projects.value[projectIndex + 1],
                                  'after'
                                )
                              "
                              ><MarIcon name="chevron-down" />{{
                                translate('generated.workspaceSessionList.moveDown')
                              }}</MarDropdownItem
                            ></template
                          >
                          <MarDropdownItem @click="memoryProjectId = section.project!.id">
                            <MarIcon name="document" />{{
                              translate('conversations.projectMemory')
                            }}
                          </MarDropdownItem>
                          <MarDropdownItem @click="renameProject(section.project!)">
                            <MarIcon name="edit" />{{ translate('conversations.renameProject') }}
                          </MarDropdownItem>
                          <MarDropdownItem divided danger @click="deleteProject(section.project!)">
                            <MarIcon name="delete" />{{
                              translate('conversations.deleteProjectAction')
                            }}
                          </MarDropdownItem>
                        </MarDropdownMenu>
                      </template>
                    </MarDropdown>
                  </template>
                  <button
                    v-else-if="!filter.trim()"
                    class="conversation-ungrouped-toggle"
                    type="button"
                    :aria-expanded="section.expanded"
                    @click="toggleUngrouped"
                  >
                    <MarIcon name="chevron-right" class="history-chevron" />
                    <MarIcon name="conversation" :size="16" aria-hidden="true" />
                    <strong>{{ translate('conversations.ungroupedTitle') }}</strong>
                  </button>
                  <h3 v-else>
                    <MarIcon name="conversation" :size="16" aria-hidden="true" /><strong>{{
                      translate('conversations.ungroupedTitle')
                    }}</strong>
                  </h3>
                  <button
                    v-if="section.scope.kind === 'ungrouped'"
                    type="button"
                    class="mar-icon-action mar-icon-action--inline conversation-section-add"
                    v-tooltip="translate('conversations.create')"
                    :aria-label="translate('conversations.create')"
                    @click="beginNewConversation(null)"
                  >
                    <MarIcon name="session-add" :size="19" />
                  </button>
                </header>
                <ConversationBranch :open="section.expanded"
                  ><div class="conversation-directory-items">
                    <p
                      v-if="
                        section.range?.loaded &&
                        !section.range.stale &&
                        !section.range.loading &&
                        !section.range.error &&
                        section.items.length === 0 &&
                        !filter.trim()
                      "
                      class="history-empty-text"
                    >
                      {{ translate('conversations.noHistory') }}
                    </p>
                    <article
                      v-for="(conversation, chatIndex) in section.items"
                      :key="conversationKey(conversation)"
                      class="mar-session-reorder-item conversation-history-row mar-session-list-row"
                      :class="[
                        pins.classes(conversation),
                        { 'personal-agent-row': group.key === 'assistant' },
                        {
                          selected:
                            conversation.nodeId === workspace.selectedNodeId.value &&
                            conversation.id === workspace.selectedConversationId.value
                        }
                      ]"
                      :draggable="!mobileViewport"
                      @dragover="pins.over($event, conversation)"
                      @dragleave="clearProjectDropTarget"
                      @drop="pins.drop($event, conversation)"
                      @dragstart="startConversationDrag($event, conversation)"
                      @dragend="
                        pins.end();
                        dropTargetProjectId = undefined;
                      "
                      @mouseenter="hoveredConversationKey = conversationKey(conversation)"
                      @mouseleave="hoveredConversationKey = undefined"
                      @focusin="focusedConversationKey = conversationKey(conversation)"
                      @focusout="clearConversationFocus"
                      @contextmenu="
                        mutatingConversationKey === undefined &&
                        contextMenus.open(conversationKey(conversation), $event)
                      "
                      @keydown="
                        mutatingConversationKey === undefined &&
                        contextMenus.open(conversationKey(conversation), $event)
                      "
                    >
                      <button
                        class="history-open"
                        type="button"
                        :aria-label="
                          group.key === 'assistant'
                            ? translate('conversations.assistant') +
                              ' · ' +
                              conversationTitle(conversation)
                            : conversationTitle(conversation)
                        "
                        :aria-current="
                          conversation.nodeId === workspace.selectedNodeId.value &&
                          conversation.id === workspace.selectedConversationId.value
                            ? 'page'
                            : undefined
                        "
                        :aria-description="historyActivityLabel(conversation.activity.status)"
                        @click="openConversationFromList(conversation)"
                      >
                        <span class="history-title-row mar-session-list-title">
                          <MarIcon
                            v-if="group.key === 'assistant'"
                            name="agent-session"
                            class="history-assistant-indicator"
                          />
                          <MarIcon
                            v-if="hasChatAutomation(conversation.nodeId, conversation.id)"
                            name="automation"
                            class="history-pin-indicator"
                            role="img"
                            aria-hidden="false"
                            :aria-label="translate('generated.automation.chatTitle')"
                          />
                          <MarIcon
                            v-if="!isAssistant(conversation) && conversation.pinnedAt !== null"
                            name="pin"
                            class="history-pin-indicator"
                            role="img"
                            aria-hidden="false"
                            :aria-label="translate('conversations.pinnedLabel')"
                          />
                          <span
                            v-if="workspace.conversationHasActiveRun(conversation)"
                            v-tooltip="historyActivityLabel(conversation.activity.status)"
                            class="history-run-indicator mar-session-activity running"
                            aria-hidden="true"
                            ><i
                          /></span>
                          <strong
                            v-tooltip="{
                              content: conversationTitle(conversation),
                              overflowOnly: true
                            }"
                            >{{ conversationTitle(conversation) }}</strong
                          >
                          <NotificationUnreadBadge
                            class="history-unread-label"
                            :kind="conversationUnreadKind(conversation.nodeId, conversation.id)"
                          />
                        </span>
                        <time
                          v-tooltip="{
                            content: translate('presentation.lastActivity', {
                              value: absoluteSessionTime(conversation.lastActivityAt)
                            }),
                            touch: true
                          }"
                          class="mar-session-list-meta"
                          :datetime="new Date(conversation.lastActivityAt).toISOString()"
                          >{{
                            formatRelativeSessionActivity(conversation.lastActivityAt, activityNow)
                          }}</time
                        >
                      </button>
                      <MarDropdown
                        v-if="conversationActionsVisible(conversationKey(conversation))"
                        :ref="contextMenus.bind(conversationKey(conversation))"
                        :disabled="mutatingConversationKey !== undefined"
                        class="history-row-actions"
                        placement="bottom-end"
                        popper-class="session-action-menu"
                        trigger="click"
                        @visible-change="
                          setConversationActionMenuVisible($event, conversationKey(conversation))
                        "
                      >
                        <button
                          v-tooltip="
                            translate('conversations.moreActions', {
                              title: conversationTitle(conversation)
                            })
                          "
                          class="history-more-button mar-icon-action mar-icon-action--inline"
                          type="button"
                          :aria-label="
                            translate('conversations.moreActions', {
                              title: conversationTitle(conversation)
                            })
                          "
                        >
                          <MarIcon name="more" />
                        </button>
                        <template #dropdown>
                          <ConversationActionsMenu
                            surface="history"
                            :conversation="conversation"
                            :actions="conversationActions"
                            :previous="section.items[chatIndex - 1]"
                            :next="section.items[chatIndex + 1]"
                          />
                        </template>
                      </MarDropdown>
                    </article>
                    <div
                      v-if="
                        section.scope.kind === 'project' &&
                        !filter.trim() &&
                        section.range &&
                        (!section.range.loaded ||
                          section.range.stale ||
                          section.range.nextCursor !== null ||
                          section.range.error !== undefined)
                      "
                      :ref="
                        (element) =>
                          setWaterfallMarker(
                            section.key,
                            'directory',
                            element as Element | null,
                            section.scope
                          )
                      "
                      class="mar-list-append-state conversation-range-append-state"
                      :aria-busy="section.range.loading"
                    >
                      <ConversationDirectoryStatus
                        :loading="section.range.loading"
                        :failed="section.range.error !== undefined"
                        @retry="retryWaterfallMarker(section.key)"
                      />
                    </div></div
                ></ConversationBranch>
              </section>
              <div
                v-if="
                  section.scope.kind === 'ungrouped' &&
                  section.expanded &&
                  !filter.trim() &&
                  section.range
                "
                :ref="
                  (element) =>
                    setWaterfallMarker(
                      section.key,
                      'directory',
                      element as Element | null,
                      section.scope
                    )
                "
                class="mar-list-append-state conversation-range-append-state"
                :aria-busy="section.range.loading"
              >
                <ConversationDirectoryStatus
                  :loading="section.range.loading"
                  :failed="section.range.error !== undefined"
                  @retry="retryWaterfallMarker(section.key)"
                />
              </div>
            </template>
            <div
              v-if="group.key === 'projects' && projectPageNeedsMarker && !directoryFirstRead"
              :ref="
                (element) => setWaterfallMarker('projects', 'projects', element as Element | null)
              "
              class="mar-list-append-state conversation-project-append-state"
              :aria-busy="workspace.loadingProjects.value || workspace.loadingMoreProjects.value"
            >
              <ConversationDirectoryStatus
                :loading="workspace.loadingProjects.value || workspace.loadingMoreProjects.value"
                :failed="workspace.projectsError.value !== undefined"
                @retry="retryWaterfallMarker('projects')"
              />
            </div>
          </ConversationBranch>
        </template>
        <div
          v-if="
            searchRange &&
            (searchRange.loading ||
              searchRange.error !== undefined ||
              searchRange.nextCursor !== null ||
              searchRange.stale)
          "
          :key="searchQuery"
          :ref="
            (element) =>
              setWaterfallMarker(
                'search',
                'directory',
                element as Element | null,
                searchRange?.scope
              )
          "
          class="mar-list-append-state"
          :aria-busy="searchRange.loading"
        >
          <ConversationDirectoryStatus
            :loading="searchRange.loading"
            :failed="searchRange.error !== undefined"
            @retry="retryWaterfallMarker('search')"
          />
        </div>
        <div
          v-else-if="searchRange?.loaded && !assistantVisible && historySections.length === 0"
          class="directory-search-empty"
        >
          {{ translate('conversations.noHistoryMatches') }}
        </div>
      </div>
    </section>
  </Teleport>
  <section
    ref="content"
    v-show="active"
    class="conversation-workspace"
    :style="{ '--main-min-width': mainMinWidth + 'px' }"
  >
    <main
      id="conversation-pane-conversation"
      class="conversation-main"
      :inert="mobileViewport ? mobileHistoryOpen || mobileFilesOpen : narrowDesktop && filesVisible"
    >
      <header class="conversation-header chat-main-title">
        <div class="conversation-header-title" role="heading" aria-level="2">
          <MarDropdown
            v-if="active && titleTarget"
            :key="conversationKey(titleTarget)"
            class="conversation-title-dropdown"
            placement="bottom-start"
            popper-class="session-action-menu"
            trigger="click"
            :disabled="mutatingConversationKey !== undefined"
          >
            <button
              type="button"
              class="conversation-title-button conversation-title-row mar-icon-action"
              v-tooltip="conversationTitle(titleTarget)"
            >
              <MarIcon name="conversation" aria-hidden="true" />
              <span class="conversation-title-text">{{ conversationTitle(titleTarget) }}</span>
              <MarIcon name="chevron-down" aria-hidden="true" />
            </button>
            <template #dropdown>
              <ConversationActionsMenu
                surface="title"
                :conversation="titleTarget"
                :actions="conversationActions"
              />
            </template>
          </MarDropdown>
          <span v-else class="conversation-title-row">
            <MarIcon name="conversation" aria-hidden="true" />
            <span class="conversation-title-text">{{
              draftingNewConversation
                ? translate('conversations.create')
                : translate('conversations.temporaryTitle')
            }}</span>
          </span>
        </div>
        <button
          v-if="fileWindow.suspended.value"
          class="mar-icon-button mar-icon-action conversation-header-tool"
          type="button"
          :aria-label="translate('filePreviewDialog.restoreWindow')"
          v-tooltip="translate('filePreviewDialog.restoreWindow')"
          @click="fileWindow.suspended.value = false"
        >
          <MarIcon name="folder" />
        </button>
        <button
          ref="asideToggle"
          type="button"
          class="mar-icon-button mar-icon-action mar-icon-action--panel-toggle conversation-header-tool"
          :aria-label="toggleLabel"
          v-tooltip="toggleLabel"
          :aria-expanded="filesVisible"
          aria-controls="conversation-aside"
          @click="toggleFiles"
        >
          <MarIcon :name="filesVisible ? 'panel-right-expanded' : 'panel-right'" />
        </button>
      </header>
      <MarAlert
        v-if="workspace.snapshot.value?.error"
        class="snapshot-error-alert"
        :closable="false"
        show-icon
        type="error"
        :title="conversationErrorMessage(workspace.snapshot.value.error)"
        ><template #icon><MarIcon name="error" /></template
      ></MarAlert>
      <section v-if="draftingNewConversation" class="conversation-draft">
        <MarAlert
          v-if="!entry.target.value && draftProjectUnavailable"
          class="conversation-draft-project-alert"
          :closable="false"
          show-icon
          type="warning"
          :title="translate('conversations.projectTargetUnavailable')"
          :description="
            translate(
              entry.projectTargetLocked.value
                ? 'conversations.projectTargetPending'
                : 'conversations.projectTargetChooseAgain'
            )
          "
        />
        <MarAlert
          v-else-if="entry.projectTargetLocked.value"
          class="conversation-draft-project-alert"
          :closable="false"
          type="info"
          :title="translate('conversations.projectTargetPending')"
        />
        <ConversationEntryPage
          :request="request"
          :workspace="workspace"
          :mobile-viewport="mobileViewport"
          :connected="connected"
          :entry="entry"
          :project-name="entry.target.value ? undefined : draftProject?.name"
          @started="firstMessageStarted"
        />
      </section>
      <ConversationMessageComposer
        v-else-if="workspace.selectedConversationId.value !== undefined"
        :history="history"
        :timeline="timeline"
        :pending="waitingForSnapshot"
        :connected="connection !== 'reconnecting'"
        ref="composer"
        :key="selectedConversationKey"
        :workspace="workspace"
        :mobile-viewport="mobileViewport"
        :readonly="!draftEditable || historyPending"
        :node-offline="connection === 'offline'"
        :template-change-blocked="historyPending || uploadingDroppedFiles"
        @submitting-message="conversationScrollService.scrollToLatest"
      />
    </main>

    <WorkbenchAsideTransition :enabled="active && mobileViewport">
      <WorkbenchAside
        v-if="filesVisible"
        id="conversation-aside"
        :tabindex="mobileViewport || narrowDesktop ? -1 : undefined"
        :mobile="mobileViewport || narrowDesktop"
        :class="{ 'narrow-preview': narrowDesktop }"
        :state="{
          tools: browserTarget ? ['files', 'node-browser', 'html'] : ['files', 'html'],
          browserOpen,
          htmlPath: htmlEntry?.file.relativePath,
          sessions: [],
          active: {
            kind: 'tool',
            id: activeTool
          }
        }"
        :tools="[
          { id: 'files', label: translate('conversations.filesTitle') },
          { id: 'node-browser', label: translate('browser.title') },
          { id: 'html', label: htmlEntry?.title ?? '' }
        ]"
        @select-local-tool="selectAsideTool"
        @close-local-tool="
          $event === 'node-browser' ? aside.close('node-browser') : closeHtmlPreview()
        "
        :sessions="[]"
        :tab-label="translate('generated.workbenchAside.tabs')"
        :close-label="(title) => translate('generated.workbenchAside.close', { value0: title })"
        :resize-label="translate('generated.workbenchAside.resize')"
        :close-surface-label="translate('workbench.closeWorkspaceTools')"
        :width="
          mobileViewport || narrowDesktop
            ? available
            : (width ?? WORKBENCH_PANEL_LIMITS[asideMode].min)
        "
        :min-width="WORKBENCH_PANEL_LIMITS[asideMode].min"
        :max-width="
          Math.max(
            WORKBENCH_PANEL_LIMITS[asideMode].min,
            Math.min(WORKBENCH_PANEL_LIMITS[asideMode].max, available - mainMinWidth)
          )
        "
        :mode="asideMode"
        @resize="emit('resizeAside', $event, asideMode)"
        @close-surface="closeAsideSurface"
      >
        <template #label="{ tab }">
          <BrowserTabLabel
            v-if="tab.name === 'tool:html' && htmlEntry"
            :label="htmlEntry.title"
            :loading="html.browser.value?.presentation?.loading ?? false"
            :image-url="html.browser.value?.presentation?.imageUrl"
          />
          <span v-else class="workbench-aside-label mar-tab-label">{{ tab.label }}</span>
        </template>
        <template #tool="{ tool, visible }">
          <ConversationNodeBrowser
            v-if="tool === 'node-browser' && visible && browserOpen && browser && browserTarget"
            :key="
              selectedConversationKey +
              browserTarget.scope.workspaceId +
              browserTarget.capability.nodeGeneration
            "
            v-bind="browserTarget"
            :connected="!!browserConnected"
            :browser="browser"
            :label="workspace.snapshot.value?.conversation.title ?? ''"
            @closed="aside.close('node-browser')"
            :restore-id="browserResume?.id"
            @restored="emit('browserRestored')"
            @settings="emit('browserSettings', $event)"
          />
          <ConversationHtmlBrowser
            :visible="visible"
            :ref="html.browser"
            v-else-if="tool === 'html' && htmlEntry"
            :key="htmlEntry.key"
            :file="htmlEntry.file"
            :open="workspace.openHtmlPreview"
            :download="downloadRelatedFile"
            :read="workspace.readFile"
            @title="html.setTitle"
          />
          <section
            v-else-if="tool === 'files'"
            id="conversation-pane-files"
            class="conversation-files"
            :aria-label="translate('conversations.filesTitle')"
            @dragenter.prevent="updateFilesDropTarget"
            @dragover.prevent="updateFilesDropTarget"
            @dragleave="handleFilesDragLeave"
            @drop.prevent="handleFilesDrop"
          >
            <template v-if="selectedSummary !== undefined">
              <input
                :key="filePicker.key"
                ref="relatedFilesInput"
                class="related-files-input"
                type="file"
                multiple
                :disabled="filePicker.disabled"
                @click="filePicker.open"
                @cancel="filePicker.cancel"
                @change="filePicker.change"
              />
              <div class="files-actions">
                <button
                  class="files-drop-target"
                  :class="{ active: filesDropActive }"
                  type="button"
                  :disabled="!canUploadFiles"
                  @click="relatedFilesInput?.click()"
                >
                  <MarIcon name="upload" />
                  <span>
                    {{
                      filesDropActive
                        ? translate('conversations.filesDropNow')
                        : translate('conversations.filesDropHint')
                    }}
                  </span>
                </button>
                <MarButton
                  v-tooltip="translate('conversations.refreshFiles')"
                  class="mar-icon-action mar-workbench-action"
                  :aria-label="translate('conversations.refreshFiles')"
                  :disabled="
                    !interactionReady ||
                    deletingFiles ||
                    refreshingFiles ||
                    rootFilePage?.loading === true
                  "
                  :loading="refreshingFiles"
                  :aria-busy="refreshingFiles"
                  :icon="marIcon('refresh')"
                  text
                  @click="refreshFiles"
                />
              </div>
              <div
                v-mar-loading:region="uploadingDroppedFiles"
                class="files-list"
                :inert="!interactionReady"
              >
                <MarRegionStatus
                  v-if="!fileTree.length && (fileReadPending || rootFilePage?.error)"
                  placement="center"
                  class="files-read-state"
                >
                  <ConversationDirectoryStatus
                    :key="selectedConversationKey"
                    :loading="fileReadPending"
                    :failed="!!rootFilePage?.error"
                    @retry="filePages.load('')"
                  />
                </MarRegionStatus>
                <div v-else-if="!fileTree.length && fileListReady" class="files-empty">
                  <p>{{ translate('conversations.noFiles') }}</p>
                </div>
                <ConversationFileTree
                  v-else-if="fileTree.length"
                  :key="selectedConversationKey"
                  :nodes="fileTree"
                  :refreshing="refreshingFiles"
                  :pages="pagedFiles ? filePages : undefined"
                  :directory-expanded="fileDirectoryExpanded"
                  :directory-label="fileDirectoryActionLabel"
                  :toggle-directory="toggleFileDirectory"
                  :open-file="openRelatedFile"
                  :delete-branch="deleteBranch"
                  :delete-disabled="!filesWritable || deletingFiles"
                />
              </div>
            </template>
            <div v-else class="files-draft-empty files-empty">
              <p>{{ translate('conversations.filesAvailableAfterCreate') }}</p>
            </div>
          </section></template
        ></WorkbenchAside
      >
    </WorkbenchAsideTransition>

    <Teleport to="body">
      <ToolChangeReviewWindow
        :quote-target="composer?.quoteTarget"
        :review="toolReview"
        @open-source="openChangeSourceFile"
        @error="showMessage(conversationErrorMessage($event), 'error', $event)"
      />
      <MarDialog
        v-if="memoryProject"
        :key="memoryProject.id"
        :model-value="true"
        :title="translate('conversations.projectMemoryTitle', { name: memoryProject.name })"
        width="min(660px, calc(100vw - 32px))"
        @vue:mounted="mountMobileDialogReturn"
        @vue:before-unmount="unmountMobileDialogReturn"
        @close="memoryProjectId = undefined"
      >
        <MemorySettings :project-id="memoryProject.id" :request="request" />
      </MarDialog>
      <ConversationSwitchDialog
        v-if="collaborationItem?.agentCollaboration !== undefined"
        :key="conversationKey(collaborationItem) + ':' + collaborationItem.agentCollaboration"
        :title="translate('conversations.agentCollaboration')"
        :label="translate('conversations.agentCollaboration')"
        :description="translate('conversations.agentCollaborationDescription')"
        :initial="collaborationItem.agentCollaboration"
        :saving="mutatingConversationKey !== undefined"
        @cancel="collaborationTarget = undefined"
        @save="saveCollaboration"
      />
      <ConversationSwitchDialog
        v-if="settingsTarget && assistantBinding?.bound && assistantBinding.autoPreferenceSupported"
        :key="assistantBinding.revision + ':' + assistantBinding.autoRevision"
        :title="translate('conversations.assistantSettings')"
        :label="translate('conversations.autoHandle')"
        :description="translate('conversations.autoHandleDescription')"
        :initial="assistantBinding.autoHandle"
        :saving="mutatingConversationKey !== undefined"
        @cancel="settingsTarget = undefined"
        @save="saveAssistantSettings"
      />
      <ImagePreviewDialogs
        :attachment-open="false"
        :attachment="undefined"
        :conversation-open="conversationImages.previewOpen.value"
        :conversation="conversationImages.preview.value"
        @update:conversation-open="conversationImages.previewOpen.value = $event"
        @clear-conversation="conversationImages.preview.value = undefined"
      />
      <ConversationFileWindow
        :owner="fileWindow"
        :quote-target="composer?.quoteTarget"
        @html="previewHtmlSource"
        @closed="linkSequence++"
        @link="(_, path, external) => openLinkedFile(path, undefined, undefined, external)"
      />
    </Teleport>
  </section>
</template>

<style scoped>
.conversation-workspace {
  position: relative;
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1 1 auto;
  overflow: hidden;
  background: var(--mar-bg-page);
}

.conversation-history,
.conversation-main,
.conversation-files {
  min-width: 0;
  min-height: 0;
}

.conversation-history,
.conversation-files {
  display: flex;
  flex-direction: column;
  background: var(--mar-bg-panel);
}

.conversation-history[hidden],
.conversation-files[hidden] {
  display: none;
}

.conversation-files {
  height: 100%;
}

.history-controls {
  flex: none;
  padding: 8px 10px 0;
}

.history-list,
.files-list {
  min-height: 0;
  flex: 1 1 auto;
  overflow: auto;
}

.history-list {
  padding: 8px;
}

.history-list.is-first-read {
  position: relative;
}

.history-first-read {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.history-empty-text {
  margin: 0;
  padding: 6px 10px;
  text-wrap: pretty;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  line-height: 1.6;
  text-align: center;
}

p.history-empty-text {
  /* Include the row border so empty groups align with their first item. */
  padding-inline-start: calc(27px + var(--history-item-indent, 0px));
  text-align: start;
}

.history-list article {
  position: relative;
  display: flex;
  align-items: center;
  border: 1px solid transparent;
  border-radius: var(--mar-radius-selection);
  margin: 1px 0;
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
}

.history-list article:hover {
  background: var(--mar-fill-row-hover);
}

.history-list article.selected {
  background: var(--mar-fill-selection);
}

.history-open:focus-visible {
  outline-offset: -2px;
}

.history-open {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  min-height: calc(var(--mar-session-row-min-height) - 2px);
  border-radius: inherit;
  width: 100%;
  min-width: 0;
  flex: 1 1 auto;
  gap: 6px;
  border: 0;
  background: transparent;
  padding: var(--mar-session-row-padding-block) 10px;
  padding-inline-start: calc(26px + var(--history-item-indent, 0px));
  text-align: left;
  cursor: pointer;
}

.conversation-history-row:has(.history-row-actions) .history-open {
  padding-inline-end: calc(
    var(--mar-session-action-size) + var(--mar-session-action-gap) + var(--mar-session-action-inset)
  );
}

.history-title-row {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 4px;
}

.history-title-row strong {
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.history-open time {
  font-variant-numeric: tabular-nums;
  line-height: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.history-assistant-indicator {
  width: 18px;
  height: 18px;
  flex: none;
}

.history-title-row .history-pin-indicator {
  width: 12px;
  height: 12px;
  flex: none;
}

.history-row-actions {
  position: absolute;
  top: 50%;
  right: var(--mar-session-action-inset);
  display: inline-flex;
  align-items: center;
  transform: translateY(-50%);
}

.history-more-button {
  --mar-ui-action-icon-size: 14px;
  display: inline-grid;
  width: var(--mar-session-action-size);
  height: var(--mar-session-action-size);
  place-items: center;
  border: 0;
  border-radius: var(--mar-radius-control);
  background: transparent;
  color: var(--mar-text-secondary);
  cursor: pointer;
}

.history-more-button:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.conversation-main {
  flex: 1;
  position: relative;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--mar-conversation-canvas);
}

.conversation-draft {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1 1 auto;
  overflow: auto;
}

.conversation-draft :deep(.conversation-entry-page) {
  min-height: 0;
}

.conversation-draft-project-alert,
.snapshot-error-alert {
  inline-size: auto;
  margin: 10px 14px 0;
}

.conversation-empty {
  display: grid;
  min-height: 0;
  flex: 1 1 auto;
  place-items: center;
  align-content: center;
  gap: 10px;
  padding: 24px;
  color: var(--mar-text-secondary);
  text-align: center;
}

.conversation-empty > .mar-icon {
  color: var(--mar-text-secondary);
  font-size: 34px;
}

.conversation-empty h2,
.conversation-empty p {
  margin: 0;
}

.conversation-empty p {
  max-width: 420px;
  line-height: 1.6;
}

.related-files-input {
  display: none;
}

.files-empty {
  display: flex;
  height: 100%;
  min-height: 0;
  overflow: auto;
  padding: 20px;
  color: var(--mar-text-secondary);
  text-align: center;
}

.files-empty p {
  max-width: 220px;
  margin: auto;
  font-size: var(--mar-font-size-meta);
  line-height: 1.6;
}

.files-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
  margin: 10px 12px 0;
}

.files-drop-target {
  position: relative;
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 36px;
  align-items: center;
  justify-content: center;
  gap: 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  padding: 7px 13px;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  line-height: 1.5;
  text-align: center;
  cursor: pointer;
  transition:
    background-color 120ms ease,
    color 120ms ease;
}

/* Fractional zoom rounds borders independently of padding. Keep both strokes out of layout. */
.files-drop-target::after {
  content: '';
  position: absolute;
  inset: 0;
  border: 1px dashed var(--mar-border-medium);
  border-radius: inherit;
  pointer-events: none;
  transition: border-color 120ms ease;
}

.files-drop-target > span {
  text-box: trim-both cap alphabetic;
}
.files-drop-target > .mar-icon {
  flex: none;
  font-size: 18px;
}

.files-drop-target:hover:not(:disabled):not(.active) {
  background: var(--mar-action-hover-overlay);
  color: var(--mar-text-primary);
}

.files-drop-target:hover:not(:disabled):not(.active)::after {
  border-color: var(--mar-border-strong);
}

.files-drop-target.active::after {
  border-width: var(--mar-drop-import-width);
  border-color: var(--mar-drop-indicator);
}

.files-drop-target.active {
  background: var(--mar-fill-soft);
  color: var(--mar-text-primary);
}

.files-drop-target:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.files-list {
  padding: 6px 12px 12px;
}

.files-list:has(> .files-empty) {
  padding: 0;
}

.files-read-state :deep(.mar-read-loading-indicator) {
  display: block;
}

.files-list:has(> .files-read-state) {
  display: flex;
  flex-direction: column;
  padding: 0;
}

.conversation-history {
  height: 100%;
}

/* Reserve Main while the sidebar and the Aside are resizing concurrently. */
@media (min-width: 768px) {
  .conversation-workspace > .workbench-aside:not(.narrow-preview) {
    max-width: calc(100% - var(--main-min-width));
  }
}
.conversation-main[inert] {
  isolation: isolate;
}
.conversation-workspace :deep(.narrow-preview .workbench-aside-resize) {
  display: none;
}
.conversation-workspace :deep(.narrow-preview) {
  position: absolute;
  inset: 0;
  z-index: 1;
  background: var(--mar-ui-bg-panel);
}
@media (max-width: 767px) {
  .conversation-workspace :deep(.workbench-aside) {
    position: fixed;
    inset: var(--mar-sidebar-header-height) 0 0;
    z-index: 7;
    width: 100% !important;
    border: 0;
  }
  .conversation-workspace :deep(.workbench-aside-resize) {
    display: none;
  }
}
</style>

<style scoped src="./conversation-header.css"></style>

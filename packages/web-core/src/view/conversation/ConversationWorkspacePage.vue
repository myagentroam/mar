<script setup lang="ts">
import { type NotificationUnreadKind } from '../../util/notification-unread.js';
import NotificationUnreadBadge from '../session/NotificationUnreadBadge.vue';
import { useRowContextMenu } from '../overlays/row-context-menu.js';
import '../session/session-directory.css';
import './conversation-history.css';
import '../session/session-markers.css';
import { vMarLoading } from '@myagentroam/mar-ui/loading';
import { MarAlert } from '@myagentroam/mar-ui/alert';
import { MarInput } from '@myagentroam/mar-ui/input';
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
import ConversationBranch from './ConversationBranch.vue';
import WorkbenchSidebarResize from '../workbench/WorkbenchSidebarResize.vue';
import WorkbenchSidebarPanel from '../workbench/WorkbenchSidebarPanel.vue';
import { marIcon } from '@myagentroam/mar-ui/icons';
import type {
  Conversation,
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
  matchesFileRevision,
  type ConversationFileTreeNode
} from '../../service/conversation-file-tree-service.js';
import { createConversationFilePreviewService } from '../../service/conversation-file-preview-service.js';
import { projectedFilePath } from '../../service/conversation-file-preview-service.js';
import { createStandaloneFileWindowService } from '../../service/standalone-file-window-service.js';
import { useConversationWaterfall } from '../../service/conversation-waterfall.js';
import { translate } from '../../service/locale-preference-service.js';
import {
  conversationFileForPath,
  type createConversationWorkspaceService
} from '../../service/conversation-workspace-service.js';
import { errorCode } from '../../util/api-error.js';
import type { ConversationItem, ConversationTurn } from '../../model/workbench.js';
import { conversationItemText } from '../../util/conversation-presentation.js';
import { absoluteSessionTime } from '../../util/time-presentation.js';
import '../session/session-list-title.css';
import { errorMessage, filePreviewErrorSummary } from '../../util/error-presentation.js';
import WorkbenchAside from '../workbench/WorkbenchAside.vue';
import { useConversationHtmlPreview } from './conversation-html-preview.js';
import ConversationHtmlBrowser from './ConversationHtmlBrowser.vue';
import BrowserTabLabel from '../workbench/BrowserTabLabel.vue';
import { isHtmlFile, isMarkdownFile } from '../../util/file-preview.js';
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
import PersonalAgentSettingsDialog from './PersonalAgentSettingsDialog.vue';
import ImagePreviewDialogs from './ImagePreviewDialogs.vue';
import WorkspaceTextFilePage from '../workspace/WorkspaceTextFilePage.vue';
import WorkspaceFormatFilePage from '../workspace/WorkspaceFormatFilePage.vue';
import FilePreviewSurface from '../workspace/FilePreviewSurface.vue';

const props = defineProps<{
  readonly automationOwner?: number | undefined;
  readonly automationInvalidation?: AutomationInvalidation | undefined;
  readonly connected?: boolean;
  readonly workspace: ReturnType<typeof createConversationWorkspaceService>;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly mobileViewport: boolean;
  readonly mobileHistoryOpen: boolean;
  readonly sidebarCollapsed: boolean;
  readonly selectConversation: (
    conversation: Pick<ConversationSummary, 'nodeId' | 'id'>,
    initialSnapshot?: ConversationSnapshot
  ) => Promise<void>;
  readonly restoringRoute: boolean;
  readonly clearConversation: () => void;
  readonly conversationUnreadKind: (
    nodeId: string,
    conversationId: string
  ) => NotificationUnreadKind | undefined;
}>();
const historyPanel = ref<InstanceType<typeof WorkbenchSidebarPanel>>();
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
  const file = await resolveFile(path);
  if (!current()) return;
  if (!file) {
    showMessage(translate('presentation.currentFileUnavailable'), 'error');
    return;
  }
  await filePreview.openFile(file);
  if (filePreview.visible.value) toolReview.clear();
}
const emit = defineEmits<{
  schedule: [target: { nodeId: string; id: string; title: string }];
  resizeSidebar: [width: number];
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
    () =>
      !loadingDirectory.value &&
      filter.value.trim() === '' &&
      (props.mobileViewport ? props.mobileHistoryOpen : !props.sidebarCollapsed)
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
const conversationLoadFailed = computed(
  () =>
    props.workspace.watchFailureCode.value !== undefined ||
    (!props.workspace.watchReady.value &&
      openingFailure.value?.key === selectedConversationKey.value)
);
const conversationLoadError = computed(() => {
  const failure =
    props.workspace.watchFailure.value ??
    (openingFailure.value?.key === selectedConversationKey.value
      ? openingFailure.value.error
      : undefined);
  if (failure !== undefined) return conversationErrorMessage(failure);
  const code = props.workspace.watchFailureCode.value;
  return code === undefined ? undefined : conversationErrorMessage(new Error(code));
});
const mutatingConversationKey = ref<string>();
let deletingConversationKey: string | undefined;
const actionConversationKey = ref<string>();
const actionMenuVisible = ref(false);
const hoveredConversationKey = ref<string>();
const focusedConversationKey = ref<string>();
const draftingNewConversation = ref(false);
const entry = createConversationEntryService(props.request, {
  storage: inject(ACCOUNT_STORAGE_KEY, shallowRef(unboundAccountStorage)).value,
  submission: {
    workspace: props.workspace,
    onProjectFallback: () => showMessage(translate('conversations.projectFallback'), 'warning'),
    select: (snapshot) => props.selectConversation(snapshot.conversation, snapshot)
  }
});
const mobileFilesOpen = defineModel<boolean>('mobileFilesOpen', { default: false });
const html = useConversationHtmlPreview({
  conversation: () => props.workspace.snapshot.value?.conversation.id,
  selection: () => selectedConversationKey.value,
  reveal: () => {
    if (props.mobileViewport) {
      closeMobileHistory();
      mobileFilesOpen.value = true;
    }
  }
});

const filesDragging = ref(false);
const uploadingDroppedFiles = ref(false);
const relatedFilesInput = ref<HTMLInputElement>();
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
const assistantVisible = computed(() => {
  const query = filter.value.trim().toLocaleLowerCase();
  return (
    assistantBinding.value?.bound &&
    (!query ||
      (assistant.value && conversationTitle(assistant.value).toLocaleLowerCase().includes(query)))
  );
});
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
  const query = filter.value.trim().toLocaleLowerCase();
  if (query !== '') {
    const order = new Map(
      props.workspace.projects.value.map((project, index) => [project.id, index])
    );
    const rank = (scope: ConversationDirectoryScope) =>
      scope.kind === 'ungrouped' ? order.size + 1 : (order.get(scope.projectId) ?? order.size);
    const loadedRanges = [...props.workspace.ranges.value.values()].filter(
      (range) => range.loaded && !range.stale
    );
    loadedRanges.sort((left, right) => rank(left.scope) - rank(right.scope));
    return loadedRanges.flatMap((range): ConversationHistorySection[] => {
      const { scope } = range;
      const project =
        scope.kind === 'project' ? props.workspace.findProject(scope.projectId) : undefined;
      const items = props.workspace
        .directoryItems(scope)
        .filter(
          (conversation) =>
            !isAssistant(conversation) &&
            conversationTitle(conversation).toLocaleLowerCase().includes(query)
        );
      return items.length === 0
        ? []
        : [
            {
              key: conversationDirectoryScopeKey(scope),
              scope,
              ...(project === undefined ? {} : { project }),
              items,
              expanded: true,
              range
            }
          ];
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
// Cached content can accept local text without admitting actions against an unconfirmed Watch.
const draftEditable = computed(() => {
  const conversation = props.workspace.snapshot.value?.conversation;
  return (
    props.connected !== false &&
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
const filesDropActive = computed(
  () => filesDragging.value && filesWritable.value && !uploadingDroppedFiles.value
);
const readonlyVisible = computed(() => {
  if (props.workspace.selectedConversationId.value === undefined || draftingNewConversation.value)
    return false;
  if (props.workspace.watchFailureCode.value !== undefined) return true;
  return props.workspace.snapshot.value !== undefined && !draftEditable.value;
});
const readonlyReason = computed(() => {
  if (props.workspace.watchFailureCode.value !== undefined) {
    if (!props.workspace.snapshot.value)
      return translate('conversations.initialLoadFailed', {
        reason:
          props.workspace.watchFailureCode.value === 'NODE_OFFLINE'
            ? translate('conversations.nodeOffline')
            : (conversationLoadError.value ?? translate('conversations.watchFailed'))
      });
    return translate('conversations.watchUnavailableReadonly');
  }
  return translate('conversations.readonly');
});
const pagedFiles = computed(() => props.workspace.snapshot.value?.fileListing === 'paged');
const filePages = useConversationFilePages({
  target: () => (pagedFiles.value ? selectedConversationKey.value : undefined),
  publication: () => props.workspace.snapshot.value?.files,
  visible: () => !draftingNewConversation.value && (!props.mobileViewport || mobileFilesOpen.value),
  expanded: fileDirectoryExpanded,
  read: (query, signal) => props.workspace.readFilePage(query, signal)
});
const fileTree = computed(() =>
  pagedFiles.value
    ? filePages.root.value
    : buildConversationFileTree(props.workspace.snapshot.value?.files ?? [])
);
function linkedPath(path: string) {
  const normalized = path.replaceAll('\\', '/');
  if (normalized.startsWith('/') && !/^\/workspace\/(?:files|inbox|output)\//u.test(normalized))
    return;
  const relative = normalized.replace(/^\/workspace\//u, '');
  if (relative.split('/').some((part) => !part || part === '.' || part === '..')) return;
  return relative;
}
async function resolveFile(path: string) {
  if (!pagedFiles.value)
    return conversationFileForPath(props.workspace.snapshot.value?.files ?? [], path);
  const relative = linkedPath(path);
  if (relative) return filePages.lookup(relative).catch(() => undefined);
}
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
const conversationScrollService = createConversationScrollService();
const conversationImages = createConversationImageService(props.workspace.selectedNodeId, {
  sourceUrl: ({ nodeId, runId, imageSelector }) => {
    const conversationId = props.workspace.selectedConversationId.value;
    if (conversationId === undefined) return undefined;
    return `/api/nodes/${encodeURIComponent(nodeId)}/conversations/${encodeURIComponent(conversationId)}/runs/${encodeURIComponent(runId)}/images/${encodeURIComponent(imageSelector)}`;
  }
});
const filePage = ref<{ focus(): void }>();
const fileSurface = ref<InstanceType<typeof FilePreviewSurface>>();
let closingFileSurface = false;
const filePreview = createConversationFilePreviewService({
  source: props.workspace,
  onDownloadError: (failure) => showMessage(conversationErrorMessage(failure), 'error', failure)
});
watch(
  filePreview.file,
  (file) => {
    if (file && closingFileSurface) fileSurface.value?.cancelClose();
  },
  { flush: 'sync' }
);
const filePreviewError = computed(() =>
  filePreview.error.value === undefined
    ? undefined
    : filePreviewErrorSummary(filePreview.error.value, filePreview.file.value?.relativePath ?? '')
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

function handleConversationScroll(): void {
  conversationScrollService.handleScroll(() => {
    if (props.workspace.olderHistoryError.value === undefined) void loadOlderConversationHistory();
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

async function loadOlderConversationHistory(): Promise<void> {
  const restoreAnchor = conversationScrollService.capturePrependAnchor();
  const target = selectedConversationKey.value;
  await props.workspace.loadOlderHistory();
  await nextTick();
  if (
    target === selectedConversationKey.value &&
    props.workspace.olderHistoryError.value === undefined
  )
    restoreAnchor();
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
        type: 'warning',
        confirmButtonText: action,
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
  // A search covers all loaded ranges, not just the current matches. Refresh
  // those prefixes without fetching any new project or conversation pages.
  const searching = filter.value.trim() !== '';
  const loaded = [...props.workspace.ranges.value.values()].filter((range) => range.loaded);
  const visibleProjects = loaded.filter(
    ({ scope }) =>
      scope.kind === 'project' &&
      (searching || (projectDirectoryExpanded.value && projectExpanded(scope.projectId)))
  );
  if (refresh) props.workspace.invalidateHistory();
  props.workspace.refreshPersonalAgent();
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
    if (searching ? ungroupedRange.value?.loaded : ungroupedExpanded.value && showUngrouped.value)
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
    entry.resume();
    draftingNewConversation.value = true;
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
  if (initial) await openConversation(initial, false);
  else {
    entry.resume();
    entry.setProjectTarget(null);
    draftingNewConversation.value = true;
  }
}

function scheduleVisibleDirectoryRefresh(): void {
  void nextTick(advanceVisibleWaterfall);
}

async function openConversation(
  conversation: Pick<ConversationSummary, 'nodeId' | 'id'>,
  closePanels = true
): Promise<void> {
  const key = conversationKey(conversation);
  if (openingConversationKey.value === key) return;
  const sequence = ++openingConversationSequence;
  openingConversationKey.value = key;
  // Keep the inline error mounted during an explicit retry, even with a cached timeline.
  if (openingFailure.value?.key !== key) openingFailure.value = undefined;
  entry.suspend();
  draftingNewConversation.value = false;
  if (closePanels) closeMobilePanels();
  try {
    await props.selectConversation(conversation);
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
  void openConversation({ nodeId, id }, false);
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
  draftingNewConversation.value = true;
  props.clearConversation();
  closeMobilePanels();
}

function firstMessageStarted(): void {
  draftingNewConversation.value = false;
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
        icon: marIcon('warning'),
        type: 'warning',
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
        icon: marIcon('warning'),
        type: 'warning',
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

const contextMenus = useRowContextMenu();

function conversationActionsVisible(key: string): boolean {
  return (
    props.mobileViewport ||
    contextMenus.isPending(key) ||
    hoveredConversationKey.value === key ||
    focusedConversationKey.value === key ||
    (actionMenuVisible.value && actionConversationKey.value === key)
  );
}

function clearConversationFocus(event: FocusEvent): void {
  const target = event.currentTarget;
  if (
    target instanceof HTMLElement &&
    event.relatedTarget instanceof Node &&
    target.contains(event.relatedTarget)
  )
    return;
  focusedConversationKey.value = undefined;
}

function openConversationFromList(conversation: Conversation): void {
  // Search can expose the current chat even when its normal branch is collapsed.
  if (!isAssistant(conversation)) expandHistoryBranch(conversation.projectId);
  void openConversation(conversation);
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
        ...(fork ? {} : { icon: marIcon('warning'), type: 'warning' as const }),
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
      if (selectedConversationKey.value === key) composer.value?.restoreMessage(text);
    }
  } catch (error) {
    showMessage(conversationErrorMessage(error), 'error', error);
  } finally {
    historyPending.value = false;
  }
}

function updateFilesDropTarget(event: DragEvent): void {
  filesDragging.value =
    filesWritable.value && !uploadingDroppedFiles.value && dragContainsFiles(event);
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
  if (!filesWritable.value || uploadingDroppedFiles.value) return;
  await uploadRelatedFiles(event.dataTransfer?.files ?? []);
}

// A pending picker, confirmation or batch belongs to one selection and subscription.
function fileOperation() {
  const epoch = fileSelectionEpoch;
  const watchId = props.workspace.selectedWatchId();
  return {
    key: JSON.stringify([selectedConversationKey.value, watchId]),
    current: () =>
      epoch === fileSelectionEpoch &&
      !relatedFilesController.signal.aborted &&
      watchId === props.workspace.selectedWatchId(),
    selected: () => epoch === fileSelectionEpoch
  };
}
const filePicker = computed(() => {
  const { key, current } = fileOperation();
  return {
    key,
    change(event: Event) {
      if (!current()) return;
      const input = event.target as HTMLInputElement;
      const files = Array.from(input.files ?? []);
      input.value = '';
      void uploadRelatedFiles(files);
    }
  };
});

function chooseRelatedFiles(): void {
  if (!filesWritable.value || uploadingDroppedFiles.value) return;
  relatedFilesInput.value?.click();
}

async function uploadRelatedFiles(selectedFiles: Iterable<File>): Promise<void> {
  if (!filesWritable.value || uploadingDroppedFiles.value) return;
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
        icon: marIcon('warning'),
        type: 'warning',
        confirmButtonType: 'danger',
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
    if (folder) {
      const preview = filePreview.file.value;
      await props.workspace.deleteDirectory(name, node.directoryRevision!);
      if (!current()) return;
      if (
        preview?.relativePath.startsWith(name + '/') &&
        matchesFileRevision(preview, filePreview.file.value)
      )
        filePreview.close();
    } else {
      await props.workspace.deleteFile(node.file);
      if (!current()) return;
      if (matchesFileRevision(node.file, filePreview.file.value)) filePreview.close();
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

let linkSequence = 0;
async function previewHtmlSource() {
  const file = filePreview.file.value;
  if (!file) return;
  const sequence = ++linkSequence;
  await dismissFilePreview();
  if (sequence === linkSequence && !filePreview.visible.value) html.open(file);
}
async function openLinkedFile(
  path: string,
  line: number | undefined,
  column: number | undefined,
  external: boolean
): Promise<void> {
  const { current } = fileOperation();
  const sequence = external ? linkSequence : ++linkSequence;
  const file = await resolveFile(path);
  if (!current() || file === undefined || (!external && sequence !== linkSequence)) return;
  if (external) {
    const nodeId = props.workspace.selectedNodeId.value;
    const conversationId = props.workspace.selectedConversationId.value;
    if (nodeId === undefined || conversationId === undefined) return;
    const parameters = new URLSearchParams({
      standaloneFile: '1',
      source: 'conversation',
      nodeId,
      workspaceId: conversationId,
      conversationId,
      fileId: file.id,
      path: projectedFilePath(file),
      mimeType: file.mimeType,
      size: String(file.size)
    });
    if (line !== undefined) parameters.set('line', String(line));
    if (column !== undefined) parameters.set('column', String(column));
    standaloneFileWindow.open(`/console?${parameters.toString()}`);
    return;
  }
  if (html.open(file)) {
    if (filePreview.visible.value) void dismissFilePreview();
    return;
  }
  void filePreview.openFile(file, line, column);
}

function markdownResourceUrl(path: string): string {
  const relative = linkedPath(path);
  const file = pagedFiles.value
    ? relative && filePages.image(relative)
    : conversationFileForPath(props.workspace.snapshot.value?.files ?? [], path);
  return !file ? '' : `${props.workspace.contentUrl(file)}?revision=${file.updatedAt}-${file.size}`;
}

function closePreview(): void {
  filePreview.close();
  conversationImages.previewOpen.value = false;
  conversationImages.preview.value = undefined;
}

async function dismissFilePreview(): Promise<void> {
  const surface = fileSurface.value;
  if (!surface || closingFileSurface) return;
  closingFileSurface = true;
  try {
    if ((await surface.close()) && fileSurface.value === surface) filePreview.close();
  } finally {
    closingFileSurface = false;
  }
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
    props.clearConversation();
    // A directory push may confirm our deletion before the HTTP response.
    if (deletingConversationKey === conversationKey({ nodeId, id: previous })) {
      entry.resume();
      draftingNewConversation.value = true;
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
    closePreview();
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
watch(selectedConversationKey, toolReview.clear);
watch(timelineTurns, (turns) => conversationImages.retain(turns), { immediate: true });
watch(selectedConversationKey, () => {
  expandedFileDirectories.value = new Set();
  conversationScrollService.following.value = true;
  void conversationScrollService.scrollToLatestAfterLayout();
});
watch(
  () => props.workspace.snapshot.value,
  () => {
    if (conversationScrollService.following.value)
      void conversationScrollService.scrollToLatestAfterLayout();
  },
  { flush: 'post' }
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
  isOpen: () => props.mobileViewport && (props.mobileHistoryOpen || mobileFilesOpen.value),
  regions: () => [
    document.getElementById(
      props.mobileHistoryOpen ? 'conversation-pane-history' : 'conversation-pane-files'
    ),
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
    if (connected && previous === false) void loadDirectory(true);
  }
);
onMounted(loadDirectory);
onBeforeUnmount(() => {
  directorySequence++;
  relatedFilesController.abort();
  conversationResizeObserver?.disconnect();
  filePreview.dispose();
});
const history = computed<WindowHistory>(() => {
  const { workspace } = props;
  return {
    contextKey: selectedConversationKey.value,
    historyPruned: workspace.historyPruned.value,
    hasOlder: workspace.historyNextCursor.value !== null,
    initialLoadFailed: conversationLoadFailed.value,
    initialError: conversationLoadError.value,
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
    turns: timelineTurns.value,
    workspaceRoot: undefined,
    loading: historyPending.value || !!deciding.value,
    onDecideApproval: decideApproval,
    initialRenderVersion: 0,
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
  <section :class="['conversation-workspace', { 'history-collapsed': sidebarCollapsed }]">
    <Transition name="mobile-surface-scrim">
      <button
        v-if="mobileViewport && (mobileHistoryOpen || mobileFilesOpen)"
        class="conversation-scrim"
        type="button"
        :aria-label="
          mobileHistoryOpen
            ? translate('conversations.closeHistory')
            : translate('conversations.closeFiles')
        "
        @click="closeMobilePanels"
      ></button>
    </Transition>

    <WorkbenchSidebarPanel
      ref="historyPanel"
      id="conversation-pane-history"
      :collapsed="sidebarCollapsed"
      tabindex="-1"
      class="conversation-history mar-session-directory"
      :class="{ 'mobile-open': mobileViewport && mobileHistoryOpen }"
      :inert="mobileViewport ? !mobileHistoryOpen : sidebarCollapsed"
      :aria-label="translate('conversations.historyTitle')"
    >
      <header class="mar-sidebar-heading session-heading history-header">
        <div class="session-heading-meta">
          <h2>{{ translate('conversations.historyTitle') }}</h2>
        </div>
      </header>
      <div class="history-controls">
        <div class="history-search-row mar-session-control-row">
          <MarInput
            v-model="filter"
            prefix-icon="search"
            clearable
            class="mar-quick-filter"
            :placeholder="translate('conversations.searchHistory')"
            :aria-label="translate('conversations.searchHistory')"
            :clear-icon="marIcon('clear-input')"
          />
          <MarButton
            v-tooltip="translate('conversations.refreshHistory')"
            class="history-refresh-button mar-icon-action mar-workbench-action"
            :aria-label="translate('conversations.refreshHistory')"
            :disabled="loadingDirectory"
            :loading="workspace.loadingProjects.value || ungroupedRange?.loading === true"
            :aria-busy="workspace.loadingProjects.value || ungroupedRange?.loading === true"
            :icon="marIcon('refresh')"
            text
            @click="loadDirectory(true)"
          />
        </div>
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
          class="conversation-history-row personal-agent-row"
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
          <section v-if="group.key === 'projects'" class="conversation-project-directory">
            <header class="conversation-project-directory-heading">
              <button
                v-if="!filter.trim()"
                class="conversation-project-directory-toggle"
                type="button"
                :aria-expanded="projectDirectoryExpanded"
                @click="toggleProjectDirectory"
              >
                <MarIcon name="chevron-right" class="history-chevron" />
                <strong>{{ translate('conversations.projectsTitle') }}</strong>
              </button>
              <h3 v-else>{{ translate('conversations.projectsTitle') }}</h3>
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
                        v-if="section.project && section.project.pinnedAt !== null"
                        name="pin"
                        class="history-pin-indicator"
                        role="img"
                        aria-hidden="false"
                        :aria-label="translate('conversations.pinnedLabel')"
                      />
                      <strong>{{ section.project?.name ?? section.scope.projectId }}</strong>
                    </button>
                    <h3 v-else tabindex="-1">
                      <MarIcon
                        v-if="section.project && section.project.pinnedAt !== null"
                        name="pin"
                        class="history-pin-indicator"
                        role="img"
                        aria-hidden="false"
                        :aria-label="translate('conversations.pinnedLabel')"
                      />
                      <strong>{{ section.project?.name ?? section.scope.projectId }}</strong>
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
                          <MarDropdownItem @click="renameProject(section.project!)">
                            <MarIcon name="edit" />{{ translate('conversations.renameProject') }}
                          </MarDropdownItem>
                          <MarDropdownItem divided @click="deleteProject(section.project!)">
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
                    <strong>{{ translate('conversations.ungroupedTitle') }}</strong>
                  </button>
                  <h3 v-else>{{ translate('conversations.ungroupedTitle') }}</h3>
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
                      class="mar-session-reorder-item conversation-history-row"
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
                          <NotificationUnreadBadge
                            class="history-unread-label"
                            :kind="conversationUnreadKind(conversation.nodeId, conversation.id)"
                          />
                          <strong>{{ conversationTitle(conversation) }}</strong>
                        </span>
                        <time
                          class="mar-session-list-meta"
                          :datetime="new Date(conversation.lastActivityAt).toISOString()"
                          >{{
                            translate('presentation.lastActivity', {
                              value: absoluteSessionTime(conversation.lastActivityAt)
                            })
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
                          <MarDropdownMenu>
                            <MarDropdownItem
                              v-if="assistantBinding"
                              @click="changeAssistant(conversation)"
                            >
                              <MarIcon
                                :name="
                                  isAssistant(conversation) ? 'agent-session-off' : 'agent-session'
                                "
                              />
                              {{
                                translate(
                                  isAssistant(conversation)
                                    ? 'conversations.unsetAssistant'
                                    : 'conversations.setAssistant'
                                )
                              }}</MarDropdownItem
                            >
                            <MarDropdownItem
                              v-if="
                                isAssistant(conversation) &&
                                assistantBinding?.bound &&
                                assistantBinding.autoPreferenceSupported
                              "
                              icon="agent-settings"
                              @click="settingsTarget = conversation"
                            >
                              {{ translate('conversations.assistantSettings') }}
                            </MarDropdownItem>
                            <MarDropdownItem
                              v-if="!isAssistant(conversation)"
                              @click="
                                setConversationPinned(conversation, conversation.pinnedAt === null)
                              "
                            >
                              <MarIcon :name="conversation.pinnedAt === null ? 'pin' : 'pin-off'" />
                              {{
                                translate(
                                  conversation.pinnedAt === null
                                    ? 'conversations.pin'
                                    : 'conversations.unpin'
                                )
                              }}
                            </MarDropdownItem>
                            <template v-if="pins.canMove(conversation)"
                              ><MarDropdownItem
                                :disabled="!pins.canMove(section.items[chatIndex - 1])"
                                @click="
                                  pins.move(conversation, section.items[chatIndex - 1], 'before')
                                "
                                ><MarIcon name="chevron-up" />{{
                                  translate('generated.workspaceSessionList.moveUp')
                                }}</MarDropdownItem
                              ><MarDropdownItem
                                :disabled="!pins.canMove(section.items[chatIndex + 1])"
                                @click="
                                  pins.move(conversation, section.items[chatIndex + 1], 'after')
                                "
                                ><MarIcon name="chevron-down" />{{
                                  translate('generated.workspaceSessionList.moveDown')
                                }}</MarDropdownItem
                              ></template
                            >
                            <MarDropdownItem
                              @click="
                                emit('schedule', {
                                  nodeId: conversation.nodeId,
                                  id: conversation.id,
                                  title: conversationTitle(conversation)
                                })
                              "
                            >
                              <MarIcon name="automation" />{{
                                translate('generated.automation.chatTitle')
                              }}
                            </MarDropdownItem>
                            <MarDropdownItem @click="editConversationTitle(conversation)"
                              ><MarIcon name="edit" />{{
                                translate('conversations.editTitle')
                              }}</MarDropdownItem
                            >
                            <MarDropdownItem
                              v-if="conversation.projectId !== null"
                              @click="moveConversationToProject(conversation, null)"
                            >
                              <MarIcon name="folder" />{{
                                translate('conversations.moveToUngrouped')
                              }}
                            </MarDropdownItem>
                            <MarDropdown submenu :persistent="false">
                              <MarDropdownItem icon="folder">{{
                                translate('conversations.moveToProject')
                              }}</MarDropdownItem>
                              <template #dropdown>
                                <MarDropdownMenu>
                                  <MarDropdownItem
                                    v-for="project in workspace.projects.value.filter(
                                      (candidate) => candidate.id !== conversation.projectId
                                    )"
                                    :key="project.id"
                                    @click="moveConversationToProject(conversation, project.id)"
                                    ><MarIcon name="folder" /><span
                                      class="conversation-move-target"
                                      >{{ project.name }}</span
                                    ></MarDropdownItem
                                  >
                                  <MarDropdownItem @click="createProjectFromHistory(conversation)">
                                    <MarIcon name="project-add" />{{
                                      translate('conversations.newProject')
                                    }}
                                  </MarDropdownItem>
                                </MarDropdownMenu>
                              </template>
                            </MarDropdown>
                            <MarDropdownItem divided @click="deleteConversation(conversation)"
                              ><MarIcon name="delete" />{{
                                translate('conversations.delete')
                              }}</MarDropdownItem
                            >
                          </MarDropdownMenu>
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
                      <span
                        v-if="section.range.loading"
                        role="status"
                        :aria-label="translate('common.loading')"
                        ><MarBusyIndicator class="mar-read-loading-indicator"
                      /></span>
                      <MarButton
                        v-if="section.range.error !== undefined && !section.range.loading"
                        link
                        @click="retryWaterfallMarker(section.key)"
                        >{{ translate('common.loadFailedRetry') }}</MarButton
                      >
                    </div>
                  </div></ConversationBranch
                >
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
                <span
                  v-if="section.range.loading"
                  role="status"
                  :aria-label="translate('common.loading')"
                  ><MarBusyIndicator class="mar-read-loading-indicator"
                /></span>
                <MarButton
                  v-if="section.range.error !== undefined && !section.range.loading"
                  link
                  @click="retryWaterfallMarker(section.key)"
                  >{{ translate('common.loadFailedRetry') }}</MarButton
                >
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
              <span
                v-if="workspace.loadingProjects.value || workspace.loadingMoreProjects.value"
                role="status"
                :aria-label="translate('common.loading')"
                ><MarBusyIndicator class="mar-read-loading-indicator"
              /></span>
              <MarButton
                v-if="
                  workspace.projectsError.value &&
                  !workspace.loadingProjects.value &&
                  !workspace.loadingMoreProjects.value
                "
                link
                @click="retryWaterfallMarker('projects')"
                >{{ translate('common.loadFailedRetry') }}</MarButton
              >
            </div>
          </ConversationBranch>
        </template>
        <div
          v-if="filter.trim() && !assistantVisible && historySections.length === 0"
          class="history-empty-text"
        >
          {{ translate('conversations.noLoadedHistoryMatches') }}
        </div>
        <p v-if="filter.trim()" class="history-filter-note">
          {{ translate('conversations.filterLoadedOnly') }}
        </p>
      </div>
    </WorkbenchSidebarPanel>
    <WorkbenchSidebarResize
      v-if="!mobileViewport && !sidebarCollapsed"
      :target="historyPanel?.element"
      sidebar-id="conversation-pane-history"
      gesture-key="conversations"
      @resize="emit('resizeSidebar', $event)"
    />

    <main
      id="conversation-pane-conversation"
      class="conversation-main"
      :inert="mobileViewport && (mobileHistoryOpen || mobileFilesOpen)"
    >
      <MarAlert
        v-if="workspace.snapshot.value?.error"
        class="snapshot-error-alert"
        :closable="false"
        show-icon
        type="error"
        :title="conversationErrorMessage(workspace.snapshot.value.error)"
        ><template #icon><MarIcon name="error" /></template
      ></MarAlert>
      <MarAlert
        v-if="readonlyVisible"
        class="readonly-alert"
        :closable="false"
        show-icon
        type="warning"
        :title="readonlyReason"
        ><template #icon><MarIcon name="warning" /></template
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
        :connected="connected"
        ref="composer"
        :key="selectedConversationKey"
        :workspace="workspace"
        :mobile-viewport="mobileViewport"
        :readonly="!draftEditable || historyPending"
        :readonly-reason="readonlyReason"
        :template-change-blocked="historyPending || uploadingDroppedFiles"
      />
    </main>

    <WorkbenchAside
      class="conversation-files"
      tabindex="-1"
      :inert="mobileViewport && !mobileFilesOpen"
      :class="{ 'mobile-open': mobileViewport && mobileFilesOpen }"
      id="conversation-pane-files"
      :mobile="mobileViewport"
      :state="{
        tools: html.target.value ? ['files', 'node-browser'] : ['files'],
        browserOpen: !!html.target.value,
        sessions: [],
        active: {
          kind: 'tool',
          id: html.active.value && html.target.value ? 'node-browser' : 'files'
        }
      }"
      :tools="[
        { id: 'files', label: translate('conversations.filesTitle') },
        { id: 'node-browser', label: html.label.value.label }
      ]"
      @select-local-tool="html.active.value = $event === 'node-browser'"
      @close-local-tool="html.close"
      :sessions="[]"
      :tab-label="translate('generated.workbenchAside.tabs')"
      :close-label="(title) => translate('generated.workbenchAside.close', { value0: title })"
      :resize-label="translate('generated.workbenchAside.resize')"
      :close-surface-label="translate('workbench.closeWorkspaceTools')"
      mode="compact"
      @close-surface="mobileFilesOpen = false"
    >
      <template #browserLabel>
        <BrowserTabLabel v-bind="html.label.value" />
      </template>
      <template #actions>
        <MarButton
          v-if="selectedSummary && !html.active.value"
          v-tooltip="translate('conversations.refreshFiles')"
          class="mar-icon-action mar-workbench-action"
          :aria-label="translate('conversations.refreshFiles')"
          :disabled="
            !interactionReady ||
            deletingFiles ||
            refreshingFiles ||
            filePages.page('')?.loading === true
          "
          :loading="refreshingFiles"
          :aria-busy="refreshingFiles"
          :icon="marIcon('refresh')"
          text
          @click="refreshFiles"
        />
      </template>
      <template #tool="{ tool, visible }">
        <ConversationHtmlBrowser
          :visible="visible && (!mobileViewport || mobileFilesOpen)"
          :ref="html.browser"
          v-if="tool === 'node-browser' && html.target.value"
          :key="html.key.value"
          :file="html.target.value"
          :resolve="resolveFile"
          :read="workspace.readFile"
          @presentation="html.present"
        />
        <section
          v-else-if="tool === 'files'"
          class="conversation-files-content"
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
              :disabled="!filesWritable || uploadingDroppedFiles"
              @change="filePicker.change"
            />
            <button
              class="files-drop-target"
              :class="{ active: filesDropActive, disabled: !filesWritable }"
              :aria-disabled="!filesWritable"
              type="button"
              :disabled="!filesWritable || uploadingDroppedFiles"
              @click="chooseRelatedFiles"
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
            <div v-mar-loading:region="uploadingDroppedFiles" class="files-list">
              <p v-if="!workspace.snapshot.value && waitingForSnapshot" role="status">
                <MarIcon name="loading-action" />
                {{ translate('generated.workspaceInspector.loading') }}
              </p>
              <p
                v-else-if="
                  fileTree.length === 0 &&
                  !filePages.page('')?.loading &&
                  !filePages.page('')?.error &&
                  workspace.snapshot.value
                "
              >
                {{ translate('conversations.noFiles') }}
              </p>
              <ConversationFileTree
                v-else
                :key="selectedConversationKey"
                :nodes="fileTree"
                :pages="pagedFiles ? filePages : undefined"
                :directory-expanded="fileDirectoryExpanded"
                :directory-label="fileDirectoryActionLabel"
                :toggle-directory="toggleFileDirectory"
                :open-file="filePreview.openFile"
                :delete-branch="deleteBranch"
                :delete-disabled="!filesWritable || deletingFiles"
              />
            </div>
          </template>
          <div v-else class="files-draft-empty">
            <p>{{ translate('conversations.filesAvailableAfterCreate') }}</p>
          </div>
        </section></template
      ></WorkbenchAside
    >

    <Teleport to="body">
      <ToolChangeReviewWindow
        :quote-target="composer?.quoteTarget"
        :review="toolReview"
        @open-source="openChangeSourceFile"
        @error="showMessage(conversationErrorMessage($event), 'error', $event)"
      />
      <PersonalAgentSettingsDialog
        v-if="settingsTarget && assistantBinding?.bound && assistantBinding.autoPreferenceSupported"
        :key="assistantBinding.revision + ':' + assistantBinding.autoRevision"
        :auto-handle="assistantBinding.autoHandle"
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
      <FilePreviewSurface
        v-if="filePreview.visible.value && filePreview.content.value"
        ref="fileSurface"
        :overlay="true"
        :label="
          translate('generated.filePreviewDialog.filePreview', {
            value0: filePreview.content.value.path
          })
        "
        @focus="filePage?.focus()"
        @close="dismissFilePreview"
      >
        <WorkspaceTextFilePage
          :quote-target="composer?.quoteTarget"
          ref="filePage"
          v-if="
            filePreview.visible.value &&
            filePreview.content.value &&
            filePreview.kind.value === 'text'
          "
          :downloading="filePreview.downloading.value"
          :file="filePreview.content.value"
          :loading="filePreview.loading.value"
          :load-error="filePreviewError"
          @reload="filePreview.retry"
          :fullscreen="true"
          :contained="true"
          :kind="filePreview.kind.value"
          :html="isHtmlFile(filePreview.content.value.path)"
          @open-html-preview="previewHtmlSource"
          :render-markdown="
            filePreview.content.value.encoding === 'utf-8' &&
            isMarkdownFile(filePreview.content.value.path)
          "
          :markdown-resource-url="markdownResourceUrl"
          :target-line="filePreview.targetLine.value"
          :target-column="filePreview.targetColumn.value"
          :write-enabled="false"
          @close="dismissFilePreview"
          @quoted="dismissFilePreview"
          @download="filePreview.download"
          @open-markdown-file="
            (path, external) => openLinkedFile(path, undefined, undefined, external)
          "
        />
        <WorkspaceFormatFilePage
          ref="filePage"
          v-else-if="filePreview.visible.value && filePreview.content.value"
          :content-url="filePreview.contentUrl.value"
          :downloading="filePreview.downloading.value"
          :file="filePreview.content.value"
          :loading="filePreview.loading.value"
          :load-error="filePreviewError"
          @reload="filePreview.retry"
          :fullscreen="true"
          :contained="true"
          :kind="filePreview.kind.value"
          @close="dismissFilePreview"
          @download="filePreview.download"
        />
      </FilePreviewSurface>
    </Teleport>
  </section>
</template>

<style scoped>
.conversation-workspace {
  position: relative;
  display: grid;
  min-width: 0;
  min-height: 0;
  flex: 1 1 auto;
  grid-template-columns: minmax(420px, 1fr) minmax(260px, 318px);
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

.conversation-files-content {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
}

.pane-header {
  display: flex;
  min-height: 68px;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border-bottom: 1px solid var(--mar-border-subtle);
  padding: 12px 16px;
}

.pane-header span {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

.pane-header h1,
.pane-header h2 {
  margin: 3px 0 0;
  overflow: hidden;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-title);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.history-header {
  justify-content: flex-start;
  padding-inline: 12px;
}

.history-controls {
  display: grid;
  gap: 8px;
  padding: 0 12px 3px;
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

.history-filter-note {
  margin: 0;
  padding: 0.5rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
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
  padding-inline-start: calc(11px + var(--history-item-indent, 0px));
  text-align: start;
}

.history-list article {
  position: relative;
  display: flex;
  align-items: center;
  border: 1px solid transparent;
  border-radius: 8px;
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
  width: 100%;
  min-width: 0;
  flex: 1 1 auto;
  gap: 3px;
  border: 0;
  background: transparent;
  padding: 6px 10px;
  padding-inline-start: calc(10px + var(--history-item-indent, 0px));
  text-align: left;
  cursor: pointer;
}

.conversation-history-row:has(.history-row-actions) .history-open {
  padding-inline-end: 34px;
}

.history-title-row {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 5px;
}

.history-title-row strong {
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.history-open time {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.history-assistant-indicator {
  width: 18px;
  height: 18px;
  flex: none;
}

.history-pin-indicator {
  width: 14px;
  height: 14px;
  flex: none;
}

.history-row-actions {
  position: absolute;
  top: 50%;
  right: 5px;
  display: inline-flex;
  align-items: center;
  transform: translateY(-50%);
}

.history-more-button {
  --mar-ui-action-icon-size: 14px;
  display: inline-grid;
  width: 24px;
  height: 24px;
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

:global(.session-action-menu .mar-ui-dropdown-item) {
  gap: 0.4rem;
}

.conversation-main {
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
.readonly-alert,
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

.files-draft-empty {
  padding: 20px;
  color: var(--mar-text-secondary);
  text-align: center;
}

.files-draft-empty p {
  max-width: 220px;
  margin: 0;
  font-size: var(--mar-font-size-meta);
  line-height: 1.6;
}

.files-drop-target {
  display: flex;
  width: calc(100% - 24px);
  min-height: 54px;
  align-items: center;
  gap: 8px;
  margin: 10px 12px 0;
  border: 1px dashed var(--mar-border-medium);
  border-radius: 8px;
  background: transparent;
  padding: 10px 12px;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  line-height: 1.45;
  text-align: left;
  cursor: pointer;
  transition:
    border-color 120ms ease,
    background-color 120ms ease,
    color 120ms ease;
}

.files-drop-target > .mar-icon {
  flex: none;
  font-size: 18px;
}

.files-drop-target:hover:not(:disabled):not(.active) {
  border-color: var(--mar-border-strong);
  background: var(--mar-action-hover-overlay);
  color: var(--mar-text-primary);
}

.files-drop-target.active {
  border-color: var(--mar-drop-indicator);
  background: var(--mar-fill-soft);
  color: var(--mar-text-primary);
}

.files-drop-target.disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.files-list {
  padding: 6px 12px 12px;
}

.files-list p {
  margin: 0;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}

.conversation-scrim {
  display: none;
}

@media (max-width: 1023px) {
  .conversation-workspace {
    grid-template-columns: minmax(360px, 1fr) 250px;
  }
}

@media (max-width: 767px) {
  .conversation-workspace {
    display: flex;
  }

  .conversation-scrim {
    position: fixed;
    z-index: 11;
    inset: var(--mar-sidebar-header-height) 0 0;
    display: block;
    border: 0;
    background: var(--mar-overlay-scrim);
    cursor: pointer;
  }

  .conversation-main {
    width: 100%;
    flex: 1 1 auto;
    border: 0;
  }

  .conversation-history,
  .conversation-files {
    position: fixed;
    z-index: 12;
    inset: var(--mar-sidebar-header-height) auto 0 0;
    width: min(300px, calc(100vw - 48px));
    flex: none;
    border: 0;
    border-right: 1px solid var(--mar-border-subtle);
    box-shadow: 0 8px 24px var(--mar-shadow-medium);
    transform: translateX(-100%);
    visibility: hidden;
    pointer-events: none;
    transition:
      transform 0.16s ease,
      visibility 0.16s step-end;
  }

  .conversation-history.mobile-open,
  .conversation-files.mobile-open {
    transform: translateX(0);
    visibility: visible;
    pointer-events: auto;
    transition:
      transform 0.16s ease,
      visibility 0s;
  }
}

@media (prefers-reduced-motion: reduce) {
  .conversation-history,
  .conversation-files {
    transition: none;
  }
}
</style>

<style scoped>
@media (max-width: 767px) {
  .conversation-scrim {
    transition: opacity var(--mar-motion-duration-collapse) var(--mar-motion-easing-collapse);
  }
  .mobile-surface-scrim-enter-from,
  .mobile-surface-scrim-leave-to {
    opacity: 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  .conversation-history,
  .conversation-files,
  .conversation-scrim {
    transition: none;
  }
}
</style>

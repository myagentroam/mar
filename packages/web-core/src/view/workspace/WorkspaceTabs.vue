<script setup lang="ts">
// Owns the tab strip's interactions; the workbench owns tab selection, order and persistence.
import { type NotificationUnreadKind, unreadLabelKey } from '../../util/notification-unread.js';
import NotificationUnreadBadge from '../session/NotificationUnreadBadge.vue';
import { closeTabKeys, shortcutTooltip } from '../../service/console-shortcut-keys.js';
import '../session/session-markers.css';
import {
  MarDropdown,
  MarDropdownMenu,
  MarDropdownItem,
  type MarDropdownInstance
} from '@myagentroam/mar-ui/dropdown';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import type { WorkspaceTab } from '../../model/workbench.js';
import { draftTab, type WorkbenchTab } from '../../service/workbench-tab-collection.js';
import { translate } from '../../service/locale-preference-service.js';
import { consoleKeyboardShortcutService } from '../../service/console-keyboard-shortcut-service.js';
import { createMobileLayerHistoryService } from '../../service/mobile-layer-history-service.js';
import { readContextMenuTrigger } from '../overlays/row-context-menu.js';
import { isSupportContextMenu, preventNativeContextMenu } from '../../util/context-menu.js';

const props = defineProps<{
  readonly placement: 'header' | 'body';
  readonly tabs: readonly WorkbenchTab[];
  readonly activeTabId: string | undefined;
  readonly emptyLabel?: string;
  readonly emptyContext?: string;
  readonly nodeLabel: (tab: WorkspaceTab) => string;
  readonly directAvailable: (nodeId: string) => boolean;
  readonly directDescription: (nodeId: string) => string | undefined;
  readonly conversationUnread?: (node: string, id: string) => NotificationUnreadKind | undefined;
  readonly conversationRunning?: (node: string, id: string) => boolean;
  readonly runActivity: (nodeId: string, workspaceId: string) => 'running' | undefined;
  readonly unreadKind: (nodeId: string, workspaceId: string) => NotificationUnreadKind | undefined;
}>();

const emit = defineEmits<{
  activate: [tab: WorkbenchTab];
  close: [tab: WorkbenchTab];
  closeAll: [];
  reorder: [tabId: string, targetIndex: number];
  pin: [tabId: string, pinned: boolean];
}>();

const draggingTabId = ref<string | undefined>();
const tabDrop = ref<{ id: string; edge: 'before' | 'after' }>();
const suppressActivation = ref(false);
const pendingId = ref<string>();
const highlightedId = computed(() => pendingId.value ?? props.activeTabId);
let cancelPending: (() => void) | undefined;
const tabStrip = useTemplateRef<HTMLElement>('tabStrip');
// Pinning does not reserve space in the scroll viewport shared by all tabs.
const tabList = useTemplateRef<HTMLElement>('tabList');
const tabActionsOpen = ref(false);
const canScrollLeft = ref(false);
const canScrollRight = ref(false);
const hasOverflow = ref(false);
const contextMenu = ref<{ tabId: string }>();
const contextDropdown = ref<MarDropdownInstance>();
const mobileContextMenuHistory = createMobileLayerHistoryService({
  isOpen: () => tabActionsOpen.value,
  close: closeTabActions
});
const activeTabIndex = computed(() => props.tabs.findIndex((tab) => tab.id === props.activeTabId));
// More acts on the active tab; a context gesture can target another without switching to it.
const contextTabIndex = computed(() =>
  contextMenu.value === undefined
    ? activeTabIndex.value
    : props.tabs.findIndex((tab) => tab.id === contextMenu.value?.tabId)
);
const mixed = computed(() => props.tabs.some((tab) => 'conversationId' in tab));
const contextDraft = computed(() => props.tabs[contextTabIndex.value]?.id === draftTab.id);
const contextTabPinned = computed(() => props.tabs[contextTabIndex.value]?.pinned === true);
function tabUnread(tab: WorkbenchTab) {
  return 'workspaceId' in tab
    ? props.unreadKind(tab.nodeId, tab.workspaceId)
    : props.conversationUnread?.(tab.nodeId, tab.conversationId);
}
function tabStatusDescription(tab: WorkbenchTab): string | undefined {
  const kind = tabUnread(tab);
  const workspace = 'workspaceId' in tab;
  const unread =
    kind === undefined
      ? undefined
      : translate(workspace ? 'workspaceTabs.unreadDescription' : 'workspaceTabs.chatUnread');
  const category =
    kind === undefined || kind === 'unread' ? undefined : translate(unreadLabelKey(kind));
  return (
    [runActivityByTab.value.get(tab.id), unread, category].filter(Boolean).join(', ') || undefined
  );
}
const runActivityByTab = computed(
  () =>
    new Map(
      props.tabs.map((tab) => [
        tab.id,
        (
          'workspaceId' in tab
            ? props.runActivity(tab.nodeId, tab.workspaceId)
            : props.conversationRunning?.(tab.nodeId, tab.conversationId)
        )
          ? 'workspaceId' in tab
            ? translate('workspaceTabs.running')
            : translate('workspaceTabs.chatRunning')
          : undefined
      ])
    )
);
let pointerId: number | undefined;
let pointerStartX = 0;
let pointerStartY = 0;
let pointerMoved = false;
let pointerTab: WorkbenchTab | undefined;
let resizeObserver: ResizeObserver | undefined;

function mobileViewport(): boolean {
  return window.matchMedia('(max-width: 767px)').matches;
}

function updateOverflowState(): void {
  const element = tabList.value;
  if (element === null) return;
  const overflow = element.scrollWidth > element.clientWidth + 1;
  hasOverflow.value = overflow;
  canScrollLeft.value = overflow && element.scrollLeft > 1;
  canScrollRight.value =
    overflow && element.scrollLeft + element.clientWidth < element.scrollWidth - 1;
}

function observeTabList(): void {
  const element = tabList.value;
  const strip = tabStrip.value;
  resizeObserver?.disconnect();
  if (element === null || strip === null) return;
  let stripWidth = strip.clientWidth;
  resizeObserver = new ResizeObserver(() => {
    updateOverflowState();
    // Status markers can resize tabs and overflow controls without resizing the whole strip.
    // Keep the user's browsing position unless the available width actually changed.
    const width = strip.clientWidth;
    if (width === stripWidth) return;
    stripWidth = width;
    void nextTick(scrollActiveTabIntoView);
  });
  resizeObserver.observe(strip);
  resizeObserver.observe(element);
  for (const tab of element.querySelectorAll('.workspace-tab')) resizeObserver.observe(tab);
}

function scrollTabIntoView(id: string | undefined): void {
  const list = tabList.value;
  if (id === undefined || list === null) return;
  const element = list.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(id)}"]`);
  if (element === null) return;
  const bounds = element.getBoundingClientRect();
  const viewport = list.getBoundingClientRect();
  const style = getComputedStyle(list);
  const left = viewport.left + (Number.parseFloat(style.scrollPaddingLeft) || 0);
  const right = viewport.right - (Number.parseFloat(style.scrollPaddingRight) || 0);
  const delta =
    bounds.left < left ? bounds.left - left : bounds.right > right ? bounds.right - right : 0;
  if (delta !== 0) list.scrollBy({ left: delta, behavior: 'smooth' });
}

function scrollActiveTabIntoView(): void {
  scrollTabIntoView(props.activeTabId);
}

function revealFocusedTab(event: FocusEvent, tabId: string): void {
  const tab = event.currentTarget as HTMLElement;
  requestAnimationFrame(() => {
    if (tab.isConnected && tab.contains(document.activeElement)) scrollTabIntoView(tabId);
  });
}

function scrollTabs(direction: -1 | 1): void {
  const element = tabList.value;
  if (element === null) return;
  element.scrollBy({
    left: direction * Math.max(180, Math.floor(element.clientWidth * 0.7)),
    behavior: 'smooth'
  });
}

function activateFromMenu(tabId: string | number | object): void {
  if (typeof tabId !== 'string') return;
  const tab = props.tabs.find((candidate) => candidate.id === tabId);
  if (tab !== undefined) activate(tab);
}

type ContextMenuSource = NonNullable<ReturnType<typeof readContextMenuTrigger>>;

async function openContextMenuAt(tab: WorkbenchTab, source: ContextMenuSource): Promise<void> {
  contextMenu.value = { tabId: tab.id };
  const request = contextMenu.value;
  await nextTick();
  if (contextMenu.value === request && source.origin.isConnected)
    await contextDropdown.value?.handleOpenAt(source.anchor, source.origin);
}

function closeTabActions(): void {
  contextDropdown.value?.handleClose();
  contextMenu.value = undefined;
}

function tabActionsVisibilityChanged(visible: boolean): void {
  tabActionsOpen.value = visible;
  if (!visible) contextMenu.value = undefined;
}

function openContextMenu(event: MouseEvent | KeyboardEvent, tab: WorkbenchTab): void {
  if (!props.tabs.some((candidate) => candidate.id === tab.id)) return;
  const source = readContextMenuTrigger(event);
  if (source === undefined) return;
  if (event instanceof KeyboardEvent) event.preventDefault();
  else if (!isSupportContextMenu() || !preventNativeContextMenu(event)) return;
  event.stopPropagation();
  void openContextMenuAt(tab, source);
}

type TabCommand = 'previous' | 'next' | 'close' | 'closeAll' | 'pin';

function contextCommand(command: TabCommand): void {
  const index = contextTabIndex.value;
  const tab = props.tabs[index];
  if (tab === undefined) return;
  if (command === 'pin') emit('pin', tab.id, tab.pinned !== true);
  else if (command === 'closeAll') emit('closeAll');
  else if (command === 'close') {
    if (tab.pinned !== true) emit('close', tab);
  } else {
    const targetIndex = index + (command === 'previous' ? -1 : 1);
    if (targetIndex >= 0 && targetIndex < props.tabs.length) emit('reorder', tab.id, targetIndex);
  }
}

let unregisterContextMenuShortcut: (() => void) | undefined;

// Never retarget an already open More menu when the active tab changes.
watch(
  () => props.activeTabId,
  () => {
    cancelPending?.();
    if (contextMenu.value === undefined) closeTabActions();
  },
  { flush: 'sync' }
);

watch(
  [tabList, () => props.tabs, () => props.activeTabId],
  ([list, tabs, activeId], [previousList, previousTabs, previousActiveId]) => {
    if (contextTabIndex.value < 0) closeTabActions();
    if (pendingId.value && !tabs.some((tab) => tab.id === pendingId.value)) cancelPending?.();
    // Tab records also change when session selection is saved; only order changes affect the list.
    const listChanged =
      list !== previousList ||
      tabs.length !== previousTabs.length ||
      tabs.some((tab, index) => tab.id !== previousTabs[index]?.id);
    if (listChanged) {
      observeTabList();
      updateOverflowState();
    }
    if (listChanged || activeId !== previousActiveId) void nextTick(scrollActiveTabIntoView);
  },
  { flush: 'post' }
);

onMounted(() => {
  mobileContextMenuHistory.start();
  unregisterContextMenuShortcut = consoleKeyboardShortcutService.register({
    command: 'workspaceTabs.dismissMenu',
    priority: 150,
    scope: 'overlay',
    allowedInBlockedScopes: ['file-preview', 'terminal'],
    keys: [{ key: 'Escape' }],
    when: () => tabActionsOpen.value || contextMenu.value !== undefined,
    execute: () => {
      closeTabActions();
      return 'HANDLED';
    }
  });
});
onBeforeUnmount(() => {
  cancelPending?.();
  mobileContextMenuHistory.dispose();
  resizeObserver?.disconnect();
  unregisterContextMenuShortcut?.();
});

function resetPointerInteraction(): void {
  draggingTabId.value = undefined;
  tabDrop.value = undefined;
  pointerId = undefined;
  pointerMoved = false;
  pointerTab = undefined;
}

function beginDragging(element: HTMLElement, event: PointerEvent, tab: WorkbenchTab): void {
  pointerId = event.pointerId;
  pointerStartX = event.clientX;
  pointerStartY = event.clientY;
  pointerMoved = false;
  pointerTab = tab;
  draggingTabId.value = element.dataset.tabId;
  element.setPointerCapture(event.pointerId);
}

function suppressNextActivation(): void {
  suppressActivation.value = true;
  window.setTimeout(() => {
    suppressActivation.value = false;
  }, 0);
}

function handlePointerDown(event: PointerEvent, tab: WorkbenchTab): void {
  if (event.button !== 0 || (event.target as HTMLElement).closest('.tab-close, .tab-pin') !== null)
    return;
  if (mobileViewport()) return;
  beginDragging(event.currentTarget as HTMLElement, event, tab);
}

function tabDropTarget({ clientX, clientY }: PointerEvent): HTMLElement | undefined {
  const list = tabList.value;
  if (!list) return;
  const hit = document.elementFromPoint(clientX, clientY);
  if (hit !== list) {
    const tab = hit?.closest<HTMLElement>('.workspace-tab');
    return tab?.parentElement === list ? tab : undefined;
  }

  // The insertion line sits in the gap, including the padding at either end.
  const gap = parseFloat(getComputedStyle(list).columnGap);
  for (const x of [clientX - gap, clientX + gap]) {
    const tab = document.elementFromPoint(x, clientY)?.closest<HTMLElement>('.workspace-tab');
    if (tab?.parentElement === list && tab.dataset.tabId !== draggingTabId.value) return tab;
  }
}

function handlePointerMove(event: PointerEvent): void {
  if (pointerId !== event.pointerId || draggingTabId.value === undefined) return;
  if (!pointerMoved) {
    pointerMoved = Math.hypot(event.clientX - pointerStartX, event.clientY - pointerStartY) >= 4;
  }
  if (!pointerMoved) return;
  const target = tabDropTarget(event);
  const id = target?.dataset.tabId;
  tabDrop.value =
    target && id !== undefined && id !== draggingTabId.value
      ? { id, edge: tabDropEdge(target, event.clientX) }
      : undefined;
  event.preventDefault();
}

function tabDropEdge(target: HTMLElement, clientX: number): 'before' | 'after' {
  return clientX > target.getBoundingClientRect().left + target.offsetWidth / 2
    ? 'after'
    : 'before';
}

function handlePointerUp(event: PointerEvent): void {
  if (pointerId !== event.pointerId || draggingTabId.value === undefined) return;
  const draggedTabId = draggingTabId.value;
  const targetTab = tabDropTarget(event);
  const targetTabId = targetTab?.dataset.tabId;
  const tabsElement = targetTab?.parentElement;
  if (!pointerMoved && pointerTab !== undefined) {
    activate(pointerTab);
    suppressNextActivation();
  }
  if (
    pointerMoved &&
    targetTab !== undefined &&
    targetTabId !== undefined &&
    tabsElement !== null &&
    tabsElement !== undefined
  ) {
    const children = [...tabsElement.children] as HTMLElement[];
    const targetIndex = children.findIndex((child) => child.dataset.tabId === targetTabId);
    const sourceIndex = children.findIndex((child) => child.dataset.tabId === draggedTabId);
    const insertionIndex =
      tabDropEdge(targetTab, event.clientX) === 'after' ? targetIndex + 1 : targetIndex;
    emit(
      'reorder',
      draggedTabId,
      insertionIndex > sourceIndex ? insertionIndex - 1 : insertionIndex
    );
    suppressNextActivation();
  }
  resetPointerInteraction();
}

function handlePointerCancel(event: PointerEvent): void {
  if (pointerId !== event.pointerId) return;
  resetPointerInteraction();
}

function commitActivation(tab: WorkbenchTab): void {
  const focused = document.activeElement;
  emit('activate', tab);
  // Moving a keyed tab can blur its button. Never override focus assigned by navigation.
  if (
    focused instanceof HTMLElement &&
    focused.closest('[data-tab-id]')?.getAttribute('data-tab-id') === tab.id
  ) {
    void nextTick(() => {
      if (document.activeElement === document.body && focused.isConnected)
        focused.focus({ preventScroll: true });
    });
  }
}

function activate(tab: WorkbenchTab): void {
  if (suppressActivation.value) return;
  cancelPending?.();
  if (tab.id === props.activeTabId || document.hidden) {
    if (tab.id === props.activeTabId) scrollTabIntoView(tab.id);
    commitActivation(tab);
    return;
  }

  // Give the strip one paint before mounting the workspace. Only the workbench
  // can commit selection, so shortcuts and aria-selected still describe the live view.
  const id = tab.id;
  pendingId.value = id;
  const controller = new AbortController();
  const frame = requestAnimationFrame(() => {
    timer = window.setTimeout(commit, 0);
  });
  let timer: number | undefined;
  function cancel() {
    cancelAnimationFrame(frame);
    window.clearTimeout(timer);
    controller.abort();
    pendingId.value = undefined;
    cancelPending = undefined;
  }
  function commit() {
    const current = props.tabs.find((candidate) => candidate.id === id);
    cancel();
    if (current) commitActivation(current);
  }
  cancelPending = cancel;
  const options = { capture: true, signal: controller.signal };
  // Only a completed activation supersedes the click. A new press may become
  // a drag or a cancelled touch. Other commands need the selection immediately.
  window.addEventListener(
    'pointerdown',
    (event) => {
      if (
        event.button === 0 &&
        event.target instanceof Element &&
        event.target.closest('.workspace-tab [role="tab"]')
      )
        return;
      commit();
    },
    options
  );
  window.addEventListener('keydown', commit, options);
  window.addEventListener('popstate', cancel, options);
  document.addEventListener('visibilitychange', commit, options);
}
</script>

<template>
  <section
    v-if="tabs.length > 0 || (placement === 'header' && emptyLabel !== undefined)"
    ref="tabStrip"
    :class="['workspace-tab-strip', `workspace-tab-strip-${placement}`]"
  >
    <slot name="leading" />
    <button
      v-if="hasOverflow"
      class="tab-strip-scroll mar-icon-action"
      v-tooltip="translate(mixed ? 'workspaceTabs.previousTabs' : 'workspaceTabs.scrollPrevious')"
      :aria-label="translate(mixed ? 'workspaceTabs.previousTabs' : 'workspaceTabs.scrollPrevious')"
      :disabled="!canScrollLeft"
      type="button"
      @click="scrollTabs(-1)"
    >
      <MarIcon name="chevron-left" />
    </button>
    <div
      ref="tabList"
      class="workspace-tabs"
      :class="{ 'fade-left': canScrollLeft, 'fade-right': canScrollRight }"
      role="tablist"
      :aria-label="
        translate(mixed ? 'workspaceTabs.openTabs' : 'generated.workspaceTabs.openWorkspaces')
      "
      @scroll.passive="updateOverflowState"
    >
      <div
        v-if="tabs.length === 0 && emptyLabel !== undefined"
        class="workspace-tab workspace-tab-placeholder active"
        role="tab"
        aria-selected="true"
      >
        <span class="workspace-tab-content">
          <span>{{ emptyLabel }}</span>
          <small v-if="emptyContext">{{ emptyContext }}</small>
        </span>
      </div>
      <div
        v-for="tab in tabs"
        :key="tab.id"
        class="workspace-tab"
        :data-tab-id="tab.id"
        :data-type="'conversationId' in tab ? 'chat' : 'workspace'"
        :class="{
          active: activeTabId === tab.id,
          highlighted: highlightedId === tab.id,
          'menu-open': contextMenu?.tabId === tab.id,
          pinned: tab.pinned === true,
          dragging: draggingTabId === tab.id
        }"
        :data-drop-edge="tabDrop?.id === tab.id ? tabDrop.edge : undefined"
        @pointerdown="handlePointerDown($event, tab)"
        @pointermove="handlePointerMove"
        @pointerup="handlePointerUp"
        @pointercancel="handlePointerCancel"
        @contextmenu="openContextMenu($event, tab)"
        @keydown="openContextMenu($event, tab)"
        @focusin="revealFocusedTab($event, tab.id)"
      >
        <button
          v-tooltip="tab.label"
          :aria-label="tab.label"
          :aria-description="tabStatusDescription(tab)"
          role="tab"
          :aria-selected="activeTabId === tab.id"
          type="button"
          @click="activate(tab)"
        >
          <span class="workspace-tab-content">
            <span
              ><MarIcon
                class="workspace-tab-mode"
                :name="'workspaceId' in tab ? 'workspace' : 'conversation'"
                aria-hidden="true"
              />{{ tab.label }}</span
            >
            <small class="workspace-tab-meta">
              <span
                v-tooltip="directDescription(tab.nodeId)"
                v-if="activeTabId === tab.id && directAvailable(tab.nodeId)"
                class="workspace-tab-node direct-available-node"
                :aria-description="directDescription(tab.nodeId)"
              >
                <span class="workspace-tab-node-label">{{
                  'workspaceId' in tab ? nodeLabel(tab) : translate('navigation.conversations')
                }}</span>
                <MarIcon name="link" class="workspace-tab-direct-icon" aria-hidden="true" />
              </span>
              <span v-else-if="'workspaceId' in tab" class="workspace-tab-node">{{
                nodeLabel(tab)
              }}</span>
              <span v-else class="workspace-tab-node">{{
                translate('navigation.conversations')
              }}</span>
              <span
                v-if="runActivityByTab.get(tab.id)"
                v-tooltip="runActivityByTab.get(tab.id)"
                class="workspace-tab-running mar-session-activity running"
                aria-hidden="true"
                ><i
              /></span>
              <NotificationUnreadBadge
                class="workspace-tab-unread"
                :kind="tabUnread(tab)"
                aria-hidden="true"
              />
            </small>
          </span>
        </button>
        <button
          v-tooltip="translate('workspaceTabs.unpin')"
          v-if="tab.pinned === true"
          class="tab-pin mar-tab-action mar-icon-action mar-icon-action--inline"
          :aria-label="translate('workspaceTabs.unpinLabel', { label: tab.label })"
          type="button"
          @click.stop="emit('pin', tab.id, false)"
        >
          <MarIcon name="pin" />
        </button>
        <button
          v-else
          class="tab-close mar-tab-action mar-icon-action mar-icon-action--inline"
          v-tooltip="
            shortcutTooltip(
              translate('generated.workspaceTabs.close', { value0: tab.label }),
              tab.id === activeTabId ? closeTabKeys : []
            )
          "
          :aria-label="translate('generated.workspaceTabs.close', { value0: tab.label })"
          type="button"
          @click="emit('close', tab)"
        >
          <MarIcon name="close" />
        </button>
      </div>
    </div>
    <div v-if="hasOverflow" class="workspace-tab-overflow-actions">
      <button
        class="tab-strip-scroll mar-icon-action"
        v-tooltip="translate(mixed ? 'workspaceTabs.nextTabs' : 'workspaceTabs.scrollNext')"
        :aria-label="translate(mixed ? 'workspaceTabs.nextTabs' : 'workspaceTabs.scrollNext')"
        :disabled="!canScrollRight"
        type="button"
        @click="scrollTabs(1)"
      >
        <MarIcon name="chevron-right" />
      </button>
      <MarDropdown trigger="click" @command="activateFromMenu">
        <button
          class="workspace-tab-menu mar-icon-action"
          v-tooltip="
            translate(mixed ? 'workspaceTabs.allOpenTabs' : 'workspaceTabs.allOpenWorkspaces')
          "
          :aria-label="
            translate(mixed ? 'workspaceTabs.allOpenTabs' : 'workspaceTabs.allOpenWorkspaces')
          "
          type="button"
        >
          <MarIcon name="chevron-down" />
        </button>
        <template #dropdown>
          <MarDropdownMenu class="workspace-tab-menu-list">
            <MarDropdownItem
              v-for="tab in tabs"
              :key="tab.id"
              :aria-description="tabStatusDescription(tab)"
              :aria-current="activeTabId === tab.id ? 'true' : undefined"
              :command="tab.id"
            >
              <span
                ><MarIcon
                  class="workspace-tab-mode"
                  :name="'workspaceId' in tab ? 'workspace' : 'conversation'"
                  aria-hidden="true"
                />{{ tab.label }}</span
              >
              <small class="workspace-tab-meta">
                <span
                  v-tooltip="directDescription(tab.nodeId)"
                  v-if="activeTabId === tab.id && directAvailable(tab.nodeId)"
                  class="workspace-tab-node direct-available-node"
                  :aria-description="directDescription(tab.nodeId)"
                >
                  <span class="workspace-tab-node-label">{{
                    'workspaceId' in tab ? nodeLabel(tab) : translate('navigation.conversations')
                  }}</span>
                  <MarIcon name="link" class="workspace-tab-direct-icon" aria-hidden="true" />
                </span>
                <span v-else-if="'workspaceId' in tab" class="workspace-tab-node">{{
                  nodeLabel(tab)
                }}</span>
                <span v-else class="workspace-tab-node">{{
                  translate('navigation.conversations')
                }}</span>
                <span
                  v-if="runActivityByTab.get(tab.id)"
                  v-tooltip="runActivityByTab.get(tab.id)"
                  class="workspace-tab-running mar-session-activity running"
                  aria-hidden="true"
                  ><i
                /></span>
                <NotificationUnreadBadge
                  class="workspace-tab-unread"
                  :kind="tabUnread(tab)"
                  aria-hidden="true"
                />
              </small>
            </MarDropdownItem>
          </MarDropdownMenu>
        </template>
      </MarDropdown>
    </div>
    <!-- @vue-generic {TabCommand} -->
    <MarDropdown
      v-if="tabs.length > 0"
      ref="contextDropdown"
      class="workspace-tab-actions"
      :persistent="false"
      placement="bottom-end"
      @command="contextCommand"
      @visible-change="tabActionsVisibilityChanged"
    >
      <button
        v-if="activeTabIndex >= 0"
        class="workspace-tab-mobile-more mar-icon-action"
        v-tooltip="translate(mixed ? 'workspaceTabs.tabActions' : 'workspaceTabs.moreActions')"
        :aria-label="translate(mixed ? 'workspaceTabs.tabActions' : 'workspaceTabs.moreActions')"
        type="button"
        @pointerdown.left="contextMenu !== undefined && closeTabActions()"
      >
        <MarIcon name="more" />
      </button>
      <template #dropdown>
        <MarDropdownMenu :aria-label="tabs[contextTabIndex]?.label">
          <MarDropdownItem v-if="contextTabIndex >= 0 && !contextDraft" command="pin">
            <MarIcon :name="contextTabPinned ? 'pin-off' : 'pin'" />{{
              translate(contextTabPinned ? 'workspaceTabs.unpin' : 'workspaceTabs.pin')
            }}
          </MarDropdownItem>
          <MarDropdownItem
            command="previous"
            :disabled="
              contextTabIndex <= 0 || (contextDraft && tabs[contextTabIndex - 1]?.pinned === true)
            "
          >
            <MarIcon name="chevron-left" />{{ translate('workspaceTabs.movePrevious') }}
          </MarDropdownItem>
          <MarDropdownItem
            command="next"
            :disabled="contextTabIndex < 0 || contextTabIndex >= tabs.length - 1"
          >
            <MarIcon name="chevron-right" />{{ translate('workspaceTabs.moveNext') }}
          </MarDropdownItem>
          <MarDropdownItem command="close" :disabled="contextTabPinned">
            <MarIcon name="close" />{{ translate('workspaceTabs.close') }}
          </MarDropdownItem>
          <MarDropdownItem
            v-if="placement === 'body' && !contextMenu"
            command="closeAll"
            :disabled="!tabs.some((tab) => !tab.pinned && tab.id !== activeTabId)"
          >
            <MarIcon name="clear" />{{ translate('workspaceTabs.closeAll') }}
          </MarDropdownItem>
        </MarDropdownMenu>
      </template>
    </MarDropdown>
  </section>
</template>

<style scoped>
.workspace-tab-strip {
  --workspace-tab-base-bg: var(--mar-bg-chrome);
  display: flex;
  min-width: 0;
  min-height: 34px;
  align-items: stretch;
  border-bottom: 1px solid var(--mar-workbench-divider);
  background: var(--mar-bg-chrome);
}

.workspace-tab-strip-header {
  --workspace-tab-base-bg: var(--mar-bg-panel);
  width: 100%;
  height: 100%;
  min-height: 0;
  border-bottom: 0;
  background: transparent;
}

.workspace-tab-strip-header .workspace-tabs {
  height: 100%;
  min-height: 0;
  align-items: center;
  padding: 3px 6px 3px 2px;
  overscroll-behavior: contain;
}

.workspace-tab-strip-header .workspace-tab {
  min-height: 32px;
}

.workspace-tab-strip-header .tab-strip-scroll,
.workspace-tab-strip-header .workspace-tab-menu {
  height: 32px;
  align-self: center;
  border-left: 0;
  border-radius: var(--mar-radius-control);
}

.workspace-tabs {
  --workspace-tab-gap: 3px;
  --workspace-tab-fade: 16px;
  scroll-padding-inline: var(--workspace-tab-fade);
  display: flex;
  min-width: 0;
  flex: 1 1 auto;
  min-height: 34px;
  align-items: stretch;
  gap: var(--workspace-tab-gap);
  overflow-x: auto;
  overflow-y: hidden;
  margin: 0;
  padding: 4px 6px;
  scrollbar-width: none;
}

/* Mask the scrolling content, not the fixed sidebar toggle or overflow actions. */
.workspace-tabs.fade-left {
  --fade-left: var(--workspace-tab-fade);
}

.workspace-tabs.fade-right {
  --fade-right: var(--workspace-tab-fade);
}

.workspace-tabs:is(.fade-left, .fade-right) {
  mask-image: linear-gradient(
    to right,
    transparent,
    black var(--fade-left, 0px),
    black calc(100% - var(--fade-right, 0px)),
    transparent
  );
}

.tab-strip-scroll,
.workspace-tab-menu {
  display: inline-grid;
  width: 28px;
  min-width: 28px;
  height: 100%;
  place-items: center;
  border: 0;
  border-left: 1px solid var(--mar-workbench-divider);
  cursor: pointer;
}

.tab-strip-scroll:disabled {
  cursor: default;
  opacity: 0.34;
}

.workspace-tab-overflow-actions {
  display: flex;
  min-width: 0;
  flex: 0 0 auto;
  position: relative;
  z-index: 1;
}

.workspace-tab-actions {
  display: contents;
}

.workspace-tab-mobile-more {
  display: none;
}

:global(.workspace-tab-menu-list .mar-ui-dropdown-item) {
  display: grid;
  min-width: 220px;
  grid-template-columns: minmax(0, 1fr);
  gap: 1px;
}

:global(.workspace-tab-menu-list .mar-ui-dropdown-item__label > span),
:global(.workspace-tab-menu-list .mar-ui-dropdown-item__label > small) {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

:global(.workspace-tab-menu-list .mar-ui-dropdown-item__label > small) {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}

.workspace-tab {
  position: relative;
  display: flex;
  flex: none;
  align-items: stretch;
  min-height: 27px;
  width: fit-content;
  min-width: 124px;
  max-width: 184px;
  border-radius: var(--mar-radius-selection);
  background: transparent;
  touch-action: pan-y;
  user-select: none;
}

.workspace-tab.dragging {
  z-index: 1;
  opacity: 0.55;
}

.workspace-tab[data-drop-edge]::after {
  content: '';
  position: absolute;
  /* Both edges of a shared gap must paint the same pixel. */
  inset: 0 calc((var(--workspace-tab-gap) + 1px) / -2);
  pointer-events: none;
}

.workspace-tab[data-drop-edge='before']::after {
  border-left: 1px solid var(--mar-drop-indicator);
}

.workspace-tab[data-drop-edge='after']::after {
  border-right: 1px solid var(--mar-drop-indicator);
}

.workspace-tab.highlighted,
.workspace-tab-placeholder {
  background:
    linear-gradient(var(--mar-fill-selection), var(--mar-fill-selection)),
    var(--workspace-tab-base-bg);
}

@media (prefers-reduced-motion: no-preference) and (forced-colors: none) {
  .workspace-tab.highlighted {
    isolation: isolate;
  }
  .workspace-tab.highlighted::before {
    content: '';
    position: absolute;
    inset: 0;
    z-index: -1;
    border-radius: inherit;
    pointer-events: none;
    background: var(--workspace-tab-base-bg);
    opacity: 0;
    animation: workspace-tab-select calc(var(--mar-motion-duration-fast) * 0.6) ease-out;
  }
}

@keyframes workspace-tab-select {
  from {
    opacity: 0.35;
  }
}

.workspace-tab-placeholder {
  align-items: center;
  color: var(--mar-text-primary);
  padding: 3px 12px 2px 8px;
}

.workspace-tab > button:first-child {
  display: flex;
  width: 100%;
  min-width: 0;
  align-items: center;
  border: 0;
  border-radius: inherit;
  background: transparent;
  color: var(--mar-text-secondary);
  padding: 3px 30px 2px 8px;
  text-align: left;
  cursor: pointer;
}

.workspace-tab.highlighted > button:first-child {
  color: var(--mar-text-primary);
}

.workspace-tab > button:first-child:focus-visible {
  outline-offset: -2px;
}

.workspace-tab:not(.highlighted):not(.workspace-tab-placeholder):hover {
  background:
    linear-gradient(var(--mar-fill-row-hover), var(--mar-fill-row-hover)),
    var(--workspace-tab-base-bg);
}

.workspace-tab-mode {
  margin-inline-end: 6px;
  font-size: 14px;
  vertical-align: -2px;
}

.workspace-tab-content {
  display: grid;
  min-width: 0;
  gap: 0;
  line-height: normal;
}

.workspace-tab-content > span {
  overflow: hidden;
  font-size: var(--mar-font-size-body);
  font-weight: 400;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-tab small {
  overflow: hidden;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  font-weight: 400;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (min-width: 768px) {
  .workspace-tab-content > span {
    font-size: calc(var(--mar-font-size-body) - 1px);
  }

  .workspace-tab small {
    font-size: calc(var(--mar-font-size-meta) - 1px);
  }
}

.workspace-tab-meta {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 4px;
}

.workspace-tab-node,
.workspace-tab-node-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.direct-available-node {
  display: inline-flex;
  align-items: center;
  gap: 0.1875rem;
}

.workspace-tab-direct-icon {
  flex: none;
  color: var(--mar-text-secondary);
  font-size: inherit;
}

.workspace-tab .tab-close,
.workspace-tab .tab-pin {
  position: absolute;
  right: 3px;
  align-self: center;
}

@media (hover: hover) and (pointer: fine) {
  .workspace-tab:not(.active):not(.menu-open):not(:hover):not(:focus-within) .tab-close {
    opacity: 0;
    pointer-events: none;
  }
}

@media (max-width: 767px) {
  .workspace-tab-strip-body {
    flex: none;
  }

  .workspace-tab-strip,
  .workspace-tabs {
    min-height: 44px;
  }

  .tab-strip-scroll,
  .workspace-tab-overflow-actions {
    display: none;
  }

  .workspace-tab-mobile-more {
    display: inline-grid;
    flex: none;
    align-self: center;
    inline-size: 32px;
    block-size: 32px;
    margin-inline: 2px 4px;
    padding: 0;
    place-items: center;
    font-size: var(--mar-ui-action-icon-size, 18px);
  }
}

@media (max-width: 767px) {
  .workspace-tab {
    min-height: 43px;
    width: fit-content;
    min-width: 6.5rem;
    max-width: min(50vw, 10.5rem);
    touch-action: pan-x;
  }
}

@media (max-width: 767px) {
  .workspace-tab > button:first-child {
    min-width: 0;
    padding-block: 0.35rem;
    padding-left: 0.55rem;
  }
}

@media (max-width: 767px) {
  .workspace-tab-content {
    display: grid;
    gap: 1px;
  }
}

@media (max-width: 767px) {
  .workspace-tab-content > span {
    display: block;
    font-size: var(--mar-font-size-body);
  }
}

@media (max-width: 767px) {
  .workspace-tab small {
    font-size: var(--mar-font-size-meta);
  }
}

@media (max-width: 460px) {
  .workspace-tab > button:first-child {
    min-width: 0;
  }
}
@media (forced-colors: active) {
  .workspace-tab.highlighted,
  .workspace-tab-placeholder {
    outline: 1px solid CanvasText;
    outline-offset: -1px;
  }
}
</style>

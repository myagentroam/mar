<script setup lang="ts">
import { usePersistentRowActions, useRowContextMenu } from '../overlays/row-context-menu.js';
import '../session/session-markers.css';
import WorkspaceMenuItems from './WorkspaceMenuItems.vue';
import DirectorySearch from '../workbench/DirectorySearch.vue';
import { MarDropdown, MarDropdownMenu, MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { computed, nextTick, ref, watch } from 'vue';
import type { NodeSummary, Workspace, WorkspaceTarget } from '../../model/workbench.js';
import { translate } from '../../service/locale-preference-service.js';
import { filterWorkspaceTree, groupWorkspaceTree } from '../../util/workspace-tree-filter.js';

const props = defineProps<{
  readonly nodes: readonly NodeSummary[];
  readonly startupStatus?: 'loading' | 'failed' | 'ready' | undefined;
  readonly expandedNodeIds: readonly string[];
  readonly workspaceTarget: WorkspaceTarget | undefined;
  readonly revealTarget?: WorkspaceTarget | undefined;
  readonly claimRevealScroll?: (target: WorkspaceTarget) => boolean;
  readonly visible?: boolean;
  readonly draggingWorkspace: { readonly nodeId: string; readonly workspaceId: string } | undefined;
  readonly mobileViewport: boolean;
  readonly loading: boolean;
  readonly refreshing?: boolean;
  readonly nodeLabel: (node: NodeSummary) => string;
  readonly workspaceLabel: (workspace: Workspace) => string;
  readonly workspaces: (nodeId: string) => readonly Workspace[];
}>();
const filterQuery = ref('');
const nodeTreeElement = ref<HTMLElement>();
const animateBranches = ref(false);
const movingBranches = new Set<Element>();
// Avoid flushing the workbench layout while Vue is still switching tabs.
const nativeBranchHeight = globalThis.CSS?.supports('interpolate-size: allow-keywords');
let pendingReveal = false;

const branchMotion = computed(() => ({
  name: 'workspace-branch',
  css: animateBranches.value,
  onEnter: enterBranch,
  onBeforeLeave: leaveBranch,
  onAfterEnter: finishBranchMotion,
  onEnterCancelled: finishBranchMotion,
  onAfterLeave: finishBranchMotion
}));

function enableBranchMotion(): void {
  animateBranches.value =
    globalThis.matchMedia?.('(prefers-reduced-motion: no-preference)').matches === true;
  // Only the render caused by a toggle or visible Tab reveal should animate.
  void nextTick(() => (animateBranches.value = false));
}

function enterBranch(element: Element): void {
  const branch = element as HTMLElement;
  branch.inert = false;
  if (!animateBranches.value) return;
  movingBranches.add(branch);
  if (!nativeBranchHeight)
    branch.style.setProperty('--workspace-branch-height', `${branch.scrollHeight}px`);
}

function leaveBranch(element: Element): void {
  const branch = element as HTMLElement;
  if (animateBranches.value) {
    movingBranches.add(branch);
    if (!nativeBranchHeight)
      branch.style.setProperty(
        '--workspace-branch-height',
        `${branch.getBoundingClientRect().height}px`
      );
  }
  branch.inert = true;
}

function finishBranchMotion(element: Element): void {
  const branch = element as HTMLElement;
  branch.inert = false;
  if (!movingBranches.delete(branch)) return;
  if (!nativeBranchHeight) branch.style.removeProperty('--workspace-branch-height');
  if (pendingReveal) void nextTick(scrollToRevealedWorkspace);
}

const filterActive = computed(() => filterQuery.value.trim().length > 0);
const filteredNodes = computed(() =>
  filterWorkspaceTree(
    props.nodes,
    props.workspaces,
    props.nodeLabel,
    props.workspaceLabel,
    filterQuery.value
  )
);
const groupedNodes = computed(() =>
  filteredNodes.value.map((result) => ({
    ...result,
    groups: groupWorkspaceTree(result.workspaces)
  }))
);
// Decide from the full directory, not the search results. Incomplete ownership stays flat.
type NodeOwner = NonNullable<NodeSummary['ownership']>['ownerType'];
const splitOwners = computed(() => {
  const owners = new Set(props.nodes.map((node) => node.ownership?.ownerType));
  return !owners.has(undefined) && owners.size === 2;
});
const sections = computed(() => {
  const rows = groupedNodes.value;
  if (!splitOwners.value) return [{ owner: undefined, rows }];
  return (['PERSONAL', 'ORGANIZATION'] as const)
    .map((owner) => ({
      owner,
      rows: rows.filter((row) => row.node.ownership?.ownerType === owner)
    }))
    .filter((section) => section.rows.length);
});
const collapsedOwners = ref(new Set<NodeOwner>());
const collapsedSearchOwners = ref(new Set<NodeOwner>());
watch(filterQuery, () => collapsedSearchOwners.value.clear());
const currentCollapsed = computed(() =>
  filterActive.value ? collapsedSearchOwners.value : collapsedOwners.value
);
function toggleOwner(owner: NodeOwner): void {
  enableBranchMotion();
  const collapsed = currentCollapsed.value;
  if (collapsed.has(owner)) collapsed.delete(owner);
  else collapsed.add(owner);
}

const workspaceSelected = (nodeId: string, workspaceId: string) =>
  props.workspaceTarget?.nodeId === nodeId && props.workspaceTarget.workspaceId === workspaceId;
const nodeExpanded = (nodeId: string) =>
  filterActive.value || props.expandedNodeIds.includes(nodeId);
const expandedWorkspaceGroupKeys = ref<readonly string[]>([]);
const workspaceDropTargetKey = ref<string>();
const workspaceDropPosition = ref<'before' | 'after'>();
const workspaceGroupDropTargetKey = ref<string>();
const draggingNodeId = ref<string>();
const nodeDropTargetId = ref<string>();
const nodeDropPosition = ref<'before' | 'after'>();
const workspaceNodeDropTargetId = ref<string>();
const nodeDragEnabled = computed(() => !props.mobileViewport && !filterActive.value);
const hoveredNodeId = ref<string>();
const focusedNodeId = ref<string>();
const hoveredWorkspaceKey = ref<string>();
const focusedWorkspaceKey = ref<string>();
const openNodeActionsId = ref<string>();
const openWorkspaceActionsKey = ref<string>();
watch(
  () => props.visible,
  (visible) => {
    if (visible !== false) return;
    openNodeActionsId.value = undefined;
    openWorkspaceActionsKey.value = undefined;
  }
);
function workspaceGroupKey(nodeId: string, groupName: string): string {
  return `${nodeId}:${groupName}`;
}

function workspaceKey(nodeId: string, workspaceId: string): string {
  return `${nodeId}:${workspaceId}`;
}

function canOrganizeWorkspaceGroups(node: NodeSummary): boolean {
  return node.workspaceCreatable === true;
}

function workspaceDropEnabled(node: NodeSummary, target?: Workspace): boolean {
  const dragging = props.draggingWorkspace;
  if (!nodeDragEnabled.value || dragging?.nodeId !== node.id) return false;
  const source = props
    .workspaces(node.id)
    .find((workspace) => workspace.id === dragging.workspaceId);
  if (source === undefined || source.id === target?.id) return false;
  return (
    target === undefined ||
    canOrganizeWorkspaceGroups(node) ||
    (source.groupName?.trim() || null) === (target.groupName?.trim() || null)
  );
}

function setWorkspaceDropTarget(event: DragEvent, node: NodeSummary, workspace: Workspace): void {
  clearWorkspaceDropTargets();
  if (!workspaceDropEnabled(node, workspace)) return;
  event.preventDefault();
  workspaceDropTargetKey.value = workspaceKey(node.id, workspace.id);
  const source = props
    .workspaces(node.id)
    .find((item) => item.id === props.draggingWorkspace?.workspaceId);
  if ((source?.groupName?.trim() || null) === (workspace.groupName?.trim() || null))
    workspaceDropPosition.value = dropPosition(event);
}

function setWorkspaceGroupDropTarget(event: DragEvent, node: NodeSummary, groupName: string): void {
  clearWorkspaceDropTargets();
  if (!workspaceDropEnabled(node) || !canOrganizeWorkspaceGroups(node)) return;
  event.preventDefault();
  workspaceGroupDropTargetKey.value = workspaceGroupKey(node.id, groupName);
}

function leaveWorkspaceDropTarget(event: DragEvent, ownsDropTarget: boolean): void {
  if (!ownsDropTarget) return;
  const row = event.currentTarget as HTMLElement;
  if (event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return;
  clearWorkspaceDropTargets();
}

function clearWorkspaceDropTargets(): void {
  workspaceDropTargetKey.value = undefined;
  workspaceDropPosition.value = undefined;
  workspaceGroupDropTargetKey.value = undefined;
  workspaceNodeDropTargetId.value = undefined;
}
function groupExpanded(nodeId: string, groupName: string): boolean {
  return (
    filterActive.value ||
    expandedWorkspaceGroupKeys.value.includes(workspaceGroupKey(nodeId, groupName))
  );
}
function toggleGroup(nodeId: string, groupName: string): void {
  enableBranchMotion();
  const key = workspaceGroupKey(nodeId, groupName);
  expandedWorkspaceGroupKeys.value = expandedWorkspaceGroupKeys.value.includes(key)
    ? expandedWorkspaceGroupKeys.value.filter((value) => value !== key)
    : [...expandedWorkspaceGroupKeys.value, key];
}

const activeReveal = computed(() => {
  const target = props.revealTarget;
  return target &&
    target.nodeId === props.workspaceTarget?.nodeId &&
    target.workspaceId === props.workspaceTarget.workspaceId
    ? target
    : undefined;
});
// Ownership and Workspace contents arrive independently. Track the owner value, not
// the Node object, so a routine directory refresh preserves a manual collapse.
const revealOwner = computed(() => {
  const target = activeReveal.value;
  return target && props.nodes.find((node) => node.id === target.nodeId)?.ownership?.ownerType;
});
watch(
  [activeReveal, revealOwner],
  ([, owner]) => {
    if (owner) currentCollapsed.value.delete(owner);
  },
  { immediate: true }
);

const revealGroupName = computed(() => {
  const target = activeReveal.value;
  if (!target) return undefined;
  const workspace = props
    .workspaces(target.nodeId)
    .find((value) => value.id === target.workspaceId);
  return workspace === undefined ? undefined : workspace.groupName?.trim() || '';
});

watch(
  () => props.revealTarget,
  (target) => {
    if (
      target !== undefined &&
      revealGroupName.value !== undefined &&
      props.visible !== false &&
      !filterActive.value
    )
      enableBranchMotion();
  }
);

watch(
  [() => props.revealTarget, revealGroupName],
  ([target, groupName]) => {
    if (target === undefined || groupName === undefined) return;
    expandedWorkspaceGroupKeys.value = groupName
      ? [workspaceGroupKey(target.nodeId, groupName)]
      : [];
  },
  { immediate: true }
);

function scrollToRevealedWorkspace(): void {
  if (!pendingReveal) return;
  const tree = nodeTreeElement.value;
  for (const branch of movingBranches) {
    if (!tree?.contains(branch)) movingBranches.delete(branch);
  }
  if (movingBranches.size > 0) return;
  pendingReveal = false;
  const target = props.revealTarget;
  if (props.visible === false || target === undefined || revealGroupName.value === undefined)
    return;
  const row = tree?.querySelector<HTMLElement>(
    '.workspace-branches li.selected > .workspace-branch-button'
  );
  // Claim only when rendered, so a reveal deferred until reopening can still run.
  if (!row?.getClientRects().length || props.claimRevealScroll?.(target) === false) return;
  row.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
}

watch(
  [() => props.revealTarget, revealGroupName, () => props.visible, filterQuery],
  async (
    [target, groupName, visible],
    [previousTarget, previousGroup, previousVisible],
    onCleanup
  ) => {
    // Editing the filter supersedes a pending reveal, but does not request another scroll.
    if (target === previousTarget && groupName === previousGroup && visible === previousVisible)
      return;
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
      pendingReveal = false;
    });
    await nextTick();
    if (cancelled) return;
    pendingReveal = true;
    // The selected row may still be clipped or move as other branches collapse.
    scrollToRevealedWorkspace();
  },
  { immediate: true, flush: 'post' }
);

const emit = defineEmits<{
  moveNode: [nodeId: string, targetIndex: number];
  moveWorkspace: [nodeId: string, workspaceId: string, direction: -1 | 1];
  toggleNode: [nodeId: string];
  refreshWorkspaceTree: [];
  refreshNodeWorkspaces: [nodeId: string];
  addWorkspace: [nodeId: string];
  openNodeDetails: [node: NodeSummary];
  openWorkspace: [nodeId: string, workspaceId: string];
  startWorkspaceDrag: [event: DragEvent, nodeId: string, workspaceId: string];
  endWorkspaceDrag: [];
  reorderWorkspace: [nodeId: string, workspace: Workspace, position: 'before' | 'after'];
  moveWorkspaceToGroup: [nodeId: string, groupName: string | null];
  removeWorkspace: [nodeId: string, workspace: Workspace];
}>();

function nodeCommand(rows: typeof groupedNodes.value, index: number, command: string): void {
  const node = rows[index]!.node;
  if (command === 'details') emit('openNodeDetails', node);
  else if (command === 'desktop' && node.usable && node.capabilities.remoteDesktop?.available) {
    const url = new URL('/console', window.location.origin);
    url.searchParams.set('remoteDesktop', '1');
    url.searchParams.set('nodeId', node.id);
    window.open(url.href, '_blank', 'noopener');
  } else if (command === 'add') emit('addWorkspace', node.id);
  else if (command === 'refresh') emit('refreshNodeWorkspaces', node.id);
  else if (!filterActive.value && (command === 'up' || command === 'down')) {
    const neighbor = rows[index + (command === 'up' ? -1 : 1)];
    // The ordering service indexes the original list, even when owners are interleaved.
    if (neighbor) emit('moveNode', node.id, props.nodes.indexOf(neighbor.node));
  }
}

function canMoveNodeTo(sourceId: string | undefined, target: NodeSummary): sourceId is string {
  return (
    nodeDragEnabled.value &&
    sourceId !== undefined &&
    sourceId !== target.id &&
    (!splitOwners.value ||
      props.nodes.find((node) => node.id === sourceId)?.ownership?.ownerType ===
        target.ownership?.ownerType)
  );
}

function startNodeDrag(event: DragEvent, nodeId: string): void {
  if (!nodeDragEnabled.value) {
    event.preventDefault();
    return;
  }
  draggingNodeId.value = nodeId;
  if (event.dataTransfer !== null) {
    event.dataTransfer.setData('application/x-mar-node', nodeId);
    event.dataTransfer.effectAllowed = 'move';
  }
}

function endNodeDrag(): void {
  draggingNodeId.value = undefined;
  nodeDropTargetId.value = undefined;
  nodeDropPosition.value = undefined;
}

function dragOverNode(event: DragEvent, node: NodeSummary): void {
  if (workspaceDropEnabled(node) && canOrganizeWorkspaceGroups(node)) {
    event.preventDefault();
    clearWorkspaceDropTargets();
    workspaceNodeDropTargetId.value = node.id;
    return;
  }
  if (!canMoveNodeTo(draggingNodeId.value, node)) return;
  event.preventDefault();
  nodeDropTargetId.value = node.id;
  nodeDropPosition.value = dropPosition(event);
}

function dropPosition(event: DragEvent): 'before' | 'after' {
  const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
  return event.clientY < bounds.top + bounds.height / 2 ? 'before' : 'after';
}

function leaveNode(event: DragEvent, nodeId: string): void {
  const row = event.currentTarget as HTMLElement;
  if (event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) return;
  if (nodeDropTargetId.value === nodeId) {
    nodeDropTargetId.value = undefined;
    nodeDropPosition.value = undefined;
  }
  if (workspaceNodeDropTargetId.value === nodeId) clearWorkspaceDropTargets();
}

function dropNode(event: DragEvent, node: NodeSummary): void {
  if (workspaceDropEnabled(node) && canOrganizeWorkspaceGroups(node)) {
    moveWorkspaceToGroup(node, null);
    return;
  }
  const sourceId = draggingNodeId.value;
  endNodeDrag();
  if (!canMoveNodeTo(sourceId, node)) return;
  const from = props.nodes.findIndex((item) => item.id === sourceId);
  const to = props.nodes.findIndex((item) => item.id === node.id);
  if (from < 0 || to < 0) return;
  const insertionIndex = to + (dropPosition(event) === 'after' ? 1 : 0);
  emit('moveNode', sourceId, insertionIndex - (from < insertionIndex ? 1 : 0));
}

function workspaceCommand(node: NodeSummary, workspace: Workspace, command: string): void {
  if (command === 'delete') emit('removeWorkspace', node.id, workspace);
  else if (!filterActive.value && (command === 'up' || command === 'down'))
    emit('moveWorkspace', node.id, workspace.id, command === 'up' ? -1 : 1);
}

function startWorkspaceDrag(event: DragEvent, node: NodeSummary, workspace: Workspace): void {
  if (!nodeDragEnabled.value) {
    event.preventDefault();
    return;
  }
  emit('startWorkspaceDrag', event, node.id, workspace.id);
}

function reorderWorkspace(event: DragEvent, node: NodeSummary, workspace: Workspace): void {
  clearWorkspaceDropTargets();
  if (workspaceDropEnabled(node, workspace))
    emit('reorderWorkspace', node.id, workspace, dropPosition(event));
}

function moveWorkspaceToGroup(node: NodeSummary, groupName: string | null): void {
  clearWorkspaceDropTargets();
  if (workspaceDropEnabled(node) && canOrganizeWorkspaceGroups(node))
    emit('moveWorkspaceToGroup', node.id, groupName);
}

const persistentRowActions = usePersistentRowActions();
const nodeContextMenus = useRowContextMenu();
const workspaceContextMenus = useRowContextMenu();

function nodeActionsVisible(nodeId: string): boolean {
  if (props.visible === false) return false;
  return (
    persistentRowActions.value ||
    nodeContextMenus.isPending(nodeId) ||
    hoveredNodeId.value === nodeId ||
    focusedNodeId.value === nodeId ||
    openNodeActionsId.value === nodeId
  );
}

function workspaceActionsVisible(nodeId: string, workspaceId: string): boolean {
  if (props.visible === false) return false;
  const key = workspaceKey(nodeId, workspaceId);
  return (
    persistentRowActions.value ||
    workspaceContextMenus.isPending(key) ||
    hoveredWorkspaceKey.value === key ||
    focusedWorkspaceKey.value === key ||
    openWorkspaceActionsKey.value === key
  );
}

function clearFocus(event: FocusEvent, clear: () => void): void {
  const target = event.currentTarget;
  if (
    target instanceof HTMLElement &&
    event.relatedTarget instanceof Node &&
    target.contains(event.relatedTarget)
  )
    return;
  clear();
}

function updateNodeMenu(nodeId: string, visible: boolean): void {
  if (visible) openNodeActionsId.value = nodeId;
  else if (openNodeActionsId.value === nodeId) openNodeActionsId.value = undefined;
}

function updateWorkspaceMenu(key: string, visible: boolean): void {
  if (visible) openWorkspaceActionsKey.value = key;
  else if (openWorkspaceActionsKey.value === key) openWorkspaceActionsKey.value = undefined;
}

function toggleTreeNode(nodeId: string): void {
  enableBranchMotion();
  emit('toggleNode', nodeId);
}

function selectWorkspace(nodeId: string, workspaceId: string): void {
  emit('openWorkspace', nodeId, workspaceId);
}
</script>

<template>
  <MarRegionStatus
    v-if="startupStatus === 'loading' || startupStatus === 'failed' || !nodes.length"
    class="tree-status"
    role="status"
  >
    <MarIcon v-if="startupStatus === 'loading'" name="loading-action" />
    <span>{{
      translate(
        startupStatus === 'loading'
          ? 'generated.workspaceTree.readingNodes'
          : startupStatus === 'failed'
            ? 'generated.workspaceTree.nodeListUnavailable'
            : 'generated.workspaceTree.noNodes'
      )
    }}</span>
  </MarRegionStatus>
  <template v-else>
    <DirectorySearch
      v-model="filterQuery"
      class="workspace-tree-filter"
      :label="translate('generated.workspaceTree.filterNodeWorkspaces')"
      :refresh-label="translate('generated.workspaceTree.refreshDirectory')"
      :refreshing="refreshing === true"
      @refresh="emit('refreshWorkspaceTree')"
    />
    <div v-if="filteredNodes.length" ref="nodeTreeElement" class="node-tree-container">
      <template v-for="{ owner, rows } in sections" :key="owner ?? 'all'">
        <button
          v-if="owner"
          type="button"
          class="node-section-toggle"
          :aria-expanded="!currentCollapsed.has(owner)"
          @click="toggleOwner(owner)"
        >
          <MarIcon name="chevron-right" class="tree-chevron" />
          <MarIcon
            :name="owner === 'PERSONAL' ? 'user' : 'organization'"
            :size="16"
            aria-hidden="true"
          />
          {{
            translate(
              owner === 'PERSONAL'
                ? 'generated.workspaceTree.personalNodes'
                : 'generated.workspaceTree.organizationNodes'
            )
          }}
        </button>
        <Transition v-bind="branchMotion">
          <ul
            v-if="!owner || !currentCollapsed.has(owner)"
            class="node-tree"
            :class="{ 'node-section-list': owner }"
          >
            <li v-for="(result, nodeIndex) in rows" :key="result.node.id">
              <div
                :class="[
                  'tree-node-row',
                  {
                    dragging: draggingNodeId === result.node.id,
                    'drop-before':
                      nodeDropTargetId === result.node.id && nodeDropPosition === 'before',
                    'drop-after':
                      nodeDropTargetId === result.node.id && nodeDropPosition === 'after',
                    'drop-target': workspaceNodeDropTargetId === result.node.id,
                    'actions-visible': nodeActionsVisible(result.node.id)
                  }
                ]"
                @mouseenter="hoveredNodeId = result.node.id"
                @mouseleave="hoveredNodeId = undefined"
                @focusin="focusedNodeId = result.node.id"
                @focusout="clearFocus($event, () => (focusedNodeId = undefined))"
                @contextmenu="visible !== false && nodeContextMenus.open(result.node.id, $event)"
                @keydown="visible !== false && nodeContextMenus.open(result.node.id, $event)"
                @dragover.stop="dragOverNode($event, result.node)"
                @dragleave="leaveNode($event, result.node.id)"
                @drop.prevent.stop="dropNode($event, result.node)"
              >
                <button
                  v-if="!filterActive"
                  :class="[
                    'node-expand-button mar-icon-action mar-icon-action--inline',
                    { expanded: expandedNodeIds.includes(result.node.id) }
                  ]"
                  v-tooltip="
                    expandedNodeIds.includes(result.node.id)
                      ? translate('generated.workspaceTree.collapseWorkspaces')
                      : translate('generated.workspaceTree.expandWorkspaces')
                  "
                  :aria-expanded="nodeExpanded(result.node.id)"
                  :aria-label="
                    expandedNodeIds.includes(result.node.id)
                      ? translate('generated.workspaceTree.collapseWorkspaces')
                      : translate('generated.workspaceTree.expandWorkspaces')
                  "
                  type="button"
                  @click="toggleTreeNode(result.node.id)"
                >
                  <MarIcon name="chevron-right" class="tree-chevron" />
                </button>
                <span v-else class="node-expand-spacer" aria-hidden="true" />
                <button
                  v-tooltip="nodeLabel(result.node)"
                  :aria-label="nodeLabel(result.node)"
                  :aria-expanded="nodeExpanded(result.node.id)"
                  class="tree-node"
                  :draggable="nodeDragEnabled"
                  @dragstart.stop="startNodeDrag($event, result.node.id)"
                  @dragend.stop="endNodeDrag"
                  type="button"
                  @click="toggleTreeNode(result.node.id)"
                >
                  <span class="tree-node-content">
                    <span class="tree-node-icon" aria-hidden="true">
                      <MarIcon name="node" class="tree-type-icon" />
                      <span
                        :class="[
                          'state-dot',
                          'mar-icon-status-badge',
                          result.node.connected && !result.node.disabled ? 'ready' : 'offline'
                        ]"
                      />
                    </span>
                    <span>{{ nodeLabel(result.node) }}</span>
                  </span>
                </button>
                <MarDropdown
                  v-if="nodeActionsVisible(result.node.id)"
                  :ref="nodeContextMenus.bind(result.node.id)"
                  class="tree-row-menu node-tree-actions"
                  trigger="click"
                  @command="nodeCommand(rows, nodeIndex, $event)"
                  @visible-change="updateNodeMenu(result.node.id, $event)"
                >
                  <button
                    class="tree-more-button mar-icon-action mar-icon-action--inline"
                    v-tooltip="translate('generated.workspaceTree.nodeActions')"
                    :aria-label="translate('generated.workspaceTree.nodeActions')"
                    type="button"
                    @click.stop
                  >
                    <MarIcon name="more" />
                  </button>
                  <template #dropdown>
                    <MarDropdownMenu>
                      <MarDropdownItem command="details" :icon="marIcon('view')">{{
                        translate('generated.workspaceTree.nodeDetails')
                      }}</MarDropdownItem>
                      <MarDropdownItem
                        v-if="result.node.usable && result.node.capabilities.remoteDesktop"
                        command="desktop"
                        :icon="marIcon('desktop')"
                        :disabled="
                          !result.node.connected ||
                          result.node.disabled ||
                          !result.node.capabilities.remoteDesktop.available
                        "
                        >{{ translate('remoteDesktop.title') }}</MarDropdownItem
                      >
                      <MarDropdownItem
                        command="up"
                        divided
                        :icon="marIcon('chevron-up')"
                        :disabled="filterActive || nodeIndex === 0"
                        >{{ translate('generated.workspaceTree.moveUp') }}</MarDropdownItem
                      >
                      <MarDropdownItem
                        command="down"
                        :icon="marIcon('chevron-down')"
                        :disabled="filterActive || nodeIndex === rows.length - 1"
                        >{{ translate('generated.workspaceTree.moveDown') }}</MarDropdownItem
                      >
                      <MarDropdownItem command="refresh" divided :icon="marIcon('refresh')">{{
                        translate('generated.workspaceTree.refreshWorkspaces')
                      }}</MarDropdownItem>
                      <MarDropdownItem
                        command="add"
                        :icon="marIcon('folder-add')"
                        :disabled="
                          result.node.disabled ||
                          !result.node.connected ||
                          (result.node.workspaceCreatable ?? result.node.manageable) === false
                        "
                        >{{ translate('generated.workspaceTree.addWorkspace') }}</MarDropdownItem
                      >
                    </MarDropdownMenu>
                  </template>
                </MarDropdown>
              </div>
              <!-- Reset branch motion when entering or leaving filter mode. -->
              <Transition :key="filterActive ? 'filtered' : 'browsing'" v-bind="branchMotion">
                <ul v-if="nodeExpanded(result.node.id)" class="workspace-branches">
                  <template
                    v-for="group in result.groups"
                    :key="group.groupName ?? '__ungrouped__'"
                  >
                    <template v-if="group.groupName === null">
                      <li
                        v-for="(workspace, workspaceIndex) in group.workspaces"
                        :key="workspace.id"
                        :class="{
                          dragging: draggingWorkspace?.workspaceId === workspace.id,
                          'drop-target':
                            workspaceDropTargetKey === workspaceKey(result.node.id, workspace.id) &&
                            workspaceDropPosition === undefined,
                          'drop-before':
                            workspaceDropTargetKey === workspaceKey(result.node.id, workspace.id) &&
                            workspaceDropPosition === 'before',
                          'drop-after':
                            workspaceDropTargetKey === workspaceKey(result.node.id, workspace.id) &&
                            workspaceDropPosition === 'after',
                          selected: workspaceSelected(result.node.id, workspace.id)
                        }"
                        :draggable="nodeDragEnabled"
                        @mouseenter="
                          hoveredWorkspaceKey = workspaceKey(result.node.id, workspace.id)
                        "
                        @mouseleave="hoveredWorkspaceKey = undefined"
                        @focusin="focusedWorkspaceKey = workspaceKey(result.node.id, workspace.id)"
                        @focusout="clearFocus($event, () => (focusedWorkspaceKey = undefined))"
                        @contextmenu="
                          visible !== false &&
                          workspaceContextMenus.open(
                            workspaceKey(result.node.id, workspace.id),
                            $event
                          )
                        "
                        @keydown="
                          visible !== false &&
                          workspaceContextMenus.open(
                            workspaceKey(result.node.id, workspace.id),
                            $event
                          )
                        "
                        @dragend.stop="
                          clearWorkspaceDropTargets();
                          emit('endWorkspaceDrag');
                        "
                        @dragenter.stop="setWorkspaceDropTarget($event, result.node, workspace)"
                        @dragleave.stop="
                          leaveWorkspaceDropTarget(
                            $event,
                            workspaceDropTargetKey === workspaceKey(result.node.id, workspace.id)
                          )
                        "
                        @dragover.stop="setWorkspaceDropTarget($event, result.node, workspace)"
                        @drop.prevent.stop="reorderWorkspace($event, result.node, workspace)"
                        @dragstart.stop="startWorkspaceDrag($event, result.node, workspace)"
                      >
                        <button
                          v-tooltip="workspaceLabel(workspace)"
                          :aria-label="workspaceLabel(workspace)"
                          :class="{
                            selected: workspaceSelected(result.node.id, workspace.id)
                          }"
                          :aria-current="
                            workspaceSelected(result.node.id, workspace.id) ? 'true' : undefined
                          "
                          class="workspace-branch-button"
                          type="button"
                          @click="selectWorkspace(result.node.id, workspace.id)"
                        >
                          <span class="workspace-branch-content">
                            <span>{{ workspaceLabel(workspace) }}</span>
                          </span>
                        </button>
                        <MarDropdown
                          v-if="workspaceActionsVisible(result.node.id, workspace.id)"
                          :ref="
                            workspaceContextMenus.bind(workspaceKey(result.node.id, workspace.id))
                          "
                          class="tree-row-menu workspace-row-actions"
                          trigger="click"
                          @command="workspaceCommand(result.node, workspace, $event)"
                          @visible-change="
                            updateWorkspaceMenu(workspaceKey(result.node.id, workspace.id), $event)
                          "
                        >
                          <button
                            class="tree-more-button mar-icon-action mar-icon-action--inline"
                            v-tooltip="translate('generated.workspaceTree.workspaceActions')"
                            :aria-label="translate('generated.workspaceTree.workspaceActions')"
                            type="button"
                            @click.stop
                          >
                            <MarIcon name="more" />
                          </button>
                          <template #dropdown>
                            <MarDropdownMenu>
                              <WorkspaceMenuItems
                                :workspace="workspace"
                                :node="result.node"
                                :loading="loading"
                                :order="{
                                  index: workspaceIndex,
                                  count: group.workspaces.length,
                                  filtered: filterActive
                                }"
                              />
                            </MarDropdownMenu>
                          </template>
                        </MarDropdown>
                      </li>
                    </template>
                    <li
                      v-else
                      :class="[
                        'workspace-group',
                        {
                          'drop-target':
                            workspaceGroupDropTargetKey ===
                            workspaceGroupKey(result.node.id, group.groupName)
                        }
                      ]"
                    >
                      <button
                        v-tooltip="group.groupName"
                        :class="[
                          'workspace-group-toggle',
                          { expanded: groupExpanded(result.node.id, group.groupName) }
                        ]"
                        :aria-label="
                          groupExpanded(result.node.id, group.groupName)
                            ? translate('generated.workspaceTree.collapseWorkspaceGroup', {
                                value0: group.groupName
                              })
                            : translate('generated.workspaceTree.expandWorkspaceGroup', {
                                value0: group.groupName
                              })
                        "
                        :aria-expanded="groupExpanded(result.node.id, group.groupName)"
                        @dragenter.stop="
                          setWorkspaceGroupDropTarget($event, result.node, group.groupName)
                        "
                        @dragleave.stop="
                          leaveWorkspaceDropTarget(
                            $event,
                            workspaceGroupDropTargetKey ===
                              workspaceGroupKey(result.node.id, group.groupName)
                          )
                        "
                        @dragover.stop="
                          setWorkspaceGroupDropTarget($event, result.node, group.groupName)
                        "
                        @drop.prevent.stop="moveWorkspaceToGroup(result.node, group.groupName)"
                        type="button"
                        @click="toggleGroup(result.node.id, group.groupName)"
                      >
                        <MarIcon name="chevron-right" class="tree-chevron" />
                        <MarIcon
                          name="folder-open"
                          class="tree-type-icon"
                          aria-hidden="true"
                          v-if="groupExpanded(result.node.id, group.groupName)"
                        />
                        <MarIcon name="folder" class="tree-type-icon" aria-hidden="true" v-else />
                        <span>{{ group.groupName }}</span>
                      </button>
                      <Transition v-bind="branchMotion">
                        <ul
                          v-if="groupExpanded(result.node.id, group.groupName)"
                          class="workspace-branches workspace-group-branches"
                        >
                          <li
                            v-for="(workspace, workspaceIndex) in group.workspaces"
                            :key="workspace.id"
                            :class="{
                              dragging: draggingWorkspace?.workspaceId === workspace.id,
                              'drop-target':
                                workspaceDropTargetKey ===
                                  workspaceKey(result.node.id, workspace.id) &&
                                workspaceDropPosition === undefined,
                              'drop-before':
                                workspaceDropTargetKey ===
                                  workspaceKey(result.node.id, workspace.id) &&
                                workspaceDropPosition === 'before',
                              'drop-after':
                                workspaceDropTargetKey ===
                                  workspaceKey(result.node.id, workspace.id) &&
                                workspaceDropPosition === 'after',
                              selected: workspaceSelected(result.node.id, workspace.id)
                            }"
                            :draggable="nodeDragEnabled"
                            @mouseenter="
                              hoveredWorkspaceKey = workspaceKey(result.node.id, workspace.id)
                            "
                            @mouseleave="hoveredWorkspaceKey = undefined"
                            @focusin="
                              focusedWorkspaceKey = workspaceKey(result.node.id, workspace.id)
                            "
                            @focusout="clearFocus($event, () => (focusedWorkspaceKey = undefined))"
                            @contextmenu="
                              visible !== false &&
                              workspaceContextMenus.open(
                                workspaceKey(result.node.id, workspace.id),
                                $event
                              )
                            "
                            @keydown="
                              visible !== false &&
                              workspaceContextMenus.open(
                                workspaceKey(result.node.id, workspace.id),
                                $event
                              )
                            "
                            @dragend.stop="
                              clearWorkspaceDropTargets();
                              emit('endWorkspaceDrag');
                            "
                            @dragenter.stop="setWorkspaceDropTarget($event, result.node, workspace)"
                            @dragleave.stop="
                              leaveWorkspaceDropTarget(
                                $event,
                                workspaceDropTargetKey ===
                                  workspaceKey(result.node.id, workspace.id)
                              )
                            "
                            @dragover.stop="setWorkspaceDropTarget($event, result.node, workspace)"
                            @drop.prevent.stop="reorderWorkspace($event, result.node, workspace)"
                            @dragstart.stop="startWorkspaceDrag($event, result.node, workspace)"
                          >
                            <button
                              v-tooltip="workspaceLabel(workspace)"
                              :aria-label="workspaceLabel(workspace)"
                              :class="{
                                selected: workspaceSelected(result.node.id, workspace.id)
                              }"
                              :aria-current="
                                workspaceSelected(result.node.id, workspace.id) ? 'true' : undefined
                              "
                              class="workspace-branch-button"
                              type="button"
                              @click="selectWorkspace(result.node.id, workspace.id)"
                            >
                              <span class="workspace-branch-content">
                                <span>{{ workspaceLabel(workspace) }}</span>
                              </span>
                            </button>
                            <MarDropdown
                              v-if="workspaceActionsVisible(result.node.id, workspace.id)"
                              :ref="
                                workspaceContextMenus.bind(
                                  workspaceKey(result.node.id, workspace.id)
                                )
                              "
                              class="tree-row-menu workspace-row-actions"
                              trigger="click"
                              @command="workspaceCommand(result.node, workspace, $event)"
                              @visible-change="
                                updateWorkspaceMenu(
                                  workspaceKey(result.node.id, workspace.id),
                                  $event
                                )
                              "
                            >
                              <button
                                class="tree-more-button mar-icon-action mar-icon-action--inline"
                                v-tooltip="translate('generated.workspaceTree.workspaceActions')"
                                :aria-label="translate('generated.workspaceTree.workspaceActions')"
                                type="button"
                                @click.stop
                              >
                                <MarIcon name="more" />
                              </button>
                              <template #dropdown>
                                <MarDropdownMenu>
                                  <WorkspaceMenuItems
                                    :workspace="workspace"
                                    :node="result.node"
                                    :loading="loading"
                                    :order="{
                                      index: workspaceIndex,
                                      count: group.workspaces.length,
                                      filtered: filterActive
                                    }"
                                  />
                                </MarDropdownMenu>
                              </template>
                            </MarDropdown>
                          </li>
                        </ul>
                      </Transition>
                    </li>
                  </template>
                </ul>
              </Transition>
            </li>
          </ul>
        </Transition>
      </template>
    </div>
    <p v-else class="tree-filter-empty directory-search-empty">
      {{ translate('generated.workspaceTree.noMatchingResources') }}
    </p>
    <p v-if="filterActive" class="directory-search-note">
      {{ translate('generated.workspaceTree.searchLoadedOnly') }}
    </p>
    <p
      v-if="!filterActive && filteredNodes.length && workspaceTarget?.workspaceId === undefined"
      class="tree-foot"
    >
      {{ translate('generated.workspaceTree.selectAWorkspaceToContinueInThe') }}
    </p>
  </template>
</template>

<style scoped>
.node-tree,
.workspace-branches {
  margin: 0;
  padding: 0;
  list-style: none;
}

.node-tree-container {
  /* Keep the gutters on the directory's blank context-menu surface. */
  margin-inline: 8px;
}

.node-section-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: var(--mar-session-row-min-height);
  padding: 4px 8px;
  border: 0;
  border-radius: var(--mar-radius-selection);
  background: transparent;
  color: var(--mar-text-secondary);
  font: inherit;
  font-size: var(--mar-font-size-body);
  font-weight: 500;
  cursor: pointer;
  outline-offset: -2px;
}
.node-section-toggle:not(:first-child) {
  position: relative;
  margin-block-start: 16px;
}
.node-section-toggle:not(:first-child)::before {
  content: '';
  position: absolute;
  inset: -8px 0 auto;
  border-block-start: 1px solid var(--mar-workbench-divider);
}
.node-section-toggle:hover {
  background: var(--mar-fill-row-hover);
}
.node-section-toggle .tree-chevron {
  font-size: 12px;
}
.node-section-toggle[aria-expanded='true'] .tree-chevron {
  transform: rotate(90deg);
}
.node-tree.node-section-list {
  --section-indent: var(--workspace-tree-indent);
  padding-bottom: 0;
}
.node-tree {
  --workspace-tree-row-height: 30px;
  --workspace-tree-row-margin: 1px;
  --workspace-tree-row-padding: 4px;
  --workspace-tree-indent: 16px;
  --node-toggle-size: 24px;
  --section-indent: 0px;
  --workspace-tree-leading: calc(
    var(--section-indent) + var(--node-toggle-size) - var(--workspace-tree-indent)
  );
  --workspace-tree-control: 12px;
  --workspace-tree-icon: 16px;
  --workspace-tree-arrow-content-gap: 4px;
  --workspace-tree-status-label-gap: 6px;
  --workspace-tree-label-leading: calc(
    var(--workspace-tree-control) + var(--workspace-tree-arrow-content-gap)
  );
  padding: 0 0 8px;
}

.workspace-group {
  list-style: none;
}

.workspace-branches > li.workspace-group {
  display: block;
  min-height: 0;
  margin: 0;
  padding-left: 0;
}

.workspace-branches > li.workspace-group:hover {
  background: transparent;
}

.tree-node,
.workspace-group-toggle,
.workspace-branch-button {
  font-size: var(--mar-font-size-body);
}

.workspace-group-toggle {
  display: grid;
  width: 100%;
  margin: var(--workspace-tree-row-margin) 0;
  min-width: 0;
  min-height: var(--workspace-tree-row-height);
  grid-template-columns:
    var(--workspace-tree-control) var(--workspace-tree-icon)
    minmax(0, 1fr);
  align-items: center;
  column-gap: var(--workspace-tree-arrow-content-gap);
  border: 0;
  border-radius: var(--mar-radius-selection);
  background: transparent;
  color: var(--mar-text-secondary);
  padding: var(--workspace-tree-row-padding) 6px var(--workspace-tree-row-padding)
    calc(var(--workspace-tree-leading) + var(--workspace-tree-indent));
  text-align: left;
  font-weight: 400;
  cursor: pointer;
}

.workspace-group-toggle:hover,
.workspace-group-toggle:focus-visible:not(:where([data-mar-quiet-focus])) {
  background: var(--mar-fill-row-hover);
}

.workspace-group.drop-target > .workspace-group-toggle,
.workspace-branches > li.drop-target:not(.workspace-group) {
  background: var(--mar-fill-selection);
}

.workspace-group-toggle .tree-chevron {
  grid-column: 1;
  flex: 0 0 auto;
  font-size: var(--workspace-tree-control);
}

.workspace-group-toggle > span {
  grid-column: 3;
  margin-left: calc(
    var(--workspace-tree-status-label-gap) - var(--workspace-tree-arrow-content-gap)
  );
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-group-toggle.expanded .tree-chevron,
.node-expand-button.expanded .tree-chevron {
  transform: rotate(90deg);
}

.tree-chevron {
  transition: transform var(--mar-motion-duration-collapse) var(--mar-motion-easing-collapse);
}

.workspace-branch-enter-active,
.workspace-branch-leave-active {
  interpolate-size: allow-keywords;
  overflow: hidden;
  transition: height var(--mar-motion-duration-collapse) var(--mar-motion-easing-collapse);
}

.workspace-branch-enter-from,
.workspace-branch-leave-to {
  height: 0;
}

.workspace-branch-enter-to,
.workspace-branch-leave-from {
  height: var(--workspace-branch-height, auto);
}

@media (prefers-reduced-motion: reduce) {
  .tree-chevron,
  .workspace-branch-enter-active,
  .workspace-branch-leave-active {
    transition: none;
  }
}

.workspace-branches.workspace-group-branches {
  padding-left: 0;
}

.workspace-branches.workspace-group-branches > li {
  padding-left: calc(var(--workspace-tree-leading) + var(--workspace-tree-indent) * 2);
}

.workspace-tree-filter {
  padding: 8px 10px;
}

.workspace-tree-filter :deep(.mar-ui-input) {
  width: 100%;
}

.tree-node {
  display: block;
  width: 100%;
  min-width: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--mar-text-secondary);
  padding: var(--workspace-tree-row-padding) 7px var(--workspace-tree-row-padding) 0;
  min-height: var(--workspace-tree-row-height);
  font-weight: 400;
  text-align: left;
  cursor: pointer;
}

.tree-node-content {
  display: grid;
  width: 100%;
  min-width: 0;
  grid-template-columns: var(--workspace-tree-icon) minmax(0, 1fr);
  align-items: center;
  column-gap: var(--workspace-tree-status-label-gap);
}

.tree-node-content > span:last-child,
.workspace-branch-content > span {
  display: block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tree-type-icon {
  flex: 0 0 auto;
  width: var(--workspace-tree-icon);
  height: var(--workspace-tree-icon);
  font-size: var(--workspace-tree-icon);
}

.tree-node-icon {
  position: relative;
  display: inline-flex;
  width: var(--workspace-tree-icon);
  height: var(--workspace-tree-icon);
}

.state-dot {
  right: -2px;
  bottom: -1px;
}

.state-dot.offline {
  --marker-tint: var(--mar-marker-warning-tint);
  background-color: var(--mar-color-warning-text);
}

.workspace-branches {
  display: flow-root;
  margin: 0;
  padding: 0;
  list-style: none;
}

.workspace-branches:empty {
  display: none;
}

.workspace-branches > li {
  position: relative;
  display: flex;
  min-width: 0;
  align-items: center;
  min-height: var(--workspace-tree-row-height);
  margin: var(--workspace-tree-row-margin) 0;
  padding-left: calc(var(--workspace-tree-leading) + var(--workspace-tree-indent));
  border-radius: var(--mar-radius-selection);
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
}

@media (prefers-reduced-motion: no-preference) {
  .workspace-branches > li:not(.workspace-group, :hover) {
    transition: background-color var(--mar-motion-duration-collapse)
      var(--mar-motion-easing-collapse);
  }
}

.workspace-branches > li:hover {
  background: var(--mar-fill-row-hover);
}

.workspace-branches > li.selected,
.workspace-branches > li.selected:hover {
  background: var(--mar-fill-selection);
}

.workspace-branches > li.dragging {
  opacity: 0.45;
}

.workspace-branches .workspace-branch-button {
  flex: 1;
  min-width: 0;
  width: 100%;
  overflow: hidden;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--mar-text-secondary);
  font-weight: 400;
  padding: var(--workspace-tree-row-padding) 6px var(--workspace-tree-row-padding)
    var(--workspace-tree-label-leading);
  min-height: var(--workspace-tree-row-height);
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: grab;
}

.workspace-branches > li.selected > .workspace-branch-button {
  color: var(--mar-text-primary);
}

.workspace-branches .workspace-branch-button:active {
  cursor: grabbing;
}

@media (max-width: 767px) {
  .workspace-group-toggle > span {
    white-space: normal;
    overflow-wrap: anywhere;
  }
}

@media (min-width: 768px) {
  .node-tree {
    --workspace-tree-row-height: 28px;
    --workspace-tree-row-padding: 2px;
  }
}

.tree-more-button {
  --mar-ui-action-icon-size: 14px;
  display: inline-grid;
  width: 24px;
  height: 24px;
  flex: 0 0 auto;
  place-items: center;
  border: 0;
  border-radius: var(--mar-radius-control);
  background: transparent;
  color: var(--mar-text-secondary);
  cursor: pointer;
}

.tree-more-button:disabled {
  cursor: not-allowed;
}

.workspace-branch-content {
  display: block;
  min-width: 0;
}

.tree-node-row {
  --mar-icon-status-surface: var(--mar-bg-panel);
  padding-inline-start: var(--section-indent);
  display: grid;
  min-width: 0;
  grid-template-columns: var(--node-toggle-size) minmax(0, 1fr);
  align-items: center;
  margin: var(--workspace-tree-row-margin) 0;
  border-radius: var(--mar-radius-selection);
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
}

.tree-node-row.actions-visible {
  grid-template-columns:
    var(--node-toggle-size) minmax(0, 1fr)
    24px;
}

.tree-node-row.dragging {
  opacity: 0.5;
}

.tree-node-row.drop-target,
.tree-node-row.drop-target:hover {
  --mar-icon-status-surface: var(--mar-fill-selection);
  background: var(--mar-fill-selection);
}

.tree-node-row:is(.drop-target, .drop-before, .drop-after),
.workspace-group.drop-target > .workspace-group-toggle {
  position: relative;
}

:is(.tree-node-row, .workspace-branches > li:not(.workspace-group)):is(
    .drop-target,
    .drop-before,
    .drop-after
  )::after,
.workspace-group.drop-target > .workspace-group-toggle::after {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
}

:is(.tree-node-row, .workspace-branches > li:not(.workspace-group)).drop-target::after,
.workspace-group.drop-target > .workspace-group-toggle::after {
  border: var(--mar-drop-indicator-width) solid var(--mar-drop-indicator);
  border-radius: inherit;
}

:is(.tree-node-row, .workspace-branches > li:not(.workspace-group)).drop-before::after {
  border-top: var(--mar-drop-indicator-width) solid var(--mar-drop-indicator);
}

:is(.tree-node-row, .workspace-branches > li:not(.workspace-group)).drop-after::after {
  border-bottom: var(--mar-drop-indicator-width) solid var(--mar-drop-indicator);
}

.tree-node-row:hover {
  --mar-icon-status-surface: var(--mar-fill-row-hover);
  background: var(--mar-fill-row-hover);
}

.node-expand-button {
  display: inline-grid;
  width: var(--node-toggle-size);
  height: var(--workspace-tree-row-height);
  flex: 0 0 auto;
  place-items: center;
  border: 0;
  background: transparent;
  color: var(--mar-text-secondary);
  padding: 0;
  cursor: pointer;
}

.node-expand-button :deep(.mar-icon) {
  font-size: var(--workspace-tree-control);
}

.node-expand-spacer {
  width: var(--node-toggle-size);
  height: var(--workspace-tree-row-height);
  flex: 0 0 auto;
}

.node-expand-button:hover,
.node-expand-button:focus-visible:not(:where([data-mar-quiet-focus])) {
  color: var(--mar-text-primary);
}

.tree-node-row.selected {
  --mar-icon-status-surface: var(--mar-fill-selection);
  background: var(--mar-fill-selection);
}

.tree-node-row.selected:hover {
  background: var(--mar-fill-selection);
}

.tree-node-row.selected .tree-node {
  color: var(--mar-text-primary);
}

.tree-node:focus-visible,
.node-expand-button:focus-visible,
.workspace-group-toggle:focus-visible,
.workspace-branch-button:focus-visible {
  outline-offset: -1px;
}

.tree-node-row .tree-node {
  min-width: 0;
}

.node-tree-actions {
  display: inline-flex;
  gap: 1px;
  padding-right: 3px;
}

.workspace-row-actions {
  flex: 0 0 auto;
  padding-right: 3px;
}

.tree-status {
  padding: 12px 16px;
}

.tree-foot {
  font-size: var(--mar-font-size-meta);
  line-height: 1.5;
  margin: 0 0.9rem;
  padding: 0.25rem 0.1rem 0;
  color: var(--mar-text-muted);
}

@media (max-width: 767px) {
  .node-row span:not(.state-dot),
  .node-row code {
    display: none;
  }
}
@media (forced-colors: active) {
  .workspace-branches > li.selected,
  .tree-node-row.selected {
    outline: 1px solid CanvasText;
    outline-offset: -1px;
  }
}
</style>

<style scoped>
.node-tree-actions :deep(.mar-icon-button) {
  width: 23px;
  height: 23px;
  border-radius: 4px;
}
</style>

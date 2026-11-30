<script setup lang="ts">
import { useRowContextMenu } from '../overlays/row-context-menu.js';
import './view-toolbar-control.css';
import '../session/session-markers.css';
import { computed, nextTick, ref, shallowRef, useId, watch, watchEffect } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDropdown, MarDropdownItem, MarDropdownMenu } from '@myagentroam/mar-ui/dropdown';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import type { SessionCollaborationEdge } from '@myagentroam/protocol';
import type { NavigationSession } from '../../service/session-navigation-projection.js';
import { translate } from '../../service/locale-preference-service.js';
import {
  boundCollaborationGraph,
  buildCollaborationGraph,
  collaborationNodeSize,
  focusCollaborationGraph,
  MAX_COLLABORATION_SCALE,
  MIN_COLLABORATION_SCALE,
  zoomCollaborationGraph,
  type GraphCamera,
  type GraphPoint
} from '../../util/collaboration-graph.js';
import {
  isLargeCollaborationNetwork,
  projectCollaborationView,
  type CollaborationViewMode
} from '../../util/collaboration-view.js';
import WorkspaceCollaborationToolbar from './WorkspaceCollaborationToolbar.vue';

/** Owns the local graph projection, branch expansion and camera, never session or board state. */
const props = defineProps<{
  anchor: string;
  selected: string | undefined;
  selectedEdge: SessionCollaborationEdge | undefined;
  sessions: readonly NavigationSession[];
  sharing: readonly SessionCollaborationEdge[];
  truncated: boolean;
  showActivity: boolean;
  canOpenSession: boolean;
}>();
const emit = defineEmits<{
  select: [id: string];
  board: [edge: SessionCollaborationEdge];
  open: [sessionId: string, destination: 'main' | 'aside'];
}>();
const arrow = useId();
const help = useId();
const port = ref<HTMLElement>();
const size = shallowRef({ width: 0, height: 0 });
const topology = computed<{
  sessions: readonly Pick<NavigationSession, 'id' | 'parentSessionId'>[];
  sharing: readonly SessionCollaborationEdge[];
}>((previous) => {
  const { sessions, sharing } = props;
  // Activity and title updates must not re-layout the canvas or interrupt a gesture.
  if (
    previous &&
    sessions.length === previous.sessions.length &&
    sharing.length === previous.sharing.length &&
    sessions.every(
      ({ id, parentSessionId }, i) =>
        id === previous.sessions[i]?.id && parentSessionId === previous.sessions[i]?.parentSessionId
    ) &&
    sharing.every(
      ({ ownerSessionId, followerSessionId }, i) =>
        ownerSessionId === previous.sharing[i]?.ownerSessionId &&
        followerSessionId === previous.sharing[i]?.followerSessionId
    )
  )
    return previous;
  return { sessions, sharing };
});
const labels = computed(() => new Map(props.sessions.map(({ id, title }) => [id, title])));
const large = computed(() => isLargeCollaborationNetwork(topology.value.sessions));
const viewMode = ref<CollaborationViewMode>(large.value ? 'running' : 'all');
const expanded = shallowRef<ReadonlySet<string | null>>(new Set());
const running = computed(() =>
  props.sessions
    .filter(({ status }) => status === 'RUNNING')
    .map(({ id, title, parentSessionId }) => ({
      id,
      title,
      parentTitle: parentSessionId === null ? undefined : labels.value.get(parentSessionId)
    }))
);
const runningIds = computed<readonly string[]>((previous) => {
  const ids = running.value.map(({ id }) => id);
  return previous?.length === ids.length && ids.every((id, i) => id === previous[i])
    ? previous
    : ids;
});
const projection = computed(() =>
  projectCollaborationView({
    anchor: props.anchor,
    ...topology.value,
    running: runningIds.value,
    mode: viewMode.value,
    large: large.value,
    expanded: expanded.value
  })
);
const graph = computed(() =>
  buildCollaborationGraph(
    topology.value.sessions.filter(({ id }) => projection.value.visible.has(id)),
    topology.value.sharing,
    projection.value.groups
  )
);
const descriptions = computed(() => {
  const descriptions = new Map<string, string[]>();
  const add = (id: string, description: string) => {
    const items = descriptions.get(id) ?? [];
    items.push(description);
    descriptions.set(id, items);
  };
  for (const session of props.sessions) {
    if (isRunning(session)) add(session.id, translate('collaboration.running'));
  }
  for (const { from, to, kind } of graph.value.edges) {
    if (kind === 'group') continue;
    const source = labels.value.get(from)!;
    const target = labels.value.get(to)!;
    add(
      from,
      translate(kind === 'parent' ? 'collaboration.childRelation' : 'collaboration.sharesWith', {
        title: target
      })
    );
    add(
      to,
      translate(kind === 'parent' ? 'collaboration.parentRelation' : 'collaboration.followsBoard', {
        title: source
      })
    );
  }
  return descriptions;
});
function isRunning(session: NavigationSession) {
  return props.showActivity && session.status === 'RUNNING';
}
const camera = shallowRef<GraphCamera>({ scale: 1, x: 0, y: 0 });
const canZoomOut = computed(() => camera.value.scale > MIN_COLLABORATION_SCALE);
const canZoomIn = computed(() => camera.value.scale < MAX_COLLABORATION_SCALE);
const initialized = ref(false);
const dragging = ref(false);
let manual = false;
let blockClick = false;
let gesture: { id: number; x: number; y: number; camera: GraphCamera } | undefined;
const touches = new Map<number, GraphPoint>();
let pinchStart: { center: GraphPoint; distance: number; camera: GraphCamera } | undefined;

watchEffect((cleanup) => {
  const element = port.value;
  if (!element) return;
  const observer = new ResizeObserver(() => {
    size.value = { width: element.clientWidth, height: element.clientHeight };
  });
  observer.observe(element);
  // Before a drag starts, a removed hit target can leave the pointer ending outside the canvas.
  const document = element.ownerDocument;
  document.addEventListener('pointerup', end, true);
  document.addEventListener('pointercancel', end, true);
  cleanup(() => {
    observer.disconnect();
    document.removeEventListener('pointerup', end, true);
    document.removeEventListener('pointercancel', end, true);
  });
});

watch(graph, ({ nodes, edges }) => {
  const viewport = port.value;
  const focused = viewport?.ownerDocument.activeElement;
  if (!viewport || !focused || !viewport.contains(focused)) return;
  let removed = false;
  const focusedNode = focused.closest<HTMLElement>('[data-network-node]');
  if (focusedNode) {
    removed = !nodes.has(focusedNode.dataset.networkNode!);
  } else if (focused instanceof SVGPathElement && focused.classList.contains('edge-hit-area')) {
    const { owner, follower } = focused.dataset;
    removed = !edges.some(
      ({ kind, from, to }) => kind === 'sharing' && from === owner && to === follower
    );
  }
  if (removed) {
    viewport.focus({ preventScroll: true });
  }
});

watch(
  () => props.canOpenSession,
  (canOpen) => {
    const viewport = port.value;
    const focused = viewport?.ownerDocument.activeElement;
    if (
      !canOpen &&
      viewport?.contains(focused ?? null) &&
      focused?.closest('.network-node-actions')
    ) {
      viewport.focus({ preventScroll: true });
    }
  }
);

watch([graph, size, viewMode], ([next, viewport, mode], [previous, oldViewport, oldMode]) => {
  const current = next.nodes.get(props.anchor);
  if (!current || !viewport.width || !viewport.height) return;
  const old = previous.nodes.get(props.anchor);
  if (!initialized.value || mode !== oldMode || (!manual && previous === next)) {
    camera.value = focusCollaborationGraph(next, viewport, large.value ? undefined : props.anchor);
    initialized.value = true;
  } else {
    camera.value = boundCollaborationGraph(next, viewport, {
      scale: camera.value.scale,
      x:
        camera.value.x +
        (viewport.width - oldViewport.width) / 2 +
        ((old?.x ?? current.x) - current.x) * camera.value.scale,
      y:
        camera.value.y +
        (viewport.height - oldViewport.height) / 2 +
        ((old?.y ?? current.y) - current.y) * camera.value.scale
    });
  }
  if (pinchStart) beginPinch();
});

function position(id?: string, keepScale = false) {
  manual = true;
  camera.value = focusCollaborationGraph(
    graph.value,
    size.value,
    id,
    keepScale ? camera.value.scale : undefined
  );
}

async function locateRunning(id: string) {
  if (!graph.value.nodes.has(id) || !size.value.width) return;
  manual = true;
  camera.value = focusCollaborationGraph(graph.value, size.value, id, MAX_COLLABORATION_SCALE);
  // The dropdown restores focus on command before the canvas transfers it to the located node.
  await nextTick();
  port.value
    ?.querySelector<HTMLElement>(`[data-network-node='${CSS.escape(id)}'] .network-node`)
    ?.focus({ preventScroll: true });
}

async function toggleGroup(parent: string | null, id: string, event: MouseEvent) {
  const next = new Set(expanded.value);
  if (!next.delete(parent)) next.add(parent);
  expanded.value = next;
  if (event.detail === 0) {
    await nextTick();
    showFocused(id);
  }
}

function zoom(factor: number, x = size.value.width / 2, y = size.value.height / 2) {
  manual = true;
  camera.value = zoomCollaborationGraph(graph.value, size.value, camera.value, { x, y }, factor);
}

const contextMenus = useRowContextMenu();
let openNodeMenuId: string | undefined;

function updateNodeMenu(id: string, visible: boolean) {
  if (visible) openNodeMenuId = id;
  else if (openNodeMenuId === id) openNodeMenuId = undefined;
}

function closeNodeMenu() {
  contextMenus.close(openNodeMenuId);
}

function wheel(event: WheelEvent) {
  if (event.ctrlKey || event.metaKey || !port.value) return;
  event.preventDefault();
  closeNodeMenu();
  const rect = port.value.getBoundingClientRect();
  const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
  const delta = Math.max(-300, Math.min(300, event.deltaY * units));
  zoom(Math.exp(-delta / 400), event.clientX - rect.left, event.clientY - rect.top);
}

function down(event: PointerEvent) {
  if (event.button !== 0) return;
  if (event.pointerType === 'touch') {
    touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (touches.size > 1) {
      if (touches.size === 2) {
        // Keep the gesture on the canvas even if a live update removes the touched node or edge.
        for (const id of touches.keys()) port.value?.setPointerCapture(id);
        closeNodeMenu();
        beginPinch();
      } else {
        port.value?.setPointerCapture(event.pointerId);
      }
      gesture = undefined;
      dragging.value = true;
      blockClick = true;
      manual = true;
      return;
    }
  } else if (!event.isPrimary || touches.size) return;
  gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, camera: camera.value };
  blockClick = false;
}

function measurePinch() {
  const [first, second] = touches.values();
  const rect = port.value?.getBoundingClientRect();
  if (!first || !second || !rect) return;
  return {
    center: { x: (first.x + second.x) / 2 - rect.left, y: (first.y + second.y) / 2 - rect.top },
    distance: Math.max(1, Math.hypot(second.x - first.x, second.y - first.y))
  };
}

function beginPinch() {
  const pair = measurePinch();
  pinchStart = pair && { ...pair, camera: camera.value };
}

function move(event: PointerEvent) {
  if (touches.has(event.pointerId)) {
    touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const next = pinchStart && measurePinch();
    if (pinchStart && next) {
      // Pointer moves arrive separately. Clamping an incremental ratio would introduce drift.
      camera.value = zoomCollaborationGraph(
        graph.value,
        size.value,
        pinchStart.camera,
        pinchStart.center,
        next.distance / pinchStart.distance,
        next.center
      );
      return;
    }
  }
  if (gesture?.id !== event.pointerId) return;
  if (event.pointerType === 'mouse' && !(event.buttons & 1)) {
    end(event);
    return;
  }
  const dx = event.clientX - gesture.x;
  const dy = event.clientY - gesture.y;
  if (!dragging.value) {
    if (Math.hypot(dx, dy) < 6) return;
    port.value?.setPointerCapture(event.pointerId);
    dragging.value = true;
    blockClick = true;
  }
  manual = true;
  camera.value = boundCollaborationGraph(graph.value, size.value, {
    ...gesture.camera,
    x: gesture.camera.x + dx,
    y: gesture.camera.y + dy
  });
}

function end(event: PointerEvent) {
  if (touches.delete(event.pointerId)) {
    beginPinch();
    if (touches.size >= 2) return;
    const [remaining] = touches;
    if (remaining) {
      const [id, point] = remaining;
      gesture = { id, ...point, camera: camera.value };
      return;
    }
  } else if (gesture?.id !== event.pointerId) return;
  gesture = undefined;
  dragging.value = false;
}

function lostCapture(event: PointerEvent) {
  // Ignore the original target losing capture when the canvas takes it over.
  if (!port.value?.hasPointerCapture(event.pointerId)) end(event);
}

function nodeTooltip(id: string): string | undefined {
  const title = port.value?.querySelector<HTMLElement>(`[data-node-title='${CSS.escape(id)}']`);
  if (title && title.clientHeight > 0 && title.scrollHeight > title.clientHeight) {
    return title.textContent?.trim() || undefined;
  }
}

function stopDragClick(event: MouseEvent) {
  if (!blockClick || event.detail === 0) return;
  event.preventDefault();
  event.stopPropagation();
}

function keyboard(event: KeyboardEvent) {
  if (event.target !== port.value) return;
  if (event.key === '+' || event.key === '=') zoom(1.2);
  else if (event.key === '-') zoom(1 / 1.2);
  else if (event.key === 'Home') position(props.anchor, true);
  else {
    const x = event.key === 'ArrowLeft' ? 64 : event.key === 'ArrowRight' ? -64 : 0;
    const y = event.key === 'ArrowUp' ? 64 : event.key === 'ArrowDown' ? -64 : 0;
    if (!x && !y) return;
    manual = true;
    camera.value = boundCollaborationGraph(graph.value, size.value, {
      ...camera.value,
      x: camera.value.x + x,
      y: camera.value.y + y
    });
  }
  event.preventDefault();
}

function showFocused(id: string, event?: FocusEvent) {
  // A pointer can focus a partially visible node before click. Keep that hit target in place.
  if (event && !(event.currentTarget as HTMLElement).matches(':focus-visible')) return;
  if (gesture || dragging.value) return;
  const point = graph.value.nodes.get(id);
  if (!point || !size.value.width) return;
  const x = camera.value.x + point.x * camera.value.scale;
  const y = camera.value.y + point.y * camera.value.scale;
  const insetX = (collaborationNodeSize.width * camera.value.scale) / 2 + 3;
  const insetY = (collaborationNodeSize.height * camera.value.scale) / 2 + 3;
  if (x < insetX || y < insetY || x > size.value.width - insetX || y > size.value.height - insetY)
    position(id, true);
}

function isSelectedEdge(owner: string, follower: string) {
  return (
    props.selectedEdge?.ownerSessionId === owner &&
    props.selectedEdge.followerSessionId === follower
  );
}

function selectEdge(ownerSessionId: string, followerSessionId: string) {
  emit('board', { ownerSessionId, followerSessionId });
}

function distanceToEdge(path: SVGPathElement, point: DOMPoint) {
  const length = path.getTotalLength();
  const step = length / 16;
  const distanceAt = (at: number) => {
    const p = path.getPointAtLength(at);
    return (p.x - point.x) ** 2 + (p.y - point.y) ** 2;
  };
  let center = 0;
  let best = distanceAt(0);
  // Bracket the nearest part of the curve, then refine within that part.
  for (let i = 1; i <= 16; i++) {
    const candidate = distanceAt(i * step);
    if (candidate >= best) continue;
    center = i * step;
    best = candidate;
  }
  let low = Math.max(0, center - step);
  let high = Math.min(length, center + step);
  for (let i = 0; i < 12; i++) {
    const left = low + (high - low) / 3;
    const right = high - (high - low) / 3;
    if (distanceAt(left) < distanceAt(right)) high = right;
    else low = left;
  }
  return Math.min(best, distanceAt((low + high) / 2));
}

function activateEdge(event: MouseEvent, owner: string, follower: string) {
  const target = event.currentTarget as SVGPathElement;
  const transform = target.getScreenCTM();
  if (event.detail === 0 || !transform) {
    selectEdge(owner, follower);
    return;
  }
  // Wide touch strokes can overlap; choose the nearest centerline, not the last painted edge.
  const candidates = target.ownerDocument
    .elementsFromPoint(event.clientX, event.clientY)
    .filter(
      (element): element is SVGPathElement =>
        element instanceof SVGPathElement &&
        element.ownerSVGElement === target.ownerSVGElement &&
        element.classList.contains('edge-hit-area')
    );
  if (candidates.length < 2) {
    selectEdge(owner, follower);
    return;
  }
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(transform.inverse());
  let closest = target;
  let best = distanceToEdge(target, point);
  for (const candidate of candidates) {
    if (candidate === target) continue;
    const distance = distanceToEdge(candidate, point);
    if (distance >= best) continue;
    closest = candidate;
    best = distance;
  }
  if (closest !== target && target.ownerDocument.activeElement === target) {
    closest.focus({ preventScroll: true });
  }
  selectEdge(closest.dataset.owner!, closest.dataset.follower!);
}

function showFocusedEdge(event: FocusEvent) {
  const path = event.currentTarget as SVGPathElement;
  if (gesture || dragging.value || !path.matches(':focus-visible')) return;
  const point = path.getPointAtLength(path.getTotalLength() / 2);
  const { scale, x, y } = camera.value;
  const { width, height } = size.value;
  const screenX = x + point.x * scale;
  const screenY = y + point.y * scale;
  if (screenX >= 14 && screenX <= width - 14 && screenY >= 14 && screenY <= height - 14) return;
  manual = true;
  camera.value = boundCollaborationGraph(graph.value, size.value, {
    scale,
    x: width / 2 - point.x * scale,
    y: height / 2 - point.y * scale
  });
}
</script>

<template>
  <section class="network" :aria-label="translate('collaboration.relationships')">
    <WorkspaceCollaborationToolbar
      :mode="viewMode"
      :running="running"
      :show-activity="showActivity"
      :truncated="truncated"
      @mode="viewMode = $event"
      @locate="locateRunning"
    />
    <div
      ref="port"
      class="network-viewport"
      :class="{ 'is-dragging': dragging }"
      tabindex="0"
      :aria-label="translate('collaboration.relationships')"
      :aria-describedby="help"
      @wheel="wheel"
      @pointerdown="down"
      @pointermove="move"
      @lostpointercapture="lostCapture"
      @click.capture="stopDragClick"
      @keydown="keyboard"
    >
      <span :id="help" class="network-hint">{{ translate('collaboration.canvasHint') }}</span>
      <div
        v-if="initialized"
        class="network-world"
        :style="{
          width: `${graph.width}px`,
          height: `${graph.height}px`,
          transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})`
        }"
      >
        <svg class="network-edges" :width="graph.width" :height="graph.height">
          <defs>
            <marker
              v-for="variant in ['muted', 'related']"
              :id="`${arrow}-${variant}`"
              :key="variant"
              markerUnits="userSpaceOnUse"
              markerWidth="8"
              markerHeight="10"
              refX="6"
              refY="5"
              orient="auto"
            >
              <path
                class="network-arrow"
                :class="{ 'is-related': variant === 'related' }"
                d="M2 1.5 6 5 2 8.5"
              />
            </marker>
          </defs>
          <g
            v-for="edge in graph.edges"
            :key="`${edge.kind}:${JSON.stringify([edge.from, edge.to])}`"
            :class="{
              'is-selected-edge': edge.kind === 'sharing' && isSelectedEdge(edge.from, edge.to)
            }"
          >
            <path
              :d="edge.path"
              aria-hidden="true"
              :class="[
                `edge-${edge.kind}`,
                { 'is-related': edge.from === selected || edge.to === selected }
              ]"
              :marker-end="
                edge.kind === 'parent'
                  ? `url(#${arrow}-${edge.from === selected || edge.to === selected ? 'related' : 'muted'})`
                  : undefined
              "
            />
            <path
              v-if="edge.kind === 'sharing'"
              :d="edge.path"
              class="edge-hit-area"
              role="button"
              tabindex="0"
              :data-owner="edge.from"
              :data-follower="edge.to"
              :aria-label="
                translate('collaboration.sharingRelation', {
                  owner: labels.get(edge.from)!,
                  follower: labels.get(edge.to)!
                })
              "
              :aria-pressed="isSelectedEdge(edge.from, edge.to)"
              @focus="showFocusedEdge"
              @click="activateEdge($event, edge.from, edge.to)"
              @keydown.enter.prevent="selectEdge(edge.from, edge.to)"
              @keydown.space.prevent
              @keyup.space.prevent="selectEdge(edge.from, edge.to)"
            />
          </g>
        </svg>
        <template v-for="session in sessions" :key="session.id">
          <div
            v-if="graph.nodes.has(session.id)"
            class="network-node-shell"
            :data-network-node="session.id"
            :style="{
              left: `${graph.nodes.get(session.id)!.x}px`,
              top: `${graph.nodes.get(session.id)!.y}px`,
              width: `${collaborationNodeSize.width}px`,
              height: `${collaborationNodeSize.height}px`
            }"
            @contextmenu="canOpenSession && contextMenus.open(session.id, $event)"
            @keydown="canOpenSession && contextMenus.open(session.id, $event)"
          >
            <button
              v-tooltip="() => nodeTooltip(session.id)"
              type="button"
              class="network-node"
              :class="{
                'is-current': session.id === anchor,
                'is-selected': session.id === selected
              }"
              :aria-pressed="session.id === selected"
              :aria-current="session.id === anchor ? 'true' : undefined"
              :aria-description="descriptions.get(session.id)?.join('; ')"
              @focus="showFocused(session.id, $event)"
              @click="emit('select', session.id)"
            >
              <span class="network-node-icon">
                <MarIcon name="agent-session" :size="18" />
                <span
                  v-if="isRunning(session)"
                  class="network-node-running mar-icon-status-badge"
                  aria-hidden="true"
                />
              </span>
              <span class="network-node-copy">
                <span class="network-node-title" :data-node-title="session.id">{{
                  session.title
                }}</span>
                <span v-if="session.id === anchor" class="network-node-badge">{{
                  translate('collaboration.current')
                }}</span>
                <span
                  v-else-if="isRunning(session)"
                  class="network-node-badge"
                  aria-hidden="true"
                  >{{ translate('collaboration.running') }}</span
                >
              </span>
            </button>
            <MarDropdown
              :ref="contextMenus.bind(session.id)"
              class="network-node-actions"
              placement="bottom-end"
              :persistent="false"
              :disabled="!canOpenSession"
              @visible-change="updateNodeMenu(session.id, $event)"
              @command="
                ($event === 'aside' || $event === 'main') && emit('open', session.id, $event)
              "
            >
              <MarButton
                v-tooltip="translate('sessionGroups.actions')"
                class="network-node-more mar-icon-action mar-icon-action--inline"
                icon="more"
                text
                :aria-label="translate('collaboration.sessionActions', { title: session.title })"
                @focus="showFocused(session.id, $event)"
              />
              <template #dropdown>
                <MarDropdownMenu @pointerdown.stop @wheel.stop>
                  <MarDropdownItem icon="split" command="aside">
                    {{ translate('sessionGroups.openAside') }}
                  </MarDropdownItem>
                  <MarDropdownItem icon="external-link" command="main">
                    {{ translate('sessionGroups.openMain') }}
                  </MarDropdownItem>
                </MarDropdownMenu>
              </template>
            </MarDropdown>
          </div>
        </template>
        <div
          v-for="group in projection.groups"
          :key="group.id"
          class="network-node-shell"
          :data-network-node="group.id"
          :style="{
            left: `${graph.nodes.get(group.id)!.x}px`,
            top: `${graph.nodes.get(group.id)!.y}px`,
            width: `${collaborationNodeSize.width}px`,
            height: `${collaborationNodeSize.height}px`
          }"
        >
          <button
            type="button"
            class="network-node network-group"
            :aria-expanded="group.expanded"
            :aria-description="
              group.parentSessionId === null
                ? undefined
                : translate('collaboration.parentRelation', {
                    title: labels.get(group.parentSessionId)!
                  })
            "
            @focus="showFocused(group.id, $event)"
            @click="toggleGroup(group.parentSessionId, group.id, $event)"
          >
            <MarIcon name="collection" :size="18" />
            <span>{{
              translate(
                group.expanded ? 'collaboration.expandedBranch' : 'collaboration.collapsedBranch',
                { count: group.count }
              )
            }}</span>
            <MarIcon :name="group.expanded ? 'chevron-up' : 'chevron-down'" :size="12" />
          </button>
        </div>
      </div>
    </div>
    <footer class="network-toolbar">
      <div class="network-legend">
        <span
          ><i class="legend-parent" aria-hidden="true" />{{
            translate('collaboration.parentEdge')
          }}</span
        >
        <span
          ><i class="legend-sharing" aria-hidden="true" />{{
            translate('collaboration.sharingEdge')
          }}</span
        >
        <span v-if="projection.groups.some(({ parentSessionId }) => parentSessionId !== null)"
          ><i class="legend-group" aria-hidden="true" />{{
            translate('collaboration.groupEdge')
          }}</span
        >
        <span>
          <span class="mar-session-activity" aria-hidden="true"><i /></span>
          {{ translate('collaboration.running') }}
        </span>
      </div>
      <div
        class="network-controls"
        role="group"
        :aria-label="translate('collaboration.viewControls')"
      >
        <div class="network-zoom" role="group" :aria-label="translate('collaboration.zoom')">
          <MarButton
            icon="subtract"
            text
            :aria-label="translate('collaboration.zoomOut')"
            v-tooltip="translate('collaboration.zoomOut')"
            :aria-disabled="!canZoomOut || undefined"
            @click="canZoomOut && zoom(1 / 1.2)"
          />
          <output>{{ Math.round(camera.scale * 100) }}%</output>
          <MarButton
            icon="plus"
            text
            :aria-label="translate('collaboration.zoomIn')"
            v-tooltip="translate('collaboration.zoomIn')"
            :aria-disabled="!canZoomIn || undefined"
            @click="canZoomIn && zoom(1.2)"
          />
        </div>
        <MarButton
          class="network-fit mar-view-toolbar-control"
          icon="fit"
          :aria-label="translate('collaboration.fit')"
          v-tooltip="translate('collaboration.fit')"
          @click="position()"
        />
        <MarButton icon="locate-current" @click="position(anchor, true)">{{
          translate('collaboration.locate')
        }}</MarButton>
      </div>
    </footer>
  </section>
</template>

<style scoped>
.network {
  --network-sharing-stroke: color-mix(
    in srgb,
    var(--mar-color-accent) 66%,
    var(--mar-text-secondary)
  );
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.network-viewport {
  flex: 1;
  position: relative;
  min-width: 0;
  min-height: 0;
  overflow: clip;
  touch-action: none;
  user-select: none;
  cursor: grab;
  background: var(--mar-bg-subtle);
}
.network-viewport.is-dragging,
.network-viewport.is-dragging :is(button, path) {
  cursor: grabbing;
}
.network-viewport:focus-visible {
  outline-offset: -2px;
}
.network-hint {
  position: absolute;
  width: 1px;
  height: 1px;
  clip-path: inset(50%);
  overflow: hidden;
  white-space: nowrap;
}
.network-world {
  position: absolute;
  inset: 0 auto auto 0;
  transform-origin: 0 0;
}
.network-edges {
  position: absolute;
  inset: 0;
  overflow: visible;
  pointer-events: none;
}
.network-edges :is(.edge-parent, .edge-sharing, .edge-group) {
  fill: none;
  stroke-width: 1.35;
}
.network-edges :is(.edge-parent, .network-arrow) {
  stroke: var(--mar-border-strong);
}
.network-edges .edge-sharing {
  stroke: var(--network-sharing-stroke);
  stroke-dasharray: 4 5;
}
.network-edges .edge-group {
  stroke: var(--mar-border-strong);
  stroke-dasharray: 1 4;
  stroke-linecap: round;
}
.network-edges .is-related {
  stroke-width: 1.65;
}
.network-edges :is(.edge-parent, .network-arrow).is-related {
  stroke: var(--mar-text-secondary);
}
.network-edges g:has(.edge-hit-area:focus-visible) .edge-sharing {
  stroke: var(--mar-text-primary);
  stroke-width: 2.5;
}
.network-edges .is-selected-edge .edge-sharing {
  stroke: var(--mar-color-accent);
  stroke-width: 2.5;
}
.edge-hit-area {
  fill: none;
  stroke: transparent;
  stroke-width: 14;
  vector-effect: non-scaling-stroke;
  pointer-events: stroke;
  cursor: pointer;
}
.edge-hit-area:focus-visible {
  outline: none;
}
@media (pointer: coarse) {
  .edge-hit-area {
    stroke-width: 28;
  }
}
.network-arrow {
  fill: none;
  stroke-width: 1.35;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.network-node-shell {
  position: absolute;
  transform: translate(-50%, -50%);
  --network-node-more-size: 1.875rem;
}
.network-node {
  box-sizing: border-box;
  inline-size: 100%;
  block-size: 100%;
  border-radius: var(--mar-radius-selection);
  border: 1px solid var(--mar-border-medium);
  background: var(--mar-bg-panel);
  color: var(--mar-text-primary);
  display: flex;
  align-items: center;
  gap: 0.375rem;
  padding: 0.1875rem 0.5rem;
  padding-inline-end: calc(var(--network-node-more-size) + 0.25rem);
  text-align: start;
  font-size: calc(var(--mar-font-size-detail) * 0.92);
  font-weight: 400;
  line-height: 1.25;
  cursor: pointer;
}
.network-node.is-selected {
  border-color: var(--mar-border-strong);
  background: var(--mar-fill-selection);
}
.network-node.is-current {
  /* The entry stays marked independently of the board selection or Agent activity. */
  border-color: var(--mar-conversation-activity-fg);
}
.network-node:hover:not(.is-selected) {
  background: var(--mar-fill-row-hover);
}
.network-group {
  padding-inline-end: 0.5rem;
  color: var(--mar-text-secondary);
  border-style: dashed;
}
.network-group > span {
  flex: 1;
  min-inline-size: 0;
}
.network-node-icon {
  position: relative;
  flex: none;
  display: grid;
  place-items: center;
  width: 1.125rem;
  height: 1.125rem;
  color: var(--mar-text-primary);
}
.network-node-running {
  --mar-icon-status-surface: var(--mar-bg-panel);
  inset-block-end: 0;
  inset-inline-end: 0;
}
.is-selected .network-node-running {
  --mar-icon-status-surface: var(--mar-fill-selection);
}
.network-node:hover:not(.is-selected) .network-node-running {
  --mar-icon-status-surface: var(--mar-fill-row-hover);
}
.network-node-copy {
  display: grid;
  min-width: 0;
}
.network-node-title {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  /* Keep the hidden lines measurable for the overflow-only tooltip. */
  -webkit-line-clamp: 2;
  overflow: clip;
  overflow-wrap: anywhere;
}
.network-node-badge {
  color: var(--mar-text-secondary);
}
.network-node-actions {
  position: absolute;
  inset-inline-end: 0.25rem;
  inset-block-start: 50%;
  transform: translateY(-50%);
}
.network-node-more {
  inline-size: var(--network-node-more-size);
  block-size: var(--network-node-more-size);
  padding: 0;
}
.network-toolbar,
.network-controls,
.network-legend,
.network-legend span {
  display: flex;
  align-items: center;
}
.network-toolbar {
  flex: none;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 0.5rem;
  border-top: 1px solid var(--mar-border-subtle);
  padding: 0.5rem 0.625rem;
}
.network-controls {
  gap: 0.375rem;
  flex-wrap: wrap;
  touch-action: manipulation;
}
.network-zoom {
  display: inline-flex;
  flex: none;
  align-items: stretch;
  border: 1px solid var(--mar-border-default);
  border-radius: var(--mar-radius-control);
  background: var(--mar-bg-panel);
}
.network-zoom > .mar-ui-button,
.network-fit {
  flex: none;
  inline-size: var(--mar-compact-control-size);
  padding-inline: 0;
}
.network-zoom > .mar-ui-button {
  border: 0;
  border-radius: calc(var(--mar-radius-control) - 1px);
  min-block-size: calc(var(--mar-compact-control-size) - 2px);
}
.network-zoom > [aria-disabled='true'] {
  color: var(--mar-text-disabled);
  cursor: not-allowed;
}
.network-zoom > .mar-ui-button:first-child {
  border-start-end-radius: 0;
  border-end-end-radius: 0;
}
.network-zoom > .mar-ui-button:last-child {
  border-start-start-radius: 0;
  border-end-start-radius: 0;
}
.network-zoom output {
  display: grid;
  place-items: center;
  min-inline-size: calc(4ch + 1rem);
  padding-inline: 0.5rem;
  box-sizing: border-box;
  border-inline: 1px solid var(--mar-border-subtle);
  font-size: var(--mar-font-size-meta);
  font-variant-numeric: tabular-nums;
}
.network-controls > .mar-ui-button + .mar-ui-button {
  margin-inline-start: 0;
}
.network-legend {
  flex-wrap: wrap;
  gap: 0.25rem 0.75rem;
  font-size: var(--mar-font-size-meta);
  color: var(--mar-text-secondary);
}
.network-legend span {
  max-inline-size: 100%;
  gap: 0.3rem;
}
.network-legend :is(.legend-parent, .legend-sharing, .legend-group) {
  position: relative;
  flex: none;
  width: 1.25rem;
  border-top: 1px solid var(--mar-border-strong);
}
.legend-parent::after {
  position: absolute;
  inset: -3px 1px auto auto;
  width: 4px;
  height: 4px;
  content: '';
  border: solid var(--mar-border-strong);
  border-width: 1px 1px 0 0;
  transform: rotate(45deg);
}
.network-legend .legend-sharing {
  border-top-color: var(--network-sharing-stroke);
  border-top-style: dashed;
}
.network-legend .legend-group {
  border-top-style: dotted;
}
</style>

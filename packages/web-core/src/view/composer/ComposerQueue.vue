<script
  setup
  lang="ts"
  generic="
    T extends {
      queueItemId: string;
      content: string;
      failed?: boolean | undefined;
      source?: ConversationQueueSource | undefined;
      createdAt?: number | undefined;
    }
  "
>
// Presents queued work and owns local drag and menu feedback; parents handle queue mutations.
import QueueResources from './QueueResources.vue';
import type { ComposerAttachmentFile, ConversationQueueSource } from '@myagentroam/protocol';
import { formatDateTime } from '../../util/time-presentation.js';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarInput } from '@myagentroam/mar-ui/input';
import {
  MarDropdown,
  MarDropdownMenu,
  MarDropdownItem,
  type MarDropdownInstance
} from '@myagentroam/mar-ui/dropdown';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { createMobileLayerHistoryService } from '../../service/mobile-layer-history-service.js';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { consoleKeyboardShortcutService } from '../../service/console-keyboard-shortcut-service.js';
import { MOBILE_WORKBENCH_VIEWPORT_QUERY } from '../../util/mobile-workbench.js';
import { queueKeys } from '../../service/console-shortcut-keys.js';
import { translate } from '../../service/locale-preference-service.js';
import type { RunnerCommandState } from '../../model/workbench.js';
import { composerMessagePresentation } from '../../util/composer-message.js';
import { composerMessageSource } from '../../util/conversation-presentation.js';

function queueDetails({ source, createdAt }: T) {
  if (!source) return;
  let label: string;
  if (source.kind === 'webhook') {
    const provider =
      source.provider === 'github' ? 'GitHub' : source.provider === 'gitlab' ? 'GitLab' : 'Webhook';
    const request =
      source.number === undefined
        ? undefined
        : (source.provider === 'gitlab' ? '!' : '#') + source.number;
    label = [provider, request, source.sha].filter(Boolean).join(' · ');
  } else if (source.kind === 'user') label = translate('generated.sessionPresentation.queueUser');
  else {
    const keys = {
      approval: 'queueApproval',
      'user-input': 'queueQuestion',
      urgent: 'queueUrgent',
      review_requested: 'queueReview',
      receipt: 'queueReceipt'
    } as const;
    label = source.nodeId + ' · ' + translate(`generated.sessionPresentation.${keys[source.kind]}`);
  }
  return createdAt === undefined ? label : label + ' · ' + formatDateTime(createdAt);
}
function queueTooltip(item: T, text: string) {
  return [queueDetails(item), text].filter(Boolean).join('\n');
}

// Presentation only: actions always get the original queue item, never the summary.
const rows = computed(() =>
  props.items.map((item) => {
    const message = composerMessagePresentation({ text: item.content });
    const text = message.restarted ? translate('presentation.systemRestartMessage') : message.text;
    const source = item.source ? undefined : composerMessageSource(message);
    return {
      item,
      message,
      text,
      source,
      resources: message.files.length + message.references.length > 0
    };
  })
);

const props = defineProps<{
  readonly imageResourceUrl?: ((path: string) => string) | undefined;
  readonly openAttachment?: ((file: ComposerAttachmentFile) => void) | undefined;
  readonly items: readonly T[];
  readonly paused: boolean;
  readonly loading: boolean;
  readonly editingQueueItemId: string | undefined;
  readonly editingContent: string;
  readonly goal: RunnerCommandState | undefined;
}>();

const emit = defineEmits<{
  dragStart: [queueItemId: string];
  reorder: [queueItemId: string];
  edit: [item: T];
  cancelEdit: [];
  updateContent: [value: string];
  save: [queueItemId: string];
  execute: [item: T, editedContent?: string];
  deleteItem: [queueItemId: string];
  saveGoal: [objective: string];
  clearGoal: [];
}>();

const goalEditing = ref(false);
const goalObjective = ref('');
const goalDetailsOpen = ref(false);
const goalEditor = ref<HTMLElement>();
const workList = ref<HTMLElement>();
let queueEditor: HTMLElement | undefined;
let editingQueueItem: HTMLElement | undefined;
let unregisterShortcuts: (() => void)[] = [];
function componentRoot(value: unknown): HTMLElement | undefined {
  const root = (value as { $el?: unknown } | null)?.$el;
  return root instanceof HTMLElement ? root : undefined;
}
function setQueueEditor(value: unknown): void {
  queueEditor = componentRoot(value);
}
// Keep zoomed controls visible without scrolling the surrounding conversation.
function revealQueueControl(control: EventTarget | null | undefined): void {
  const list = workList.value;
  if (!(control instanceof Element) || !list || list.scrollWidth <= list.clientWidth) return;
  const bounds = control.getBoundingClientRect();
  const left = list.getBoundingClientRect().left;
  const right = left + list.clientWidth;
  if (bounds.left < left) list.scrollLeft -= Math.ceil(left - bounds.left);
  else if (bounds.right > right) list.scrollLeft += Math.ceil(bounds.right - right);
}
async function editQueueItem(item: T): Promise<void> {
  emit('edit', item);
  await nextTick();
  if (props.editingQueueItemId === item.queueItemId) revealQueueControl(queueEditor);
}
function setEditingQueueItem(value: unknown): void {
  editingQueueItem = value instanceof HTMLElement ? value : undefined;
}
type SortCommand = 'top' | 'up' | 'down';
const openSortItemId = ref<string>();
// Keyboard focus and pointer hover can target different rows. Only one preview owns Escape.
const previewId = ref<string>();
function setPreview(id: string, open: boolean) {
  if (open) previewId.value = id;
  else if (previewId.value === id) previewId.value = undefined;
}
const sortMenus = new Map<string, MarDropdownInstance>();
const mobileContextMenuHistory = createMobileLayerHistoryService({
  isOpen: () => openSortItemId.value !== undefined,
  close: closeSortMenu
});
const nativeDragSource = ref<string>();
const nativeDragTarget = ref<string>();
const nativeDragSourceIndex = computed(() =>
  props.items.findIndex((item) => item.queueItemId === nativeDragSource.value)
);
const nativeDropEdge = computed(() => getNativeDropEdge(nativeDragTarget.value));
let lastPointerType: string | undefined;

function bindSortMenu(itemId: string, instance: unknown): void {
  if (instance) sortMenus.set(itemId, instance as MarDropdownInstance);
  else sortMenus.delete(itemId);
}

function closeSortMenu(): void {
  const itemId = openSortItemId.value;
  if (itemId !== undefined) sortMenus.get(itemId)?.handleClose();
}

function sortMenuVisibilityChanged(itemId: string, visible: boolean): void {
  if (visible) {
    if (openSortItemId.value !== itemId) closeSortMenu();
    openSortItemId.value = itemId;
  } else if (openSortItemId.value === itemId) openSortItemId.value = undefined;
}

function onItemPointerDown(event: PointerEvent): void {
  lastPointerType = event.pointerType;
}

function onNativeDragStart(event: DragEvent, queueItemId: string): void {
  if (event.target !== event.currentTarget) return;
  if (lastPointerType === 'touch' || lastPointerType === 'pen') {
    event.preventDefault();
    return;
  }
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-mar-queue-item', 'move');
  }
  nativeDragSource.value = queueItemId;
  nativeDragTarget.value = undefined;
}

function getNativeDropEdge(queueItemId: string | undefined): 'before' | 'after' | undefined {
  const source = nativeDragSourceIndex.value;
  if (source < 0 || queueItemId === undefined) return;
  const target = props.items.findIndex((item) => item.queueItemId === queueItemId);
  if (target < 0 || source === target) return;
  // Moving into the target index puts the source before it when moving up, after it going down.
  return source > target ? 'before' : 'after';
}

function onNativeDragOver(event: DragEvent, queueItemId: string): void {
  if (!getNativeDropEdge(queueItemId)) {
    nativeDragTarget.value = undefined;
    return;
  }
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  nativeDragTarget.value = queueItemId;
}

function onNativeDragLeave(event: DragEvent, queueItemId: string): void {
  if (nativeDragTarget.value !== queueItemId) return;
  if (
    event.relatedTarget instanceof Node &&
    (event.currentTarget as HTMLElement).contains(event.relatedTarget)
  )
    return;
  nativeDragTarget.value = undefined;
}

function clearNativeDrag(): void {
  nativeDragSource.value = undefined;
  nativeDragTarget.value = undefined;
}

function onNativeDrop(event: DragEvent, queueItemId: string): void {
  const source = nativeDragSource.value;
  if (source === undefined || !getNativeDropEdge(queueItemId)) return;
  event.preventDefault();
  clearNativeDrag();
  requestReorder(source, queueItemId);
}

function requestReorder(source: string, target: string): void {
  if (props.loading) return;
  emit('dragStart', source);
  emit('reorder', target);
}

function sortItem(command: SortCommand, itemId: string): void {
  // The grip owns its item ID even when the queue order changes while the menu is open.
  const index = props.items.findIndex((item) => item.queueItemId === itemId);
  if (index < 0) return;
  // Reorder inserts at the target index; using the head moves the item in a single request.
  const target = props.items[command === 'top' ? 0 : index + (command === 'up' ? -1 : 1)];
  if (target === undefined || target.queueItemId === itemId) return;
  requestReorder(itemId, target.queueItemId);
}

watch(
  rows,
  (current, previous) => {
    if (
      previewId.value &&
      !current.some(({ item, resources }) => item.queueItemId === previewId.value && resources)
    )
      previewId.value = undefined;
    const itemIds = current.map(({ item }) => item.queueItemId);
    if (nativeDragSource.value !== undefined && !itemIds.includes(nativeDragSource.value)) {
      clearNativeDrag();
    }
    const previousIds = new Set(previous.map(({ item }) => item.queueItemId));
    if (workList.value && itemIds.some((id) => !previousIds.has(id))) {
      workList.value.scrollTop = workList.value.scrollHeight;
    }
  },
  { flush: 'post' }
);
watch(() => props.editingQueueItemId, closeSortMenu);
onBeforeUnmount(() => {
  mobileContextMenuHistory.dispose();
  for (const unregister of unregisterShortcuts) unregister();
});
watch(
  () => props.goal?.goal?.objective,
  (objective) => (goalObjective.value = objective ?? ''),
  { immediate: true }
);
watch(
  () => props.goal?.goal?.id,
  () => {
    goalEditing.value = false;
    goalDetailsOpen.value = false;
  }
);

function startGoalEdit(): void {
  goalObjective.value = props.goal?.goal?.objective ?? '';
  goalEditing.value = true;
}

function cancelGoalEdit(): void {
  goalObjective.value = props.goal?.goal?.objective ?? '';
  goalEditing.value = false;
}

function updateGoal(): void {
  const objective = goalObjective.value.trim();
  if (objective.length === 0) return;
  emit('saveGoal', objective);
  goalEditing.value = false;
}

function executeQueueItem(item: T): void {
  emit(
    'execute',
    item,
    props.editingQueueItemId === item.queueItemId ? props.editingContent : undefined
  );
}

onMounted(() => {
  mobileContextMenuHistory.start();
  unregisterShortcuts = [
    consoleKeyboardShortcutService.registerRegion({
      scope: 'pane',
      root: () => editingQueueItem,
      blocksOtherScopes: false
    }),
    consoleKeyboardShortcutService.register({
      command: 'queueCancelEdit',
      priority: 110,
      scope: 'pane',
      owner: () => editingQueueItem,
      keys: [{ key: 'Escape' }],
      // Escape closes a resource preview before discarding an in-progress body edit.
      when: () =>
        props.editingQueueItemId !== undefined &&
        openSortItemId.value === undefined &&
        previewId.value === undefined,
      execute: () => {
        if (!props.loading) emit('cancelEdit');
        return 'HANDLED';
      }
    }),
    consoleKeyboardShortcutService.register({
      command: 'goalCancelEdit',
      priority: 110,
      scope: 'pane',
      owner: () => goalEditor.value,
      keys: [{ key: 'Escape' }],
      when: () => goalEditing.value,
      execute: () => {
        if (!props.loading) cancelGoalEdit();
        return 'HANDLED';
      }
    }),
    consoleKeyboardShortcutService.register({
      command: 'queueSaveEdit',
      priority: 110,
      scope: 'pane',
      owner: () => queueEditor,
      keys: queueKeys.save,
      when: (event) =>
        props.editingQueueItemId !== undefined &&
        (event.metaKey || !window.matchMedia(MOBILE_WORKBENCH_VIEWPORT_QUERY).matches),
      execute: () => {
        if (!props.loading && props.editingQueueItemId !== undefined)
          emit('save', props.editingQueueItemId);
        return 'HANDLED';
      }
    }),
    consoleKeyboardShortcutService.register({
      command: 'queueExecuteEdit',
      priority: 110,
      scope: 'pane',
      owner: () => queueEditor,
      keys: queueKeys.execute,
      when: () => props.items.some((item) => item.queueItemId === props.editingQueueItemId),
      execute: () => {
        const item = props.items.find(
          (candidate) => candidate.queueItemId === props.editingQueueItemId
        );
        if (item === undefined) return 'IGNORED';
        if (!props.loading) executeQueueItem(item);
        return 'HANDLED';
      }
    })
  ];
});
</script>

<template>
  <section
    v-if="items.length || goal?.goal"
    class="composer-queue"
    :class="{ 'editing-goal': goalEditing }"
    :aria-label="translate('generated.composerQueue.pendingWork')"
  >
    <div v-if="goal?.goal" class="work-item goal-card">
      <span class="work-item-kind goal-kind">{{
        translate('generated.composerQueue.goalType')
      }}</span>
      <div v-if="!goalEditing" class="goal-content-row">
        <p
          v-tooltip="{
            content: goal.goal.objective,
            placement: 'top-start',
            popperClass: 'goal-objective-tooltip'
          }"
          class="work-item-content goal-objective"
          tabindex="0"
        >
          {{ goal.goal.objective }}
        </p>
        <div class="work-item-actions goal-actions">
          <button class="mar-text-action" type="button" @click="goalDetailsOpen = true">
            {{ translate('goal.view') }}
          </button>
          <button class="mar-text-action" type="button" :disabled="loading" @click="startGoalEdit">
            {{ translate('goal.edit') }}
          </button>
          <button
            class="mar-text-action work-item-danger-action"
            type="button"
            :disabled="loading"
            @click="emit('clearGoal')"
          >
            {{ translate('goal.clear') }}
          </button>
        </div>
      </div>
      <div v-if="goalEditing" ref="goalEditor" class="goal-editor">
        <MarInput
          v-model="goalObjective"
          class="goal-objective-input"
          :readonly="loading"
          type="textarea"
          :rows="3"
          resize="vertical"
          maxlength="20000"
          :aria-label="translate('goal.objectiveLabel')"
        />
        <div class="work-item-actions goal-editor-actions">
          <button class="mar-text-action" type="button" :disabled="loading" @click="cancelGoalEdit">
            {{ translate('goal.cancel') }}
          </button>
          <button
            class="mar-text-action work-item-primary-action"
            type="button"
            :disabled="loading || !goalObjective.trim()"
            @click="updateGoal"
          >
            {{ translate('goal.update') }}
          </button>
        </div>
      </div>
      <MarDialog
        @vue:mounted="mountMobileDialogReturn"
        @vue:before-unmount="unmountMobileDialogReturn"
        v-if="goalDetailsOpen"
        v-model="goalDetailsOpen"
        class="goal-details-dialog"
        :title="translate('goal.detailsTitle')"
        width="min(560px, calc(100vw - 32px))"
        append-to-body
      >
        <dl class="goal-details">
          <div>
            <dt>{{ translate('goal.objectiveLabel') }}</dt>
            <dd class="goal-details-objective">{{ goal.goal.objective }}</dd>
          </div>
          <div>
            <dt>{{ translate('goal.turnsLabel') }}</dt>
            <dd>{{ goal.goal.turns ?? 0 }}</dd>
          </div>
          <div>
            <dt>{{ translate('goal.revisionLabel') }}</dt>
            <dd>{{ goal.goal.revision }}</dd>
          </div>
        </dl>
      </MarDialog>
    </div>
    <div v-if="paused" class="composer-queue-toolbar">
      <span class="composer-queue-paused" role="status">{{
        translate('generated.composerQueue.paused')
      }}</span>
    </div>
    <!-- Keep an open sort menu with its row, not over a different part of the queue. -->
    <div
      v-if="items.length"
      ref="workList"
      class="composer-work-list"
      @focusin="revealQueueControl($event.target)"
      @scroll.self="closeSortMenu"
    >
      <ol>
        <li
          v-for="({ item, message, source, text, resources }, index) in rows"
          :key="item.queueItemId"
          class="work-item queue-item"
          :ref="editingQueueItemId === item.queueItemId ? setEditingQueueItem : undefined"
          :class="{ editing: editingQueueItemId === item.queueItemId }"
          :data-queue-item-id="item.queueItemId"
          :data-drop-edge="nativeDragTarget === item.queueItemId ? nativeDropEdge : undefined"
          @pointerdown="onItemPointerDown"
          @dragover="onNativeDragOver($event, item.queueItemId)"
          @dragleave="onNativeDragLeave($event, item.queueItemId)"
          @drop="onNativeDrop($event, item.queueItemId)"
        >
          <div class="queue-item-label">
            <!-- Only the grip starts a queue drag; a draggable row can steal textarea selection. -->
            <!-- @vue-generic {SortCommand} -->
            <MarDropdown
              v-if="items.length > 1"
              :ref="(instance) => bindSortMenu(item.queueItemId, instance)"
              :disabled="loading"
              :persistent="false"
              placement="top-start"
              @command="sortItem($event, item.queueItemId)"
              @visible-change="sortMenuVisibilityChanged(item.queueItemId, $event)"
            >
              <button
                class="queue-drag mar-icon-button mar-icon-action mar-icon-action--inline"
                :disabled="loading"
                type="button"
                :aria-label="translate('generated.composerQueue.sortItem', { position: index + 1 })"
                :draggable="!loading"
                @dragstart="onNativeDragStart($event, item.queueItemId)"
                @dragend="clearNativeDrag"
              >
                <span aria-hidden="true">⠿</span>
              </button>
              <template #dropdown>
                <MarDropdownMenu
                  :aria-label="
                    translate('generated.composerQueue.queueType', { position: index + 1 })
                  "
                >
                  <MarDropdownItem command="top" icon="arrow-up" :disabled="index === 0">
                    {{ translate('generated.composerQueue.moveToTop') }}
                  </MarDropdownItem>
                  <MarDropdownItem command="up" icon="chevron-up" :disabled="index === 0">
                    {{ translate('generated.composerQueue.moveUp') }}
                  </MarDropdownItem>
                  <MarDropdownItem
                    command="down"
                    icon="chevron-down"
                    :disabled="index === items.length - 1"
                  >
                    {{ translate('generated.composerQueue.moveDown') }}
                  </MarDropdownItem>
                </MarDropdownMenu>
              </template>
            </MarDropdown>
            <span class="work-item-kind">{{
              message.restarted
                ? translate('presentation.systemRestart')
                : translate('generated.composerQueue.queueType', { position: index + 1 })
            }}</span>
          </div>
          <div class="queue-item-content" :class="{ 'has-resources': resources }">
            <small v-if="item.failed" role="status">{{
              translate('generated.sessionPresentation.queueFailed')
            }}</small>
            <small v-else-if="!item.content">{{
              translate('generated.sessionPresentation.queueAttachment')
            }}</small>
            <small v-tooltip="source?.title" v-if="source" :aria-description="source?.title">{{
              source?.label
            }}</small>
            <p
              v-if="editingQueueItemId !== item.queueItemId && text"
              v-tooltip="queueTooltip(item, text)"
              class="work-item-content"
            >
              {{ text }}
            </p>
            <QueueResources
              v-if="resources"
              :message="message"
              :open="previewId === item.queueItemId"
              @update:open="setPreview(item.queueItemId, $event)"
              :compact="!!text && editingQueueItemId !== item.queueItemId"
              :image-resource-url="imageResourceUrl"
              :open-attachment="openAttachment"
            />
            <MarInput
              :placeholder="resources ? translate('composer.queueSupplement') : undefined"
              v-if="editingQueueItemId === item.queueItemId"
              :ref="setQueueEditor"
              enterkeyhint="enter"
              :model-value="editingContent"
              type="textarea"
              :autosize="{ minRows: 1, maxRows: 4 }"
              class="composer-queue-input"
              :readonly="loading"
              @update:model-value="emit('updateContent', $event)"
            />
          </div>
          <div class="work-item-actions queue-item-actions">
            <button
              class="mar-text-action"
              v-tooltip="translate('generated.composerQueue.save')"
              v-if="editingQueueItemId === item.queueItemId"
              type="button"
              :aria-label="translate('generated.composerQueue.save')"
              :disabled="loading"
              @click="emit('save', item.queueItemId)"
            >
              <span class="work-item-action-label">{{
                translate('generated.composerQueue.save')
              }}</span>
            </button>
            <button
              class="mar-text-action"
              v-tooltip="translate('generated.composerQueue.edit')"
              v-else
              type="button"
              :aria-label="translate('generated.composerQueue.edit')"
              :disabled="loading"
              @click="editQueueItem(item)"
            >
              <span class="work-item-action-label">{{
                translate('generated.composerQueue.edit')
              }}</span>
            </button>
            <button
              v-tooltip="queueTooltip(item, translate('generated.composerQueue.runNow'))"
              :aria-description="queueDetails(item)"
              class="mar-text-action work-item-primary-action"
              type="button"
              :disabled="loading"
              :aria-label="translate('generated.composerQueue.runNow')"
              @click="executeQueueItem(item)"
            >
              <span class="work-item-action-label">{{
                translate('generated.composerQueue.runNow')
              }}</span>
            </button>
            <button
              v-tooltip="translate('generated.composerQueue.delete')"
              class="mar-text-action work-item-danger-action"
              type="button"
              :aria-label="translate('generated.composerQueue.delete')"
              :disabled="loading"
              @click="emit('deleteItem', item.queueItemId)"
            >
              <span class="work-item-action-label">{{
                translate('generated.composerQueue.delete')
              }}</span>
            </button>
          </div>
        </li>
      </ol>
    </div>
  </section>
</template>
<style scoped>
.composer-queue {
  --composer-work-max-height: 148px;
  --queue-divider-inset: 6px;
  display: flex;
  flex-direction: column;
  max-height: var(--composer-work-max-height);
  overflow: hidden;
  background: var(--mar-fill-soft);
  padding: 2px 10px 0;
}

.composer-queue:not(:has(.composer-work-list))::after,
.composer-work-list::after {
  content: '';
  display: block;
  flex: none;
  margin: 2px var(--queue-divider-inset) 0;
  border-top: 1px solid var(--mar-border-subtle);
}

/* Use the same scrollport as the rows so classic scrollbars trim both dividers equally. */
.composer-work-list::after {
  position: sticky;
  bottom: 0;
  pointer-events: none;
}

.composer-queue.editing-goal {
  max-height: none;
}

.composer-queue-paused {
  flex: 0 0 auto;
  align-self: flex-end;
  padding: 0 4px 4px;
  font-size: var(--mar-font-size-meta);
  color: var(--mar-color-warning-text);
}

.composer-queue-toolbar {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: flex-end;
  gap: 0.5rem;
}

.composer-work-list {
  flex: 1 1 auto;
  min-height: 0;
  max-height: var(--composer-work-max-height);
  overflow: auto;
}

.work-item-actions button {
  border: 0;
  cursor: pointer;
  font-size: var(--mar-font-size-meta);
  line-height: 1.2;
  padding: 4px 5px;
  white-space: nowrap;
}

.goal-card {
  flex: 0 0 auto;
  grid-template-columns: max-content minmax(0, 1fr) max-content;
}

.goal-actions,
.goal-editor-actions {
  display: flex;
  align-items: center;
}

.goal-content-row {
  display: contents;
}

.goal-editor {
  display: grid;
  grid-column: 2 / -1;
  grid-template-columns: minmax(0, 1fr) max-content;
  align-items: center;
  gap: 0.4rem;
  min-width: 0;
}

.goal-objective {
  grid-column: 2;
}

.goal-actions {
  grid-column: 3;
  justify-content: flex-end;
  gap: 2px;
  min-width: 0;
}

.goal-card .goal-actions button,
.goal-editor-actions button {
  flex: 0 0 auto;
}

.composer-queue .goal-objective {
  box-sizing: border-box;
  display: block;
  min-width: 0;
  overflow: hidden;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composer-queue .goal-objective:focus-visible {
  outline-offset: 1px;
}

:global(.goal-objective-tooltip) {
  max-width: min(560px, calc(100vw - 24px));
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.goal-editor {
  align-items: end;
}

.goal-objective-input {
  min-width: 0;
  --mar-ui-input-border: var(--mar-border-medium);
}

.goal-objective-input :deep(textarea) {
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-meta);
  padding: 0.42rem 0.5rem;
  line-height: 1.55;
}

.goal-editor-actions {
  justify-content: flex-end;
  gap: 0.32rem;
  flex-wrap: nowrap;
}

:global(.goal-details-dialog .mar-ui-dialog__body) {
  padding-top: 0.35rem;
}

.goal-details {
  display: grid;
  gap: 0;
  margin: 0;
  border: 1px solid var(--mar-border-subtle);
  border-radius: 6px;
  overflow: hidden;
}

.goal-details > div {
  display: grid;
  grid-template-columns: minmax(110px, 0.28fr) minmax(0, 1fr);
  border-top: 1px solid var(--mar-border-subtle);
}

.goal-details > div:first-child {
  border-top: 0;
}

.goal-details dt,
.goal-details dd {
  margin: 0;
  padding: 0.58rem 0.68rem;
}

.goal-details dt {
  background: var(--mar-fill-subtle);
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}

.goal-details dd {
  color: var(--mar-text-primary);
  font-variant-numeric: tabular-nums;
}

.goal-details-objective {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.work-item-actions button:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.composer-queue ol {
  display: grid;
  grid-template-columns: minmax(min-content, 1fr);
  grid-auto-rows: max-content;
  gap: 0;
  min-height: 0;
  margin: 0;
  padding: 0;
  list-style: none;
}

.work-item {
  box-sizing: border-box;
  min-height: 28px;
  min-width: 0;
  border-radius: var(--mar-radius-control);
  background: transparent;
  padding: 1px 6px;
}

.goal-card {
  background: var(--work-item-fill, transparent);
  display: grid;
  align-items: center;
  gap: 8px;
}

.goal-card ~ .composer-work-list .queue-item:first-child {
  border-top: 1px solid var(--mar-border-subtle);
  border-start-start-radius: 0;
  border-start-end-radius: 0;
}

.queue-item {
  position: relative;
  isolation: isolate;
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr) max-content;
  align-items: center;
  gap: 8px;
  -webkit-user-select: none;
  user-select: none;
}

.queue-item + .queue-item::before {
  content: '';
  position: absolute;
  inset: 0 var(--queue-divider-inset) auto;
  border-top: 1px solid var(--mar-border-subtle);
  pointer-events: none;
}

.queue-item[data-drop-edge]::after {
  content: '';
  position: absolute;
  box-sizing: border-box;
  inset-inline: 0;
  block-size: 2px;
  border-top: 2px solid var(--mar-drop-indicator);
  pointer-events: none;
}

.queue-item[data-drop-edge='before']::after {
  inset-block-start: 0;
}

.queue-item[data-drop-edge='after']::after {
  inset-block-end: 0;
}

.queue-item-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.queue-item .work-item-kind {
  max-width: 9rem;
  white-space: nowrap;
}

@media (any-hover: hover) {
  .work-item:not(.editing):hover {
    --work-item-fill: var(--mar-fill-row-hover);
  }
}

.work-item:not(.editing):focus-within {
  --work-item-fill: var(--mar-fill-subtle);
}

/* Inset only the highlight, keeping the whole row available for drag and drop. */
.queue-item:not(.editing, [data-drop-edge])::after {
  content: '';
  position: absolute;
  z-index: -1;
  inset: 3px 0 2px;
  border-radius: inherit;
  background: var(--work-item-fill, transparent);
  pointer-events: none;
}

.work-item-kind {
  min-width: 0;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  line-height: 1.2;
  white-space: nowrap;
}

.goal-kind {
  align-self: center;
}

.work-item-content {
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-meta);
  line-height: 1.5;
}

.has-resources {
  container: queue-content / inline-size;
}
.queue-item:not(.editing) .has-resources {
  display: flex;
  align-items: center;
  gap: 0.45rem;
}
.queue-item:not(.editing) .has-resources > small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 30%;
}
.queue-item.editing .has-resources {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 3px;
  --queue-resource-space: 25px;
}
.composer-queue-input {
  background: transparent;
}

.queue-item-content {
  min-width: 0;
  overflow: hidden;
}

.composer-queue-input :deep(textarea) {
  --queue-input-min-height: 28px;
  min-height: var(--queue-input-min-height) !important;
  resize: none;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-meta);
  padding: max(4px, (var(--queue-input-min-height) - 1lh) / 2) 6px;
  line-height: 1.55;
}

.composer-queue small {
  color: var(--mar-text-secondary);
}

.composer-queue p {
  min-width: 0;
  overflow: hidden;
  margin: 0;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.queue-item.editing {
  --queue-editor-inset: 3px;
  padding-block: var(--queue-editor-inset);
  -webkit-user-select: text;
  user-select: text;
}

.queue-drag {
  display: inline-grid;
  inline-size: 24px;
  block-size: 24px;
  padding: 0;
  place-items: center;
  font-size: 14px;
  line-height: 1;
  -webkit-user-select: none;
  user-select: none;
}

@media (any-pointer: fine) {
  .queue-drag:not(:disabled) {
    cursor: grab;
  }
}

.queue-item-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}
</style>

<style scoped>
@media (max-width: 767px), (pointer: coarse) {
  .goal-objective-input :deep(textarea) {
    font-size: var(--mar-font-size-input);
  }
}

@media (max-width: 767px) {
  .composer-queue {
    --composer-work-max-height: 120px;
    /* Reserve the same line height for the pause notice and the draft limit. */
    --queue-paused-line: max(1.125rem, 1.5 * var(--mar-font-size-meta));
  }

  .queue-item.editing .composer-queue-input,
  .queue-item.editing .queue-item-actions button {
    min-height: 28px;
  }

  .queue-item.editing .queue-item-content {
    overflow: visible;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
  }

  .queue-item.editing .queue-item-content:has(> small) {
    --queue-source-space: 1rem;
  }

  .queue-item.editing .queue-item-content > small {
    display: block;
    line-height: var(--queue-source-space);
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .goal-card ~ .composer-work-list {
    --queue-goal-space: 29px; /* Goal row and divider */
  }

  .composer-queue-paused {
    line-height: var(--queue-paused-line);
  }

  .composer-queue-toolbar ~ .composer-work-list {
    --queue-paused-space: calc(var(--queue-paused-line) + 4px);
  }

  .composer-queue-input :deep(textarea) {
    /* Keep the editor and actions visible below pinned content, including the row insets. */
    max-height: calc(
      var(--composer-work-max-height) - 6px - 2 * var(--queue-editor-inset) -
        var(--queue-resource-space, 0px) - var(--queue-source-space, 0px) -
        var(--queue-goal-space, 0px) - var(--queue-paused-space, 0px)
    );
  }

  .work-item {
    padding-block: 0;
  }

  .goal-card,
  .queue-item {
    gap: 4px 8px;
  }

  .goal-card {
    grid-template-columns: max-content minmax(0, 1fr) max-content;
    gap: 0 6px;
  }

  .goal-actions {
    gap: 0;
  }

  .goal-actions button {
    min-width: 0;
    padding: 0 3px;
  }

  .editing-goal .goal-card {
    row-gap: 4px;
    padding-block-start: 4px;
  }

  .goal-editor {
    grid-column: 1 / -1;
    grid-template-columns: minmax(0, 1fr);
    gap: 4px;
  }

  .queue-item {
    grid-template-columns: max-content minmax(4rem, 1fr) max-content;
    gap: 0 6px;
  }

  .queue-item-content {
    grid-column: 2;
  }

  .queue-item-actions {
    grid-column: 3;
  }

  .work-item-actions {
    justify-content: flex-end;
    flex-wrap: nowrap;
  }

  .queue-item-actions {
    gap: 0;
  }

  .queue-item-actions button {
    box-sizing: border-box;
    min-width: 0;
    padding: 0 3px;
  }

  .queue-item-actions .work-item-action-label {
    display: inline;
  }

  .goal-details > div {
    grid-template-columns: 96px minmax(0, 1fr);
  }
}
</style>

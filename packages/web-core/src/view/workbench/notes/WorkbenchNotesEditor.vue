<script setup lang="ts">
import { workbenchNoteLimits as limits, scratchpadId } from '@myagentroam/protocol';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDropdown, MarDropdownItem, MarDropdownMenu } from '@myagentroam/mar-ui/dropdown';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarTabs, tabStripIdentity } from '@myagentroam/mar-ui/tabs';
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { MarMessageBox } from '../../../service/message-box-service.js';
import type { WorkbenchNotesService } from '../../../service/workbench-notes-service.js';
import { errorCode } from '../../../util/api-error.js';

/** Presents and edits the shared note snapshot; sync and concurrent writes belong to the service. */
const props = defineProps<{ service: WorkbenchNotesService; mobile?: boolean }>();
const selected = defineModel<string>({ required: true });
const { t } = useI18n();
const { snapshot, loading, saving, readError, draftError, actionError, orphaned } = props.service;
const prefix = useId();
const root = ref<HTMLElement>();
const editor = ref<InstanceType<typeof MarInput>>();
const backToNote = ref<HTMLButtonElement>();
const noteActions = ref<HTMLButtonElement>();
const screen = ref<'editor' | 'list'>('editor');
const lifetime = new AbortController();
const dragging = ref<string>();
const over = ref<{ id: string; edge: 'start' | 'end' }>();
const retrying = ref(false);
type Command = 'list' | 'moveLeft' | 'moveRight' | 'rename' | 'remove';

const label = (id: string, title: string) =>
  title ||
  props.service
    .body(id)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean)
    ?.slice(0, limits.title) ||
  t('notes.untitled');
const ordinary = computed(() =>
  (snapshot.value?.notes ?? []).map((note) => ({
    id: note.id,
    label: label(note.id, note.title)
  }))
);
const tabs = computed(() => [
  { name: scratchpadId, label: t('notes.scratchpad') },
  ...ordinary.value.map((note, index) => ({
    name: note.id,
    label: note.label,
    separatorBefore: index === 0
  })),
  ...orphaned.value.map(([id, draft]) => ({ name: id, label: label(id, draft.title) }))
]);
const canAdd = computed(() => ordinary.value.length < limits.count);
const selectedIndex = computed(() =>
  ordinary.value.findIndex((note) => note.id === selected.value)
);
const ordinarySelected = computed(() => snapshot.value?.notes[selectedIndex.value]);
const canMoveLeft = computed(() => selectedIndex.value > 0 && !saving.value);
const canMoveRight = computed(
  () => selectedIndex.value >= 0 && selectedIndex.value < ordinary.value.length - 1 && !saving.value
);
const conflict = computed(() => props.service.conflict(selected.value));
const firstConflict = computed(() => tabs.value.find(({ name }) => props.service.conflict(name)));
const failedAction = computed(() =>
  errorCode(actionError.value) === 'WORKBENCH_NOTES_CONFLICT'
    ? 'notes.changed'
    : 'notes.actionFailed'
);

async function retryRefresh(): Promise<void> {
  retrying.value = true;
  try {
    await props.service.refresh();
  } finally {
    retrying.value = false;
  }
}

watch(
  [snapshot, tabs, selected],
  () => {
    if (snapshot.value && !tabs.value.some(({ name }) => name === selected.value))
      selected.value = scratchpadId;
  },
  { immediate: true }
);
watch(
  screen,
  (view) => {
    // Changing screens replaces the menu trigger and the Back button. Hand off
    // focus to a surviving control without focusing the textarea on mobile.
    const target =
      view === 'editor'
        ? root.value?.ownerDocument.getElementById(tabStripIdentity(prefix, selected.value).tab)
        : backToNote.value;
    target?.focus({ preventScroll: true });
  },
  { flush: 'post' }
);
// Removing a composing field when changing tabs/screens need not fire blur.
watch([selected, screen], () => props.service.endComposition());
watch(selectedIndex, async () => {
  const trigger = noteActions.value;
  if (!trigger || trigger.ownerDocument.activeElement !== trigger) return;
  // A keyed tab move can blur its focused menu trigger even though the button survives.
  await nextTick();
  const document = trigger.ownerDocument;
  if (trigger.isConnected && document.activeElement === document.body)
    trigger.focus({ preventScroll: true });
});
onBeforeUnmount(() => {
  props.service.endComposition();
  lifetime.abort();
});

function select(id: string): void {
  selected.value = id;
  screen.value = 'editor';
}

async function add(): Promise<void> {
  const id = await props.service.create();
  if (id && !lifetime.signal.aborted) {
    select(id);
    await nextTick();
    editor.value?.focus({ preventScroll: true });
  }
}

async function command(action: Command): Promise<void> {
  if (action === 'list') {
    screen.value = 'list';
    return;
  }
  const note = ordinarySelected.value;
  if (!note) return;
  if (action === 'moveLeft' || action === 'moveRight') {
    const left = action === 'moveLeft';
    if (left ? canMoveLeft.value : canMoveRight.value)
      await props.service.move(note.id, left ? -1 : 1);
  } else if (action === 'rename') {
    const result = await MarMessageBox.prompt(t('notes.renameHint'), t('notes.rename'), {
      inputValue: note.title,
      inputValidator: (value) =>
        value.trim().length <= limits.title || t('notes.titleTooLong', { limit: limits.title }),
      mountTarget: root.value,
      signal: lifetime.signal
    }).catch(() => undefined);
    if (result) await props.service.rename(note.id, result.value.trim());
  } else {
    const confirmed = await MarMessageBox.confirm(
      t('notes.removeConfirmation', { name: label(note.id, note.title) }),
      t('notes.remove'),
      {
        type: 'warning',
        confirmButtonType: 'danger',
        confirmButtonText: t('notes.remove'),
        mountTarget: root.value,
        signal: lifetime.signal
      }
    ).catch(() => undefined);
    if (!confirmed) return;
    const next = await props.service.remove(note.id);
    if (next && !lifetime.signal.aborted) select(next);
  }
}

function startDrag(event: DragEvent, id: string): void {
  if (!event.dataTransfer) return;
  dragging.value = id;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('application/x-mar-note', '1');
}

function allowDrop(event: DragEvent, target: string): void {
  if (saving.value || !dragging.value || dragging.value === target) return;
  const from = ordinary.value.findIndex((note) => note.id === dragging.value);
  const to = ordinary.value.findIndex((note) => note.id === target);
  if (from < 0 || to < 0) return;
  event.preventDefault();
  // The service moves to the target's original index, so the insertion edge follows the direction.
  over.value = { id: target, edge: from < to ? 'end' : 'start' };
}

function clearDrag(): void {
  dragging.value = undefined;
  over.value = undefined;
}

function drop(event: DragEvent, target: string): void {
  if (saving.value || !dragging.value || over.value?.id !== target) return;
  event.preventDefault();
  void props.service.move(dragging.value, target);
  clearDrag();
}

async function saveCopy(): Promise<void> {
  const id = await props.service.saveCopy(selected.value);
  if (id && !lifetime.signal.aborted) select(id);
}
</script>

<template>
  <div ref="root" class="notes-editor" :class="{ 'notes-editor--mobile': mobile }">
    <template v-if="snapshot">
      <template v-if="screen === 'editor'">
        <div class="notes-sheet">
          <div class="notes-toolbar">
            <MarTabs
              :model-value="selected"
              :tabs="tabs"
              :id-prefix="prefix"
              :label="t('notes.title')"
              tab-class="notes-tab"
              mode="strip"
              appearance="workbench"
              @update:model-value="select"
            >
              <template #label="{ tab }">
                <span
                  class="mar-tab-label notes-tab-label"
                  :data-drop-edge="over?.id === tab.name ? over.edge : undefined"
                  :draggable="!mobile && !saving && ordinary.some((note) => note.id === tab.name)"
                  @dragstart="startDrag($event, tab.name)"
                  @dragover="allowDrop($event, tab.name)"
                  @dragleave="over?.id === tab.name && (over = undefined)"
                  @dragend="clearDrag"
                  @drop="drop($event, tab.name)"
                  >{{ tab.label }}</span
                >
              </template>
              <template #tab-action="{ tab }">
                <!-- @vue-generic {Command} -->
                <MarDropdown
                  v-if="tab.name === selected"
                  placement="bottom-start"
                  @command="command"
                >
                  <button
                    ref="noteActions"
                    class="mar-icon-action mar-icon-action--inline notes-tab-action"
                    type="button"
                    :aria-label="t('notes.actions')"
                  >
                    <MarIcon name="more" aria-hidden="true" />
                  </button>
                  <template #dropdown>
                    <MarDropdownMenu>
                      <MarDropdownItem command="list" icon="document">{{
                        t('notes.all')
                      }}</MarDropdownItem>
                      <MarDropdownItem
                        command="moveLeft"
                        icon="chevron-left"
                        :disabled="!canMoveLeft"
                        >{{ t('notes.moveLeft') }}</MarDropdownItem
                      >
                      <MarDropdownItem
                        command="moveRight"
                        icon="chevron-right"
                        :disabled="!canMoveRight"
                        >{{ t('notes.moveRight') }}</MarDropdownItem
                      >
                      <MarDropdownItem
                        command="rename"
                        icon="edit"
                        :disabled="!ordinarySelected || saving"
                        >{{ t('notes.rename') }}</MarDropdownItem
                      >
                      <MarDropdownItem
                        command="remove"
                        icon="delete"
                        :disabled="!ordinarySelected || saving"
                        >{{ t('notes.remove') }}</MarDropdownItem
                      >
                    </MarDropdownMenu>
                  </template>
                </MarDropdown>
              </template>
              <template #action>
                <button
                  v-tooltip="canAdd ? t('notes.add') : t('notes.limit')"
                  class="mar-icon-action notes-tab-action"
                  type="button"
                  :aria-label="t('notes.add')"
                  :disabled="!canAdd || saving"
                  @click="add"
                >
                  <MarIcon name="plus" aria-hidden="true" />
                </button>
              </template>
            </MarTabs>
          </div>
          <section
            v-for="tab in tabs"
            :id="tabStripIdentity(prefix, tab.name).panel"
            :key="tab.name"
            role="tabpanel"
            :aria-labelledby="tabStripIdentity(prefix, tab.name).tab"
            :hidden="tab.name !== selected"
            @compositionstart="service.startComposition"
            @compositionend="service.endComposition"
          >
            <MarInput
              v-if="tab.name === selected"
              :ref="
                (value) => {
                  if (value) editor = value as InstanceType<typeof MarInput>;
                }
              "
              class="notes-text"
              type="textarea"
              resize="none"
              :rows="8"
              :maxlength="limits.body"
              :aria-label="t('notes.body')"
              :placeholder="t('notes.placeholder')"
              :model-value="service.body(tab.name)"
              @update:model-value="service.edit(tab.name, $event)"
              @change="service.endComposition"
            />
          </section>
        </div>
        <div v-if="conflict" class="notes-conflict" role="status">
          <p>{{ t(conflict.remote === undefined ? 'notes.deleted' : 'notes.conflict') }}</p>
          <details v-if="conflict.remote !== undefined">
            <summary>{{ t('notes.remote') }}</summary>
            <pre>{{ conflict.remote }}</pre>
          </details>
          <div class="notes-conflict-actions">
            <MarButton :disabled="!canAdd || saving" @click="saveCopy">{{
              t('notes.saveCopy')
            }}</MarButton>
            <MarButton @click="service.discardDraft(selected)">{{
              t(conflict.remote === undefined ? 'notes.discard' : 'notes.keepRemote')
            }}</MarButton>
          </div>
        </div>
      </template>
      <template v-else>
        <div class="notes-list-header">
          <button
            ref="backToNote"
            type="button"
            class="mar-icon-action"
            :aria-label="t('notes.back')"
            @click="screen = 'editor'"
          >
            <MarIcon name="chevron-left" aria-hidden="true" />
          </button>
          {{ t('notes.all') }}
        </div>
        <ul class="notes-list">
          <li v-for="tab in tabs" :key="tab.name">
            <MarButton text @click="select(tab.name)">{{ tab.label }}</MarButton>
          </li>
        </ul>
      </template>
      <div
        v-if="
          draftError ||
          readError ||
          actionError ||
          (firstConflict && (screen !== 'editor' || !conflict))
        "
        class="notes-feedback"
      >
        <template v-if="draftError || readError || actionError">
          <span role="status">{{
            t(draftError ? 'notes.notSynced' : readError ? 'notes.readFailed' : failedAction)
          }}</span>
          <MarButton link :disabled="retrying" @click="retryRefresh">
            {{
              t(
                retrying
                  ? 'notes.retrying'
                  : draftError || readError
                    ? 'notes.retry'
                    : 'notes.refresh'
              )
            }}
          </MarButton>
        </template>
        <MarButton v-else-if="firstConflict" link @click="select(firstConflict.name)">{{
          t('notes.reviewConflict')
        }}</MarButton>
      </div>
    </template>
    <!-- Until there is an authoritative snapshot, do not offer an empty editor. -->
    <div v-else class="notes-initial">
      <template v-if="readError && !loading">
        <p role="status">{{ t('notes.readFailed') }}</p>
        <MarButton @click="service.refresh">{{ t('notes.retry') }}</MarButton>
      </template>
      <span v-else class="notes-loading" role="status"
        ><MarBusyIndicator />{{ t('notes.loading') }}</span
      >
    </div>
  </div>
</template>

<style scoped>
.notes-editor {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  min-width: 0;
}
.notes-editor:not(.notes-editor--mobile) {
  max-height: min(65dvh, 30rem);
  overflow-y: auto;
}
.notes-list-header {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  min-width: 0;
}
.notes-sheet {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.notes-toolbar {
  position: relative;
  z-index: 1;
  min-width: 0;
  /* Align the strip's divider with the editor, but keep it independent of input focus. */
  margin-block-end: -1px;
}
.notes-toolbar::after {
  position: absolute;
  inset: auto 0 0;
  border-block-end: 1px solid var(--mar-ui-border-subtle);
  pointer-events: none;
  content: '';
}
.notes-toolbar :deep(.mar-tab-strip) {
  padding-inline-start: 0;
}
.notes-toolbar :deep(.mar-tab-strip-item) {
  position: relative;
  max-width: min(9rem, 100%);
}
.notes-toolbar :deep(.mar-tab-strip-item.is-active) {
  z-index: 1;
}
.notes-tab-action {
  --mar-ui-action-icon-size: 14px;
  width: 24px;
  height: 24px;
  min-height: 0;
  padding: 0;
}
.notes-toolbar :deep(.notes-tab) {
  padding-inline: 0;
}
.notes-tab-label {
  flex: 1;
  min-width: 0;
  block-size: 100%;
  padding-inline: 0.5rem;
  align-content: center;
}
.notes-toolbar :deep(.notes-tab:not(:last-child)) .notes-tab-label {
  padding-inline-end: 0.25rem;
}
.notes-toolbar :deep(.mar-tab-strip-item:has([data-drop-edge])::before) {
  position: absolute;
  inset-block: 0;
  border-inline-start: 2px solid var(--mar-drop-indicator);
  pointer-events: none;
  content: '';
}
.notes-toolbar :deep(.mar-tab-strip-item:has([data-drop-edge='start'])::before) {
  inset-inline-start: 0;
}
.notes-toolbar :deep(.mar-tab-strip-item:has([data-drop-edge='end'])::before) {
  inset-inline-end: 0;
}
.notes-editor--mobile :deep(.mar-tab-scroll) {
  display: none;
}
.notes-text {
  border: 1px solid var(--mar-ui-field-frame-edge);
  border-block-start: 0;
  box-shadow: none;
  border-start-start-radius: 0;
  border-start-end-radius: 0;
}
.notes-text :deep(textarea) {
  min-height: 6rem;
  height: clamp(6rem, 31dvh, 13rem);
}
.notes-editor--mobile .notes-text :deep(textarea) {
  height: clamp(5rem, calc(var(--notes-viewport-height, 100dvh) * 0.37), 20rem);
  min-height: 5rem;
}
.notes-feedback {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.4rem;
}
.notes-feedback > span {
  flex: 1 1 12rem;
}
.notes-initial {
  min-height: 9rem;
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 0.5rem;
}
.notes-initial p,
.notes-conflict p {
  margin: 0;
}
.notes-loading {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  color: var(--mar-text-secondary);
}
.notes-conflict {
  display: grid;
  gap: 0.5rem;
  padding: 0.5rem;
  border: 1px solid var(--mar-border-default);
  border-radius: var(--mar-radius-selection);
}
.notes-conflict summary {
  min-block-size: var(--mar-compact-control-size);
  align-content: center;
  cursor: pointer;
}
.notes-conflict pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 6rem;
  overflow: auto;
}
.notes-conflict-actions {
  display: flex;
  gap: 0.5rem;
  flex-wrap: wrap;
}
.notes-list {
  margin: 0;
  padding: 0;
  list-style: none;
  overflow: auto;
}
.notes-list :deep(.mar-ui-button) {
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
  text-align: start;
}
</style>

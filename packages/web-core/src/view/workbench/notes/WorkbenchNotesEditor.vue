<script setup lang="ts">
import '@myagentroam/mar-ui/disclosure.css';
import { workbenchNoteLimits as limits, scratchpadId } from '@myagentroam/protocol';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDropdown, MarDropdownItem, MarDropdownMenu } from '@myagentroam/mar-ui/dropdown';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarTabs, tabStripIdentity } from '@myagentroam/mar-ui/tabs';
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { MarMessageBox } from '../../../service/message-box-service.js';
import type { WorkbenchNotesService } from '../../../service/workbench-notes-service.js';
import { errorCode } from '../../../util/api-error.js';
import { useRowContextMenu } from '../../overlays/row-context-menu.js';

/** Presents and edits the shared note snapshot; sync and concurrent writes belong to the service. */
const props = defineProps<{ service: WorkbenchNotesService; mobile?: boolean }>();
const selected = defineModel<string>({ required: true });
const { t } = useI18n();
const { snapshot, loading, saving, readError, draftError, actionError, orphaned } = props.service;
const prefix = useId();
const root = ref<HTMLElement>();
const editor = ref<InstanceType<typeof MarInput>>();
const tabMenus = useRowContextMenu();
const lifetime = new AbortController();
const dragging = ref<string>();
const over = ref<{ id: string; edge: 'start' | 'end' }>();
const retrying = ref(false);
const removing = shallowRef<{ id: string; focusOrigin?: HTMLButtonElement }>();
type Command = 'moveLeft' | 'moveRight' | 'rename' | 'remove';

// An explicit title (or its localized placeholder) is independent of edits to the body.
const label = (title: string) => title || t('notes.untitled');
const ordinary = computed(() => snapshot.value?.notes ?? []);
const noteIndex = (id: string) => ordinary.value.findIndex((note) => note.id === id);
const tabs = computed(() => [
  { name: scratchpadId, label: t('notes.scratchpad') },
  ...ordinary.value.map((note, index) => ({
    name: note.id,
    label: label(note.title),
    separatorBefore: index === 0
  })),
  ...orphaned.value.map(([id, draft]) => ({ name: id, label: label(draft.title) }))
]);
const canAdd = computed(() => ordinary.value.length < limits.count);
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
  [snapshot, tabs, selected, removing],
  () => {
    // Let an in-flight local deletion choose the neighbor before applying the generic fallback.
    if (
      snapshot.value &&
      removing.value?.id !== selected.value &&
      !tabs.value.some(({ name }) => name === selected.value)
    )
      selected.value = scratchpadId;
  },
  { immediate: true }
);
// Removing a composing field when changing tabs need not fire blur.
watch(selected, () => props.service.endComposition());
watch(
  () => ordinary.value.map((note) => note.id).join(','),
  async () => {
    const active = root.value?.ownerDocument.activeElement;
    if (!(active instanceof HTMLButtonElement) || !root.value?.contains(active)) return;
    const row = active.closest('[data-tab-item]');
    if (!row) return;
    const removal = removing.value;
    if (
      removal &&
      noteIndex(removal.id) < 0 &&
      row.querySelector('[role="tab"]')?.id === tabStripIdentity(prefix, removal.id).tab
    ) {
      // The dialog returned focus to a tab that is now being removed. Wait for the final selection.
      removal.focusOrigin = active;
      return;
    }
    // A keyed tab move can blur the menu origin even though the button survives.
    await nextTick();
    const document = active.ownerDocument;
    if (active.isConnected && document.activeElement === document.body)
      active.focus({ preventScroll: true });
  }
);
onBeforeUnmount(() => {
  props.service.endComposition();
  lifetime.abort();
});

let editIntent = 0;
function select(id: string): void {
  editIntent++;
  selected.value = id;
}

function edit(id: string, body: string): void {
  editIntent++;
  props.service.edit(id, body);
}

async function add(): Promise<void> {
  const document = root.value!.ownerDocument;
  const origin = document.activeElement;
  const selection = selected.value;
  const intent = editIntent;
  // Disabling New note may leave focus on the body. A later focus transfer still
  // takes precedence even if focus has returned to the body when the reply arrives.
  let movedFocus = false;
  const recordFocus = (event: FocusEvent) => {
    if (event.target !== origin && event.target !== document.body) movedFocus = true;
  };
  const canHandOff = () =>
    !lifetime.signal.aborted &&
    !movedFocus &&
    editIntent === intent &&
    (document.activeElement === origin || document.activeElement === document.body);
  document.addEventListener('focus', recordFocus, { capture: true, signal: lifetime.signal });
  try {
    const id = await props.service.create();
    if (!id || selected.value !== selection || !canHandOff()) return;
    selected.value = id;
    await nextTick();
    if (selected.value === id && canHandOff()) editor.value?.focus({ preventScroll: true });
  } finally {
    document.removeEventListener('focus', recordFocus, true);
  }
}

function openTabMenu(event: MouseEvent | KeyboardEvent): void {
  const target = event.target;
  if (saving.value || !(target instanceof Element)) return;
  const id = target
    .closest('button')
    ?.closest('[data-tab-item]')
    ?.querySelector<HTMLElement>('[data-note-id]')?.dataset.noteId;
  if (id && noteIndex(id) >= 0) void tabMenus.open(id, event);
}

async function command(id: string, action: Command): Promise<void> {
  const index = noteIndex(id);
  const note = ordinary.value[index];
  if (!note || saving.value) return;
  if (action === 'moveLeft' || action === 'moveRight') {
    const direction = action === 'moveLeft' ? -1 : 1;
    if (index + direction >= 0 && index + direction < ordinary.value.length)
      await props.service.move(id, direction);
  } else if (action === 'rename') {
    const result = await MarMessageBox.prompt(t('notes.renameHint'), t('notes.rename'), {
      inputValue: note.title,
      inputValidator: (value) =>
        value.trim().length <= limits.title || t('notes.titleTooLong', { limit: limits.title }),
      mountTarget: root.value,
      signal: lifetime.signal
    }).catch(() => undefined);
    if (result) await props.service.rename(id, result.value.trim());
  } else {
    const confirmed = await MarMessageBox.confirm(
      t('notes.removeConfirmation', { name: label(note.title) }),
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
    const removal: NonNullable<typeof removing.value> = { id };
    removing.value = removal;
    try {
      const next = await props.service.remove(id);
      if (next && selected.value === id && !lifetime.signal.aborted) select(next);
    } finally {
      removing.value = undefined;
    }
    await nextTick();
    const origin = removal.focusOrigin;
    const document = root.value?.ownerDocument;
    if (origin && !origin.isConnected && document && document.activeElement === document.body)
      document
        .getElementById(tabStripIdentity(prefix, selected.value).tab)
        ?.focus({ preventScroll: true });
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
  const from = noteIndex(dragging.value);
  const to = noteIndex(target);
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
      <div class="notes-sheet">
        <div class="notes-toolbar" @contextmenu="openTabMenu" @keydown="openTabMenu">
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
                :data-note-id="noteIndex(tab.name) >= 0 ? tab.name : undefined"
                :data-drop-edge="over?.id === tab.name ? over.edge : undefined"
                :draggable="!mobile && !saving && noteIndex(tab.name) >= 0"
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
                v-if="noteIndex(tab.name) >= 0"
                :ref="tabMenus.bind(tab.name)"
                :virtual-triggering="tab.name !== selected"
                :persistent="false"
                placement="bottom-start"
                @command="command(tab.name, $event)"
              >
                <button
                  class="mar-icon-action mar-icon-action--inline mar-tab-action"
                  type="button"
                  :aria-label="t('notes.actions')"
                >
                  <MarIcon name="more" aria-hidden="true" />
                </button>
                <template #dropdown>
                  <MarDropdownMenu :aria-label="tab.label">
                    <MarDropdownItem
                      command="moveLeft"
                      icon="chevron-left"
                      :disabled="saving || noteIndex(tab.name) === 0"
                      >{{ t('notes.moveLeft') }}</MarDropdownItem
                    >
                    <MarDropdownItem
                      command="moveRight"
                      icon="chevron-right"
                      :disabled="saving || noteIndex(tab.name) === ordinary.length - 1"
                      >{{ t('notes.moveRight') }}</MarDropdownItem
                    >
                    <MarDropdownItem command="rename" icon="edit" :disabled="saving">{{
                      t('notes.rename')
                    }}</MarDropdownItem>
                    <MarDropdownItem
                      command="remove"
                      divided
                      danger
                      icon="delete"
                      :disabled="saving"
                      >{{ t('notes.remove') }}</MarDropdownItem
                    >
                  </MarDropdownMenu>
                </template>
              </MarDropdown>
            </template>
            <template #action>
              <button
                v-tooltip="canAdd ? t('notes.add') : t('notes.limit')"
                class="mar-icon-action mar-tab-action"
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
            @update:model-value="edit(tab.name, $event)"
            @change="service.endComposition"
          />
        </section>
      </div>
      <div v-if="conflict" class="notes-conflict" role="status">
        <p>{{ t(conflict.remote === undefined ? 'notes.deleted' : 'notes.conflict') }}</p>
        <details v-if="conflict.remote !== undefined">
          <summary class="mar-disclosure-summary mar-disclosure-summary--inline">
            <MarIcon class="mar-disclosure-icon" name="chevron-right" aria-hidden="true" />{{
              t('notes.remote')
            }}
          </summary>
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
      <div
        v-if="draftError || readError || actionError || (firstConflict && !conflict)"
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
  min-height: 0;
  overflow-y: auto;
}
.notes-editor:not(.notes-editor--mobile) .notes-sheet {
  /* The textarea's intrinsic row count must not force a second scrollbar. */
  flex: 1 0 0;
  min-height: calc(6rem + 32px);
}
.notes-editor:not(.notes-editor--mobile) .notes-toolbar {
  padding-inline-end: 8px;
}
.notes-editor:not(.notes-editor--mobile) [role='tabpanel']:not([hidden]) {
  display: flex;
  flex: 1;
  min-height: 6rem;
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
.notes-toolbar :deep(.is-active .notes-tab:not(:last-child)) .notes-tab-label {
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
  height: 100%;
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
</style>

<script setup lang="ts">
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { ref } from 'vue';

/** Handles deliberate pointer reordering in the list, without capturing ordinary touch scrolling. */
const props = defineProps<{
  readonly notes: readonly { id: string; label: string }[];
  readonly busy: boolean;
}>();
const emit = defineEmits<{ move: [id: string, target: string] }>();
const list = ref<HTMLElement>();
const drag = ref<{ id: string; pointer: number; target: string }>();

function start(event: PointerEvent, id: string): void {
  if (props.busy || !event.isPrimary || event.button !== 0) return;
  event.preventDefault();
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  drag.value = { id, pointer: event.pointerId, target: id };
}

function track(event: PointerEvent): void {
  const current = drag.value;
  if (current?.pointer !== event.pointerId) return;
  const row = document
    .elementFromPoint(event.clientX, event.clientY)
    ?.closest<HTMLElement>('[data-note-row]');
  current.target =
    row?.dataset.noteRow && list.value?.contains(row) ? row.dataset.noteRow : current.id;
}

function end(event: PointerEvent): void {
  const current = drag.value;
  if (current?.pointer !== event.pointerId) return;
  track(event);
  drag.value = undefined;
  if (current.id !== current.target) emit('move', current.id, current.target);
}
</script>

<template>
  <ul ref="list" class="notes-order" :aria-label="$t('notes.sort')">
    <li
      v-for="(note, index) in notes"
      :key="note.id"
      :data-note-row="note.id"
      :class="{ 'is-drop-target': drag?.target === note.id && drag.id !== note.id }"
    >
      <span class="notes-order-label">{{ note.label }}</span>
      <button
        type="button"
        class="mar-icon-action"
        :aria-label="$t('notes.up', { name: note.label })"
        :disabled="index === 0 || busy"
        @click="emit('move', note.id, notes[index - 1]!.id)"
      >
        <MarIcon name="chevron-up" aria-hidden="true" />
      </button>
      <button
        type="button"
        class="mar-icon-action"
        :aria-label="$t('notes.down', { name: note.label })"
        :disabled="index === notes.length - 1 || busy"
        @click="emit('move', note.id, notes[index + 1]!.id)"
      >
        <MarIcon name="chevron-down" aria-hidden="true" />
      </button>
      <button
        type="button"
        class="mar-icon-action notes-order-handle"
        tabindex="-1"
        :aria-label="$t('notes.drag', { name: note.label })"
        :disabled="busy"
        @pointerdown="start($event, note.id)"
        @pointermove="track"
        @pointerup="end"
        @lostpointercapture="drag = undefined"
      >
        <MarIcon name="menu" aria-hidden="true" />
      </button>
    </li>
  </ul>
</template>

<style scoped>
.notes-order {
  margin: 0;
  padding: 0;
  list-style: none;
  overflow-y: auto;
}
.notes-order > li {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.25rem;
  border-bottom: 1px solid var(--mar-border-default);
}
.notes-order > li.is-drop-target {
  background: var(--mar-fill-selection);
}
.notes-order-label {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.notes-order-handle {
  touch-action: none;
  cursor: grab;
}
.notes-order-handle:active {
  cursor: grabbing;
}
</style>

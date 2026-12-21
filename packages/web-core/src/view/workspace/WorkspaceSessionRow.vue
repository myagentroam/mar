<script setup lang="ts">
import { ref } from 'vue';

// Keep pointer and keyboard changes local. The list owns menu lifetime and ordering.
defineProps<{ keepActions: boolean; selected: boolean }>();
defineSlots<{ default(props: { showActions: boolean; selected: boolean }): unknown }>();

const hovered = ref(false);
const focused = ref(false);

function leaveFocus(event: FocusEvent): void {
  if (
    event.relatedTarget instanceof Node &&
    (event.currentTarget as HTMLElement).contains(event.relatedTarget)
  )
    return;
  focused.value = false;
}
</script>

<template>
  <li
    class="mar-session-reorder-item"
    @mouseenter="hovered = true"
    @mouseleave="hovered = false"
    @focusin="focused = true"
    @focusout="leaveFocus"
  >
    <slot :selected="selected" :show-actions="keepActions || hovered || focused" />
  </li>
</template>

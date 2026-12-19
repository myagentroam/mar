<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';

const emit = defineEmits<{ open: [] }>();

// Keep identifiers selectable just like the rest of a clickable table row.
function open(event: MouseEvent) {
  const button = event.currentTarget as HTMLElement;
  const selection = button.ownerDocument.getSelection();
  if (event.detail && selection && !selection.isCollapsed && selection.containsNode(button, true))
    return;
  emit('open');
}
</script>

<template>
  <!-- WebKit prevents text selection inside native buttons. Use MarButton's
       anchor renderer without a navigation target and retain button key timing. -->
  <MarButton
    link
    tag="a"
    role="button"
    tabindex="0"
    class="management-detail-button"
    @click.stop="open"
    @keydown.enter.stop.prevent="emit('open')"
    @keydown.space.stop.prevent
    @keyup.space.stop.prevent="emit('open')"
  >
    <slot />
  </MarButton>
</template>

<style scoped>
.management-detail-button.mar-ui-button {
  --mar-ui-button-fg: var(--mar-text-primary);
  max-inline-size: 100%;
  min-block-size: var(--mar-compact-control-size);
  font: inherit;
  font-weight: 500;
  text-align: start;
  user-select: text;
}
.management-detail-button:focus-visible:not(:where([data-mar-quiet-focus])) {
  outline-offset: 0;
  text-decoration: underline;
}
@media (hover: hover) and (pointer: fine) {
  .management-detail-button:hover {
    text-decoration: underline;
  }
}
</style>

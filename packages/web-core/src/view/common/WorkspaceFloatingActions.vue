<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';

// Owns disclosure and presentation within a caller's positioned work surface.
const props = defineProps<{
  label: string;
  collapseLabel: string;
  expandLabel: string;
  compactOnDesktop?: boolean;
  collapsible?: boolean;
}>();
const expanded = ref(true);
const bodyId = useId();
const toggleLabel = computed(() => (expanded.value ? props.collapseLabel : props.expandLabel));
</script>

<template>
  <div
    class="workspace-floating-actions"
    :class="{
      'is-collapsible': collapsible,
      'is-collapsed': collapsible && !expanded,
      'is-desktop-compact': compactOnDesktop
    }"
    role="group"
    :aria-label="label"
  >
    <div
      :id="collapsible ? bodyId : undefined"
      class="workspace-floating-actions-reveal"
      :aria-hidden="(collapsible && !expanded) || undefined"
      :inert="collapsible && !expanded"
    >
      <div class="workspace-floating-actions-clip">
        <div class="workspace-floating-actions-row">
          <slot :expanded="!collapsible || expanded" />
        </div>
      </div>
    </div>
    <MarButton
      v-if="collapsible"
      v-tooltip="toggleLabel"
      class="workspace-floating-actions-toggle"
      circle
      :aria-expanded="expanded"
      :aria-controls="bodyId"
      :aria-label="toggleLabel"
      :icon="expanded ? 'chevrons-right' : 'chevrons-left'"
      @click="expanded = !expanded"
    />
  </div>
</template>

<style scoped>
.workspace-floating-actions {
  --floating-action-size: 36px;
  --floating-action-gap: 4px;
  --mar-ui-action-icon-size: 18px;
  position: absolute;
  z-index: 3;
  right: max(0.75rem, var(--floating-actions-safe-right, env(safe-area-inset-right, 0px)));
  bottom: calc(0.75rem + var(--floating-actions-safe-bottom, env(safe-area-inset-bottom, 0px)));
  display: flex;
  align-items: center;
  gap: 0;
  border: 1px solid var(--mar-border-default);
  border-radius: var(--mar-radius-surface);
  background: color-mix(in srgb, var(--mar-bg-panel) 96%, transparent);
  box-shadow: 0 4px 14px var(--mar-shadow-medium);
  padding: 4px;
}
.workspace-floating-actions :deep(.mar-ui-button) {
  --mar-ui-button-icon-size: var(--mar-ui-action-icon-size);
  --mar-ui-button-bg: transparent;
  --mar-ui-button-disabled-bg: transparent;
  border: 0;
  border-radius: var(--mar-radius-control);
  width: var(--floating-action-size);
  min-width: var(--floating-action-size);
  height: var(--floating-action-size);
  min-height: var(--floating-action-size);
  margin-inline-start: 0;
}
.workspace-floating-actions :deep(.mar-ui-button[aria-pressed='true']) {
  --mar-ui-button-bg: var(--mar-ui-fill-selection);
}
.workspace-floating-actions-row {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--floating-action-gap);
}
/* Separate neighboring controls in the gap, not in their hit areas. */
.workspace-floating-actions.is-collapsible .workspace-floating-actions-row,
.workspace-floating-actions
  :deep(
    :is(.workspace-floating-actions-row, .workspace-floating-actions-group)
      > :not(.mar-ui-popup)
      ~ :not(.mar-ui-popup)
  ) {
  position: relative;
}
.workspace-floating-actions.is-collapsible .workspace-floating-actions-row::after,
.workspace-floating-actions
  :deep(
    :is(.workspace-floating-actions-row, .workspace-floating-actions-group)
      > :not(.mar-ui-popup)
      ~ :not(.mar-ui-popup)::before
  ) {
  content: '';
  position: absolute;
  inset-block: 25%;
  inline-size: 1px;
  background: var(--mar-border-default);
  pointer-events: none;
}
.workspace-floating-actions
  :deep(
    :is(.workspace-floating-actions-row, .workspace-floating-actions-group)
      > :not(.mar-ui-popup)
      ~ :not(.mar-ui-popup)::before
  ) {
  inset-inline-start: calc(var(--floating-action-gap) / -2);
}
.workspace-floating-actions.is-collapsible .workspace-floating-actions-row {
  padding-inline-end: var(--floating-action-gap);
}
.workspace-floating-actions.is-collapsible .workspace-floating-actions-row::after {
  inset-inline-end: calc(var(--floating-action-gap) / 2 - 1px);
}
.workspace-floating-actions.is-collapsible .workspace-floating-actions-reveal {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  opacity: 1;
}
.workspace-floating-actions.is-collapsible .workspace-floating-actions-clip {
  display: flex;
  min-inline-size: 0;
  justify-content: flex-end;
  overflow: clip;
  overflow-clip-margin: 4px; /* Leave room for the shared keyboard focus outline. */
}
.workspace-floating-actions.is-collapsed .workspace-floating-actions-reveal {
  grid-template-columns: minmax(0, 0fr);
  opacity: 0;
}
.workspace-floating-actions-toggle {
  flex: none;
}

@media (min-width: 768px) and (pointer: fine) and (not (any-pointer: coarse)) {
  .workspace-floating-actions.is-desktop-compact {
    --floating-action-size: var(--mar-ui-compact-control-size);
    --floating-action-gap: 0.25rem;
    --mar-ui-action-icon-size: 14px;
    padding: 0.1875rem;
  }
}
@media (prefers-reduced-motion: no-preference) {
  .workspace-floating-actions.is-collapsible .workspace-floating-actions-reveal {
    transition:
      grid-template-columns 160ms ease-out,
      opacity 120ms ease-out;
  }
}
</style>

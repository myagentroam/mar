<script setup lang="ts">
defineProps<{ checked?: boolean; flat?: boolean }>();
const emit = defineEmits<{ change: [checked: boolean]; 'update:checked': [checked: boolean] }>();
</script>

<template>
  <button
    type="button"
    class="mar-ui-check-tag"
    :data-checked="checked"
    :data-flat="flat || undefined"
    :aria-pressed="$attrs.role === 'tab' ? undefined : checked"
    @click="
      emit('update:checked', !checked);
      emit('change', !checked);
    "
  >
    <slot />
  </button>
</template>

<style scoped>
.mar-ui-check-tag {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  max-inline-size: 100%;
  min-block-size: var(--mar-ui-compact-control-size, 24px);
  padding: 0 0.625rem;
  border: 1px solid var(--mar-ui-border-default);
  border-radius: var(--mar-ui-radius-control);
  color: var(--mar-ui-text-secondary);
  background: var(--mar-ui-bg-panel);
  font: inherit;
  font-size: var(--mar-ui-font-size-control);
  line-height: 1.35;
  overflow-wrap: anywhere;
  cursor: pointer;
}
/* Standalone tabs use navigation density rather than the filter field scale. */
.mar-ui-check-tag[role='tab'] {
  min-block-size: 30px;
  padding-inline: 8px;
  border-color: transparent;
  border-radius: var(--mar-ui-radius-selection);
  background: transparent;
  font-size: var(--mar-ui-font-size-body);
}
.mar-ui-check-tag[data-flat] {
  border: 0;
  border-radius: var(--mar-ui-radius-selection);
  padding-inline: 8px;
  background: transparent;
}
.mar-ui-check-tag:enabled:not([data-checked='true']):active {
  color: var(--mar-ui-text-primary);
  background: var(--mar-ui-fill-row-hover);
}
@media (hover: hover) {
  .mar-ui-check-tag:enabled:not([data-checked='true']):hover {
    color: var(--mar-ui-text-primary);
    background: var(--mar-ui-fill-row-hover);
  }
}
.mar-ui-check-tag[data-checked='true'] {
  color: var(--mar-ui-text-primary);
  background: var(--mar-ui-fill-selection);
}
.mar-ui-check-tag[data-checked='true']:not([role='tab']) {
  border-color: var(--mar-ui-border-medium);
}
.mar-ui-check-tag:disabled {
  color: var(--mar-ui-text-disabled);
  cursor: not-allowed;
}
.mar-ui-check-tag:focus-visible:not(:where([data-mar-quiet-focus])) {
  outline: 2px solid var(--mar-ui-control-focus);
  outline-offset: -2px;
}
@media (forced-colors: active) {
  .mar-ui-check-tag[data-checked='true']:not([role='tab']) {
    text-decoration: underline;
  }
  .mar-ui-check-tag[role='tab']:not([data-checked='true']):not([data-flat]) {
    border: 0;
    padding: 1px 9px;
  }
}
</style>

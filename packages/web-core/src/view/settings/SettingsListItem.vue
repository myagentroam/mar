<template>
  <li class="mar-settings-list-item">
    <div class="mar-settings-list-heading"><slot name="heading" /></div>
    <div v-if="$slots.actions" class="mar-settings-list-actions mar-settings-actions">
      <slot name="actions" />
    </div>
    <div class="mar-settings-list-body"><slot /></div>
  </li>
</template>

<style scoped>
.mar-settings-list-item {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 4px 12px;
  padding-block: 0.75rem;
  border-block-end: 1px solid var(--mar-border-subtle);
  font-size: var(--mar-font-size-body);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.mar-settings-list-heading {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.5rem;
  color: var(--mar-text-primary);
}
.mar-settings-list-actions {
  align-self: start;
  white-space: nowrap;
}
.mar-settings-list-actions :deep(.mar-ui-button) {
  min-height: var(--mar-compact-control-size);
  padding-inline: 2px;
  font-size: var(--mar-font-size-body);
}
.mar-settings-list-body {
  grid-column: 1 / -1;
  min-inline-size: 0;
  color: var(--mar-text-secondary);
}
</style>

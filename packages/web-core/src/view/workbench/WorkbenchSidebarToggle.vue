<script setup lang="ts">
import { MarIcon } from '@myagentroam/mar-ui/icons';

defineProps<{ expanded: boolean }>();
const emit = defineEmits<{ toggle: [] }>();
</script>

<template>
  <button
    class="workbench-tree-toggle mar-workbench-action mar-icon-button mar-icon-action mar-icon-action--panel-toggle"
    v-tooltip="!expanded ? $t('navigation.expandSidebar') : $t('navigation.collapseSidebar')"
    :aria-label="!expanded ? $t('navigation.expandSidebar') : $t('navigation.collapseSidebar')"
    :aria-expanded="expanded"
    type="button"
    @click="emit('toggle')"
  >
    <MarIcon :name="!expanded ? 'sidebar' : 'sidebar-expanded'" />
  </button>
</template>

<style scoped>
.workbench-tree-toggle :deep(.mar-icon) {
  display: grid;
  place-items: center;
}

@media (max-width: 767px) {
  .workbench-tree-toggle {
    align-self: center;
    margin-inline: 4px 2px;
  }
}
</style>

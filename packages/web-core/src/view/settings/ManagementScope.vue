<script setup lang="ts" generic="Scope extends string">
import { computed } from 'vue';
import { MarSegmented } from '@myagentroam/mar-ui/segmented';
import { translate } from '../../service/locale-preference-service.js';
// This is a filter on one list, not a second set of panels or a permission check.
const props = defineProps<{
  resource:
    | 'node'
    | 'workspace'
    | 'model'
    | 'credential'
    | 'connector'
    | 'proxy'
    | 'secret'
    | 'app'
    | 'skill'
    | 'mcp';
  scopes: readonly Scope[];
}>();
const selection = defineModel<Scope>({ required: true });
const options = computed(() =>
  props.scopes.map((value) => ({
    value,
    label: translate('common.managementScope.' + props.resource + '.' + value)
  }))
);
</script>
<template>
  <div v-if="options.length > 1" class="management-scope">
    <MarSegmented
      v-model="selection"
      :options="options"
      :label="translate('common.managementScope.label')"
    />
  </div>
</template>
<style scoped>
.management-scope {
  container: management-scope / inline-size;
  display: flex;
  flex: none;
  margin-block-end: calc(16px - var(--management-scope-parent-gap, 0px));
  max-width: 100%;
  overflow-x: auto;
}
@container management-scope (width < 320px) {
  .management-scope > * {
    --mar-ui-compact-option-padding-inline: 4px;
  }
}
</style>

<script setup lang="ts">
import type { SessionGroup } from '@myagentroam/protocol';
import { computed } from 'vue';
import { translate } from '../../service/locale-preference-service.js';
import { MarSegmented } from '@myagentroam/mar-ui/segmented';

defineProps<{
  modelValue: SessionGroup;
}>();
const emit = defineEmits<{
  'update:modelValue': [value: SessionGroup];
}>();
const options = computed(
  () =>
    [
      {
        value: 'MAIN',
        label: translate('sessionGroups.mainTab'),
        accessibleLabel: translate('sessionGroups.main')
      },
      {
        value: 'CHILD',
        label: translate('sessionGroups.childTab'),
        accessibleLabel: translate('sessionGroups.child')
      }
    ] satisfies { value: SessionGroup; label: string; accessibleLabel: string }[]
);
</script>

<template>
  <div class="session-group-tabs">
    <MarSegmented
      class="mar-workbench-control"
      :model-value="modelValue"
      :options="options"
      :label="translate('sessionGroups.label')"
      block
      @update:model-value="emit('update:modelValue', $event)"
    />
  </div>
</template>

<style scoped>
.session-group-tabs {
  display: flex;
  flex-shrink: 0;
  min-width: 0;
  margin-bottom: 7px;
}
</style>

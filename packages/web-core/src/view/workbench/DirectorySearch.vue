<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { MarInput } from '@myagentroam/mar-ui/input';

const query = defineModel<string>({ required: true });
defineProps<{
  maxlength?: number;
  label: string;
  refreshLabel: string;
  refreshing: boolean;
  disabled?: boolean;
}>();
defineEmits<{ refresh: [] }>();
</script>

<template>
  <div role="search" class="directory-search" :aria-label="label">
    <MarInput
      v-bind="maxlength === undefined ? {} : { maxlength }"
      v-model="query"
      prefix-icon="search"
      clearable
      class="mar-quick-filter"
      :placeholder="label"
      :aria-label="label"
      :clear-icon="marIcon('clear-input')"
    >
      <template #suffix>
        <span class="directory-search-divider" aria-hidden="true" />
        <MarButton
          v-tooltip="refreshLabel"
          class="directory-refresh-button mar-icon-action mar-icon-action--inline mar-workbench-action"
          :aria-label="refreshLabel"
          :disabled="disabled || refreshing"
          :loading="refreshing"
          :aria-busy="refreshing"
          :icon="marIcon('refresh')"
          text
          @click="$emit('refresh')"
        />
      </template>
    </MarInput>
  </div>
</template>

<style scoped>
.directory-search {
  display: flex;
}
.directory-search :deep(.mar-ui-input__body) {
  padding-inline-end: 0;
}
.directory-search-divider {
  width: 1px;
  height: 16px;
  background: var(--mar-border-default);
}
.directory-refresh-button {
  margin-inline-start: -4px;
}
</style>

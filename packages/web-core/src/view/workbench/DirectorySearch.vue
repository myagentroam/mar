<script setup lang="ts">
import { marIcon } from '@myagentroam/mar-ui/icons';
import SearchInputAction from './SearchInputAction.vue';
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
        <SearchInputAction
          class="directory-refresh-button"
          :label="refreshLabel"
          :disabled="disabled"
          :loading="refreshing"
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
</style>

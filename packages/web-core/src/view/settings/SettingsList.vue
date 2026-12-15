<script setup lang="ts">
import './settings-layout.css';
import { MarButton } from '@myagentroam/mar-ui/button';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import { translate } from '../../service/locale-preference-service.js';

defineProps<{
  title: string;
  summary: string;
  createLabel: string;
  disabled: boolean;
  refreshing: boolean;
  count: number;
  emptyText: string;
}>();
const emit = defineEmits<{ refresh: []; create: [] }>();
</script>

<template>
  <div class="mar-settings-list">
    <header>
      <h2 class="mar-settings-page-title">{{ title }}</h2>
      <p class="mar-settings-page-summary">{{ summary }}</p>
    </header>
    <div class="mar-settings-list-toolbar mar-settings-actions">
      <MarButton
        :icon="marIcon('refresh')"
        :disabled="disabled"
        :loading="refreshing"
        @click="emit('refresh')"
      >
        {{ translate('settings.refresh') }}
      </MarButton>
      <MarButton
        type="primary"
        :icon="marIcon('plus')"
        :disabled="disabled"
        @click="emit('create')"
      >
        {{ createLabel }}
      </MarButton>
      <div v-if="$slots.tools" class="mar-settings-list-tools"><slot name="tools" /></div>
    </div>
    <slot name="status" />
    <ul v-if="count" :aria-label="title" role="list">
      <slot />
    </ul>
    <MarRegionStatus v-else-if="emptyText">{{ emptyText }}</MarRegionStatus>
  </div>
</template>

<style scoped>
.mar-settings-list {
  min-inline-size: 0;
  padding: var(--mar-settings-page-padding, 0.875rem 1rem);
}
.mar-settings-list-toolbar {
  margin-block: 12px;
}
.mar-settings-list-tools {
  margin-inline-start: auto;
}
ul {
  list-style: none;
  margin: 0;
  padding: 0;
  border-block-start: 1px solid var(--mar-border-subtle);
}
</style>

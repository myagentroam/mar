<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { translate } from '../../service/locale-preference-service.js';

// The owner decides when a read failed and what to retry. No request state lives here.
defineProps<{ message?: string; retrying?: boolean }>();
const emit = defineEmits<{ retry: [] }>();
</script>

<template>
  <MarRegionStatus class="management-read-failure">
    <span v-if="!retrying" role="status">{{ message ?? translate('common.listLoadFailed') }}</span>
    <MarButton
      link
      :aria-busy="retrying || undefined"
      :aria-disabled="retrying || undefined"
      :aria-label="retrying ? translate('common.loading') : undefined"
      @click="!retrying && emit('retry')"
    >
      <MarBusyIndicator v-if="retrying" class="mar-read-loading-indicator" />
      <template v-else>{{ translate('common.retry') }}</template>
    </MarButton>
  </MarRegionStatus>
</template>

<style scoped>
.management-read-failure {
  align-items: baseline;
  flex-wrap: wrap;
}
.management-read-failure > button {
  font-size: inherit;
  border-width: 0;
}
</style>

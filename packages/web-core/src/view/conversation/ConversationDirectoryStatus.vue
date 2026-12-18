<script setup lang="ts">
import { ref, watch } from 'vue';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarButton } from '@myagentroam/mar-ui/button';
import { translate } from '../../service/locale-preference-service.js';
const props = defineProps<{ loading: boolean; failed: boolean }>();
const emit = defineEmits<{ retry: [] }>();
// Preserve keyboard focus on the retry button while the directory clears its previous error.
const retrying = ref(false);
function retry() {
  if (props.loading) return;
  retrying.value = true;
  emit('retry');
}
watch(
  () => props.loading,
  (loading) => {
    if (!loading) retrying.value = false;
  }
);
</script>
<template>
  <MarButton
    v-if="failed || retrying"
    link
    :aria-busy="loading"
    :aria-disabled="loading"
    :aria-label="loading ? translate('common.loading') : undefined"
    @click="retry"
  >
    <MarBusyIndicator v-if="loading" class="mar-read-loading-indicator" />
    <template v-else>{{ translate('common.loadFailedRetry') }}</template>
  </MarButton>
  <span v-else-if="loading" role="status" :aria-label="translate('common.loading')"
    ><MarBusyIndicator class="mar-read-loading-indicator"
  /></span>
</template>

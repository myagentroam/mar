<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { MarProgress } from '@myagentroam/mar-ui/progress';
import { translate } from '../../service/locale-preference-service.js';
import {
  activeUpload,
  mobileTransfers,
  transferProgress
} from '../../service/mobile-file-transfer.js';
import type { WorkspaceUploadTask } from '../../service/workspace-upload-service.js';
const props = defineProps<{ uploads: readonly WorkspaceUploadTask[] }>();
const progress = computed(() =>
  transferProgress([
    ...props.uploads.filter(activeUpload),
    ...mobileTransfers.value.filter((task) => task.status === 'running')
  ])
);
const visible = ref(false);
watch(
  () => progress.value !== undefined,
  (busy, _, cleanup) => {
    visible.value = false;
    if (!busy) return;
    const timer = setTimeout(() => (visible.value = true), 300);
    cleanup(() => clearTimeout(timer));
  },
  { immediate: true }
);
</script>
<template>
  <MarProgress
    v-if="visible"
    class="mobile-transfer-progress"
    :stroke-width="3"
    :percentage="progress ?? 0"
    :indeterminate="progress == null"
    :show-text="false"
    :aria-label="translate('generated.workbenchNotificationCenter.fileTransfers')"
  />
</template>
<style scoped>
.mobile-transfer-progress {
  position: absolute;
  inset: auto 0 -1px;
  pointer-events: none;
  z-index: 1;
}
</style>

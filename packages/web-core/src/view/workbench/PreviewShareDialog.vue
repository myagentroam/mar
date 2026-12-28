<script setup lang="ts">
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { computed } from 'vue';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarProgress } from '@myagentroam/mar-ui/progress';
import { translate } from '../../service/locale-preference-service.js';
import { fileSizeLabel } from '../../util/file-presentation.js';
import {
  previewShare,
  cancelPreviewShare,
  resumePreviewShare
} from '../../service/preview-file-share.js';
import { transferProgress } from '../../service/mobile-file-transfer.js';
const task = previewShare;
const percent = computed(() => {
  if (!task.value) return null;
  if (task.value.phase !== 'preparing') return 100;
  const value = transferProgress([task.value]);
  return value == null ? null : Math.min(99, Math.floor(value));
});
</script>
<template>
  <MarDialog
    v-if="task"
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    :model-value="true"
    :title="
      translate(
        task.phase === 'preparing' ? 'activityCenter.preparing' : 'activityCenter.shareReady'
      )
    "
    class="preview-share-dialog"
    width="min(400px, calc(100vw - 32px))"
    append-to-body
    align-center
    :show-close="false"
    :close-on-click-modal="false"
    :close-locked="task.phase === 'sharing'"
    @close="cancelPreviewShare()"
  >
    <div class="share-file-name">{{ task.name }}</div>
    <MarProgress
      :percentage="percent ?? 0"
      :indeterminate="percent === null"
      :show-text="false"
      :aria-label="task.name"
    />
    <div class="share-detail">
      <span
        >{{ fileSizeLabel(task.receivedBytes)
        }}<template v-if="task.size && percent !== null">
          / {{ fileSizeLabel(task.size) }}</template
        ></span
      ><span v-if="percent !== null">{{ percent }}%</span>
    </div>
    <template #footer>
      <MarButton :disabled="task.phase === 'sharing'" @click="cancelPreviewShare()">{{
        translate('generated.workbenchNotificationCenter.cancel')
      }}</MarButton>
      <MarButton
        v-if="task.phase !== 'preparing'"
        type="primary"
        :loading="task.phase === 'sharing'"
        @click="resumePreviewShare()"
        >{{ translate('activityCenter.share') }}</MarButton
      >
    </template>
  </MarDialog>
</template>
<style scoped>
.share-file-name {
  overflow-wrap: anywhere;
  margin-block-end: 16px;
  line-height: 1.5;
}
.share-detail {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  margin-block-start: 8px;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-detail);
  font-variant-numeric: tabular-nums;
}
</style>

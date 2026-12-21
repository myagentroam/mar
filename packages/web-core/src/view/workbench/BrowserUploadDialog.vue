<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue';
import type { BrowserFileChooser } from '@myagentroam/protocol';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarProgress } from '@myagentroam/mar-ui/progress';
import type { WorkbenchBrowserService } from '../../service/workbench-browser-service.js';
import { translate as t } from '../../service/locale-preference-service.js';
import { fileSizeLabel } from '../../util/file-presentation.js';

/** The chooser key scopes unconfirmed local files to the requesting page. */
const props = defineProps<{
  chooser: BrowserFileChooser;
  browser: WorkbenchBrowserService;
  problem: string | undefined;
}>();
const { uploadStatus: status, uploadProgress: progress } = props.browser;
const input = ref<HTMLInputElement>();
const files = shallowRef<File[]>([]);
const locked = computed(() => status.value === 'finishing' || status.value === 'canceling');
const summary = computed(() =>
  t('browser.uploadSelection', {
    count: files.value.length,
    total: fileSizeLabel(files.value.reduce((sum, file) => sum + file.size, 0))
  })
);
function choose(event: Event) {
  const target = event.target as HTMLInputElement;
  const selected = Array.from(target.files ?? []);
  target.value = '';
  if (selected.length) files.value = selected;
}
function chooseOrConfirm() {
  if (status.value) return;
  if (!files.value.length) return input.value?.click();
  void props.browser.upload(props.chooser.id, files.value);
  files.value = [];
}
function cancel() {
  void props.browser.upload(props.chooser.id);
}
</script>

<template>
  <MarDialog
    :model-value="true"
    :title="t('browser.uploadTitle')"
    width="min(480px, calc(100vw - 32px))"
    :close-locked="locked"
    :before-close="cancel"
  >
    <div class="upload-body">
      <template v-if="status">
        <span role="status">{{
          t(
            status === 'canceling'
              ? 'browser.cancelingUpload'
              : status === 'finishing'
                ? 'browser.uploadFinishing'
                : 'browser.uploading'
          )
        }}</span>
        <template v-if="progress && status !== 'canceling'">
          <MarProgress
            :aria-label="t('browser.uploading')"
            :indeterminate="!progress.total"
            :percentage="progress.total ? Math.floor((progress.sent * 100) / progress.total) : 0"
          />
          <span class="upload-meta"
            >{{ fileSizeLabel(progress.sent) }} / {{ fileSizeLabel(progress.total) }}</span
          >
        </template>
      </template>
      <template v-else>
        <input ref="input" hidden type="file" :multiple="chooser.multiple" @change="choose" />
        <span v-if="problem" role="alert">{{ problem }}</span>
        <span v-else>{{ t('browser.uploadHint') }}</span>
        <template v-if="files.length">
          <div class="upload-summary">
            <span class="upload-meta" role="status">{{ summary }}</span>
            <MarButton link @click="input?.click()">{{ t('browser.uploadReselect') }}</MarButton>
          </div>
          <ul class="upload-list">
            <li v-for="(file, index) in files" :key="index">
              <MarIcon name="document" />
              <bdi>{{ file.name }}</bdi>
              <span class="upload-meta">{{ fileSizeLabel(file.size) }}</span>
            </li>
          </ul>
        </template>
      </template>
    </div>
    <template #footer>
      <MarButton :disabled="locked" @click="cancel">{{ t('browser.cancel') }}</MarButton>
      <MarButton type="primary" :disabled="!!status" @click="chooseOrConfirm">
        {{ t(status || files.length ? 'browser.uploadConfirm' : 'browser.uploadChoose') }}
      </MarButton>
    </template>
  </MarDialog>
</template>

<style scoped>
.upload-body,
.upload-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
}
.upload-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.upload-meta {
  color: var(--mar-ui-text-secondary);
  font-size: var(--mar-ui-font-size-meta);
  font-variant-numeric: tabular-nums;
}
.upload-list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.upload-list li {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
}
.upload-list bdi {
  overflow-wrap: anywhere;
}
</style>

<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import './file-preview.css';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { translate } from '../../service/locale-preference-service.js';
import { createFilePreviewWindowInteractionService } from '../../service/file-preview-window-interaction-service.js';
import {
  closeAllTabsKeys,
  fileKeys,
  shortcutTooltip
} from '../../service/console-shortcut-keys.js';
import { type FilePreviewKind } from '../../util/file-preview.js';
import { fileSizeLabel } from '../../util/file-presentation.js';
import ImagePreviewControls from '../common/ImagePreviewControls.vue';
import ImagePreviewViewport from '../common/ImagePreviewViewport.vue';
import FilePreviewLoading from './FilePreviewLoading.vue';
import PdfFilePreview from './PdfFilePreview.vue';
import WorkspaceFilePageFrame from './WorkspaceFilePageFrame.vue';
import FilePreviewState from './FilePreviewState.vue';

const VueOfficeDocx = defineAsyncComponent(async () => {
  await import('@vue-office/docx/lib/index.css');
  return (await import('@vue-office/docx')).default;
});
const VueOfficeExcel = defineAsyncComponent(async () => {
  await import('@vue-office/excel/lib/index.css');
  return (await import('@vue-office/excel')).default;
});
const VueOfficePptx = defineAsyncComponent(async () => (await import('@vue-office/pptx')).default);

interface FileContent {
  readonly path: string;
  readonly size?: number;
  readonly encoding: 'utf-8' | 'base64';
  readonly content: string;
  readonly truncated: boolean;
  readonly revision?: string;
}

const props = withDefaults(
  defineProps<{
    readonly file: FileContent;
    readonly contentUrl: string | undefined;
    readonly kind: FilePreviewKind;
    readonly loading?: boolean;
    readonly loadError?: string | undefined;
    readonly fullscreen?: boolean;
    readonly contained?: boolean;
    readonly downloading: boolean;
    readonly active?: boolean;
  }>(),
  { active: true }
);

const emit = defineEmits<{
  close: [];
  download: [];
  reload: [];
}>();

const root = ref<{ readonly root: HTMLElement | undefined }>();
const imageViewport = ref<InstanceType<typeof ImagePreviewViewport>>();
const imageControls = computed(() => imageViewport.value?.controls);
const rendererError = ref(false);
const rendererLoading = ref(false);
const hasRenderableContent = computed(
  () => props.contentUrl !== undefined && props.kind !== 'unsupported'
);

watch(
  () => [props.contentUrl, props.kind],
  () => {
    rendererError.value = false;
    rendererLoading.value = ['pdf', 'document', 'spreadsheet', 'presentation'].includes(props.kind);
  },
  { immediate: true }
);

function rendererFailed(): void {
  rendererError.value = true;
  rendererLoading.value = false;
}

function focus(): void {
  root.value?.root?.focus();
}

function closeFullscreenPreview(): boolean {
  emit('close');
  return true;
}
const windowInteraction = createFilePreviewWindowInteractionService({
  isOpen: () => props.fullscreen === true && props.active !== false,
  root: () => root.value?.root,
  closeWindow: closeFullscreenPreview,
  closeTab: closeFullscreenPreview
});

onMounted(() => {
  if (props.active !== false) focus();
  if (props.fullscreen) windowInteraction.mount();
});
onBeforeUnmount(() => windowInteraction.dispose());

defineExpose({
  focus,
  openFind: () => false,
  selectAll: () => false,
  toggleEdit: () => 'UNAVAILABLE' as const,
  canClose: async () => true
});
</script>

<template>
  <WorkspaceFilePageFrame
    ref="root"
    :file-name="file.path.split('/').at(-1) ?? file.path"
    :path="file.path"
    :loading="loading"
    :load-error="loadError"
    @retry="emit('reload')"
    :fullscreen="fullscreen"
    :contained="contained"
    tabindex="-1"
    :aria-hidden="active === false || undefined"
    :inert="active === false"
    :aria-label="translate('generated.filePreviewDialog.filePreview', { value0: file.path })"
  >
    <template v-if="file.size !== undefined" #metadata>
      {{ fileSizeLabel(file.size) }}
    </template>
    <template v-if="imageControls" #leading-actions>
      <ImagePreviewControls
        class="file-image-controls"
        :controls="imageControls"
        placement="bottom"
      />
    </template>
    <template #secondary-actions>
      <MarButton
        class="file-toolbar-control"
        v-tooltip="translate('generated.filePreviewDialog.downloadFile')"
        :loading="downloading"
        :icon="marIcon('download')"
        :aria-label="translate('generated.filePreviewDialog.downloadFile')"
        circle
        @click="emit('download')"
      />
      <MarButton
        class="file-toolbar-control"
        v-tooltip="
          shortcutTooltip(translate('generated.filePreviewDialog.closePreview'), [
            ...closeAllTabsKeys,
            ...fileKeys.dismiss
          ])
        "
        v-if="fullscreen"
        :aria-label="translate('generated.filePreviewDialog.closePreview')"
        circle
        @click="emit('close')"
      >
        <MarIcon name="close" />
      </MarButton>
    </template>
    <template #mobile-actions>
      <ImagePreviewControls
        v-if="imageControls"
        class="workspace-floating-actions-group"
        :controls="imageControls"
        animated-menu
      />
      <MarButton
        v-else
        v-tooltip="translate('generated.filePreviewDialog.downloadFile')"
        :loading="downloading"
        :icon="marIcon('download')"
        :aria-label="translate('generated.filePreviewDialog.downloadFile')"
        circle
        @click="emit('download')"
      />
    </template>
    <template v-if="imageControls" #mobile-menu>
      <MarDropdownItem
        :icon="downloading ? 'loading-action' : 'download'"
        :disabled="downloading"
        :aria-busy="downloading || undefined"
        @click="emit('download')"
      >
        {{ translate('generated.filePreviewDialog.downloadFile') }}
      </MarDropdownItem>
    </template>
    <template v-if="fullscreen" #mobile-header-actions>
      <MarButton
        class="mar-icon-action"
        v-tooltip="
          shortcutTooltip(translate('generated.filePreviewDialog.closePreview'), [
            ...closeAllTabsKeys,
            ...fileKeys.dismiss
          ])
        "
        :aria-label="translate('generated.filePreviewDialog.closePreview')"
        icon="close"
        text
        @click="emit('close')"
      />
    </template>
    <main class="mar-file-preview-content">
      <template v-if="!loading">
        <FilePreviewState
          v-if="rendererError"
          :message="translate('generated.filePreviewDialog.previewFailedDownloadInstead')"
        >
          <template #actions
            ><MarButton :loading="downloading" @click="emit('download')">{{
              translate('generated.filePreviewDialog.downloadFile')
            }}</MarButton></template
          >
        </FilePreviewState>
        <ImagePreviewViewport
          v-else-if="kind === 'image' && contentUrl"
          ref="imageViewport"
          :key="contentUrl"
          external-controls
          image-class="file-binary-preview"
          :src="contentUrl"
          :alt="file.path"
          @error="rendererFailed"
        />
        <video
          v-else-if="kind === 'video' && contentUrl"
          class="file-binary-preview file-video-preview"
          :src="contentUrl"
          controls
          preload="metadata"
          @error="rendererFailed"
        />
        <audio
          v-else-if="kind === 'audio' && contentUrl"
          class="file-audio-preview"
          :src="contentUrl"
          controls
          preload="metadata"
          @error="rendererFailed"
        />
        <div v-else-if="kind === 'pdf' && contentUrl" class="file-pdf-preview">
          <PdfFilePreview
            :src="contentUrl"
            @rendered="rendererLoading = false"
            @error="rendererFailed"
          />
          <FilePreviewLoading v-if="rendererLoading" overlay />
        </div>
        <div
          v-else-if="
            hasRenderableContent && ['document', 'spreadsheet', 'presentation'].includes(kind)
          "
          class="file-office-preview"
          :class="{
            'is-spreadsheet': kind === 'spreadsheet',
            'is-presentation': kind === 'presentation'
          }"
        >
          <VueOfficeDocx
            v-if="kind === 'document'"
            class="file-document-renderer"
            :src="contentUrl"
            @rendered="rendererLoading = false"
            @error="rendererFailed"
          />
          <VueOfficeExcel
            v-else-if="kind === 'spreadsheet'"
            class="file-spreadsheet-renderer"
            :src="contentUrl"
            @rendered="rendererLoading = false"
            @error="rendererFailed"
          />
          <VueOfficePptx
            v-else
            class="file-presentation-renderer"
            :src="contentUrl"
            @rendered="rendererLoading = false"
            @error="rendererFailed"
          />
          <FilePreviewLoading v-if="rendererLoading" overlay />
        </div>
        <FilePreviewState
          v-else
          :message="translate('generated.filePreviewDialog.thisFileTypeCannotBePreviewedIn')"
        >
          <template #actions
            ><MarButton :loading="downloading" @click="emit('download')">{{
              translate('generated.filePreviewDialog.downloadFile')
            }}</MarButton></template
          >
        </FilePreviewState>
      </template>
    </main>
  </WorkspaceFilePageFrame>
</template>

<style scoped>
.mar-file-preview-content {
  display: flex;
  min-height: 0;
  flex: 1;
  align-items: center;
  justify-content: center;
  overflow: auto;
}

.file-binary-preview {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}

.file-image-controls {
  border-inline-end: 1px solid var(--mar-border-subtle);
  padding-inline-end: var(--image-action-gap, 0.375rem);
}

.file-audio-preview {
  width: min(36rem, 100%);
}

@media (max-width: 767px) {
  /* Keep native controls out of the overlay without adding a toolbar row. */
  .mar-file-preview-content:has(> :is(.file-video-preview, .file-audio-preview)) {
    padding-block-end: calc(1rem + var(--file-preview-action-clearance, 0px));
  }
}

.file-pdf-preview,
.file-office-preview {
  position: relative;
  isolation: isolate;
  width: 100%;
  height: 100%;
}

.file-office-preview {
  container-type: size;
  overflow: hidden;
}

.file-office-preview.is-spreadsheet {
  overflow: auto;
}

.file-office-preview.is-presentation {
  container-type: size;
  overflow: hidden;
}

.file-document-renderer,
.file-spreadsheet-renderer,
.file-presentation-renderer {
  width: 100%;
  height: 100%;
}

.file-presentation-renderer {
  width: min(100%, calc(100cqh * 16 / 9));
  height: 100%;
  margin: 0 auto;
}
</style>

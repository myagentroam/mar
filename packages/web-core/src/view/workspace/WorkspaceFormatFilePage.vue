<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import { FilePreviewView, type PreviewKind, type PreviewStatus } from '@myagentroam/file-preview';
import './file-preview.css';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { consoleKeyboardShortcutService } from '../../service/console-keyboard-shortcut-service.js';
import { createMobileLayerHistoryService } from '../../service/mobile-layer-history-service.js';
import { currentLocale, translate } from '../../service/locale-preference-service.js';
import { createFilePreviewWindowInteractionService } from '../../service/file-preview-window-interaction-service.js';
import {
  closeAllTabsKeys,
  fileKeys,
  shortcutTooltip
} from '../../service/console-shortcut-keys.js';
import { type FilePreviewKind } from '../../util/file-preview.js';
import { fileSizeLabel } from '../../util/file-presentation.js';
import ImagePreviewControls from '@myagentroam/file-preview/image-controls';
import WorkspaceFilePageFrame from './WorkspaceFilePageFrame.vue';
import FilePreviewState from './FilePreviewState.vue';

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
// The caller owns the authorized URL; this page owns window and download actions.
// The preview service borrows the URL and owns renderer selection and teardown.
const preview = ref<InstanceType<typeof FilePreviewView>>();
const imageControls = computed(() => preview.value?.imageControls);
const rendererStatus = ref<PreviewStatus>('idle');
const closeChild = shallowRef<() => void>();
const childHistory = createMobileLayerHistoryService({
  isOpen: () => props.active && closeChild.value !== undefined,
  close: () => closeChild.value?.()
});
const metadata = computed(() => {
  if (props.kind === 'text' || props.kind === 'unsupported') return undefined;
  return {
    name:
      props.kind === 'image'
        ? props.file.path
        : (props.file.path.split('/').at(-1) ?? props.file.path),
    kind: props.kind satisfies PreviewKind
  };
});
const source = computed(() =>
  props.contentUrl ? { type: 'url' as const, url: props.contentUrl } : undefined
);
watch([source, metadata], () => {
  rendererStatus.value = 'idle';
});

function onEmbeddedKeydown(event: KeyboardEvent): void {
  consoleKeyboardShortcutService.handle(event, 'file-preview');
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
  if (props.kind === 'spreadsheet') childHistory.start();
});
onBeforeUnmount(() => {
  childHistory.dispose();
  windowInteraction.dispose();
});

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
        labeled
        :controls="imageControls"
        :locale="currentLocale()"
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
        text
        @click="emit('download')"
        >{{ translate('filePreviewDialog.tools.download') }}</MarButton
      >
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
        text
        icon="close"
        @click="emit('close')"
        >{{ translate('filePreviewDialog.tools.close') }}</MarButton
      >
    </template>
    <template #mobile-actions>
      <ImagePreviewControls
        v-if="imageControls"
        class="workspace-floating-actions-group"
        :controls="imageControls"
        :locale="currentLocale()"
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
        <FilePreviewView
          v-if="metadata && source && rendererStatus !== 'error'"
          ref="preview"
          :metadata="metadata"
          :source="source"
          :locale="currentLocale()"
          :active="active"
          external-image-controls
          @status-change="rendererStatus = $event"
          @embedded-keydown="onEmbeddedKeydown"
          @transient-layer-change="closeChild = $event"
        />
        <FilePreviewState
          v-if="rendererStatus === 'error' || !metadata || !source"
          :message="
            translate(
              rendererStatus === 'error'
                ? 'generated.filePreviewDialog.previewFailedDownloadInstead'
                : 'generated.filePreviewDialog.thisFileTypeCannotBePreviewedIn'
            )
          "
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

.file-image-controls {
  border-inline-end: 1px solid var(--mar-border-subtle);
  padding-inline-end: var(--image-action-gap, 0.375rem);
}

@media (max-width: 767px) {
  /* Keep native controls out of the overlay without adding a toolbar row. */
  .mar-file-preview-content:has(> .is-native-media) {
    padding-block-end: calc(1rem + var(--file-preview-action-clearance, 0px));
  }
}
</style>

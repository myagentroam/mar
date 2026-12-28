<script setup lang="ts">
import { sharePreviewFile, previewShare } from '../../service/preview-file-share.js';
import { canShareFile } from '../../service/mobile-file-transfer.js';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import ImagePreviewControls from '@myagentroam/file-preview/image-controls';
import DecodedPreviewImage from './DecodedPreviewImage.vue';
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

import WorkspaceFilePageFrame from './WorkspaceFilePageFrame.vue';
import FilePreviewState from './FilePreviewState.vue';

interface FileContent {
  readonly path: string;
  readonly size?: number;
}

const props = withDefaults(
  defineProps<{
    readonly file: FileContent;
    readonly imageSource?: 'resource' | 'gif';
    readonly canDownload?: boolean;
    readonly contentUrl: string | undefined;
    readonly kind: FilePreviewKind;
    readonly loading?: boolean;
    readonly loadError?: string | undefined;
    readonly fullscreen?: boolean;
    readonly contained?: boolean;
    readonly shareEnabled?: boolean;
    readonly downloading: boolean;
    readonly active?: boolean;
  }>(),
  { active: true, canDownload: true }
);

const emit = defineEmits<{
  close: [];
  download: [share?: boolean];
  reload: [];
  imageError: [source: string];
}>();

const sharing = computed(() => props.active && !!previewShare.value);
function share() {
  if (!sharePreviewFile(props.contentUrl, props.file.path)) emit('download', true);
}
const root = ref<{ readonly root: HTMLElement | undefined }>();
// The caller owns the authorized URL; this page owns window and download actions.
const imagePage = ref<InstanceType<typeof DecodedPreviewImage>>();
const imageControls = computed(() => imagePage.value?.controls);
// Git blobs have no resize endpoint. Keep vector, animated and oversized originals native.
const imageMode = computed(
  () =>
    props.imageSource ??
    (!props.contentUrl?.startsWith('/api/') ||
    props.contentUrl.includes('/git/commits/') ||
    !/\.(?:png|jpe?g|webp|avif)$/iu.test(props.file.path) ||
    (props.file.size ?? 0) > 32 * 1024 * 1024
      ? 'native'
      : 'file')
);
const toolbarClose = computed(() => props.fullscreen && !props.contained);
function focusClose(): void {
  const buttons = root.value?.root?.querySelectorAll<HTMLButtonElement>('[data-file-close]');
  for (const button of buttons ?? [])
    if (button.getClientRects().length) {
      button.focus({ preventScroll: true });
      return;
    }
}
const rendererStatus = ref<PreviewStatus>('idle');
const closeChild = shallowRef<() => void>();
const childHistory = createMobileLayerHistoryService({
  isOpen: () => props.active && closeChild.value !== undefined,
  close: () => closeChild.value?.()
});
const metadata = computed(() => {
  if (props.kind === 'text' || props.kind === 'unsupported' || props.kind === 'image')
    return undefined;
  return {
    name: props.file.path.split('/').at(-1) ?? props.file.path,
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
  if (props.active && !props.contained) {
    if (toolbarClose.value && props.kind === 'image') focusClose();
    else focus();
  }
  if (props.fullscreen) windowInteraction.mount();
  if (props.kind === 'spreadsheet') childHistory.start();
});
onBeforeUnmount(() => {
  childHistory.dispose();
  windowInteraction.dispose();
});

defineExpose({
  focusClose,
  focus,
  openFind: () => false,
  selectAll: () => false,
  toggleEdit: () => 'UNAVAILABLE' as const,
  canClose: async () => true
});
</script>

<template>
  <WorkspaceFilePageFrame
    :active="props.active !== false"
    ref="root"
    :icon-kind="kind === 'image' ? 'IMAGE' : 'FILE'"
    :file-name="file.path.split('/').at(-1) ?? file.path"
    :path="file.path"
    :loading="loading"
    :load-error="loadError"
    @retry="emit('reload')"
    :fullscreen="fullscreen"
    :contained="contained"
    :collapsible-actions="!!imageControls"
    tabindex="-1"
    :aria-hidden="active === false || undefined"
    :inert="active === false"
    :aria-label="translate('generated.filePreviewDialog.filePreview', { value0: file.path })"
  >
    <template v-if="file.size !== undefined" #metadata>
      {{ fileSizeLabel(file.size) }}
    </template>
    <template v-if="imageControls" #leading-actions>
      <MarButton
        v-if="imagePage?.resized"
        class="file-toolbar-control"
        text
        :disabled="imagePage.loading"
        icon="image"
        @click="imagePage.showOriginal()"
        >{{ translate('generated.imagePreview.viewOriginal') }}</MarButton
      >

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
        v-if="canDownload"
        class="file-toolbar-control"
        v-tooltip="translate('generated.filePreviewDialog.downloadFile')"
        :loading="downloading && !sharing"
        :disabled="sharing"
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
        v-if="toolbarClose"
        data-file-close
        :aria-label="translate('generated.filePreviewDialog.closePreview')"
        text
        icon="close"
        @click="emit('close')"
        >{{ translate('filePreviewDialog.tools.close') }}</MarButton
      >
    </template>
    <template v-if="imageControls || canDownload" #mobile-actions>
      <MarButton
        v-if="imagePage?.resized"
        circle
        :disabled="imagePage.loading"
        v-tooltip="translate('generated.imagePreview.viewOriginal')"
        :aria-label="translate('generated.imagePreview.viewOriginal')"
        icon="image"
        @click="imagePage.showOriginal()"
      />
      <MarButton
        v-if="!imageControls && canDownload && shareEnabled && canShareFile(file.path, file.size)"
        circle
        icon="share"
        :aria-busy="sharing || undefined"
        :disabled="downloading"
        :aria-label="translate('activityCenter.share')"
        @click="share"
      />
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
        :loading="downloading && !sharing"
        :disabled="sharing"
        :icon="marIcon('download')"
        :aria-label="translate('generated.filePreviewDialog.downloadFile')"
        circle
        @click="emit('download')"
      />
    </template>
    <template v-if="imageControls && canDownload" #mobile-menu>
      <MarDropdownItem
        v-if="shareEnabled && canShareFile(file.path, file.size)"
        icon="share"
        :aria-busy="sharing || undefined"
        :disabled="downloading"
        @click="share"
        >{{ translate('activityCenter.share') }}</MarDropdownItem
      >
      <MarDropdownItem
        :icon="downloading && !sharing ? 'loading-action' : 'download'"
        :disabled="downloading"
        :aria-busy="downloading || undefined"
        @click="emit('download')"
      >
        {{ translate('generated.filePreviewDialog.downloadFile') }}
      </MarDropdownItem>
    </template>
    <template v-if="toolbarClose" #mobile-header-actions>
      <MarButton
        data-file-close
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
      <slot v-if="$slots.failure" name="failure" />
      <DecodedPreviewImage
        ref="imagePage"
        v-else-if="!loading && kind === 'image' && contentUrl"
        :source="contentUrl"
        :name="file.path"
        :mode="imageMode"
        @error="emit('imageError', $event)"
      >
        <template v-if="canDownload" #failure-actions
          ><MarButton
            :loading="downloading && !sharing"
            :disabled="sharing"
            @click="emit('download')"
            >{{ translate('generated.filePreviewDialog.downloadFile') }}</MarButton
          ></template
        >
      </DecodedPreviewImage>
      <template v-else-if="!loading && !imageSource">
        <FilePreviewView
          v-if="metadata && source && rendererStatus !== 'error'"
          :metadata="metadata"
          :source="source"
          :locale="currentLocale()"
          :active="active"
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
            ><MarButton
              :loading="downloading && !sharing"
              :disabled="sharing"
              @click="emit('download')"
              >{{ translate('generated.filePreviewDialog.downloadFile') }}</MarButton
            ></template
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

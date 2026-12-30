<script setup lang="ts">
import { conversationPreviewUrl } from '../../util/conversation-image-url.js';
import { MarButton } from '@myagentroam/mar-ui/button';
import { computed, ref, shallowRef, watch } from 'vue';
import { currentLocale, translate } from '../../service/locale-preference-service.js';
import ImagePreviewViewport from '@myagentroam/file-preview/image-viewport';
import FilePreviewState from './FilePreviewState.vue';
import FilePreviewLoading from './FilePreviewLoading.vue';
import {
  loadConversationImagePreview,
  type LoadedImagePreview
} from '../../service/conversation-image-preview-loader.js';

// Keep the decoded viewport (including its transform) until its replacement is drawable.
const props = defineProps<{
  readonly source: string;
  readonly name: string;
  readonly mode?: 'file' | 'native' | 'gif' | 'resource';
}>();
const emit = defineEmits<{ error: [source: string] }>();
const visible = shallowRef<LoadedImagePreview>();
const pending = shallowRef<LoadedImagePreview>();
const failed = ref(false);
const loading = ref(false);
const original = ref(false);
const viewports = ref<InstanceType<typeof ImagePreviewViewport>[]>([]);
const controls = computed(() => {
  const url = visible.value?.url;
  return viewports.value.find((viewport) => viewport.$props.src === url)?.controls;
});
defineExpose({
  controls,
  loading,
  resized: computed(() => visible.value?.resized === true),
  showOriginal: () => request(true)
});
let controller: AbortController;

function unavailable(): void {
  pending.value?.release();
  pending.value = undefined;
  loading.value = false;
  failed.value = true;
  // Original failures are retryable in place. Revalidating the attachment here
  // would discard the preview that is still usable.
  if (!visible.value) emit('error', props.source);
}

async function request(full: boolean): Promise<void> {
  if (loading.value) return;
  const { signal } = controller;
  loading.value = true;
  failed.value = false;
  original.value = full;
  try {
    const image =
      props.mode === 'native' || (props.mode === 'file' && full)
        ? { url: conversationPreviewUrl(props.source), resized: false, release: () => {} }
        : await loadConversationImagePreview(props.source, full, signal, props.mode === 'gif');
    if (signal.aborted) image.release();
    else pending.value = image;
  } catch {
    if (!signal.aborted) unavailable();
  }
}

watch(
  [() => props.source, () => props.mode],
  (_, __, cleanup) => {
    controller = new AbortController();
    cleanup(() => {
      controller.abort();
      visible.value?.release();
      pending.value?.release();
      visible.value = pending.value = undefined;
      loading.value = false;
      failed.value = false;
    });
    if (props.source) void request(false);
  },
  // Batch source and mode changes so the previous mode never reads a new URL.
  { immediate: true }
);

async function loaded(image: LoadedImagePreview, element: HTMLImageElement): Promise<void> {
  try {
    await element.decode();
  } catch {
    if (pending.value === image) unavailable();
    return;
  }
  if (pending.value !== image) return;
  visible.value?.release();
  visible.value = image;
  pending.value = undefined;
  loading.value = false;
}
</script>

<template>
  <div class="decoded-preview-image" :aria-busy="loading">
    <FilePreviewLoading v-if="loading" />
    <template v-for="image in [visible, pending]" :key="image?.url">
      <ImagePreviewViewport
        ref="viewports"
        external-controls
        v-if="image"
        :src="image.url"
        :locale="currentLocale()"
        :alt="name"
        :ready="visible === image"
        :inert="visible !== image"
        image-class="file-binary-preview"
        @load="loaded(image, $event)"
        @error="pending === image && unavailable()"
      />
    </template>
    <FilePreviewState
      v-if="failed"
      class="image-preview-failure"
      :class="{ 'over-image': visible }"
      role="alert"
      :message="translate('generated.imagePreview.loadFailed')"
    >
      <template #actions>
        <MarButton link @click="request(original)">{{
          translate('generated.imagePreview.retry')
        }}</MarButton>
        <slot v-if="!visible" name="failure-actions" />
      </template>
    </FilePreviewState>
  </div>
</template>

<style scoped>
.decoded-preview-image {
  display: grid;
  position: relative;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  grid-template: minmax(0, 1fr) / minmax(0, 1fr);
  place-items: center;
}
.decoded-preview-image > * {
  grid-area: 1 / 1;
}
.decoded-preview-image > [inert] {
  pointer-events: none;
}
.file-preview-loading,
.image-preview-failure {
  z-index: 1;
}
.image-preview-failure.over-image {
  background: var(--mar-bg-panel);
  border-radius: var(--mar-radius-surface);
}
.image-preview-failure {
  max-height: 100%;
  box-sizing: border-box;
}
</style>

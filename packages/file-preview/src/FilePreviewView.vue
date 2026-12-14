<script setup lang="ts">
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { computed, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue';
import type { PreviewMetadata } from './formats.js';
import { enUS } from './i18n/en-US.js';
import { zhCN } from './i18n/zh-CN.js';
import type { ImagePreviewControlState } from './providers/ImagePreviewControls.vue';
import { createFilePreviewService } from './service/file-preview-service.js';
import type { PreviewLocale, PreviewSource, PreviewStatus } from './types.js';

const props = withDefaults(
  defineProps<{
    readonly source?: PreviewSource;
    readonly metadata?: PreviewMetadata;
    readonly active?: boolean;
    readonly locale?: PreviewLocale;
    readonly externalImageControls?: boolean;
  }>(),
  { active: true, locale: 'en-US' }
);
const emit = defineEmits<{
  'status-change': [status: PreviewStatus];
  'open-file': [path: string, external: boolean];
  'embedded-keydown': [event: KeyboardEvent];
  'transient-layer-change': [close: (() => void) | undefined];
}>();
const messages = { 'en-US': enUS.status, 'zh-CN': zhCN.status } as const;
const service = createFilePreviewService();
const state = service.state;
const mounted = shallowRef(false);
const rendererRef = shallowRef<{ readonly imageControls?: ImagePreviewControlState }>();
const imageControls = computed(() => rendererRef.value?.imageControls);
const kind = computed(() => state.value.renderer?.kind ?? props.metadata?.kind);
const office = computed(
  () => kind.value === 'document' || kind.value === 'spreadsheet' || kind.value === 'presentation'
);
const nativeMedia = computed(() => kind.value === 'video' || kind.value === 'audio');
const showLoading = computed(
  () =>
    state.value.status === 'loading' &&
    (state.value.renderer === undefined ||
      !(kind.value === 'image' || nativeMedia.value || kind.value === 'markdown'))
);

// Capture the session identity in handlers. Disposed providers cannot update a replacement.
const listeners = computed(() => {
  const renderer = state.value.renderer;
  if (!renderer) return {};
  const { id, signal } = renderer;
  return {
    rendered: () => service.ready(id),
    error: () => service.fail(id),
    'open-file': (path: string, external: boolean) => {
      if (!signal.aborted) emit('open-file', path, external);
    },
    'embedded-keydown': (event: KeyboardEvent) => {
      if (!signal.aborted) emit('embedded-keydown', event);
    },
    'transient-layer-change': (close: (() => void) | undefined) => {
      if (!signal.aborted) emit('transient-layer-change', close);
    }
  };
});
watch(
  () => state.value.status,
  (status) => emit('status-change', status)
);
watch(
  () => state.value.renderer?.id,
  () => emit('transient-layer-change', undefined),
  { flush: 'sync' }
);
// Host re-renders can recreate metadata without changing the active source.
watch(
  [
    () => mounted.value,
    () => props.source,
    () => props.metadata?.name,
    () => props.metadata?.kind,
    () => props.metadata?.mimeType
  ] as const,
  ([ready, source]) => {
    if (ready && source !== undefined) void service.open(source, props.metadata);
    else service.close();
  }
);
onMounted(() => {
  mounted.value = true;
});
onBeforeUnmount(() => service.close());
defineExpose({ imageControls, retry: service.retry });
</script>

<template>
  <div
    class="mar-file-preview-view"
    :class="{
      'file-pdf-preview': kind === 'pdf',
      'file-office-preview': office,
      'is-image': kind === 'image',
      'is-native-media': nativeMedia
    }"
  >
    <component
      :is="state.renderer.component"
      v-if="state.renderer"
      :key="state.renderer.id"
      ref="rendererRef"
      :kind="state.renderer.kind"
      :name="state.renderer.name"
      :content="state.renderer.content"
      :signal="state.renderer.signal"
      :active="active"
      :locale="locale"
      :external-image-controls="kind === 'image' ? externalImageControls : undefined"
      v-on="listeners"
    />
    <div
      v-if="showLoading"
      class="mar-file-preview-progress"
      role="status"
      aria-live="polite"
      aria-busy="true"
      :aria-label="messages[locale].loading"
    >
      <MarBusyIndicator />
    </div>
    <p
      v-else-if="state.status === 'error' || state.status === 'unsupported'"
      role="status"
      class="mar-file-preview-status"
    >
      {{ messages[locale][state.status] }}
    </p>
  </div>
</template>

<style scoped>
.mar-file-preview-view {
  min-width: 0;
}

.file-pdf-preview,
.file-office-preview,
.is-image,
.is-native-media {
  position: relative;
  width: 100%;
  height: 100%;
}

.file-pdf-preview,
.file-office-preview {
  isolation: isolate;
}

.file-office-preview {
  container-type: size;
  overflow: hidden;
}

.is-native-media {
  display: grid;
  /* The intrinsic video size must not grow the track past the host's control clearance. */
  grid-template: minmax(0, 1fr) / minmax(0, 1fr);
  place-items: center;
}

.mar-file-preview-progress {
  position: absolute;
  z-index: 1;
  inset: 0;
  display: grid;
  place-items: center;
  background: var(--mar-bg-page, Canvas);
  color: var(--mar-text-secondary, CanvasText);
}

.mar-file-preview-progress :deep(.mar-busy-indicator) {
  width: 1.25rem;
  height: 1.25rem;
}

.mar-file-preview-status {
  padding: 1rem;
  text-align: center;
  color: var(--mar-text-secondary, CanvasText);
}
</style>

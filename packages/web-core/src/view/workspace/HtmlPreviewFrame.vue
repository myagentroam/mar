<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue';
import type { HtmlFrameSource } from './html-preview-document.js';
import FilePreviewLoading from './FilePreviewLoading.vue';

// Owns iframe navigation and swaps a loaded replacement without moving its DOM node.
const props = defineProps<{
  source?: HtmlFrameSource | undefined;
  loading: boolean;
  title: string;
}>();
const emit = defineEmits<{ load: [frame: HTMLIFrameElement] }>();
type Frame = HtmlFrameSource & { readonly id: number };
const visible = shallowRef<Frame>();
const pending = shallowRef<Frame>();
const frames = computed(() =>
  [visible.value, pending.value].filter((frame) => frame !== undefined)
);
const rendering = computed(() => pending.value !== undefined);
let nextId = 0;

watch(
  () => props.source,
  (source) => {
    pending.value = source ? { id: nextId++, ...source } : undefined;
  },
  { immediate: true }
);
function onLoad(frame: Frame, event: Event): void {
  if (!(event.target instanceof HTMLIFrameElement)) return;
  if (frame === pending.value) {
    visible.value = frame;
    pending.value = undefined;
  } else if (pending.value || frame !== visible.value) return;
  emit('load', event.target);
}
</script>

<template>
  <div class="html-preview-body">
    <FilePreviewLoading v-if="!visible && (loading || rendering)" variant="page" overlay />
    <iframe
      v-for="frame in frames"
      :key="frame.id"
      class="html-preview-frame"
      :class="{ 'is-pending': frame === pending, 'is-buffered': visible && frame === pending }"
      v-bind="'url' in frame ? { src: frame.url } : { srcdoc: frame.document }"
      :title="title"
      :inert="frame === pending"
      :sandbox="'url' in frame ? undefined : 'allow-scripts'"
      referrerpolicy="no-referrer"
      @load="onLoad(frame, $event)"
    />
  </div>
</template>

<style scoped>
.html-preview-body,
.html-preview-body > .file-preview-loading,
iframe {
  background: inherit;
}
.html-preview-body {
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
}
iframe {
  width: 100%;
  flex: 1;
  min-height: 0;
  border: 0;
}
.is-pending {
  visibility: hidden;
}
.is-buffered {
  position: absolute;
  inset: 0;
  height: 100%;
}
</style>

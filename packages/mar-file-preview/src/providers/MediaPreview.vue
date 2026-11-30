<script setup lang="ts">
import { onMounted, shallowRef } from 'vue';
import type { PreviewRendererProps, PreviewUrlContent } from '../types.js';

const props = defineProps<PreviewRendererProps & { readonly content: PreviewUrlContent }>();
const emit = defineEmits<{ rendered: []; error: [] }>();
const media = shallowRef<HTMLMediaElement>();

onMounted(() => {
  const element = media.value;
  if (element === undefined) return;
  // Detaching the element pauses it but does not reset its selected resource.
  props.signal.addEventListener(
    'abort',
    () => {
      element.removeAttribute('src');
      element.load();
    },
    { once: true }
  );
});
</script>

<template>
  <video
    v-if="kind === 'video'"
    ref="media"
    class="file-binary-preview file-video-preview"
    :src="content.url"
    controls
    preload="metadata"
    @loadedmetadata="emit('rendered')"
    @error="emit('error')"
  />
  <audio
    v-else
    ref="media"
    class="file-audio-preview"
    :src="content.url"
    controls
    preload="metadata"
    @loadedmetadata="emit('rendered')"
    @error="emit('error')"
  />
</template>

<style scoped>
.file-video-preview {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}

.file-audio-preview {
  width: min(36rem, 100%);
}
</style>

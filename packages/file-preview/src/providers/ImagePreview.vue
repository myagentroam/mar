<script setup lang="ts">
import { computed, ref } from 'vue';
import type { PreviewRendererProps } from '../types.js';
import ImagePreviewViewport from './ImagePreviewViewport.vue';

const props = defineProps<PreviewRendererProps & { readonly externalImageControls?: boolean }>();
const emit = defineEmits<{ rendered: []; error: [] }>();
const viewport = ref<InstanceType<typeof ImagePreviewViewport>>();
const ready = ref(false);
const imageControls = computed(() => viewport.value?.controls);
defineExpose({ imageControls });

// The load event can precede the first drawable frame, especially for large images.
async function onLoad(image: HTMLImageElement): Promise<void> {
  try {
    await image.decode();
  } catch {
    if (!props.signal.aborted) emit('error');
    return;
  }
  if (props.signal.aborted) return;
  ready.value = true;
  emit('rendered');
}
</script>

<template>
  <ImagePreviewViewport
    v-if="content.type === 'url'"
    ref="viewport"
    :external-controls="externalImageControls"
    image-class="file-binary-preview"
    :src="content.url"
    :alt="name"
    :locale="locale"
    :ready="ready"
    @load="onLoad"
    @error="emit('error')"
  />
</template>

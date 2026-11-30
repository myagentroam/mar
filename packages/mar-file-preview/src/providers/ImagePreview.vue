<script setup lang="ts">
import { computed, ref } from 'vue';
import type { PreviewRendererProps } from '../types.js';
import ImagePreviewViewport from './ImagePreviewViewport.vue';

defineProps<PreviewRendererProps & { readonly externalImageControls?: boolean }>();
const emit = defineEmits<{ rendered: []; error: [] }>();
const viewport = ref<InstanceType<typeof ImagePreviewViewport>>();
const imageControls = computed(() => viewport.value?.controls);
defineExpose({ imageControls });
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
    @load="emit('rendered')"
    @error="emit('error')"
  />
</template>

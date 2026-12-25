<script setup lang="ts">
import { contentRevealStyle } from '@myagentroam/markdown-preview/reveal';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { computed, ref, watch } from 'vue';
import { observeGifThumbnail } from '../../service/conversation-image-preview-loader.js';
import { conversationThumbnailUrl } from '../../util/conversation-image-url.js';
import './conversation-thumbnail.css';

const props = defineProps<{
  source: string;
  name: string;
  delivery?: boolean;
  direct?: boolean | undefined;
}>();
const emit = defineEmits<{
  click: [event: MouseEvent];
  unavailable: [source: string];
}>();
const status = ref<'ready' | 'failed'>();
const thumbnail = computed(() => conversationThumbnailUrl(props.source, props.direct));
const imageElement = ref<HTMLImageElement>();
const gifSource = computed(() =>
  props.direct && props.source.startsWith('/api/') ? props.source : undefined
);
const gifUrl = ref<string>();
watch(
  [imageElement, gifSource],
  ([element, source], _old, onCleanup) => {
    gifUrl.value = undefined;
    if (element && source)
      onCleanup(observeGifThumbnail(element, source, (url) => (gifUrl.value = url), unavailable));
  },
  { flush: 'post' }
);
watch(thumbnail, () => {
  status.value = undefined;
  gifUrl.value = undefined;
});
function open(event: MouseEvent): void {
  if (status.value === 'failed') status.value = undefined;
  emit('click', event);
}
function unavailable(): void {
  status.value = 'failed';
  emit('unavailable', props.source);
}
function onImageEvent(event: Event): void {
  // A detached thumbnail can still finish after its replacement has loaded.
  if (event.target !== imageElement.value) return;
  if (event.type === 'load') status.value = 'ready';
  else unavailable();
}
</script>

<template>
  <!-- Delivery cards already provide the preview button. -->
  <component
    :is="delivery ? 'span' : 'button'"
    :type="delivery ? undefined : 'button'"
    class="conversation-user-image-button"
    :style="contentRevealStyle"
    :class="{ 'is-delivery': delivery, 'is-unavailable': status === 'failed' || !source }"
    @click="!delivery && open($event)"
  >
    <img
      v-if="source && status !== 'failed'"
      :key="thumbnail"
      :data-image-state="status"
      ref="imageElement"
      class="conversation-user-image"
      :src="gifSource ? gifUrl : thumbnail"
      :alt="name"
      loading="lazy"
      @load="onImageEvent"
      @error="onImageEvent"
    />
    <MarIcon name="image" v-else class="conversation-image-fallback" aria-hidden="true" />
  </component>
</template>

<style scoped>
.conversation-user-image-button {
  display: inline-flex;
  max-height: 120px;
  padding: 0;
  overflow: hidden;
  border: 0;
  border-radius: 6px;
  cursor: pointer;
}
.conversation-user-image {
  display: block;
  box-sizing: border-box;
  /* A percentage cap is indefinite when the message measures its fit-content width. */
  max-width: 160px;
  max-height: 120px;
  border-radius: 6px;
}
.conversation-user-image-button.is-delivery,
.is-delivery .conversation-user-image {
  width: 100%;
  height: 100%;
}
.conversation-user-image-button.is-delivery > img.conversation-user-image {
  object-fit: cover;
}
.conversation-user-image-button.is-unavailable {
  min-width: 2.5rem;
  min-height: 2.5rem;
  align-items: center;
  justify-content: center;
  border: 1px dashed var(--mar-border-medium);
  color: var(--mar-text-secondary);
}
.conversation-image-fallback {
  width: 1.25rem;
  height: 1.25rem;
}
</style>

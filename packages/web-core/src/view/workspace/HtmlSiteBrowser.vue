<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import type { OpenHtmlSite } from '../../service/html-preview-site.js';
import { createUuid } from '../../util/uuid.js';
import HtmlPreviewBrowser from './HtmlPreviewBrowser.vue';
import type { HtmlPresentation, HtmlDocumentLoader } from './html-preview-document.js';
const props = defineProps<{
  entry: string;
  visible: boolean;
  open: OpenHtmlSite;
  change: { id: string } | undefined;
  watchId: string | undefined;
  download?: ((path: string) => Promise<void>) | undefined;
  errorMessage?: (error: unknown, path: string) => string;
}>();
const emit = defineEmits<{ presentation: [value: HtmlPresentation] }>();
const browser = ref<InstanceType<typeof HtmlPreviewBrowser>>();
defineExpose({ activateEntry: () => browser.value?.activateEntry() });
// A restored background tab must not start a site. Once opened, keep the
// document mounted across tab switches so its navigation and input survive.
const started = ref(false);
let current: string | undefined;
let dirty = false;
const load: HtmlDocumentLoader = async (path, signal) => {
  dirty = false;
  current = createUuid();
  return props.open(path, current, signal);
};
function refresh() {
  if (!props.visible || document.hidden || !props.watchId) return;
  if (!started.value) started.value = true;
  else if (dirty) void browser.value?.reload();
}
watch(
  () => props.change,
  (change) => {
    if (change && change.id === current) {
      dirty = true;
      refresh();
    }
  }
);
watch(
  () => props.watchId,
  () => {
    if (current) dirty = true;
    refresh();
  }
);
watch(() => props.visible, refresh, { immediate: true });
document.addEventListener('visibilitychange', refresh);
onBeforeUnmount(() => document.removeEventListener('visibilitychange', refresh));
</script>
<template>
  <HtmlPreviewBrowser
    v-if="started"
    ref="browser"
    :hidden="!visible"
    :path="entry"
    :load="load"
    :download="download"
    :error-message="errorMessage"
    @presentation="emit('presentation', $event)"
  />
</template>

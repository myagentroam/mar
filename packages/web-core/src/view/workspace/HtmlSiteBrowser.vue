<script setup lang="ts">
import { computed, ref } from 'vue';
import type { OpenHtmlSite } from '../../service/html-preview-site.js';
import HtmlPreviewBrowser from './HtmlPreviewBrowser.vue';
import type { HtmlPresentation, HtmlDocumentLoader } from './html-preview-document.js';
const props = defineProps<{
  entry: string;
  visible: boolean;
  open: OpenHtmlSite;
  download?: ((path: string) => Promise<void>) | undefined;
  errorMessage?: (error: unknown, path: string) => string;
}>();
const emit = defineEmits<{ presentation: [value: HtmlPresentation] }>();
const browser = ref<InstanceType<typeof HtmlPreviewBrowser>>();
defineExpose({ activateEntry: () => browser.value?.activateEntry() });
// A restored background tab must not start a site. Once opened, keep the
// document mounted across tab switches so its navigation and input survive.
const started = computed<boolean>((previous) => props.visible || !!previous);
const load: HtmlDocumentLoader = async (path) => ({ url: props.open(path) });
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

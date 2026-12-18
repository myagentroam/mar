<script setup lang="ts">
import { ref } from 'vue';
import type { ConversationFileProjection } from '@myagentroam/protocol';
import { projectedFilePath } from '../../service/conversation-file-preview-service.js';
import HtmlPreviewBrowser from '../workspace/HtmlPreviewBrowser.vue';
import type { HtmlPresentation } from '../workspace/html-preview-document.js';
import { conversationHtmlLoader, type PreviewFiles } from './conversation-html-document.js';
const props = defineProps<{
  file: ConversationFileProjection;
  visible: boolean;
  resolve: PreviewFiles['resolve'];
  read: PreviewFiles['read'];
}>();
const emit = defineEmits<{ presentation: [value: HtmlPresentation] }>();
const browser = ref<InstanceType<typeof HtmlPreviewBrowser>>();
defineExpose({ activateEntry: () => browser.value?.activateEntry() });
const load = conversationHtmlLoader(props.file, props);
</script>
<template>
  <HtmlPreviewBrowser
    ref="browser"
    :hidden="!visible"
    :path="projectedFilePath(file)"
    :load="load"
    @presentation="emit('presentation', $event)"
  />
</template>

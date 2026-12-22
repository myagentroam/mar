<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ConversationFileProjection } from '@myagentroam/protocol';
import { fileReference } from '../../util/conversation-file-reference.js';
import { projectedFilePath } from '../../service/conversation-file-preview-service.js';
import type { createConversationWorkspaceService } from '../../service/conversation-workspace-service.js';
import HtmlSiteBrowser from '../workspace/HtmlSiteBrowser.vue';
import HtmlPreviewBrowser from '../workspace/HtmlPreviewBrowser.vue';
import type { HtmlPresentation, HtmlDocumentLoader } from '../workspace/html-preview-document.js';

type Workspace = ReturnType<typeof createConversationWorkspaceService>;
const props = defineProps<{
  file: ConversationFileProjection;
  visible: boolean;
  open: Workspace['openHtmlPreview'];
  read: Workspace['readFile'];
  change: { id: string } | undefined;
  watchId: string | undefined;
}>();
const emit = defineEmits<{ presentation: [value: HtmlPresentation] }>();
const browser = ref<{ activateEntry: () => void }>();
defineExpose({ activateEntry: () => browser.value?.activateEntry() });
const single = computed(
  () => props.file.category === 'ATTACHMENT' || (props.file.logicalPath && !props.file.sitePath)
);
const entry = computed(() =>
  props.file.sitePath ? 'files/' + props.file.sitePath : projectedFilePath(props.file)
);
const load: HtmlDocumentLoader = async (path, signal) => {
  if (path !== projectedFilePath(props.file)) throw new Error('CONVERSATION_FILE_INVALID');
  const result = await props.read(fileReference(props.file), 0, 16 * 1024 * 1024, signal, 'whole');
  if (!result.eof) throw new Error('CONVERSATION_FILE_TOO_LARGE');
  return { html: new TextDecoder().decode(result.bytes) };
};
const open: Workspace['openHtmlPreview'] = async (path, id, signal) => {
  if (!path.startsWith('files/')) throw new Error('CONVERSATION_FILE_INVALID');
  return props.open(path.slice(6), id, signal);
};
</script>
<template>
  <HtmlSiteBrowser
    v-if="!single"
    ref="browser"
    :visible="visible"
    :entry="entry"
    :open="open"
    :change="change"
    :watch-id="watchId"
    @presentation="emit('presentation', $event)"
  />
  <HtmlPreviewBrowser
    v-else
    ref="browser"
    :hidden="!visible"
    :path="entry"
    :load="load"
    @presentation="emit('presentation', $event)"
  />
</template>

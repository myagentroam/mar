<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue';
import type { ConversationFileProjection } from '@myagentroam/protocol';
import {
  fileReference,
  type ConversationFileReference
} from '../../util/conversation-file-reference.js';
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
  download: (reference: ConversationFileReference) => Promise<void>;
  read: Workspace['readFile'];
  change: { id: string } | undefined;
  watchId: string | undefined;
}>();
const emit = defineEmits<{
  title: [value: string];
}>();
// Loading and the icon belong to this document, not to the parked tab.
const presentation = shallowRef<HtmlPresentation>();
function present(value: HtmlPresentation) {
  presentation.value = value;
  emit('title', value.label);
}
const browser = ref<{ activateEntry: () => void }>();
defineExpose({ presentation, activateEntry: () => browser.value?.activateEntry() });
const single = computed(
  () => props.file.category === 'ATTACHMENT' || (props.file.logicalPath && !props.file.sitePath)
);
// Like a site, a restored attachment starts on first selection, then stays mounted.
const singleStarted = computed<boolean>((started) => props.visible || !!started);
const entry = computed(() =>
  props.file.sitePath ? 'files/' + props.file.sitePath : projectedFilePath(props.file)
);
const load: HtmlDocumentLoader = async (path, signal) => {
  if (path !== projectedFilePath(props.file)) throw new Error('CONVERSATION_FILE_INVALID');
  const result = await props.read(fileReference(props.file), 0, 16 * 1024 * 1024, signal, 'whole');
  if (!result.eof) throw new Error('CONVERSATION_FILE_TOO_LARGE');
  return { html: new TextDecoder().decode(result.bytes) };
};
function downloadPage(path: string) {
  return props.download(
    path === entry.value ? fileReference(props.file) : { path: '/workspace/' + path }
  );
}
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
    :download="downloadPage"
    :change="change"
    :watch-id="watchId"
    @presentation="present"
  />
  <HtmlPreviewBrowser
    v-else-if="singleStarted"
    ref="browser"
    :hidden="!visible"
    :path="entry"
    :load="load"
    :download="downloadPage"
    @presentation="present"
  />
</template>

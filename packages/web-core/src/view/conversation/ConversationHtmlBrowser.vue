<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { ConversationFileProjection } from '@myagentroam/protocol';
import { fileReference } from '../../util/conversation-file-reference.js';
import { projectedFilePath } from '../../service/conversation-file-preview-service.js';
import type { createConversationWorkspaceService } from '../../service/conversation-workspace-service.js';
import { createUuid } from '../../util/uuid.js';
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
const browser = ref<InstanceType<typeof HtmlPreviewBrowser>>();
defineExpose({ activateEntry: () => browser.value?.activateEntry() });
let current: string | undefined;
let dirty = false;
const entry = computed(() =>
  props.file.sitePath ? 'files/' + props.file.sitePath : projectedFilePath(props.file)
);
const load: HtmlDocumentLoader = async (path, signal) => {
  dirty = false;
  // Only persistent files get a site root. Other links, like attachments, are single documents.
  if (props.file.category === 'ATTACHMENT' || (props.file.logicalPath && !props.file.sitePath)) {
    if (path !== projectedFilePath(props.file)) throw new Error('CONVERSATION_FILE_INVALID');
    const result = await props.read(
      fileReference(props.file),
      0,
      16 * 1024 * 1024,
      signal,
      'whole'
    );
    if (!result.eof) throw new Error('CONVERSATION_FILE_TOO_LARGE');
    return { html: new TextDecoder().decode(result.bytes) };
  }
  if (!path.startsWith('files/')) throw new Error('CONVERSATION_FILE_INVALID');
  current = createUuid();
  return props.open(path.slice(6), current, signal);
};
function refresh() {
  if (dirty && props.visible && !document.hidden && props.watchId) void browser.value?.reload();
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
    if (current) {
      dirty = true;
      refresh();
    }
  }
);
watch(() => props.visible, refresh);
document.addEventListener('visibilitychange', refresh);
onBeforeUnmount(() => document.removeEventListener('visibilitychange', refresh));
</script>
<template>
  <HtmlPreviewBrowser
    ref="browser"
    :hidden="!visible"
    :path="entry"
    :load="load"
    @presentation="emit('presentation', $event)"
  />
</template>

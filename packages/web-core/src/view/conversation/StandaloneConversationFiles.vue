<script setup lang="ts">
import { useStandaloneFileTheme } from '../../service/mini-apps/standalone-file-theme.js';
import { computed, onBeforeUnmount, onMounted } from 'vue';
import type { ScopedHttpService } from '../../service/scoped-http-service.js';
import { usePwaApplicationService } from '../../service/pwa-application-service.js';
import { createStandaloneConversationFiles } from '../../service/standalone-conversation-files.js';
import { filePreviewErrorMessage } from '../../util/error-presentation.js';
import FilePreviewState from '../workspace/FilePreviewState.vue';
import FilePreviewLoading from '../workspace/FilePreviewLoading.vue';
import HtmlPreviewBrowser from '../workspace/HtmlPreviewBrowser.vue';
import { conversationSitePath } from '../../util/conversation-file-reference.js';
import { htmlSiteUrl } from '../../service/html-preview-site.js';
import ConversationFileWindow from './ConversationFileWindow.vue';
const props = defineProps<{ http: ScopedHttpService }>();
const files = createStandaloneConversationFiles(
  props.http,
  usePwaApplicationService().activeWorker
);
const owner = files.owner;
const active = computed(() => owner.frames.get(owner.tabs.activeTabId.value ?? -1));
const sitePath = computed(() => active.value && conversationSitePath(active.value.file));
const entry = computed(() => sitePath.value ?? active.value?.preview.content.value?.path);
async function load(path: string) {
  const frame = active.value;
  if (!frame) throw new Error('CONVERSATION_FILE_INVALID');
  if (sitePath.value)
    return {
      url: htmlSiteUrl(
        `/api/nodes/${encodeURIComponent(frame.nodeId)}/conversations/${encodeURIComponent(frame.file.conversationId)}`,
        path
      )
    };
  const source = frame.preview.content.value;
  if (!source || path !== source.path || source.truncated || source.encoding !== 'utf-8')
    throw new Error('CONVERSATION_FILE_INVALID');
  return { html: source.content };
}
useStandaloneFileTheme(props.http, files.account);
onMounted(files.start);
onBeforeUnmount(files.dispose);
</script>
<template>
  <FilePreviewLoading v-if="files.loading.value && !files.owner.frames.size" />
  <FilePreviewState
    v-if="files.failure.value && !files.owner.frames.size"
    :message="filePreviewErrorMessage(files.failure.value, '')"
    retryable
    @retry="files.retry"
  />
  <HtmlPreviewBrowser
    v-if="owner.suspended.value && entry"
    in-file-window
    :key="owner.tabs.activeTabId.value ?? entry"
    :path="entry"
    :load="load"
    :error-message="filePreviewErrorMessage"
    @close="owner.suspended.value = false"
  />
  <ConversationFileWindow
    v-else
    :owner="files.owner"
    standalone
    @html="owner.suspended.value = true"
    @link="files.link"
    @closed="files.close"
  />
</template>

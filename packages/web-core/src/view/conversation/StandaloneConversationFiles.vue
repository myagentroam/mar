<script setup lang="ts">
import { useStandaloneFileTheme } from '../../service/mini-apps/standalone-file-theme.js';
import { onBeforeUnmount, onMounted } from 'vue';
import type { ScopedHttpService } from '../../service/scoped-http-service.js';
import { usePwaApplicationService } from '../../service/pwa-application-service.js';
import { createStandaloneConversationFiles } from '../../service/standalone-conversation-files.js';
import { filePreviewErrorMessage } from '../../util/error-presentation.js';
import FilePreviewState from '../workspace/FilePreviewState.vue';
import FilePreviewLoading from '../workspace/FilePreviewLoading.vue';
import ConversationFileWindow from './ConversationFileWindow.vue';
const props = defineProps<{ http: ScopedHttpService }>();
const files = createStandaloneConversationFiles(
  props.http,
  usePwaApplicationService().activeWorker
);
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
  <ConversationFileWindow
    :owner="files.owner"
    standalone
    @html="(id) => files.render(id, 'html')"
    @markdown="(id) => files.render(id, 'markdown')"
    @link="files.link"
    @closed="files.close"
  />
</template>

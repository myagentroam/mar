<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import type { ComposerQuoteTarget } from '../../model/composer-quote.js';
import type { createConversationFileWindow } from '../../service/conversation-file-window.js';
import { filePreviewErrorSummary } from '../../util/error-presentation.js';
import { isHtmlFile, isMarkdownFile } from '../../util/file-preview.js';
import { resolveConversationMarkdownPath } from '../../util/markdown-preview.js';
import { conversationFileUrl } from '../../util/conversation-file-reference.js';
import WorkspaceFileTabs from '../workspace/WorkspaceFileTabs.vue';
import WorkspaceTextFilePage from '../workspace/WorkspaceTextFilePage.vue';
import WorkspaceFormatFilePage from '../workspace/WorkspaceFormatFilePage.vue';

const props = defineProps<{
  owner: ReturnType<typeof createConversationFileWindow>;
  standalone?: boolean;
  quoteTarget?: ComposerQuoteTarget | undefined;
}>();
const emit = defineEmits<{
  html: [id: number];
  link: [id: number, path: string, external: boolean];
  closed: [];
}>();
const { tabs, frames, suspended } = props.owner;
const windowRef = ref<InstanceType<typeof WorkspaceFileTabs>>();
watch(windowRef, (value) => {
  props.owner.page.value = value;
});
onBeforeUnmount(() => (props.owner.page.value = undefined));
function pageProps(id: number) {
  const { preview, file } = frames.get(id)!;
  const failure = preview.error.value;
  return {
    file: preview.content.value!,
    kind: preview.kind.value,
    loading: preview.loading.value,
    loadError:
      failure === undefined ? undefined : filePreviewErrorSummary(failure, file.relativePath),
    downloading: preview.downloading.value,
    onReload: preview.retry,
    shareEnabled: !props.standalone,
    onDownload: preview.download
  };
}
</script>
<template>
  <WorkspaceFileTabs
    v-if="tabs.tabs.value.length"
    ref="windowRef"
    :presentation="standalone ? 'window' : 'overlay'"
    :collapsible="!standalone"
    :suspended="suspended"
    initial-focus-close
    :tabs="tabs.tabs.value"
    :active-tab-id="tabs.activeTabId.value"
    @suspend="suspended = true"
    @activate="owner.activate"
    @move="tabs.move"
    @close="owner.close"
    @close-all="owner.clear"
    @close-last="emit('closed')"
    can-go-back
    can-go-forward
    @back="owner.travel(-1)"
    @forward="owner.travel(1)"
    v-slot="{ tab, active, registerPageHandle, requestClose, requestCloseAll }"
  >
    <WorkspaceTextFilePage
      v-if="frames.get(tab.id)!.preview.kind.value === 'text'"
      :ref="registerPageHandle"
      :active="active"
      contained
      :quote-target="quoteTarget"
      v-bind="pageProps(tab.id)"
      :target-line="frames.get(tab.id)!.line.value"
      :target-column="frames.get(tab.id)!.location.value.column"
      :html="isHtmlFile(tab.path)"
      :render-markdown="isMarkdownFile(tab.path)"
      :external-markdown="isMarkdownFile(tab.path)"
      @open-markdown-preview="owner.openRenderedPreview(tab.id, 'markdown')"
      :markdown-resource-url="
        (path) =>
          conversationFileUrl(
            { nodeId: tab.nodeId, conversationId: tab.workspaceId, path },
            'content'
          )
      "
      :markdown-resolve-path="resolveConversationMarkdownPath"
      :write-enabled="false"
      @close="requestClose"
      @quoted="requestCloseAll"
      @open-html-preview="emit('html', tab.id)"
      @open-markdown-file="(path, external) => emit('link', tab.id, path, external)"
    />
    <WorkspaceFormatFilePage
      v-else
      :ref="registerPageHandle"
      :active="active"
      contained
      v-bind="pageProps(tab.id)"
      :content-url="frames.get(tab.id)!.preview.contentUrl.value"
      @close="requestClose"
    />
  </WorkspaceFileTabs>
</template>

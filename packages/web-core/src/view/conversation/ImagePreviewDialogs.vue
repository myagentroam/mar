<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { translate } from '../../service/locale-preference-service.js';
import { composerAttachmentName } from '../../util/composer-message.js';
import type { ConversationImagePreview } from '../../service/conversation-image-service.js';
import FilePreviewState from '../workspace/FilePreviewState.vue';
import { filePreviewErrorSummary } from '../../util/error-presentation.js';
import FilePreviewSurface from '../workspace/FilePreviewSurface.vue';
import WorkspaceFormatFilePage from '../workspace/WorkspaceFormatFilePage.vue';
import { downloadResource } from '../../service/file-download-action.js';

const props = defineProps<{
  readonly attachmentOpen: boolean;
  readonly attachment:
    { readonly file: File; readonly previewUrl: string | null; readonly name?: string } | undefined;
  readonly conversationOpen: boolean;
  readonly conversation: ConversationImagePreview | undefined;
}>();

const emit = defineEmits<{
  'update:attachmentOpen': [value: boolean];
  'update:conversationOpen': [value: boolean];
  clearAttachment: [];
  clearConversation: [];
  conversationClose: [];
  conversationError: [url: string];
}>();

const attachmentTitle = computed(() =>
  props.attachment
    ? composerAttachmentName(props.attachment)
    : translate('generated.imagePreviewDialogs.attachmentPreview')
);
const conversationTitle = computed(
  () => props.conversation?.name ?? translate('generated.imagePreviewDialogs.imagePreview')
);
const conversationFailure = ref<InstanceType<typeof FilePreviewState>>();
// Adapt the active image to the file surface without creating a workspace identity or tab.
const title = computed(() =>
  props.conversationOpen ? conversationTitle.value : attachmentTitle.value
);
const source = computed(() =>
  props.conversationOpen ? props.conversation?.url : (props.attachment?.previewUrl ?? undefined)
);
const surface = ref<InstanceType<typeof FilePreviewSurface>>();
const downloading = ref(false);
const closing = ref(false);
const canDownload = computed(() =>
  Boolean(
    source.value &&
    ((props.conversationOpen && props.conversation?.download) ||
      source.value.startsWith('blob:') ||
      /^\/api\/(?:agent-runs|nodes\/[^/]+\/conversations\/[^/]+\/runs|session-shares\/[^/]+\/runs)\/[^/]+\/images\//u.test(
        source.value
      ))
  )
);
async function download(): Promise<void> {
  if (!source.value || !canDownload.value || downloading.value) return;
  if (props.conversationOpen && props.conversation?.download) {
    downloading.value = true;
    try {
      await props.conversation.download();
    } finally {
      downloading.value = false;
    }
  } else {
    const url = source.value;
    await downloadResource(
      ['image', url],
      title.value,
      props.conversationOpen ? { url, accept: 'image/*' } : props.attachment!.file
    );
  }
}
async function close(): Promise<void> {
  if (closing.value) return;
  const conversation = props.conversationOpen;
  closing.value = true;
  if (conversation) emit('conversationClose');
  if (await surface.value?.close()) {
    if (conversation) emit('update:conversationOpen', false);
    else emit('update:attachmentOpen', false);
  }
  closing.value = false;
}
watch([source, () => props.conversationOpen], () => {
  if (closing.value) surface.value?.cancelClose();
});
watch(
  () => props.conversation?.failure,
  (failure, previous) => {
    // A completed retry removes its button, but must not steal focus from other controls.
    if (
      !failure &&
      previous?.retrying &&
      props.conversationOpen &&
      props.conversation?.url &&
      conversationFailure.value?.hasRetryFocus()
    )
      surface.value?.focusClose();
  }
);
watch(
  () => props.attachmentOpen,
  (open) => {
    if (!open) emit('clearAttachment');
  }
);
watch(
  () => props.conversationOpen,
  (open) => {
    if (!open) emit('clearConversation');
  }
);
</script>

<template>
  <FilePreviewSurface
    v-if="conversationOpen || attachmentOpen"
    ref="surface"
    overlay
    :label="title"
    dialog-close
    :request-dismiss="close"
  >
    <WorkspaceFormatFilePage
      kind="image"
      fullscreen
      contained
      :file="{ path: title }"
      :content-url="closing ? undefined : source"
      :image-source="conversationOpen && conversation?.direct ? 'gif' : 'resource'"
      :loading="!source && !(conversationOpen && conversation?.failure)"
      :can-download="canDownload"
      :downloading="downloading"
      @close="close"
      @download="download"
      @image-error="conversationOpen && emit('conversationError', $event)"
    >
      <template v-if="conversationOpen && conversation?.failure" #failure>
        <FilePreviewState
          ref="conversationFailure"
          :message="filePreviewErrorSummary(conversation.failure.cause, conversation.failure.path)"
          :retrying="conversation.failure.retrying === true"
          retryable
          @retry="conversation?.failure?.retry()"
        />
      </template>
    </WorkspaceFormatFilePage>
  </FilePreviewSurface>
</template>

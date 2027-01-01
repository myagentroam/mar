<script setup lang="ts">
import { computed } from 'vue';
import type { ConversationImageAttachment } from '../../service/conversation-image-service.js';
import type { ComposerAttachmentFile } from '@myagentroam/protocol';
import FileTypeIcon from '../workspace/FileTypeIcon.vue';
import ConversationImageThumbnail from '../conversation/ConversationImageThumbnail.vue';
import { translate } from '../../service/locale-preference-service.js';
const props = defineProps<{
  images?: readonly ConversationImageAttachment[];
  files: readonly ComposerAttachmentFile[];
  imageResourceUrl?: ((path: string) => string) | undefined;
}>();
const rows = computed(() =>
  props.files.map((file, index) => ({
    file,
    image: props.images?.find((image) => image.fileIndex === index && image.previewUrl)
  }))
);
const emit = defineEmits<{
  openImage: [attachment: ConversationImageAttachment];
  openFile: [
    path: string,
    line: number | undefined,
    column: number | undefined,
    external: boolean,
    attachment: ComposerAttachmentFile
  ];
}>();
function openAttachment(
  event: MouseEvent,
  file: ComposerAttachmentFile,
  image?: ConversationImageAttachment
) {
  const external = event.ctrlKey || event.metaKey;
  if (image && !external) emit('openImage', image);
  else emit('openFile', file.path, undefined, undefined, external, file);
}
</script>

<template>
  <div
    v-if="files.length"
    class="conversation-file-attachments"
    :aria-label="translate('generated.conversationTimeline.attachments')"
  >
    <template v-for="{ file, image } in rows" :key="file.path">
      <ConversationImageThumbnail
        v-if="file.mime.startsWith('image/')"
        class="conversation-file-attachment"
        :source="image?.previewUrl ?? imageResourceUrl?.(file.path) ?? ''"
        :direct="file.mime === 'image/gif'"
        :name="translate('generated.conversationTimeline.imageAttachment')"
        :aria-label="
          translate('generated.conversationTimeline.enlarge', {
            value0: translate('generated.conversationTimeline.imageAttachment')
          })
        "
        @click="openAttachment($event, file, image)"
      />
      <button
        v-tooltip="file.path.startsWith('mar-attachment://') ? file.name : file.path"
        v-else
        type="button"
        class="conversation-file-attachment conversation-file-chip"
        :aria-label="translate('generated.conversationTimeline.previewFile', { value0: file.name })"
        @click="openAttachment($event, file)"
      >
        <FileTypeIcon :name="file.name" /><span class="conversation-file-name">{{
          file.name
        }}</span>
      </button>
    </template>
  </div>
</template>

<style scoped>
.conversation-file-attachments {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 0.4rem;
}
.conversation-file-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  min-width: 0;
  max-width: 100%;
  border: 1px solid var(--mar-border-default);
  border-radius: var(--mar-radius-control);
  padding: 0.3rem 0.5rem;
  background: color-mix(in srgb, var(--mar-conversation-surface) 65%, transparent);
  color: var(--mar-text-primary);
  font: inherit;
  cursor: pointer;
}
.conversation-file-chip:hover {
  border-color: var(--mar-border-strong);
  background: var(--mar-fill-row-hover);
}
.conversation-file-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}
</style>

<script setup lang="ts">
import ComposerAttachmentList from './ComposerAttachmentList.vue';
import { translate } from '../../service/locale-preference-service.js';
import type { ComposerAttachment } from '../../model/workbench.js';

defineProps<{
  readonly attachments: readonly ComposerAttachment[];
  readonly removeDisabled?: boolean;
}>();
const emit = defineEmits<{
  preview: [attachment: ComposerAttachment];
  removeAttachment: [attachmentId: string];
}>();
</script>

<template>
  <ComposerAttachmentList
    :attachments="attachments"
    :remove-disabled="removeDisabled"
    @preview="emit('preview', $event)"
    @remove-attachment="emit('removeAttachment', $event)"
    v-slot="{ attachment }"
  >
    <small v-if="attachment.status === 'UPLOADING'" class="attachment-progress">
      <template v-if="attachment.transport === 'ice'">
        {{ translate('generated.composerAttachments.directTransport') }} ·
      </template>
      <template v-else-if="attachment.transport === 'relay'">
        {{ translate('generated.composerAttachments.serverTransport') }} ·
      </template>
      <template v-if="attachment.receivedBytes === 0">{{
        translate('generated.composerAttachments.uploading')
      }}</template>
      <template v-else>
        {{ translate('generated.composerAttachments.uploading2') }}
        {{ Math.round((attachment.receivedBytes / attachment.file.size) * 100) }}%
      </template>
    </small>
    <small v-else-if="attachment.status === 'COMPLETED'">{{
      translate('generated.composerAttachments.uploaded')
    }}</small>
    <small v-else class="attachment-error"
      >{{ translate('generated.composerAttachments.uploadFailed')
      }}{{ attachment.error ? `: ${attachment.error}` : '' }}</small
    >
  </ComposerAttachmentList>
</template>

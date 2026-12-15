<script setup lang="ts">
import { MarIcon } from '@myagentroam/mar-ui/icons';
import FileTypeIcon from '../workspace/FileTypeIcon.vue';
import { translate } from '../../service/locale-preference-service.js';
import type { ComposerAttachment } from '../../model/workbench.js';

defineProps<{ readonly attachments: readonly ComposerAttachment[] }>();
const emit = defineEmits<{
  preview: [attachment: ComposerAttachment];
  removeAttachment: [attachmentId: string];
}>();
</script>

<template>
  <ul v-if="attachments.length" class="composer-attachments attachment-list">
    <li
      v-for="attachment in attachments"
      :key="attachment.id"
      :class="{ 'attachment-with-preview': attachment.previewUrl !== null }"
    >
      <button
        v-tooltip="
          translate('generated.composerAttachments.enlarge', { value0: attachment.file.name })
        "
        v-if="attachment.previewUrl"
        class="composer-attachment-preview"
        type="button"
        :aria-label="
          translate('generated.composerAttachments.enlargeAttachment', {
            value0: attachment.file.name
          })
        "
        @click="emit('preview', attachment)"
      >
        <img
          class="composer-attachment-thumbnail"
          :src="attachment.previewUrl"
          :alt="attachment.file.name"
        />
      </button>
      <FileTypeIcon v-else :name="attachment.file.name" />
      <span
        v-tooltip="{ content: attachment.file.name, touch: true, overflowOnly: true }"
        class="attachment-name"
        >{{ attachment.file.name }}</span
      >
      <small>{{ Math.ceil(attachment.file.size / 1024) }} KiB</small>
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
      <button
        v-tooltip="
          translate('generated.composerAttachments.removeAttachment2', {
            value0: attachment.file.name
          })
        "
        type="button"
        class="composer-attachment-remove mar-icon-action"
        :aria-label="
          translate('generated.composerAttachments.removeAttachment', {
            value0: attachment.file.name
          })
        "
        @click="emit('removeAttachment', attachment.id)"
      >
        <MarIcon name="delete" />
      </button>
    </li>
  </ul>
</template>
<style scoped>
.attachment-list {
  container-type: inline-size;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0;
  max-height: 116px;
  margin: 0;
  overflow: auto;
  border-bottom: 1px solid var(--mar-border-subtle);
  padding: 0;
  list-style: none;
}

.attachment-list li {
  display: grid;
  grid-template-columns: var(--attachment-icon-width, 1rem) minmax(0, 1fr) auto auto;
  grid-auto-flow: column;
  align-items: center;
  gap: 4px 8px;
  min-height: 32px;
  border: 0;
  border-radius: 0;
  padding: 0.25rem 0.7rem;
  font-size: var(--mar-font-size-body);
}

.attachment-list li > * {
  grid-row: 1;
}

.attachment-list li.attachment-with-preview {
  --attachment-icon-width: 30px;
}

.attachment-list img {
  width: 30px;
  height: 30px;
  border-radius: 3px;
  object-fit: cover;
}

.attachment-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.attachment-list small {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  overflow-wrap: anywhere;
}

.attachment-list .attachment-error {
  grid-column: 2 / 5;
  grid-row: 2;
  color: var(--mar-color-danger-text);
}

@container (max-width: 440px) {
  .attachment-list .attachment-progress {
    grid-column: 2 / 5;
    grid-row: 2;
  }
}

.composer-attachment-preview {
  display: grid;
  width: 30px;
  height: 30px;
  padding: 0;
  overflow: hidden;
  border: 0;
  border-radius: 3px;
  background: transparent;
  cursor: pointer;
}

@media (any-hover: hover) {
  .composer-attachment-preview:hover:not(:focus-visible) {
    outline: 1px solid var(--mar-border-strong);
    outline-offset: 2px;
  }
}

.composer-attachment-remove {
  --mar-ui-action-icon-size: 14px;
  --mar-action-hover-color: var(--mar-color-danger-text);
  display: inline-grid;
  width: 24px;
  min-width: 24px;
  height: 24px;
  place-items: center;
  padding: 0;
  border: 0;
  border-radius: var(--mar-radius-control);
  background: transparent;
  cursor: pointer;
}
</style>

<script
  setup
  lang="ts"
  generic="T extends { id: string; file: File; previewUrl: string | null; name?: string }"
>
import { fileSizeLabel } from '../../util/file-presentation.js';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { composerAttachmentName as displayName } from '../../util/composer-message.js';
import FileTypeIcon from '../workspace/FileTypeIcon.vue';
import { translate } from '../../service/locale-preference-service.js';

// Each owner supplies its upload state and actions. The list never owns files or object URLs.
defineProps<{
  readonly attachments: readonly T[];
  readonly removeDisabled?: boolean;
  readonly removeLabel?: (name: string) => string;
}>();
const emit = defineEmits<{
  preview: [attachment: T];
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
          translate('generated.composerAttachments.enlarge', { value0: displayName(attachment) })
        "
        v-if="attachment.previewUrl"
        class="composer-attachment-preview"
        type="button"
        :aria-label="
          translate('generated.composerAttachments.enlargeAttachment', {
            value0: displayName(attachment)
          })
        "
        @click="emit('preview', attachment)"
      >
        <img
          class="composer-attachment-thumbnail"
          :src="attachment.previewUrl"
          :alt="displayName(attachment)"
        />
      </button>
      <FileTypeIcon v-else :name="displayName(attachment)" />
      <span
        v-tooltip="{ content: displayName(attachment), touch: true, overflowOnly: true }"
        class="attachment-name"
        >{{ displayName(attachment) }}</span
      >
      <small class="attachment-size">{{ fileSizeLabel(attachment.file.size) }}</small>
      <slot :attachment="attachment" />
      <button
        v-tooltip="
          removeLabel?.(displayName(attachment)) ??
          translate('generated.composerAttachments.removeAttachment2', {
            value0: displayName(attachment)
          })
        "
        type="button"
        class="composer-attachment-remove mar-icon-action"
        :disabled="removeDisabled"
        :aria-label="
          removeLabel?.(displayName(attachment)) ??
          translate('generated.composerAttachments.removeAttachment', {
            value0: displayName(attachment)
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
  grid-auto-rows: max-content;
  gap: 0;
  max-height: max(116px, 7.25rem);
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

.attachment-list li > *,
.attachment-list li > :slotted(*) {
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

.attachment-list small,
.attachment-list :slotted(small) {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  overflow-wrap: anywhere;
}

.attachment-list :slotted(.attachment-error) {
  grid-column: 2 / 5;
  grid-row: var(--attachment-status-row, 2);
  color: var(--mar-color-danger-text);
}

@container (max-width: max(440px, 27.5rem)) {
  .attachment-list :slotted(.attachment-progress) {
    grid-column: 2 / 5;
    grid-row: var(--attachment-status-row, 2);
  }
}

@container (max-width: 16rem) {
  .attachment-list li {
    --attachment-status-row: 3;
  }

  .attachment-list .attachment-size {
    grid-column: 2 / 5;
    grid-row: 2;
  }

  .attachment-list :slotted(small) {
    grid-column: 2 / 5;
    grid-row: var(--attachment-status-row);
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
  .composer-attachment-preview:hover:is(:not(:focus-visible), [data-mar-quiet-focus]) {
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

.composer-attachment-remove:disabled {
  cursor: not-allowed;
  color: var(--mar-text-disabled);
}
</style>

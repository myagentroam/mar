<script setup lang="ts">
import { computed } from 'vue';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import type { ComposerAttachmentFile } from '@myagentroam/protocol';
import MessageAttachmentFiles from '../composer/MessageAttachmentFiles.vue';
import MessageReferenceTags from '../composer/MessageReferenceTags.vue';
import ConversationDetailPreview from './ConversationDetailPreview.vue';
import ConversationImageThumbnail from './ConversationImageThumbnail.vue';
import type { ConversationImageAttachment } from '../../service/conversation-image-service.js';
import { translate } from '../../service/locale-preference-service.js';
import { vHistoryMatch } from '../../service/conversation-history-highlight-service.js';
import {
  composerMessageCopyText,
  composerMessagePresentation
} from '../../util/composer-message.js';
import {
  absoluteMessageTime,
  composerMessageHeading,
  conversationItemLabel
} from '../../util/conversation-presentation.js';
import { conversationUrlSegments } from '../../util/conversation-url-segments.js';

/** Shared public message content for the main timeline and collaboration details. */
const props = defineProps<{
  payload: unknown;
  sessionId?: string;
  collaborationDetail?: boolean;
  historyMatch?: string | undefined;
  sharerName?: string | undefined;
  timestamp?: number | undefined;
  images: readonly ConversationImageAttachment[];
  imageResourceUrl?: ((path: string) => string) | undefined;
  openUrl?: ((url: string, alternate: boolean) => boolean) | undefined;
  copied: boolean;
  canRewind?: boolean;
  canRollback?: boolean;
  loading: boolean;
}>();
const emit = defineEmits<{
  openFile: [
    path: string,
    line: number | undefined,
    column: number | undefined,
    external: boolean,
    attachment?: ComposerAttachmentFile
  ];
  openImage: [attachment: ConversationImageAttachment];
  imageUnavailable: [source: string];
  copy: [];
  rewind: [];
  rollback: [];
}>();
const message = computed(() => composerMessagePresentation(props.payload));
const text = computed(() =>
  message.value.restarted ? translate('presentation.systemRestartMessage') : message.value.text
);
const copyText = computed(() => composerMessageCopyText(props.payload));
const heading = computed(() =>
  composerMessageHeading(message.value, props.sessionId, props.sharerName)
);
function openPlainUrl(event: MouseEvent, url: string): void {
  if (event.button === 0 && props.openUrl?.(url, event.ctrlKey || event.metaKey))
    event.preventDefault();
}
</script>

<template>
  <div
    v-if="heading || message.references.length || text || message.files.length || images.length"
    class="conversation-user-message-body"
  >
    <div v-if="heading" class="conversation-item-heading">
      <strong
        v-tooltip="{
          content: heading.title,
          disabled: !heading.title
        }"
        :aria-description="heading.title"
        >{{ heading.label }}</strong
      >
    </div>
    <MessageReferenceTags :references="message.references" />
    <ConversationDetailPreview
      v-if="text"
      user-message
      :history-match="historyMatch"
      class="user-message-preview"
    >
      <p
        v-history-match="historyMatch"
        class="conversation-message"
        :data-history-match-body="historyMatch ? '' : undefined"
      >
        <template v-if="openUrl"
          ><template v-for="(part, index) in conversationUrlSegments(text)" :key="index"
            ><a
              v-if="part.url"
              :href="part.url"
              target="_blank"
              rel="noopener noreferrer"
              @click="openPlainUrl($event, part.url)"
              >{{ part.text }}</a
            ><template v-else>{{ part.text }}</template></template
          ></template
        ><template v-else>{{ text }}</template>
      </p>
    </ConversationDetailPreview>
    <MessageAttachmentFiles
      :files="message.files"
      :images="images"
      @open-image="emit('openImage', $event)"
      :image-resource-url="props.imageResourceUrl"
      @open-file="
        (path, line, column, external, attachment) =>
          emit('openFile', path, line, column, external, attachment)
      "
    />
    <div v-if="!message.files.length && images.length" class="conversation-user-image-attachments">
      <template v-for="(attachment, index) in images" :key="index">
        <ConversationImageThumbnail
          v-if="attachment.previewUrl"
          :source="attachment.previewUrl"
          :direct="attachment.direct"
          :name="attachment.name"
          :aria-label="
            translate('generated.conversationTimeline.enlarge', { value0: attachment.name })
          "
          @click="emit('openImage', attachment)"
          @unavailable="emit('imageUnavailable', $event)"
        />
        <span v-else class="conversation-user-image-placeholder"
          >{{ translate('generated.conversationTimeline.imageAttachment') }}:
          {{ attachment.name }}</span
        >
      </template>
    </div>
  </div>
  <div
    v-if="timestamp !== undefined || copyText || canRewind || canRollback"
    class="conversation-message-actions"
  >
    <time
      v-tooltip="absoluteMessageTime(timestamp!)"
      v-if="timestamp !== undefined"
      class="conversation-message-time"
      :datetime="new Date(timestamp!).toISOString()"
      >{{ absoluteMessageTime(timestamp!) }}</time
    >
    <button
      v-tooltip="
        translate(
          copied
            ? 'generated.conversationTimeline.copiedMessage'
            : 'generated.conversationTimeline.copyMessage2'
        )
      "
      v-if="copyText"
      class="conversation-message-action mar-icon-button mar-icon-action"
      type="button"
      :aria-label="
        copied
          ? translate('generated.conversationTimeline.copiedMessage')
          : collaborationDetail
            ? translate('generated.conversationTimeline.copyMessage2')
            : translate('generated.conversationTimeline.copyMessage', {
                value0: conversationItemLabel('user_message')
              })
      "
      @click.stop="emit('copy')"
    >
      <MarIcon name="check" v-if="copied" />
      <MarIcon name="copy" v-else />
    </button>
    <button
      v-tooltip="translate('generated.conversationTimeline.createSessionBranchBeforeMessage')"
      v-if="canRewind"
      class="conversation-message-action mar-icon-button mar-icon-action"
      type="button"
      :aria-label="translate('generated.conversationTimeline.createSessionBranchBeforeMessage')"
      @click.stop="emit('rewind')"
    >
      <MarIcon name="branch" />
    </button>
    <button
      v-tooltip="translate('generated.conversationTimeline.rollbackConversation')"
      v-if="canRollback"
      class="conversation-message-action mar-icon-button mar-icon-action"
      type="button"
      :disabled="props.loading"
      :aria-label="
        translate('generated.conversationTimeline.rollbackConversationBeforeThisMessage')
      "
      @click.stop="emit('rollback')"
    >
      <MarIcon name="undo" />
    </button>
  </div>
</template>

<style scoped>
.conversation-user-message-body {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.user-message-preview {
  font-size: var(--mar-font-size-body);
  line-height: 1.65;
}

.conversation-message {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
}
</style>

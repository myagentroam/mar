<script setup lang="ts">
// Reads a parsed message snapshot. Only the host resolves and opens attachment resources.
import { computed, ref, watch } from 'vue';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarPopover } from '@myagentroam/mar-ui/popover';
import type { ComposerAttachmentFile } from '@myagentroam/protocol';
import type { composerMessagePresentation } from '../../util/composer-message.js';
import {
  composerReferenceLabel,
  composerReferenceDescription
} from '../../util/composer-reference.js';
import { translate } from '../../service/locale-preference-service.js';
import QuoteExcerpt from './QuoteExcerpt.vue';
import FileTypeIcon from '../workspace/FileTypeIcon.vue';
import ConversationImageThumbnail from '../conversation/ConversationImageThumbnail.vue';

const props = defineProps<{
  message: ReturnType<typeof composerMessagePresentation>;
  compact: boolean;
  imageResourceUrl?: ((path: string) => string) | undefined;
  openAttachment?: ((file: ComposerAttachmentFile) => void) | undefined;
}>();
const open = defineModel<boolean>('open', { required: true });
const images = computed(() => props.message.files.filter((file) => file.mime.startsWith('image/')));
const files = computed(() => props.message.files.filter((file) => !file.mime.startsWith('image/')));
const references = computed(() => props.message.references);
const counts = computed(
  () =>
    [
      { icon: 'image', count: images.value.length, label: translate('composer.queueImages') },
      { icon: 'attachment', count: files.value.length, label: translate('composer.queueFiles') },
      {
        icon: 'quote',
        count: references.value.length,
        label: translate('composer.queueReferences')
      }
    ] as const
);
const groups = computed(() => counts.value.filter((g) => g.count));
const single = computed(() => {
  if (props.compact || groups.value.length !== 1) return;
  const image = images.value[0],
    file = files.value[0],
    reference = references.value[0];
  if (image)
    return {
      icon: 'image' as const,
      label:
        images.value.length === 1
          ? image.name
          : `${translate('composer.queueImages')} × ${images.value.length}`
    };
  if (file) return { file, label: file.name };
  if (!reference || references.value.length > 1) return;
  const note = 'note' in reference ? reference.note : undefined;
  const icon = (
    {
      quote: 'quote',
      session: 'agent-session',
      secret: 'secret',
      file: 'document',
      directory: 'folder'
    } as const
  )[reference.type];
  return {
    icon,
    label: note || composerReferenceLabel(reference),
    excerpt: note ? composerReferenceLabel(reference) : undefined
  };
});
const summary = computed(
  () => single.value?.label ?? groups.value.map((g) => `${g.label} ${g.count}`).join(' · ')
);
// A collapsed queue must never trigger an attachment request. Reuse the first thumbnail
// only after it has been successfully displayed in this row's preview.
const thumbnail = ref<HTMLCanvasElement>();
const ready = ref(false);
watch([() => images.value[0]?.path, () => props.compact, () => single.value?.icon], () => {
  ready.value = false;
});
function rememberImage(event: Event) {
  const img = event.target;
  if (!(img instanceof HTMLImageElement) || !thumbnail.value) return;
  const ctx = thumbnail.value.getContext('2d');
  if (!ctx) return;
  const size = Math.min(img.naturalWidth, img.naturalHeight);
  if (!size) return;
  ctx.clearRect(0, 0, 40, 40);
  ctx.drawImage(
    img,
    (img.naturalWidth - size) / 2,
    (img.naturalHeight - size) / 2,
    size,
    size,
    0,
    0,
    40,
    40
  );
  ready.value = true;
}
function preview(file: ComposerAttachmentFile) {
  open.value = false;
  props.openAttachment?.(file);
}
</script>
<template>
  <div class="queue-resources" :class="{ compact }">
    <MarPopover
      v-model:visible="open"
      :trigger="['hover', 'focus']"
      :show-after="180"
      :hide-after="130"
      placement="top-start"
      popper-class="mar-content-popover"
      :width="340"
      :popper-style="{ maxWidth: 'calc(100vw - 2rem)' }"
    >
      <template #reference>
        <button
          class="queue-summary"
          type="button"
          :aria-label="translate('composer.queuePreview', { summary })"
          :aria-expanded="open"
          @click="open = true"
        >
          <template v-if="single">
            <canvas
              v-if="single.icon === 'image'"
              ref="thumbnail"
              v-show="ready"
              width="40"
              height="40"
              aria-hidden="true"
            />
            <FileTypeIcon v-if="single.file" :name="single.file.name" />
            <MarIcon
              v-else-if="single.icon && !(single.icon === 'image' && ready)"
              :name="single.icon"
              aria-hidden="true"
            />
            <span class="queue-label">{{ single.label }}</span>
            <span v-if="single.excerpt" class="queue-origin">{{ single.excerpt }}</span>
            <b v-if="single.file && files.length > 1">+{{ files.length - 1 }}</b>
          </template>
          <template v-else>
            <span v-if="groups.length > 1" class="queue-total"
              ><MarIcon name="collection" aria-hidden="true" />{{
                message.files.length + references.length
              }}</span
            >
            <span v-for="group in groups" :key="group.icon" class="queue-count"
              ><MarIcon :name="group.icon" aria-hidden="true" />{{ group.count }}</span
            ></template
          >
        </button>
      </template>
      <div v-if="open" class="queue-preview">
        <template v-for="(reference, i) in references" :key="i">
          <QuoteExcerpt v-if="reference.type === 'quote'" :reference="reference" collapsible />
          <div v-else class="queue-file">
            <MarIcon
              :name="
                reference.type === 'directory'
                  ? 'folder'
                  : reference.type === 'session'
                    ? 'agent-session'
                    : reference.type === 'secret'
                      ? 'secret'
                      : 'document'
              "
              aria-hidden="true"
            />{{ composerReferenceDescription(reference) }}
          </div>
        </template>
        <div
          v-for="(file, index) in images"
          :key="file.path"
          class="queue-image"
          @load.capture="index === 0 && rememberImage($event)"
        >
          <ConversationImageThumbnail
            v-if="imageResourceUrl && openAttachment"
            :name="file.name"
            :source="imageResourceUrl(file.path)"
            :direct="file.mime === 'image/gif'"
            :aria-label="translate('generated.conversationTimeline.enlarge', { value0: file.name })"
            @click="preview(file)"
          />
          <MarIcon v-else name="image" aria-hidden="true" /><span>{{ file.name }}</span>
        </div>
        <div v-for="file in files" :key="file.path" class="queue-file">
          <FileTypeIcon :name="file.name" /><span
            >{{ file.name }}<small>{{ file.mime }}</small></span
          >
        </div>
      </div>
    </MarPopover>
  </div>
</template>
<style scoped>
.queue-resources {
  min-width: 0;
  max-width: 100%;
  display: flex;
  align-items: center;
}
.queue-resources.compact {
  flex: none;
  max-width: 70%;
}
.queue-resources :deep(.mar-ui-popover__reference) {
  display: flex;
  min-width: 0;
  max-width: 100%;
}
.queue-summary {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  min-width: 0;
  max-width: 100%;
  height: 22px;
  cursor: pointer;
  padding: 0 0.4rem;
  border: 0;
  background: var(--mar-fill-soft);
  border-radius: var(--mar-radius-control);
  color: var(--mar-text-primary);
  font: inherit;
  font-size: var(--mar-font-size-meta);
  white-space: nowrap;
}
.queue-summary:is(:hover, :focus-visible, [aria-expanded='true']) {
  background: var(--mar-fill-selection);
}
.queue-summary canvas {
  width: 18px;
  height: 18px;
  border-radius: 3px;
  object-fit: cover;
}
.queue-summary :deep(svg),
.queue-preview :deep(svg),
.queue-summary :deep(.file-type-icon) {
  width: 1em;
  height: 1em;
  flex: none;
}
.queue-label,
.queue-origin {
  overflow: hidden;
  text-overflow: ellipsis;
}
.queue-origin {
  max-width: 42%;
  color: var(--mar-text-secondary);
  border-inline-start: 1px solid var(--mar-border-medium);
  padding-inline-start: 0.4rem;
}
.queue-total {
  display: none;
}
.queue-count {
  display: inline-flex;
}
.queue-count,
.queue-total {
  align-items: center;
  gap: 0.22rem;
  color: var(--mar-text-secondary);
  font-variant-numeric: tabular-nums;
}
@container queue-content (max-width: 10rem) {
  .queue-total {
    display: inline-flex;
  }
  .queue-total ~ .queue-count {
    display: none;
  }
}
.queue-summary b {
  font-weight: 500;
  color: var(--mar-text-secondary);
}
.queue-preview {
  display: grid;
  gap: 0.75rem;
  max-height: min(22rem, 55dvh);
  overflow: auto;
  overscroll-behavior: contain;
  overflow-wrap: anywhere;
  white-space: normal;
  user-select: text;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-body);
}
.queue-file,
.queue-image {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  min-width: 0;
}
.queue-file small {
  display: block;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.queue-image :deep(button) {
  flex: none;
  max-width: 55%;
}
</style>

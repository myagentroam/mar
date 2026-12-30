<script setup lang="ts">
// Reads a parsed message snapshot. Queue details never load attachment contents.
import { computed } from 'vue';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { MarPopover } from '@myagentroam/mar-ui/popover';
import type { composerMessagePresentation } from '../../util/composer-message.js';
import { composerReferenceDescription } from '../../util/composer-reference.js';
import { translate } from '../../service/locale-preference-service.js';
import QuoteExcerpt from './QuoteExcerpt.vue';
import FileTypeIcon from '../workspace/FileTypeIcon.vue';

const props = defineProps<{
  message: ReturnType<typeof composerMessagePresentation>;
}>();
const open = defineModel<boolean>('open', { required: true });
const images = computed(() => props.message.files.filter((file) => file.mime.startsWith('image/')));
const files = computed(() => props.message.files.filter((file) => !file.mime.startsWith('image/')));
const references = computed(() => props.message.references);
const referenceKinds = {
  quote: { icon: 'quote', label: 'composer.queueReferences' },
  file: { icon: 'document', label: 'composer.queueFileRefs' },
  directory: { icon: 'folder', label: 'composer.queueFolders' },
  session: { icon: 'agent-session', label: 'composer.queueSessions' },
  secret: { icon: 'secret', label: 'composer.queueSecrets' }
} as const;
const groups = computed(() => {
  const counts = new Map<keyof typeof referenceKinds, number>();
  for (const { type } of references.value) counts.set(type, (counts.get(type) ?? 0) + 1);
  return [
    { icon: 'image' as const, count: images.value.length, label: 'composer.queueImages' as const },
    {
      icon: 'attachment' as const,
      count: files.value.length,
      label: 'composer.queueFiles' as const
    },
    ...Array.from(counts, ([type, count]) => ({ ...referenceKinds[type], count }))
  ].filter((group) => group.count);
});
const summary = computed(() =>
  groups.value.map((group) => `${translate(group.label)} ${group.count}`).join(' · ')
);
</script>
<template>
  <div class="queue-resources">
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
          <span v-if="groups.length > 1" class="queue-total"
            ><MarIcon name="collection" aria-hidden="true" />{{
              message.files.length + references.length
            }}</span
          >
          <span v-for="group in groups" :key="group.icon" class="queue-count">
            <MarIcon :name="group.icon" aria-hidden="true" />{{ group.count }}
          </span>
        </button>
      </template>
      <div v-if="open" class="queue-preview">
        <template v-for="(reference, i) in references" :key="i">
          <QuoteExcerpt v-if="reference.type === 'quote'" :reference="reference" collapsible />
          <div v-else class="queue-file">
            <MarIcon :name="referenceKinds[reference.type].icon" aria-hidden="true" />{{
              composerReferenceDescription(reference)
            }}
          </div>
        </template>
        <div v-for="file in images" :key="file.path" class="queue-file">
          <MarIcon name="image" aria-hidden="true" />{{ file.name }}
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
  flex: none;
  display: flex;
  align-items: center;
}
.queue-resources :deep(.mar-ui-popover__reference) {
  display: flex;
  min-width: 0;
  max-width: 100%;
}
.queue-summary {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
  height: 22px;
  cursor: pointer;
  padding: 0;
  border: 0;
  background: transparent;
  border-radius: var(--mar-radius-control);
  color: var(--mar-text-secondary);
  font: inherit;
  font-size: var(--mar-font-size-meta);
  white-space: nowrap;
}
.queue-summary:is(:hover, :focus-visible, [aria-expanded='true']) {
  color: var(--mar-text-primary);
}
.queue-summary :deep(svg) {
  font-size: inherit;
  width: 12px;
  height: 12px;
  flex: none;
}
.queue-preview :deep(svg) {
  width: 1em;
  height: 1em;
  flex: none;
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
  gap: 2px;
  font-variant-numeric: tabular-nums;
}
@container queue-content (max-width: 10rem), queue-labeled (max-width: 17rem) {
  .queue-total {
    display: inline-flex;
  }
  .queue-total ~ .queue-count {
    display: none;
  }
}
@container queue-content (max-width: 22rem) {
  .queue-summary:has(> :nth-child(5)) .queue-total {
    display: inline-flex;
  }
  .queue-summary:has(> :nth-child(5)) .queue-total ~ .queue-count {
    display: none;
  }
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
.queue-file {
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
</style>

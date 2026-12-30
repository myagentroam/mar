<script setup lang="ts">
import { computed, ref } from 'vue';
import type { FileDelivery } from '@myagentroam/protocol';
import { MarButton } from '@myagentroam/mar-ui/button';
import { translate as t } from '../../service/locale-preference-service.js';
import { deliveryImageUrl } from '../../util/conversation-image-url.js';
import { binaryFilePreviewKind } from '../../util/file-preview.js';
import ConversationImageThumbnail from './ConversationImageThumbnail.vue';
import FileTypeIcon from '../workspace/FileTypeIcon.vue';
import DeliveryCard from './DeliveryCard.vue';
const props = defineProps<{
  files: readonly FileDelivery[];
  revision?: ((path: string) => string | undefined) | undefined;
  imageResourceUrl?: ((path: string) => string) | undefined;
}>();
const emit = defineEmits<{ open: [path: string, external: boolean] }>();
function open(path: string, event: MouseEvent) {
  emit('open', path, event.ctrlKey || event.metaKey);
}
// A failed load should suppress retries only for that version of the file.
const unavailable = ref(new Map<string, string>());
const rows = computed(() => {
  const names = props.files.map((file) => file.path.split('/').at(-1)!);
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return props.files.map((file, i) => {
    const name = names[i]!;
    const title = file.title || name;
    const detail = duplicates.has(name) ? file.path : name;
    const isImage = binaryFilePreviewKind(name) === 'image';
    const source = isImage
      ? deliveryImageUrl(props.imageResourceUrl?.(file.path), props.revision?.(file.path))
      : undefined;
    return {
      path: file.path,
      name,
      title,
      image: source && unavailable.value.get(file.path) !== source ? source : undefined,
      detail: title !== detail ? detail : undefined
    };
  });
});
</script>
<template>
  <div class="file-list">
    <DeliveryCard
      v-for="row in rows"
      :key="row.path"
      class="file-delivery"
      previewable
      :title="row.title"
      :description="row.detail"
      :hint="row.path !== row.detail && row.path !== row.title ? row.path : undefined"
      @preview="open(row.path, $event)"
    >
      <template #icon>
        <span class="artifact-icon">
          <ConversationImageThumbnail
            v-if="row.image"
            :key="row.image"
            delivery
            :source="row.image"
            :direct="row.name.toLowerCase().endsWith('.gif')"
            :name="row.title"
            @unavailable="unavailable.set(row.path, $event)"
          />
          <FileTypeIcon v-else :name="row.name" />
        </span>
      </template>
      <MarButton link icon="view" @click="open(row.path, $event)">{{
        t('htmlPreview.preview')
      }}</MarButton>
    </DeliveryCard>
  </div>
</template>
<style scoped>
.file-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--conversation-block-gap);
}
.file-delivery .file-type-icon {
  font-size: inherit;
}
.file-delivery .artifact-icon {
  overflow: hidden;
}
</style>

<script setup lang="ts">
import { computed, ref } from 'vue';
import type { FileDelivery } from '@myagentroam/protocol';
import { MarButton } from '@myagentroam/mar-ui/button';
import { translate as t } from '../../service/locale-preference-service.js';
import { binaryFilePreviewKind } from '../../util/file-preview.js';
import ConversationImageThumbnail from './ConversationImageThumbnail.vue';
import FileTypeIcon from '../workspace/FileTypeIcon.vue';
import DeliveryCard from './DeliveryCard.vue';
const props = defineProps<{
  files: readonly FileDelivery[];
  imageResourceUrl?: ((path: string) => string) | undefined;
}>();
const emit = defineEmits<{ open: [path: string, external: boolean] }>();
function open(path: string, event: MouseEvent) {
  emit('open', path, event.ctrlKey || event.metaKey);
}
// An inline URL resolver may be recreated on every timeline render. Only the URL identifies a failed image.
const unavailable = ref(new Set<string>());
const groups = computed(() => {
  const names = props.files.map((file) => file.path.split('/').at(-1)!);
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  const rows = props.files.map((file, i) => {
    const name = names[i]!;
    const title = file.title || name;
    const detail = duplicates.has(name) ? file.path : name;
    const isImage = binaryFilePreviewKind(name) === 'image';
    const source = isImage ? props.imageResourceUrl?.(file.path) : undefined;
    return {
      path: file.path,
      name,
      isImage,
      title,
      image: source && !unavailable.value.has(source) ? source : undefined,
      detail: title !== detail ? detail : undefined
    };
  });
  // Keep failed thumbnails in their original gallery positions.
  return [
    { kind: 'files', rows: rows.filter((row) => !row.isImage) },
    { kind: 'images', rows: rows.filter((row) => row.isImage) }
  ].filter((group) => group.rows.length);
});
</script>
<template>
  <DeliveryCard class="file-list">
    <template #rows>
      <ul v-for="group in groups" :key="group.kind" :class="group.kind">
        <li v-for="row in group.rows" :key="row.path" class="file-delivery">
          <ConversationImageThumbnail
            v-if="row.image"
            :key="row.image"
            delivery
            :source="row.image"
            :direct="row.name.toLowerCase().endsWith('.gif')"
            :name="row.title"
            @click="open(row.path, $event)"
            @unavailable="unavailable.add($event)"
          />
          <div class="file-caption">
            <div class="file-info" :title="row.path">
              <MarButton link class="delivery-title" @click="open(row.path, $event)">
                <span class="file-title"
                  ><FileTypeIcon v-if="!row.image" :name="row.name" /><strong>{{
                    row.title
                  }}</strong></span
                >
              </MarButton>
              <span v-if="row.detail" class="file-detail" :class="{ indented: !row.image }">{{
                row.detail
              }}</span>
            </div>
            <MarButton link icon="view" @click="open(row.path, $event)">{{
              t('htmlPreview.preview')
            }}</MarButton>
          </div>
        </li>
      </ul>
    </template>
  </DeliveryCard>
</template>
<style scoped>
.file-list {
  container-type: inline-size;
}

ul {
  list-style: none;
  margin: 0 14px;
  padding: 0;
}
ul + ul {
  border-block-start: 1px solid var(--mar-conversation-border);
}
.images .file-caption {
  inline-size: min(100%, 320px);
  justify-self: start;
}
.file-caption,
.file-title {
  display: flex;
  align-items: center;
  gap: 10px;
  min-inline-size: 0;
}
.file-delivery {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-content: center;
  gap: 10px;
  padding: 9px 0;
  min-inline-size: 0;
}
.file-delivery + .file-delivery {
  border-block-start: 1px solid var(--mar-conversation-border);
}
@container (min-width: 600px) {
  ul {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    column-gap: 28px;
  }
  .file-delivery:last-child:nth-child(odd) {
    grid-column: 1/-1;
  }
  .file-delivery:nth-child(2) {
    border-block-start: 0;
  }
  .file-delivery:nth-child(even) {
    position: relative;
  }
  .file-delivery:nth-child(even)::before {
    content: '';
    position: absolute;
    inset-inline-start: -14px;
    inset-block: 10px;
    border-inline-start: 1px solid var(--mar-conversation-border);
  }
}
.file-info {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  flex: 1;
  min-inline-size: 0;
  line-height: 1.4;
  color: var(--mar-text-primary);
}
.file-info strong {
  overflow-wrap: anywhere;
}
.file-detail.indented {
  margin-inline-start: calc(1rem + 10px);
}
.file-detail {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-detail);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>

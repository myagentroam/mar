<script setup lang="ts">
import { computed } from 'vue';
import type { FileDelivery } from '@myagentroam/protocol';
import { MarButton } from '@myagentroam/mar-ui/button';
import { translate as t } from '../../service/locale-preference-service.js';
import FileTypeIcon from '../workspace/FileTypeIcon.vue';
import DeliveryCard from './DeliveryCard.vue';
const props = defineProps<{ files: readonly FileDelivery[] }>();
const emit = defineEmits<{ open: [path: string, external: boolean] }>();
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
    return { path: file.path, name, title, detail: title !== detail ? detail : undefined };
  });
});
</script>
<template>
  <DeliveryCard class="file-list">
    <template #rows>
      <ul>
        <li v-for="row in rows" :key="row.path" class="file-delivery">
          <FileTypeIcon :name="row.name" />
          <span class="file-info" :title="row.path">
            <strong>{{ row.title }}</strong>
            <span v-if="row.detail">{{ row.detail }}</span>
          </span>
          <MarButton
            link
            icon="play"
            @click="emit('open', row.path, $event.ctrlKey || $event.metaKey)"
            >{{ t('htmlPreview.preview') }}</MarButton
          >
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
  margin: 0;
  padding: 0 14px;
}
.file-delivery {
  display: flex;
  align-items: center;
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
.file-info span {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-detail);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>

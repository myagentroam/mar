<script setup lang="ts">
import { FilePreviewView, type PreviewStatus } from '@myagentroam/mar-file-preview';
import { computed } from 'vue';
import { currentLocale } from '../../service/locale-preference-service.js';

const props = defineProps<{ readonly src: string }>();
const emit = defineEmits<{ rendered: []; error: [] }>();
const source = computed(() => ({ type: 'url' as const, url: props.src }));
function onStatus(status: PreviewStatus): void {
  if (status === 'ready') emit('rendered');
  if (status === 'error') emit('error');
}
</script>

<template>
  <FilePreviewView
    :metadata="{ name: 'PDF', kind: 'pdf' }"
    :source="source"
    :locale="currentLocale()"
    @status-change="onStatus"
  />
</template>

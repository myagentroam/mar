<script setup lang="ts">
import MarkdownPreview from '@myagentroam/markdown-preview/document';
import type { PreviewRendererProps } from '../types.js';

defineProps<PreviewRendererProps>();
const emit = defineEmits<{
  rendered: [];
  'open-file': [path: string, external: boolean];
}>();
</script>

<template>
  <MarkdownPreview
    v-if="content.type === 'markdown'"
    :content="content.text"
    :resolve-link="content.resolveLink"
    :resolve-resource="content.resolveResource"
    :standard-style="content.standardStyle === true"
    :active="active"
    :signal="signal"
    @rendered="emit('rendered')"
    @open-file="(path, external) => emit('open-file', path, external)"
  />
</template>

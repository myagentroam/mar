<script setup lang="ts">
import { FilePreviewView } from '@myagentroam/file-preview';
import { computed } from 'vue';
import { currentLocale } from '../../service/locale-preference-service.js';
import { resolveMarkdownWorkspacePath } from '../../util/markdown-preview.js';

// Workspace path resolving and link activation remain host policy; the package renders text.
const props = defineProps<{
  readonly content: string;
  readonly path: string;
  readonly resourceUrl: (path: string) => string;
  readonly resolvePath?: typeof resolveMarkdownWorkspacePath | undefined;
  readonly standardStyle?: boolean;
}>();
const emit = defineEmits<{ ready: []; 'open-file': [path: string, external: boolean] }>();
const source = computed(() => {
  const { path, content, resourceUrl, standardStyle } = props;
  const resolveLink = (target: string) =>
    (props.resolvePath ?? resolveMarkdownWorkspacePath)(path, target);
  return {
    type: 'markdown' as const,
    text: content,
    resolveLink,
    resolveResource(target: string) {
      const resolved = resolveLink(target);
      return resolved === undefined ? undefined : resourceUrl(resolved);
    },
    standardStyle: standardStyle === true
  };
});
</script>

<template>
  <FilePreviewView
    :metadata="{ name: path, kind: 'markdown' }"
    :source="source"
    @status-change="
      (status) => {
        if (status === 'ready') emit('ready');
      }
    "
    :locale="currentLocale()"
    @open-file="(path, external) => emit('open-file', path, external)"
  />
</template>

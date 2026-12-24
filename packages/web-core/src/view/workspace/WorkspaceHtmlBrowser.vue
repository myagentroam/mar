<script setup lang="ts">
import { workspaceHtmlSite } from '../../service/html-preview-site.js';

import { filePreviewErrorMessage } from '../../util/error-presentation.js';
import { inject, onBeforeUnmount } from 'vue';
import { createHtmlPreviewService } from '../../service/html-preview-service.js';
import {
  createScopedHttpService,
  type ScopedHttpService
} from '../../service/scoped-http-service.js';
import { WORKBENCH_HTTP_KEY } from '../../service/workbench-http-service.js';
import HtmlPreviewBrowser from './HtmlPreviewBrowser.vue';
const props = defineProps<{
  nodeId: string;
  workspaceId: string;
  path: string;
  openVersion?: number | undefined;
  csrfToken: string;
  renewCsrfToken: () => Promise<string>;
  standalone?: boolean;
  shared?: boolean;
  http?: Pick<ScopedHttpService, 'request'>;
}>();
const emit = defineEmits<{ close: [] }>();
const service = createHtmlPreviewService(
  props.http ??
    inject(WORKBENCH_HTTP_KEY, undefined) ??
    createScopedHttpService({
      csrfToken: () => props.csrfToken,
      renewCsrfToken: () => props.renewCsrfToken()
    })
);
onBeforeUnmount(service.release);
async function load(path: string, signal: AbortSignal) {
  if (!props.shared) return { url: workspaceHtmlSite(props.nodeId, props.workspaceId, path) };
  await service.open({ nodeId: props.nodeId, workspaceId: props.workspaceId, path });
  signal.throwIfAborted();
  const { url, error } = service.state.value;
  if (!url) throw error ?? new Error('FILE_PREVIEW_UNAVAILABLE');
  const response = await fetch(url, {
    signal,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error'
  });
  if (!response.ok) throw new Error('FILE_PREVIEW_UNAVAILABLE');
  return { html: await response.text(), base: url };
}
</script>
<template>
  <HtmlPreviewBrowser
    :key="JSON.stringify([nodeId, workspaceId, path, openVersion])"
    :load="load"
    :path="path"
    :standalone="standalone"
    :error-message="filePreviewErrorMessage"
    @close="emit('close')"
  />
</template>

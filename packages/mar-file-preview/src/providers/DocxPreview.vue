<script setup lang="ts">
import type { PreviewRendererProps, PreviewUrlContent } from '../types.js';
import { makeLinksInert, readOfficeBytes } from './office-preview-content.js';

const props = defineProps<PreviewRendererProps & { readonly content: PreviewUrlContent }>();
const emit = defineEmits<{ rendered: []; error: []; 'embedded-keydown': [event: KeyboardEvent] }>();
const signal = props.signal;

// This is a trusted, static frame shell. Only after its CSP is active do we attach
// document-rendered nodes. Never grant this same-origin frame script permission.
const wordFrame = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>body { margin: 0 } body .docx-wrapper { padding: 0 } body .docx-wrapper > section.docx { box-shadow: none; margin-bottom: 0 }</style>
</head><body></body></html>`;

async function onWordFrameLoad(event: Event): Promise<void> {
  const frame = event.currentTarget as HTMLIFrameElement;
  const document = frame.contentDocument;
  if (signal.aborted || document?.URL !== 'about:srcdoc') return;
  try {
    const bytes = await readOfficeBytes(props.content.url, signal);
    document.documentElement.lang = props.locale;
    document.addEventListener('keydown', (event) => emit('embedded-keydown', event), {
      capture: true,
      signal
    });
    await renderDocument(bytes, document);
    if (!signal.aborted) emit('rendered');
  } catch {
    if (!signal.aborted) emit('error');
  }
}

async function renderDocument(bytes: ArrayBuffer, document: Document): Promise<void> {
  const { renderAsync } = await import('docx-preview');
  signal.throwIfAborted();
  const target = document.createElement('div');
  await renderAsync(bytes, target, undefined, {
    breakPages: false,
    ignoreHeight: true,
    renderAltChunks: false,
    // Keep embedded assets local to the frame without creating object URLs to revoke.
    useBase64URL: true
  });
  signal.throwIfAborted();
  // A frame CSP blocks subresource requests, but not its own link navigations.
  makeLinksInert(target);
  document.body.replaceChildren(target);
}
</script>

<template>
  <iframe
    class="file-document-renderer"
    sandbox="allow-same-origin"
    referrerpolicy="no-referrer"
    :title="name"
    :srcdoc="wordFrame"
    @load.once="onWordFrameLoad"
  />
</template>

<style scoped>
.file-document-renderer {
  display: block;
  width: 100%;
  height: 100%;
  min-width: 0;
  border: 0;
}
</style>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { consoleKeyboardShortcutService } from '../../service/console-keyboard-shortcut-service.js';
import { currentLocale } from '../../service/locale-preference-service.js';
import { createMobileLayerHistoryService } from '../../service/mobile-layer-history-service.js';
import {
  renderDocumentPreview,
  renderOfficePreview,
  type OfficePreviewKind
} from './office-preview-renderer.js';

// Own a single keyed render session; the file page still owns the source URL and preview UI.
const props = defineProps<{
  readonly kind: OfficePreviewKind;
  readonly src: string;
  readonly filename: string;
  readonly active: boolean;
}>();
const emit = defineEmits<{ rendered: []; error: [] }>();
const host = ref<HTMLDivElement>();
const lifetime = new AbortController();
const imageDialogClose = shallowRef<HTMLButtonElement>();
const imageDialogHistory = createMobileLayerHistoryService({
  isOpen: () => props.active && imageDialogClose.value !== undefined,
  close: () => imageDialogClose.value?.click()
});
watch(
  () => props.active,
  (active) => {
    if (!active) imageDialogClose.value?.click();
  }
);
// This is a trusted, static frame shell. Only after its CSP is active do we attach
// document-rendered nodes. Never grant this same-origin frame script permission.
const wordFrame = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>body { margin: 0 } body .docx-wrapper { padding: 0 } body .docx-wrapper > section.docx { box-shadow: none; margin-bottom: 0 }</style>
</head><body></body></html>`;

async function render(frame?: HTMLIFrameElement) {
  const signal = lifetime.signal;
  const fail = () => {
    if (!signal.aborted) emit('error');
  };
  const ready = () => {
    if (!signal.aborted) emit('rendered');
  };
  try {
    // The URL references already authorized bytes written by the file preview pipeline.
    const response = await fetch(props.src, { signal });
    if (!response.ok) throw new Error('Office preview source is unavailable.');
    const bytes = await response.arrayBuffer();
    signal.throwIfAborted();
    if (props.kind === 'document') {
      const document = frame?.contentDocument;
      if (!document?.body) throw new Error('Word preview frame is unavailable.');
      document.documentElement.lang = currentLocale();
      document.addEventListener(
        'keydown',
        (event) => consoleKeyboardShortcutService.handle(event, 'file-preview'),
        { capture: true, signal }
      );
      await renderDocumentPreview(bytes, document, signal);
      ready();
      return;
    }
    const shadow = host.value!.attachShadow({ mode: 'open' });
    const target = shadow.ownerDocument.createElement('div');
    target.style.height = '100%';
    if (props.kind === 'presentation') {
      // The slide window finds its scroll container within the same DOM tree.
      const scroller = shadow.ownerDocument.createElement('div');
      scroller.style.cssText = 'height: 100%; overflow: auto';
      scroller.append(target);
      shadow.append(scroller);
    } else {
      shadow.append(target);
    }
    await renderOfficePreview({
      kind: props.kind,
      filename: props.filename,
      bytes,
      target,
      shadow,
      signal,
      locale: currentLocale(),
      onImageDialogChange: (close) => {
        imageDialogClose.value = close;
      },
      ready,
      fail
    });
  } catch {
    fail();
  }
}

onMounted(() => {
  if (props.kind === 'spreadsheet') imageDialogHistory.start();
  if (props.kind !== 'document') void render();
});
function onWordFrameLoad(event: Event) {
  const frame = event.currentTarget as HTMLIFrameElement;
  if (frame.contentDocument?.URL === 'about:srcdoc') void render(frame);
}
onBeforeUnmount(() => {
  imageDialogHistory.dispose();
  lifetime.abort();
});
</script>

<template>
  <iframe
    v-if="kind === 'document'"
    class="office-renderer file-document-renderer"
    sandbox="allow-same-origin"
    referrerpolicy="no-referrer"
    :title="filename"
    :srcdoc="wordFrame"
    @load.once="onWordFrameLoad"
  />
  <div v-else ref="host" class="office-renderer" :class="`file-${kind}-renderer`" />
</template>

<style scoped>
.office-renderer {
  height: 100%;
  min-width: 0;
}

.file-document-renderer {
  display: block;
  width: 100%;
  border: 0;
}

.file-presentation-renderer {
  width: min(100%, calc(100cqh * var(--slide-aspect-ratio, 16 / 9)));
  margin-inline: auto;
}
</style>

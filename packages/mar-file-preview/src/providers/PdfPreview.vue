<script setup lang="ts">
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import workerSource from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { nextTick, onMounted, ref } from 'vue';
import type { PreviewRendererProps, PreviewUrlContent } from '../types.js';

const props = defineProps<PreviewRendererProps & { readonly content: PreviewUrlContent }>();
const emit = defineEmits<{ rendered: []; error: [] }>();

// The view keys this provider to one source session. Only page rendering and
// its resize queue are local; replacing the source aborts the entire provider.
const signal = props.signal;
const container = ref<HTMLElement>();
const pageCount = ref(0);
const canvases = new Map<number, HTMLCanvasElement>();
let document: PDFDocumentProxy | undefined;
let loadingTask: PDFDocumentLoadingTask | undefined;
let renderTask: RenderTask | undefined;
let activeRender: Promise<boolean> | undefined;
let renderQueued = false;
let resizeObserver: ResizeObserver | undefined;
let renderedWidth = 0;

function bindCanvas(page: number, element: unknown): void {
  if (element instanceof HTMLCanvasElement) canvases.set(page, element);
  else canvases.delete(page);
}

async function load(): Promise<void> {
  try {
    const pdfjs = await import('pdfjs-dist');
    // A session may be aborted while pdf.js is loading; do not create its worker/task then.
    if (signal.aborted) return;
    pdfjs.GlobalWorkerOptions.workerSrc = workerSource;
    loadingTask = pdfjs.getDocument({ url: props.content.url, withCredentials: true });
    const loaded = await loadingTask.promise;
    if (signal.aborted) return;
    document = loaded;
    pageCount.value = loaded.numPages;
    await nextTick();
    const rendered = await queueRender();
    if (!signal.aborted && rendered) emit('rendered');
  } catch {
    if (!signal.aborted) emit('error');
  }
}

function queueRender(): Promise<boolean> {
  if (signal.aborted || document === undefined) return Promise.resolve(false);
  renderQueued = true;
  if (activeRender === undefined) {
    activeRender = drainRenderQueue().finally(() => {
      activeRender = undefined;
      if (renderQueued && !signal.aborted) void queueRender();
    });
  }
  return activeRender;
}

async function drainRenderQueue(): Promise<boolean> {
  let rendered = false;
  while (!signal.aborted && renderQueued) {
    renderQueued = false;
    rendered = await render();
  }
  return rendered;
}

async function render(): Promise<boolean> {
  const currentDocument = document;
  if (currentDocument === undefined || container.value === undefined) return false;
  try {
    const availableWidth = Math.max(240, container.value.clientWidth - 32);
    renderedWidth = availableWidth;
    const outputScale = Math.min(window.devicePixelRatio || 1, 2);
    for (let pageNumber = 1; pageNumber <= currentDocument.numPages; pageNumber += 1) {
      if (signal.aborted) return false;
      const page = await currentDocument.getPage(pageNumber);
      if (signal.aborted) return false;
      const canvas = canvases.get(pageNumber);
      if (canvas === undefined) continue;
      const initialViewport = page.getViewport({ scale: 1 });
      const cssScale = Math.min(availableWidth / initialViewport.width, 2);
      const viewport = page.getViewport({ scale: cssScale * outputScale });
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      canvas.style.width = `${Math.ceil(viewport.width / outputScale)}px`;
      canvas.style.height = `${Math.ceil(viewport.height / outputScale)}px`;
      renderTask = page.render({ canvas, viewport });
      try {
        await renderTask.promise;
      } finally {
        renderTask = undefined;
      }
    }
    return !signal.aborted;
  } catch {
    if (!signal.aborted) emit('error');
    return false;
  }
}

function stop(): void {
  resizeObserver?.disconnect();
  renderTask?.cancel();
  void loadingTask?.destroy().catch(() => undefined);
}

onMounted(() => {
  if (signal.aborted) return;
  resizeObserver = new ResizeObserver(() => {
    if (
      container.value !== undefined &&
      Math.max(240, container.value.clientWidth - 32) !== renderedWidth
    )
      void queueRender();
  });
  if (container.value !== undefined) resizeObserver.observe(container.value);
  signal.addEventListener('abort', stop, { once: true });
  void load();
});
</script>

<template>
  <div ref="container" class="pdf-file-preview">
    <canvas
      v-for="page in pageCount"
      :key="page"
      :ref="(element) => bindCanvas(page, element)"
      class="pdf-file-preview-page"
    />
  </div>
</template>

<style scoped>
.pdf-file-preview {
  display: flex;
  min-height: 100%;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  padding: 16px;
  padding-block-end: calc(16px + var(--file-preview-action-clearance, 0px));
  overflow: auto;
  background: var(--mar-fill-subtle);
}

.pdf-file-preview-page {
  display: block;
  max-width: 100%;
  background: white;
  box-shadow: 0 1px 4px var(--mar-shadow-soft);
}
</style>

<script setup lang="ts">
import { onMounted, shallowRef } from 'vue';
import type { PreviewRendererProps, PreviewUrlContent } from '../types.js';
import { makeLinksInert, readOfficeBytes } from './office-preview-content.js';

const props = defineProps<PreviewRendererProps & { readonly content: PreviewUrlContent }>();
const emit = defineEmits<{ rendered: []; error: [] }>();
const signal = props.signal;
const host = shallowRef<HTMLDivElement>();

function fail(): void {
  if (!signal.aborted) emit('error');
}

function ready(): void {
  if (!signal.aborted) emit('rendered');
}

// The session cancels this provider; the provider owns its shadow DOM and slide renderer.
async function render(element: HTMLDivElement): Promise<void> {
  try {
    const bytes = await readOfficeBytes(props.content.url, signal);
    const shadow = element.attachShadow({ mode: 'open' });
    const target = shadow.ownerDocument.createElement('div');
    target.style.height = '100%';
    // The slide window finds its scroll container within the same DOM tree.
    const scroller = shadow.ownerDocument.createElement('div');
    scroller.style.cssText = 'height: 100%; overflow: auto';
    scroller.append(target);
    shadow.append(scroller);
    await renderSlides(bytes, target, shadow);
  } catch {
    fail();
  }
}

async function renderSlides(bytes: ArrayBuffer, target: HTMLDivElement, shadow: ShadowRoot) {
  const [{ PptxViewer, registerPptxChartLibraryLoader }, { default: workerUrl }] =
    await Promise.all([
      import('@file-viewer/pptx'),
      import('@file-viewer/pptx/worker/pptx.worker.js?url&no-inline')
    ]);
  signal.throwIfAborted();
  // Only chart-bearing slides call this loader. The default HTML tooltip would
  // treat document labels as markup and can load external resources.
  registerPptxChartLibraryLoader(async () => {
    const [billboard, d3Format] = await Promise.all([import('billboard.js'), import('d3-format')]);
    return {
      billboard: {
        ...billboard,
        default: {
          generate: (options: Parameters<typeof billboard.default.generate>[0]) =>
            billboard.default.generate({ ...options, tooltip: { show: false } })
        }
      },
      d3Format
    };
  });
  // Flyfish sanitizes slide markup. It only calls onSlideRendered on the first
  // mount of each slide, so also neutralize hyperlinks as slides re-enter the window.
  const links = new MutationObserver((records) => {
    for (const { addedNodes } of records) {
      for (const node of addedNodes) {
        if (node instanceof Element) makeLinksInert(node);
      }
    }
  });
  links.observe(target, { childList: true, subtree: true });
  signal.addEventListener('abort', () => links.disconnect(), { once: true });
  const worker = new Worker(workerUrl, { type: 'module' });
  const viewer = await PptxViewer.open(bytes, target, {
    styleRoot: shadow,
    workerFactory: () => worker,
    fitMode: 'contain',
    lazySlides: true,
    lazyMedia: true,
    listOptions: { windowed: true },
    onSlideSize({ width, height }) {
      if (width && height && Number.isFinite(width / height) && width / height > 0) {
        (shadow.host as HTMLElement).style.setProperty('--slide-aspect-ratio', `${width / height}`);
      }
    },
    onSlideRendered(_index, slide) {
      if (slide) {
        makeLinksInert(slide);
        ready();
      }
    },
    onError: fail
  }).catch((error: unknown) => {
    worker.terminate();
    throw error;
  });
  if (signal.aborted) viewer.destroy();
  else signal.addEventListener('abort', () => viewer.destroy(), { once: true });
}

onMounted(() => {
  if (host.value !== undefined && !signal.aborted) void render(host.value);
});
</script>

<template>
  <div ref="host" class="file-presentation-renderer" />
</template>

<style scoped>
.file-presentation-renderer {
  height: 100%;
  min-width: 0;
  width: min(100%, calc(100cqh * var(--slide-aspect-ratio, 16 / 9)));
  margin-inline: auto;
}
</style>

<script setup lang="ts">
import { onMounted, shallowRef, watch } from 'vue';
import type { PreviewRendererProps, PreviewUrlContent } from '../types.js';
import { readOfficeBytes } from './office-preview-content.js';

const props = defineProps<PreviewRendererProps & { readonly content: PreviewUrlContent }>();
const emit = defineEmits<{
  rendered: [];
  error: [];
  'transient-layer-change': [close: (() => void) | undefined];
}>();
const signal = props.signal;
const host = shallowRef<HTMLDivElement>();

function fail(): void {
  if (!signal.aborted) emit('error');
}

function ready(): void {
  if (!signal.aborted) emit('rendered');
}

let imageDialogClose: (() => void) | undefined;
watch(
  () => props.active,
  (active) => {
    if (!active) imageDialogClose?.();
  }
);

// The session cancels this provider; the provider owns the spreadsheet and image layer.
async function render(element: HTMLDivElement): Promise<void> {
  try {
    const bytes = await readOfficeBytes(props.content.url, signal);
    const shadow = element.attachShadow({ mode: 'open' });
    const target = shadow.ownerDocument.createElement('div');
    target.style.height = '100%';
    shadow.append(target);
    await renderWorkbook(bytes, target, shadow);
  } catch {
    fail();
  }
}

async function renderWorkbook(bytes: ArrayBuffer, target: HTMLDivElement, shadow: ShadowRoot) {
  // This route accepts XLSX only. The general-purpose parser otherwise sniffs
  // plain text as a one-cell workbook, masking damaged or misnamed files.
  if (bytes.byteLength < 4 || new DataView(bytes).getUint32(0) !== 0x504b0304) {
    throw new Error('The file is not an XLSX workbook.');
  }
  const [{ renderFileViewerSpreadsheet }, { default: workerUrl }] = await Promise.all([
    import('@file-viewer/renderer-spreadsheet'),
    import('@file-viewer/renderer-spreadsheet/worker/sheet.worker.js?url&no-inline')
  ]);
  signal.throwIfAborted();
  // The upstream handler returns before worker parsing finishes. It exposes a first-paint
  // callback but reports asynchronous failures in its local status element, not by rejection.
  const failures = new MutationObserver(() => {
    if (target.querySelector('.excel-wrapper > .error:not(.hidden) [role="status"]')?.textContent) {
      fail();
    }
  });
  failures.observe(target, {
    attributes: true,
    childList: true,
    characterData: true,
    subtree: true
  });
  signal.addEventListener('abort', () => failures.disconnect(), { once: true });
  const rendered = await renderFileViewerSpreadsheet(bytes, target, 'xlsx', {
    filename: props.name,
    signal,
    options: {
      locale: props.locale,
      // Keep the worksheet paper light: the renderer preserves authored cell text colors.
      theme: 'light',
      spreadsheet: { worker: true, workerUrl, requestPassword: () => null }
    },
    onProgressiveRender: ready
  });
  const dispose = () => {
    if ('unmount' in rendered) return rendered.unmount();
    if ('$destroy' in rendered) return rendered.$destroy();
    return rendered.destroy();
  };
  if (signal.aborted) await dispose();
  else {
    signal.addEventListener('abort', () => void dispose(), { once: true });
    // Expose the vendor close action so the host can treat the lightbox as a child layer.
    const imageDialog = target.querySelector('.excel-image-lightbox');
    const close = imageDialog?.querySelector<HTMLButtonElement>('button');
    if (imageDialog && close) {
      let previousFocus: HTMLElement | undefined;
      close.addEventListener(
        'focus',
        ({ relatedTarget }) => {
          // Upstream remembers document.activeElement, which is the shadow host
          // rather than the focused grid when a spreadsheet opens the lightbox.
          if (relatedTarget instanceof HTMLElement && target.contains(relatedTarget)) {
            previousFocus ??= relatedTarget;
          }
        },
        { signal }
      );
      // The vendor focuses its close button but does not keep Tab inside the
      // lightbox. Its only control must retain focus while the dialog is open.
      close.addEventListener(
        'keydown',
        (event) => {
          if (
            event.key === 'Tab' &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            imageDialog.getAttribute('data-open') === 'true'
          ) {
            event.preventDefault();
          }
        },
        { signal }
      );
      const observer = new MutationObserver(() => {
        const open = imageDialog.getAttribute('data-open') === 'true';
        imageDialogClose = open ? () => close.click() : undefined;
        emit('transient-layer-change', imageDialogClose);
        if (open) return;
        const focus = previousFocus;
        previousFocus = undefined;
        // Do not steal focus if the user has already moved to another control.
        if (
          focus?.isConnected &&
          (shadow.activeElement === close ||
            target.ownerDocument.activeElement === target.ownerDocument.body)
        ) {
          focus.focus({ preventScroll: true });
        }
      });
      observer.observe(imageDialog, { attributes: true, attributeFilter: ['data-open'] });
      signal.addEventListener('abort', () => observer.disconnect(), { once: true });
    }
  }
}

onMounted(() => {
  if (host.value !== undefined && !signal.aborted) void render(host.value);
});
</script>

<template>
  <div ref="host" class="file-spreadsheet-renderer" />
</template>

<style scoped>
.file-spreadsheet-renderer {
  height: 100%;
  min-width: 0;
}
</style>

<script setup lang="ts">
import { openSitePreview } from '../../service/preview-link.js';
import { apiErrorFromResponse } from '../../util/api-error.js';
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import HtmlPreviewFrame from './HtmlPreviewFrame.vue';
import HtmlPreviewToolbar from './HtmlPreviewToolbar.vue';
import BrowserContextMenu from '../workbench/BrowserContextMenu.vue';
import { translate as t } from '../../service/locale-preference-service.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { isHtmlFile } from '../../util/file-preview.js';

import {
  htmlPreviewShell,
  previewLocation,
  type HtmlFrameSource,
  type HtmlPresentation,
  type HtmlDocumentLoader
} from './html-preview-document.js';
const props = defineProps<{
  path: string;
  load: HtmlDocumentLoader;
  standalone?: boolean;
  inFileWindow?: boolean;
  hidden?: boolean;
  download?: ((path: string) => Promise<void>) | undefined;
  errorMessage?: ((error: unknown, path: string) => string) | undefined;
}>();
const emit = defineEmits<{ presentation: [value: HtmlPresentation]; close: [] }>();
const surface = ref<HTMLElement>();
const downloading = ref(false);
function closeFilePreview(event: KeyboardEvent) {
  if (!props.inFileWindow || event.defaultPrevented || event.isComposing || menu.value) return;
  event.stopPropagation();
  emit('close');
}
function openExternal(url: string) {
  const site = new URL(url);
  site.hash = encodeURIComponent(current.value.hash);
  openSitePreview(site);
}
async function downloadCurrent() {
  if (!props.download || downloading.value) return;
  downloading.value = true;
  try {
    await props.download(current.value.path);
  } finally {
    downloading.value = false;
  }
}
const fullscreen = typeof document !== 'undefined' && document.fullscreenEnabled;
const page = shallowRef<HtmlFrameSource>();
const loading = ref(false),
  failure = shallowRef<unknown>();
const menu = shallowRef<{
  contextId: number;
  anchor: DOMRect;
  text: string;
  paste: boolean;
  keyboard: boolean;
}>();
const entries = shallowRef([{ path: props.path, search: '', hash: '' }]);
const index = ref(0);
const current = computed(() => entries.value[index.value]!);
const history = computed(() => ({
  back: index.value > 0,
  forward: index.value + 1 < entries.value.length
}));
let task: AbortController | undefined;
let port: MessagePort | undefined;

function present(title = '') {
  emit('presentation', {
    label: title.trim() || current.value.path.split('/').pop()!,
    loading: loading.value,
    imageUrl: page.value?.icon
  });
}
// Permission prompts can outlive their menu, even when the frame stays mounted.
let pendingPaste: number | undefined;
function dismiss() {
  menu.value = undefined;
  pendingPaste = undefined;
}
watch(() => props.hidden, dismiss);
function disconnect() {
  port?.close();
  port = undefined;
  dismiss();
}
onBeforeUnmount(() => {
  task?.abort();
  disconnect();
});
function failLoad(error: unknown) {
  page.value = undefined;
  failure.value = error;
  loading.value = false;
  present();
}
async function reload() {
  task?.abort();
  disconnect();
  const controller = new AbortController();
  task = controller;
  loading.value = true;
  // Drop an unfinished replacement; the frame retains its last loaded page.
  page.value = undefined;
  failure.value = undefined;
  present();
  try {
    const next = await props.load(current.value.path, controller.signal);
    if (controller.signal.aborted) return;
    if ('url' in next) {
      const site = new URL(next.url, location.href);
      const ticket = site.searchParams.get('__mar_preview');
      site.search = current.value.search;
      site.searchParams.delete('__mar_preview');
      if (ticket) site.searchParams.set('__mar_preview', ticket);
      page.value = { url: site.href };
    } else {
      page.value = { document: htmlPreviewShell(next, current.value.path), icon: next.icon };
    }
  } catch (error) {
    if (!controller.signal.aborted) failLoad(error);
  }
}
function activateEntry() {
  if (current.value.path !== props.path || current.value.search || current.value.hash) move(0);
}
defineExpose({ activateEntry, reload });
function move(next: number) {
  if (!entries.value[next]) return;
  dismiss();
  const previous = current.value;
  index.value = next;
  if (port && previous.path === current.value.path && previous.search === current.value.search)
    scroll();
  else void reload();
}
function traverse(direction: 'back' | 'forward') {
  move(index.value + (direction === 'back' ? -1 : 1));
}
function scroll() {
  port?.postMessage({ type: 'scroll', value: current.value.hash });
}
function navigate(href: string) {
  const from = current.value;
  const destination = previewLocation(from.path, href, from.search);
  if (!destination || !isHtmlFile(destination.path)) return;
  // Only URL-backed sites have a document query. Keep inline anchor navigation local.
  if (!page.value || !('url' in page.value)) destination.search = '';
  if (
    from.path === destination.path &&
    from.search === destination.search &&
    destination.hash === from.hash
  )
    return scroll();
  entries.value = [...entries.value.slice(0, index.value + 1), destination];
  move(index.value + 1);
}
function loaded(element: HTMLIFrameElement) {
  if (!page.value) return;
  // A missing index on a cross-origin window throws instead of returning undefined.
  const shell = element.contentWindow;
  if (!shell?.length) {
    const body = element.contentDocument?.body?.textContent;
    if (body?.startsWith('{')) {
      try {
        return failLoad(apiErrorFromResponse(JSON.parse(body), 500));
      } catch {
        /* A non-API document is not a usable preview. */
      }
    }
    return failLoad(new Error('FILE_PREVIEW_UNAVAILABLE'));
  }
  const child = shell.frames[0]!;
  disconnect();
  const channel = new MessageChannel();
  port = channel.port1;
  port.onmessage = ({ data }) => {
    if (port !== channel.port1 || !data) return;
    const { type, value } = data;
    if (
      type === 'icon' &&
      page.value &&
      'url' in page.value &&
      typeof value === 'string' &&
      value.startsWith('data:image/') &&
      value.length <= 65536
    )
      page.value.icon = value;
    if (type === 'title' && typeof value === 'string') present(value.slice(0, 256));
    if (type === 'navigate' && typeof value === 'string') void navigate(value);
    if (type === 'dismiss') dismiss();
    if (type === 'close' && (props.standalone || props.inFileWindow)) emit('close');
    if (
      type === 'menu' &&
      !props.hidden &&
      value &&
      Number.isSafeInteger(value.contextId) &&
      Number.isFinite(value.x) &&
      Number.isFinite(value.y) &&
      typeof value.text === 'string'
    ) {
      pendingPaste = undefined;
      const box = element.getBoundingClientRect();
      menu.value = {
        contextId: value.contextId,
        anchor: new DOMRect(box.left + value.x, box.top + value.y),
        text: value.text,
        paste: value.paste === true,
        keyboard: value.keyboard === true
      };
    }
  };
  // Opaque sandbox has no target origin. Transfer only a fresh capability to
  // this document; never transfer credentials or accept global window messages.
  child.postMessage('mar-html-preview', '*', [channel.port2]);
  loading.value = false;
  present();
  scroll();
}
async function command(action: string) {
  const context = menu.value;
  menu.value = undefined;
  const destination = port;
  if (!context || !destination) return;
  if (action === 'back' || action === 'forward') return traverse(action);
  if (action === 'reload') return reload();
  try {
    if (action === 'copy' && context.text) await navigator.clipboard.writeText(context.text);
    if (action === 'paste' && context.paste) {
      pendingPaste = context.contextId;
      const value = await navigator.clipboard.readText();
      if (port !== destination || pendingPaste !== context.contextId) return;
      pendingPaste = undefined;
      destination.postMessage({ type: 'paste', contextId: context.contextId, value });
    }
  } catch {
    showMessage(
      t(action === 'copy' ? 'browser.copyFailed' : 'browser.contextPasteFailed'),
      'error'
    );
  }
}
async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await surface.value?.requestFullscreen();
  } catch {
    showMessage(t('browser.fullscreenUnavailable'), 'warning');
  }
}
void reload();
</script>
<template>
  <section
    ref="surface"
    class="html-browser"
    :class="{ standalone, 'in-file-window': inFileWindow }"
    @keydown.esc="closeFilePreview"
  >
    <HtmlPreviewToolbar
      :path="current.path"
      :history="history"
      :loading="loading"
      @traverse="traverse"
      @reload="reload"
    >
      <MarButton
        v-if="download"
        class="mar-icon-action"
        text
        circle
        icon="download"
        :loading="downloading"
        :disabled="loading || !!failure"
        :aria-label="t('generated.filePreviewDialog.downloadFile')"
        v-tooltip="t('generated.filePreviewDialog.downloadFile')"
        @click="downloadCurrent"
      />
      <MarButton
        v-if="page && 'url' in page"
        class="mar-icon-action"
        text
        circle
        icon="external-link"
        :disabled="loading"
        :aria-label="t('htmlPreview.external')"
        v-tooltip="t('htmlPreview.external')"
        @click="openExternal(page.url)"
      />
      <MarButton
        v-if="standalone && fullscreen"
        class="mar-icon-action"
        text
        circle
        icon="fullscreen"
        :aria-label="t('browser.fullscreen')"
        v-tooltip="t('browser.fullscreen')"
        @click="toggleFullscreen"
      />
      <MarButton
        v-if="inFileWindow"
        class="mar-icon-action"
        text
        circle
        icon="close"
        :aria-label="t('generated.filePreviewDialog.closePreview')"
        v-tooltip="t('generated.filePreviewDialog.closePreview')"
        @click="emit('close')"
      />
    </HtmlPreviewToolbar>
    <p
      v-if="failure"
      role="alert"
      class="html-browser-error"
      :class="{ 'standalone-error': standalone }"
    >
      {{ errorMessage ? errorMessage(failure, current.path) : t('browser.previewUnavailable') }}
    </p>
    <HtmlPreviewFrame
      v-else
      :source="page"
      :loading="loading"
      :title="current.path"
      @load="loaded"
    />
    <BrowserContextMenu
      v-if="menu"
      :key="menu.contextId"
      :options="{ copy: !!menu.text, paste: menu.paste }"
      :anchor="menu.anchor"
      :keyboard="menu.keyboard"
      :can-open-tab="false"
      :can-go-back="history.back"
      :can-go-forward="history.forward"
      @command="command"
      @close="menu = undefined"
    />
  </section>
</template>
<style scoped>
.html-browser {
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  background: var(--mar-ui-bg-panel);
}
.in-file-window {
  position: fixed;
  inset: 0;
  z-index: 50;
}
.standalone {
  align-self: stretch;
  background: white;
}
.standalone :deep(header) {
  background: #f6f8fa;
  color: #57606a;
  padding: 0.6rem 1rem;
  border-bottom: 1px solid #d0d7de;
}
.standalone :deep(.mar-icon-action) {
  color: var(--mar-text-secondary);
}
.standalone :deep(.html-browser-file-name) {
  color: inherit;
}
.standalone :deep(.html-preview-body) {
  background: white;
}
[role='alert'] {
  margin: 0.5rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--mar-color-warning-text);
}
.standalone-error {
  color: var(--mar-color-danger-text);
}
</style>

<script setup lang="ts">
import { MarOption, MarSelect } from '@myagentroam/mar-ui/select';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarButton } from '@myagentroam/mar-ui/button';
import { publicErrorMessage } from '@myagentroam/protocol';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { translate } from '../../service/locale-preference-service.js';
import {
  createStandaloneRemoteDesktopService,
  type StandaloneDesktopDiscovery
} from '../../service/standalone-remote-desktop-service.js';
import { remoteDesktopViewport } from '../../service/remote-desktop-viewport.js';
import { remoteDesktopEncodings } from '../../service/remote-desktop-encodings.js';
import { createRemoteDesktopStatistics } from '../../service/remote-desktop-statistics.js';
import RemoteDesktopKeys from './RemoteDesktopKeys.vue';
import { createVncClient, type VncClient, type VncKey } from '../../service/vnc-client.js';
import { ApiError } from '../../util/api-error.js';
import { errorMessage } from '../../util/error-presentation.js';
import { MarIcon } from '@myagentroam/mar-ui/icons';

const props = defineProps<{ readonly nodeId: string }>();
type Mode = 'VIEW' | 'CONTROL';
type Attachment = Awaited<
  ReturnType<ReturnType<typeof createStandaloneRemoteDesktopService>['select']>
>;
const discovery = shallowRef<StandaloneDesktopDiscovery>();
const mode = ref<Mode>('VIEW');
const quality = ref(6);
const screenId = ref<string>();
const displayOptions = computed(
  () =>
    discovery.value?.description.selectableDisplays ?? discovery.value?.description.displays ?? []
);
const state = ref<'connecting' | 'ready' | 'hidden' | 'error'>('connecting');
const errorCode = ref<string>();
const remoteError = shallowRef<ApiError>();
const pasteError = ref(false);
const softKeyboardOpen = ref(false);
const softText = ref('');
const textFailed = ref(false);
const stage = ref<HTMLElement>();
const target = ref<HTMLElement>();
const renderKey = ref(0);
const statistics = shallowRef<ReturnType<typeof createRemoteDesktopStatistics>>();
const metrics = computed(() => statistics.value?.value.value);
const stageSize = ref({ width: 1, height: 1 });
const viewport = computed(() =>
  discovery.value
    ? remoteDesktopViewport(
        discovery.value.description,
        screenId.value || undefined,
        stageSize.value
      )
    : undefined
);
const errorText = computed(() => {
  const code = errorCode.value ?? 'DESKTOP_UNAVAILABLE';
  const summary =
    code === 'UNAUTHENTICATED'
      ? translate('remoteDesktop.signIn')
      : code === 'NODE_ACCESS_DENIED' || code === 'DESKTOP_NOT_AUTHORIZED'
        ? translate('remoteDesktop.notAuthorized')
        : code === 'DESKTOP_CONTROL_UNAVAILABLE'
          ? translate('remoteDesktop.unknownCleanup')
          : undefined;
  return errorMessage(remoteError.value ?? new ApiError(code, publicErrorMessage(code)), summary);
});
let service: ReturnType<typeof createStandaloneRemoteDesktopService> | undefined;
let attachment: Attachment | undefined;
let rfb: VncClient | undefined;
let opening: AbortController | undefined;
let observer: ResizeObserver | undefined;
let generation = 0;
let inputRevision = 0;
let disposed = false;
let connectionClosed = false;

function codeOf(error: unknown): string {
  if (typeof error === 'string') return error;
  return error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : 'DESKTOP_UNAVAILABLE';
}
function apiErrorOf(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  const code = codeOf(error);
  const message =
    error instanceof Error && error.message.trim().length > 0
      ? error.message
      : publicErrorMessage(code);
  return new ApiError(code, message);
}
function detachDisplay(): void {
  ++inputRevision;
  statistics.value?.close();
  statistics.value = undefined;
  softText.value = '';
  softKeyboardOpen.value = false;
  textFailed.value = false;
  const previous = rfb;
  rfb = undefined;
  if (previous) {
    try {
      previous.setViewOnly(true);
    } catch {
      // A closed input channel cannot flush held keys. Disconnect for backend cleanup.
    }
    previous.disconnect();
  }
}
function failed(error: unknown, token: number): void {
  if (disposed || token !== generation) return;
  remoteError.value = apiErrorOf(error);
  errorCode.value = remoteError.value.code;
  state.value = 'error';
  detachDisplay();
}

async function connect(): Promise<void> {
  if (!service || !discovery.value || disposed || document.hidden) return;
  const authorizationMode = discovery.value.capability.supportsControl ? 'CONTROL' : 'VIEW';
  const token = ++generation;
  opening?.abort();
  const controller = new AbortController();
  opening = controller;
  mode.value = 'VIEW';
  pasteError.value = false;
  errorCode.value = undefined;
  remoteError.value = undefined;
  state.value = 'connecting';
  // The owner fences the previous attachment synchronously before opening the replacement.
  const pending = service.select({
    discovery: discovery.value,
    mode: authorizationMode,
    signal: controller.signal,
    onDisconnected: (code) => failed(code, token)
  });
  attachment = undefined;
  detachDisplay();
  try {
    const next = await pending;
    if (disposed || token !== generation || controller.signal.aborted) {
      await next.close();
      return;
    }
    attachment = next;
    renderKey.value++;
    await nextTick();
    if (!target.value || token !== generation || controller.signal.aborted) {
      await next.close();
      return;
    }
    const client = createVncClient(target.value, next.channel, {
      scaleViewport: true,
      allowedEncodings: remoteDesktopEncodings(authorizationMode)
    });
    rfb = client;
    statistics.value = createRemoteDesktopStatistics({
      frames: client,
      channel: next.channel,
      path: next.path,
      controlRoundTripMs: () => next.controlRoundTripMs
    });
    client.setQuality(quality.value);
    client.onFirstPixels(() => {
      if (disposed || token !== generation || rfb !== client) return;
      next.ready();
      if (disposed || token !== generation || rfb !== client) return;
      state.value = 'ready';
    });
    client.onDisconnect(() => {
      if (disposed || token !== generation || rfb !== client) return;
      void next.close();
      failed('DESKTOP_UNAVAILABLE', token);
    });
  } catch (error) {
    if (token === generation && !disposed) failed(error, token);
  } finally {
    if (opening === controller) opening = undefined;
  }
}

async function discoverAndConnect(displayId?: string): Promise<void> {
  if (!service || disposed || document.hidden) return;
  if (connectionClosed || errorCode.value === 'DESKTOP_CONTROL_UNAVAILABLE') {
    location.reload();
    return;
  }
  const token = ++generation;
  opening?.abort();
  const controller = new AbortController();
  opening = controller;
  mode.value = 'VIEW';
  state.value = 'connecting';
  errorCode.value = undefined;
  remoteError.value = undefined;
  detachDisplay();
  try {
    const snapshot = await service.discover(controller.signal, displayId);
    if (disposed || token !== generation || controller.signal.aborted) return;
    discovery.value = snapshot;
    screenId.value = snapshot.description.displays.find((display) => display.primary)?.displayId;
    await connect();
  } catch (error) {
    if (token === generation && !disposed) failed(error, token);
  } finally {
    if (opening === controller) opening = undefined;
  }
}

function changeScreen(displayId: string): void {
  if (discovery.value?.description.selectableDisplays) void discoverAndConnect(displayId);
}

function displayName(name: string): string {
  const device = /^\\\\\.\\DISPLAY(\d+)$/iu.exec(name);
  return device ? translate('remoteDesktop.displayName', { number: device[1]! }) : name;
}

function dataRate(bytes: number | undefined): string {
  if (bytes === undefined) return '-';
  if (bytes < 1024) return `${Math.round(bytes)} B/s`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB/s`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB/s`;
}

function setInputMode(nextMode: Mode): void {
  if (
    disposed ||
    !rfb ||
    state.value !== 'ready' ||
    document.hidden ||
    nextMode === mode.value ||
    (nextMode === 'CONTROL' && !discovery.value?.capability.supportsControl)
  )
    return;
  ++inputRevision;
  mode.value = nextMode;
  const client = rfb;
  try {
    client.setViewOnly(nextMode === 'VIEW');
  } catch {
    failInput(client);
    return;
  }
  pasteError.value = false;
  softKeyboardOpen.value = false;
  softText.value = '';
  textFailed.value = false;
}
function stopActivity(): void {
  if (disposed) return;
  ++generation;
  opening?.abort();
  opening = undefined;
  const previous = attachment;
  attachment = undefined;
  mode.value = 'VIEW';
  state.value = 'hidden';
  const closing = previous?.close();
  detachDisplay();
  if (closing)
    void closing.then((settled) => {
      if (!settled && !disposed && state.value === 'hidden') {
        errorCode.value = 'DESKTOP_CONTROL_UNAVAILABLE';
        remoteError.value = new ApiError(
          'DESKTOP_CONTROL_UNAVAILABLE',
          publicErrorMessage('DESKTOP_CONTROL_UNAVAILABLE')
        );
        state.value = 'error';
      }
    });
}
function releaseCanvasInput(): void {
  // Flush keys still held when focus leaves the canvas, without changing control intent.
  if (!rfb || mode.value !== 'CONTROL' || state.value !== 'ready') return;
  const client = rfb;
  try {
    client.setViewOnly(true);
    if (rfb === client && mode.value === 'CONTROL') client.setViewOnly(false);
  } catch {
    failInput(client);
  }
}
function releaseControl(): void {
  setInputMode('VIEW');
}
function changeQuality(): void {
  rfb?.setQuality(quality.value);
}
function visibilityChanged(): void {
  if (document.hidden) stopActivity();
}
async function paste(): Promise<void> {
  const token = inputRevision;
  const client = rfb;
  if (!client || mode.value !== 'CONTROL' || state.value !== 'ready') return;
  try {
    const text = await navigator.clipboard.readText();
    if (
      token !== inputRevision ||
      rfb !== client ||
      mode.value !== 'CONTROL' ||
      document.hidden ||
      !document.hasFocus()
    )
      return;
    client.pasteText(text);
    pasteError.value = false;
  } catch {
    if (token === inputRevision && rfb === client) pasteError.value = true;
  }
}
function sendSoftText(): void {
  if (mode.value !== 'CONTROL' || state.value !== 'ready' || document.hidden || !rfb) return;
  if (rfb.sendText(softText.value)) {
    softText.value = '';
    textFailed.value = false;
  } else textFailed.value = true;
}
function sendSoftKeys(keys: readonly VncKey[]): void {
  const client = rfb;
  if (!client || mode.value !== 'CONTROL' || state.value !== 'ready' || document.hidden) return;
  try {
    client.sendKeys(keys);
  } catch {
    failInput(client);
  }
}
function failInput(client: VncClient): void {
  if (rfb !== client) return;
  const previous = attachment;
  try {
    failed('DESKTOP_TRANSPORT_ERROR', generation);
  } finally {
    void previous?.close();
  }
}
function resizeStage(): void {
  if (!stage.value) return;
  stageSize.value = {
    width: Math.max(1, stage.value.clientWidth),
    height: Math.max(1, stage.value.clientHeight)
  };
}
onMounted(() => {
  observer = new ResizeObserver(resizeStage);
  if (stage.value) observer.observe(stage.value);
  resizeStage();
  window.addEventListener('blur', releaseControl);
  document.addEventListener('visibilitychange', visibilityChanged);
  service = createStandaloneRemoteDesktopService({
    nodeId: props.nodeId,
    onDisconnected: (code) => {
      connectionClosed = true;
      failed(code, generation);
    }
  });
  if (document.hidden) state.value = 'hidden';
  else void discoverAndConnect();
});
onBeforeUnmount(() => {
  disposed = true;
  ++generation;
  opening?.abort();
  observer?.disconnect();
  window.removeEventListener('blur', releaseControl);
  document.removeEventListener('visibilitychange', visibilityChanged);
  detachDisplay();
  void service?.close();
});
</script>

<template>
  <main class="remote-desktop-page">
    <header class="remote-desktop-toolbar">
      <div class="remote-desktop-title">
        <MarIcon name="desktop" />
        <strong>{{ translate('remoteDesktop.title') }}</strong>
        <span
          v-if="discovery?.nodeName"
          v-tooltip="{ content: discovery.nodeName, touch: true, overflowOnly: true }"
          class="remote-desktop-node"
          data-testid="desktop-node-name"
          >{{ discovery.nodeName }}</span
        >
        <span v-if="state === 'ready'" class="remote-desktop-mode" role="status">
          <MarIcon :name="mode === 'CONTROL' ? 'keyboard' : 'view'" />
          {{
            translate(mode === 'CONTROL' ? 'remoteDesktop.controlActive' : 'remoteDesktop.viewing')
          }}
        </span>
      </div>
      <div class="remote-desktop-actions">
        <div class="remote-desktop-selectors">
          <MarSelect
            v-model="quality"
            :aria-label="translate('remoteDesktop.quality')"
            class="remote-screen-select"
            data-testid="desktop-quality"
            @change="changeQuality"
          >
            <MarOption :value="3" :label="translate('remoteDesktop.qualityLow')" />
            <MarOption :value="6" :label="translate('remoteDesktop.qualityMedium')" />
            <MarOption :value="9" :label="translate('remoteDesktop.qualityHigh')" />
          </MarSelect>
          <MarSelect
            v-if="discovery"
            v-model="screenId"
            :aria-label="translate('remoteDesktop.screens')"
            class="remote-screen-select"
            data-testid="desktop-screen"
            :disabled="
              state === 'connecting' ||
              state === 'hidden' ||
              errorCode === 'DESKTOP_CONTROL_UNAVAILABLE'
            "
            @change="changeScreen"
          >
            <MarOption
              v-for="display in displayOptions"
              :key="display.displayId"
              :value="display.displayId"
              :label="
                display.primary
                  ? translate('remoteDesktop.primary', { name: displayName(display.name) })
                  : displayName(display.name)
              "
            />
          </MarSelect>
        </div>
        <div class="remote-desktop-input-actions">
          <MarButton
            v-if="mode === 'CONTROL'"
            data-testid="desktop-view"
            @click="setInputMode('VIEW')"
            >{{ translate('remoteDesktop.viewing') }}</MarButton
          >
          <MarButton
            v-else
            data-testid="desktop-control"
            :disabled="!discovery?.capability.supportsControl || state !== 'ready'"
            @click="setInputMode('CONTROL')"
            >{{ translate('remoteDesktop.controlling') }}</MarButton
          >
          <MarButton
            v-if="mode === 'CONTROL'"
            :disabled="state !== 'ready'"
            :aria-expanded="softKeyboardOpen"
            data-testid="desktop-keyboard"
            @click="softKeyboardOpen = !softKeyboardOpen"
            >{{ translate('remoteDesktop.keyboard') }}</MarButton
          >
          <MarButton
            :disabled="
              mode !== 'CONTROL' || state !== 'ready' || !discovery?.capability.supportsUnicodePaste
            "
            data-testid="desktop-paste"
            @click="paste"
            >{{ translate('remoteDesktop.paste') }}</MarButton
          >
        </div>
      </div>
    </header>
    <div v-if="softKeyboardOpen && mode === 'CONTROL'" class="remote-desktop-keyboard">
      <RemoteDesktopKeys
        v-if="discovery"
        :backend="discovery.capability.backend"
        @send="sendSoftKeys"
      />
      <MarInput
        v-model="softText"
        :aria-label="translate('remoteDesktop.keyboardInput')"
        :placeholder="translate('remoteDesktop.keyboardInput')"
        maxlength="256"
        data-testid="desktop-soft-text"
      />
      <MarButton data-testid="desktop-send-text" :disabled="!softText" @click="sendSoftText">{{
        translate('remoteDesktop.sendText')
      }}</MarButton>
      <MarButton
        data-testid="desktop-enter"
        @click="sendSoftKeys([{ keysym: 0xff0d, code: 'Enter' }])"
        >{{ translate('remoteDesktop.enter') }}</MarButton
      >
      <MarButton
        data-testid="desktop-backspace"
        @click="sendSoftKeys([{ keysym: 0xff08, code: 'Backspace' }])"
        >{{ translate('remoteDesktop.backspace') }}</MarButton
      >
      <span v-if="textFailed" role="alert">{{ translate('remoteDesktop.textFailed') }}</span>
    </div>
    <div ref="stage" class="remote-desktop-stage">
      <div
        v-if="viewport"
        data-testid="desktop-frame"
        class="remote-desktop-frame"
        :style="{ width: `${viewport.width}px`, height: `${viewport.height}px` }"
      >
        <div
          :key="renderKey"
          ref="target"
          @focusout="releaseCanvasInput"
          class="remote-desktop-target"
          :class="{ 'is-interactive': mode === 'CONTROL' && state === 'ready' }"
          :style="{
            width: `${viewport.framebufferWidth}px`,
            height: `${viewport.framebufferHeight}px`,
            left: `${viewport.left}px`,
            top: `${viewport.top}px`
          }"
        />
      </div>
      <div
        v-if="state === 'ready' && mode === 'VIEW' && discovery?.capability.supportsControl"
        class="remote-desktop-control-prompt"
      >
        <MarButton data-testid="desktop-control-prompt" @click="setInputMode('CONTROL')">{{
          translate('remoteDesktop.controlling')
        }}</MarButton>
      </div>
      <div v-if="state !== 'ready'" class="remote-desktop-overlay" role="status">
        <p class="remote-desktop-status-line" :class="{ 'is-connecting': state === 'connecting' }">
          <MarIcon v-if="state === 'connecting'" name="loading-action" />
          <span :class="{ 'remote-desktop-error-text': state === 'error' }">{{
            state === 'connecting'
              ? translate('remoteDesktop.connecting')
              : state === 'hidden'
                ? translate('remoteDesktop.hidden')
                : errorText
          }}</span>
        </p>
        <MarButton v-if="state === 'hidden' || state === 'error'" @click="discoverAndConnect()">{{
          translate('remoteDesktop.retry')
        }}</MarButton>
        <MarButton v-if="errorCode === 'UNAUTHENTICATED'" tag="a" href="/console">{{
          translate('remoteDesktop.openWorkbench')
        }}</MarButton>
      </div>
    </div>
    <footer
      v-if="state === 'connecting' || (state === 'ready' && metrics)"
      :class="{ 'is-pending': state === 'connecting' }"
      v-tooltip="translate('remoteDesktop.statisticsHint')"
      class="remote-desktop-statistics"
      :aria-label="translate('remoteDesktop.statistics')"
      data-testid="desktop-statistics"
    >
      <span
        >{{ translate('remoteDesktop.connection') }}:
        <strong class="remote-desktop-path">{{
          translate(metrics?.path === 'direct' ? 'remoteDesktop.direct' : 'remoteDesktop.relay')
        }}</strong>
      </span>
      <span
        >{{ translate('remoteDesktop.latency') }}:
        <strong class="remote-desktop-latency">{{
          metrics?.controlRoundTripMs === undefined
            ? '-'
            : `${Math.round(metrics.controlRoundTripMs)} ms`
        }}</strong>
      </span>
      <span
        >{{ translate('remoteDesktop.frameRate') }}:
        <strong class="remote-desktop-fps"
          >{{ metrics?.framesPerSecond?.toFixed(1) ?? '-' }} FPS</strong
        >
      </span>
      <span
        >{{ translate('remoteDesktop.receiving') }}:
        <strong class="remote-desktop-rate">{{ dataRate(metrics?.receivedBytesPerSecond) }}</strong>
      </span>
      <span
        >{{ translate('remoteDesktop.sending') }}:
        <strong class="remote-desktop-rate">{{ dataRate(metrics?.sentBytesPerSecond) }}</strong>
      </span>
    </footer>
    <p v-if="pasteError" class="remote-desktop-message" role="alert">
      {{ translate('remoteDesktop.pasteFailed') }}
    </p>
  </main>
</template>

<style scoped>
.remote-desktop-page {
  display: flex;
  flex-direction: column;
  height: 100dvh;
  min-height: 0;
  background: var(--mar-bg-page);
  color: var(--mar-text-primary);
}
.remote-desktop-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem 0.75rem;
  flex-wrap: wrap;
  padding: 10px 16px;
  border-bottom: 1px solid var(--mar-border-subtle);
  background: var(--mar-bg-panel);
}
.remote-desktop-statistics {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem 1rem;
  flex-shrink: 0;
  padding: 6px 16px;
  border-top: 1px solid var(--mar-border-subtle);
  background: var(--mar-bg-panel);
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  font-variant-numeric: tabular-nums;
}
/* Reserve the wrapped footer before the first frame so the stage center stays put. */
.remote-desktop-statistics.is-pending {
  visibility: hidden;
}
.remote-desktop-statistics span {
  white-space: nowrap;
}
.remote-desktop-statistics strong {
  color: var(--mar-text-primary);
  font-weight: 500;
  display: inline-block;
}
.remote-desktop-latency {
  min-width: 6ch;
}
.remote-desktop-fps {
  min-width: 8ch;
}
.remote-desktop-path,
.remote-desktop-rate {
  min-width: 10ch;
}
.remote-desktop-title {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
  flex: 1 1 15rem;
}
.remote-desktop-title > .mar-icon {
  font-size: 1.125rem;
  flex: none;
}
.remote-desktop-title strong {
  flex: none;
  font-size: var(--mar-font-size-title);
  font-weight: 600;
}
.remote-desktop-node {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--mar-text-secondary);
}
.remote-desktop-mode {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 0.25rem;
  border-inline-start: 1px solid var(--mar-border-default);
  padding-inline-start: 0.5rem;
  font-size: var(--mar-font-size-detail);
  font-weight: 500;
}
.remote-desktop-actions,
.remote-desktop-input-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.remote-desktop-actions {
  flex: 2 1 32rem;
}
.remote-desktop-selectors {
  display: flex;
  flex: 1 1 16rem;
  min-width: 0;
  gap: 0.5rem;
}
.remote-desktop-actions :deep(.mar-ui-button + .mar-ui-button) {
  margin-left: 0;
}
.remote-desktop-keyboard {
  max-height: 40dvh;
  overflow-y: auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 16px;
  flex-wrap: wrap;
  border-bottom: 1px solid var(--mar-border-subtle);
  background: var(--mar-bg-chrome);
}
.remote-desktop-keyboard :deep(.mar-ui-input) {
  flex: 1 1 12rem;
}
.remote-desktop-keyboard :deep(.mar-ui-button + .mar-ui-button) {
  margin-left: 0;
}
.remote-screen-select {
  flex: 1;
  min-width: 0;
}
.remote-screen-select + .remote-screen-select {
  flex-grow: 1.25;
}
.remote-desktop-stage {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background: var(--mar-bg-chrome);
}
.remote-desktop-frame {
  position: relative;
  overflow: hidden;
  flex: none;
}
.remote-desktop-target {
  position: absolute;
  pointer-events: none;
}
.remote-desktop-target.is-interactive {
  pointer-events: auto;
}
.remote-desktop-status-line {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 0;
  max-width: 100%;
  overflow: auto;
  margin: 0;
  padding: 0.625rem 0.875rem;
  border-radius: var(--mar-radius-control);
  background: var(--mar-overlay-surface);
  color: var(--mar-text-primary);
}
.remote-desktop-status-line.is-connecting {
  box-sizing: border-box;
  min-height: var(--mar-compact-control-size);
  padding: 0.125rem 0.625rem;
  gap: 0.375rem;
  font-size: var(--mar-font-size-control);
  font-weight: 500;
  line-height: 1.35;
}
.remote-desktop-status-line.is-connecting .mar-icon {
  flex: none;
  display: block;
}
.remote-desktop-error-text {
  min-width: 0;
  max-width: 100%;
  align-self: flex-start;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  user-select: text;
  text-align: left;
}
.remote-desktop-control-prompt {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  pointer-events: none;
}
.remote-desktop-control-prompt :deep(.mar-ui-button) {
  --mar-ui-button-bg: color-mix(in srgb, var(--mar-bg-panel) 70%, transparent);
  --mar-ui-button-fg: var(--mar-text-primary);
  --mar-ui-button-hover-bg: var(--mar-overlay-surface);
  --mar-ui-button-active-bg: color-mix(
    in srgb,
    var(--mar-overlay-surface) 88%,
    var(--mar-text-primary)
  );
  box-shadow: 0 2px 6px var(--mar-shadow-soft);
  pointer-events: auto;
}
.remote-desktop-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
  background: var(--mar-overlay-scrim);
}
.remote-desktop-message {
  margin: 8px 16px;
  color: var(--mar-control-color-danger);
}
@media (min-width: 768px) {
  .remote-desktop-actions {
    flex: 0 1 auto;
    margin-inline-start: auto;
  }
  .remote-desktop-selectors {
    flex: none;
    width: 18rem;
    max-width: 100%;
  }
}
@media (max-width: 767px) {
  .remote-desktop-keyboard {
    padding-inline: 0.75rem;
  }
  .remote-desktop-keyboard :deep(.mar-ui-input) {
    flex-basis: 100%;
  }
  .remote-desktop-toolbar {
    padding: 0.5rem 0.75rem;
  }
  .remote-desktop-title {
    gap: 0.375rem;
  }
  .remote-desktop-input-actions {
    gap: 0.25rem;
    flex-wrap: nowrap;
  }
  .remote-desktop-input-actions :deep(.mar-ui-button) {
    padding-inline: 0.25rem;
    white-space: normal;
    line-height: 1.2;
    min-width: 0;
  }
  .remote-desktop-actions {
    flex-basis: 100%;
  }
  .remote-desktop-statistics {
    gap: 0.25rem 0.75rem;
    padding-inline: 0.75rem;
  }
}
</style>

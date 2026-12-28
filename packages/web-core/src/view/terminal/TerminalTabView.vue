<script setup lang="ts">
import { desktopHost } from '../../service/desktop-host.js';
import {
  MarDropdown,
  MarDropdownItem,
  MarDropdownMenu,
  type MarDropdownInstance
} from '@myagentroam/mar-ui/dropdown';
import type { MessageType } from '../../model/message-feedback.js';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { translate } from '../../service/locale-preference-service.js';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal, type ITheme } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { TERMINAL_COLOR_FIELDS, TERMINAL_COLOR_TOKENS } from '../../model/terminal-theme.js';
import { createTerminalService } from '../../service/terminal-service.js';
import { consoleKeyboardShortcutService } from '../../service/console-keyboard-shortcut-service.js';
import { themePreferenceService } from '../../service/theme-preference-service.js';
import type { OpenWorkbenchNodeStream } from '../../service/workbench-node-connection-service.js';
import { preventNativeContextMenu } from '../../util/context-menu.js';

const props = defineProps<{
  readonly terminalId: string;
  readonly openUrl?: ((url: string, alternate: boolean) => boolean) | undefined;
  readonly nodeId: string;
  readonly openStream: OpenWorkbenchNodeStream;
  readonly workspaceId: string | undefined;
  readonly windowsConPty: boolean;
  readonly windowsBuildNumber: number | undefined;
  readonly active: boolean;
  readonly visible: boolean;
  readonly fillAvailable?: boolean;
}>();
const emit = defineEmits<{
  exited: [terminalId: string];
  notice: [message: string, type: MessageType, cause?: unknown];
}>();

const host = ref<HTMLElement>();
const { paletteRevision } = themePreferenceService();
const reconnectStatus = ref<string>();
const contextMenu = ref<{ x: number; y: number; selection: string }>();
const menu = ref<MarDropdownInstance>();
const contextMenuAnchor = {
  getBoundingClientRect: () => new DOMRect(contextMenu.value?.x, contextMenu.value?.y)
};
let unregisterContextMenuShortcut: (() => void) | undefined;
let xterm: Terminal | undefined;
let fitAddon: FitAddon | undefined;
let resizeObserver: ResizeObserver | undefined;
let resizeAnimationFrame: number | undefined;
let focusRequested = false;
let resizeSyncPending = false;
let revealing = false;
let reconnectTerminal: (() => void) | undefined;
const terminalService = createTerminalService({
  terminalId: props.terminalId,
  nodeId: props.nodeId,
  ...(props.workspaceId === undefined ? {} : { workspaceId: props.workspaceId }),
  openStream: props.openStream,
  onAttached: () => scheduleResize(true),
  onOutput: (data) => xterm?.write(data),
  onExited: () => emit('exited', props.terminalId),
  onTerminalUnavailable: () => emit('exited', props.terminalId),
  onErrorFrame: (code) => {
    if (code === 'TERMINAL_FRAME_REJECTED') reconnectTerminal?.();
    else xterm?.writeln(`\r\n[MyAgentRoam] ${code}`);
  },
  onReconnectStatus: (message) => (reconnectStatus.value = message)
});
reconnectTerminal = terminalService.reconnect;
function send(frame: object): void {
  terminalService.send(frame);
}
function asideIsMoving(element: HTMLElement): boolean {
  const aside = element.closest('.workspace-aside');
  if (!aside) return false;
  return [aside, aside.closest('.workspace-grid'), aside.closest('.workbench')].some((panel) =>
    panel
      ?.getAnimations()
      .some(
        (animation) =>
          animation.playState === 'running' && animation.effect?.getTiming().iterations !== Infinity
      )
  );
}
function resize(): void {
  const terminal = xterm;
  const addon = fitAddon;
  if (!props.active || !props.visible || terminal === undefined || addon === undefined) return;
  if (!host.value?.clientWidth || !host.value.clientHeight) return;
  // A remounted Aside can briefly be only a few columns wide even without an
  // animation. Reflowing to that width can evict scrollback before it expands.
  const size = addon.proposeDimensions();
  if (!size) return;
  if (size.cols < terminal.cols && revealing) {
    // ResizeObserver runs after animation callbacks. Allow its layout corrections
    // to paint before fitting, even when they run in the following frame.
    revealing = false;
    resizeAnimationFrame = window.requestAnimationFrame(() => {
      resizeAnimationFrame = undefined;
      scheduleResize();
    });
    return;
  }
  revealing = false;
  if (size.cols < terminal.cols && asideIsMoving(host.value)) {
    scheduleResize();
    return;
  }
  const previous = { cols: terminal.cols, rows: terminal.rows };
  addon.fit();
  const next = { cols: terminal.cols, rows: terminal.rows };
  if (!resizeSyncPending && previous.cols === next.cols && previous.rows === next.rows) return;
  send({ type: 'resize', terminalId: props.terminalId, ...next });
  resizeSyncPending = false;
}
function scheduleResize(forceSync = false): void {
  if (forceSync) resizeSyncPending = true;
  if (resizeAnimationFrame !== undefined) return;
  resizeAnimationFrame = window.requestAnimationFrame(() => {
    resizeAnimationFrame = undefined;
    resize();
  });
}
function focus(): void {
  focusRequested = true;
  void nextTick(() => {
    if (xterm === undefined || !props.active || !props.visible) return;
    xterm.focus();
    focusRequested = false;
  });
}
function closeContextMenu(): void {
  contextMenu.value = undefined;
  unregisterContextMenuShortcut?.();
  unregisterContextMenuShortcut = undefined;
}
function preventTerminalRightMouseDown(event: MouseEvent): void {
  if (event.button === 2) event.stopPropagation();
}
function openContextMenu(event: MouseEvent): void {
  if (xterm === undefined || !preventNativeContextMenu(event)) return;
  event.stopPropagation();
  closeContextMenu();
  contextMenu.value = {
    x: event.clientX,
    y: event.clientY,
    selection: xterm.getSelection()
  };
  void nextTick(() => {
    if (!menu.value) return;
    // The right button may have moved DOM focus away from xterm before the virtual menu mounts.
    xterm?.focus();
    menu.value.handleOpen();
  });
  unregisterContextMenuShortcut = consoleKeyboardShortcutService.register({
    command: 'terminal.dismissMenu',
    priority: 150,
    scope: 'terminal',
    keys: [{ key: 'Escape' }],
    when: () => contextMenu.value !== undefined,
    execute: () => {
      closeContextMenu();
      xterm?.focus();
      return 'HANDLED';
    }
  });
}
async function copySelection(): Promise<void> {
  const selection = contextMenu.value?.selection;
  closeContextMenu();
  xterm?.focus();
  if (!selection) return;
  try {
    await navigator.clipboard.writeText(selection);
  } catch {
    emit(
      'notice',
      translate(
        desktopHost()
          ? 'generated.terminalTabView.desktopCopyFailed'
          : 'generated.terminalTabView.terminalCopyFailedCheckBrowserClipboardPermissions'
      ),
      'error'
    );
  }
}
async function pasteFromClipboard(): Promise<void> {
  closeContextMenu();
  const terminal = xterm;
  if (terminal === undefined) return;
  terminal.focus();
  try {
    const text = await navigator.clipboard.readText();
    if (xterm === terminal && text !== '') terminal.paste(text);
  } catch {
    emit(
      'notice',
      translate(
        desktopHost()
          ? 'generated.terminalTabView.desktopPasteFailed'
          : 'generated.terminalTabView.terminalPasteFailedCheckClipboardPermissions'
      ),
      'error'
    );
  }
}
function clearTerminal(): void {
  closeContextMenu();
  xterm?.clear();
  xterm?.focus();
}
function terminalFontSize(): number {
  const configured = Number(
    getComputedStyle(document.documentElement).getPropertyValue('--mar-terminal-font-size').trim()
  );
  return Number.isFinite(configured) && configured > 0 ? configured : 12;
}
function readTerminalTheme(): ITheme {
  const style = getComputedStyle(document.documentElement);
  const colors: ITheme = {};
  for (const token of TERMINAL_COLOR_TOKENS) {
    colors[TERMINAL_COLOR_FIELDS[token]] = style.getPropertyValue(token).trim();
  }
  return colors;
}
// Read the applied CSS, including same-appearance edits; only the renderer options change.
watch(
  paletteRevision,
  () => {
    if (xterm) xterm.options.theme = readTerminalTheme();
  },
  { flush: 'post' }
);
onMounted(() => {
  if (host.value === undefined) return;
  xterm = new Terminal({
    allowProposedApi: true,
    cursorBlink: true,
    macOptionClickForcesSelection: true,
    fontFamily: getComputedStyle(document.documentElement)
      .getPropertyValue('--mar-font-mono')
      .trim(),
    fontSize: terminalFontSize(),
    lineHeight: 1.15,
    cols: 100,
    rows: 18,
    ...(props.windowsConPty
      ? {
          windowsPty: {
            backend: 'conpty' as const,
            ...(props.windowsBuildNumber === undefined
              ? {}
              : { buildNumber: props.windowsBuildNumber })
          }
        }
      : {}),
    theme: readTerminalTheme()
  });
  xterm.loadAddon(new Unicode11Addon());
  xterm.unicode.activeVersion = '11';
  xterm.loadAddon(
    new WebLinksAddon((event, uri) => {
      if (event.button !== 0 || xterm?.hasSelection() || xterm?.modes.mouseTrackingMode !== 'none')
        return;
      const alternate = event.ctrlKey || event.metaKey;
      if (props.openUrl?.(uri, alternate)) return;
      if (!alternate) return;
      window.open(uri, '_blank', 'noopener,noreferrer');
    })
  );
  fitAddon = new FitAddon();
  xterm.loadAddon(fitAddon);
  xterm.open(host.value);
  if (focusRequested && props.active && props.visible) {
    xterm.focus();
    focusRequested = false;
  }
  xterm.onData((data) => send({ type: 'input', terminalId: props.terminalId, data }));
  host.value.addEventListener('mousedown', preventTerminalRightMouseDown, true);
  host.value.addEventListener('contextmenu', openContextMenu, true);
  resizeObserver = new ResizeObserver(() => scheduleResize());
  resizeObserver.observe(host.value);
  resize();
  scheduleResize();
  void terminalService.attach();
});
watch(
  () => [props.active, props.visible] as const,
  ([active, visible]) => {
    if (!active || !visible) {
      revealing = true;
      closeContextMenu();
    }
    if (active && visible)
      void nextTick().then(() => {
        scheduleResize();
        if (focusRequested) focus();
      });
  }
);
defineExpose({ focus });
onBeforeUnmount(() => {
  closeContextMenu();
  terminalService.dispose();
  resizeObserver?.disconnect();
  if (resizeAnimationFrame !== undefined) window.cancelAnimationFrame(resizeAnimationFrame);
  if (host.value !== undefined) {
    host.value.removeEventListener('mousedown', preventTerminalRightMouseDown, true);
    host.value.removeEventListener('contextmenu', openContextMenu, true);
  }
  const terminal = xterm;
  xterm = undefined;
  fitAddon = undefined;
  terminal?.dispose();
});
</script>

<template>
  <div v-show="active" class="admin-terminal-body" :class="{ 'fills-available': fillAvailable }">
    <div
      ref="host"
      class="xterm-host"
      :aria-label="translate('generated.terminalTabView.terminalOutput')"
      tabindex="0"
    />
    <div v-if="reconnectStatus" class="admin-terminal-status" role="status">
      {{ reconnectStatus }}
    </div>
    <MarDropdown
      v-if="contextMenu !== undefined"
      ref="menu"
      virtual-triggering
      :virtual-ref="contextMenuAnchor"
      trigger="contextmenu"
      placement="bottom-start"
      @visible-change="!$event && closeContextMenu()"
    >
      <template #dropdown>
        <MarDropdownMenu :aria-label="translate('generated.terminalTabView.terminalOutput')">
          <MarDropdownItem :disabled="!contextMenu.selection" icon="copy" @click="copySelection">
            {{ translate('generated.terminalTabView.copy') }}
          </MarDropdownItem>
          <MarDropdownItem icon="paste" @click="pasteFromClipboard">
            {{ translate('generated.terminalTabView.paste') }}
          </MarDropdownItem>
          <MarDropdownItem divided icon="clear" @click="clearTerminal">
            {{ translate('generated.terminalTabView.clear') }}
          </MarDropdownItem>
        </MarDropdownMenu>
      </template>
    </MarDropdown>
  </div>
</template>

<style scoped>
.admin-terminal-body {
  --terminal-gutter: 4px;
  box-sizing: border-box;
  block-size: 229px;
  border-top: 1px solid var(--mar-border-subtle);
  /* Paint only the gutter here; xterm's scroll surface paints the output background. */
  box-shadow: inset 0 0 0 var(--terminal-gutter) var(--mar-terminal-background);
  overflow: hidden;
  padding: var(--terminal-gutter);
  position: relative;
}

.admin-terminal-body.fills-available {
  block-size: 100%;
  min-height: 0;
  flex: 1 1 auto;
  /* xterm handles scrollback itself; this body owns the native scroll boundary. */
  overscroll-behavior: contain;
}

.admin-terminal-status {
  position: absolute;
  inset-inline-start: 50%;
  inset-block-start: 12px;
  z-index: 2;
  transform: translateX(-50%);
  border: 1px solid var(--mar-overlay-border);
  border-radius: 6px;
  background: var(--mar-overlay-surface);
  color: var(--mar-text-primary);
  padding: 5px 10px;
  font-size: var(--mar-font-size-meta);
  pointer-events: none;
}

.xterm-host {
  display: block;
  width: 100%;
  height: 100%;
}

/* Fill any space below the last whole row without resizing the character grid. */
.xterm-host :deep(.xterm) {
  block-size: 100%;
}

.xterm-host :deep(.xterm-scrollable-element) {
  min-block-size: 100%;
}

/* xterm 6's legacy black viewport sits behind its theme-colored scroll surface. */
.xterm-host :deep(.xterm-viewport) {
  background-color: transparent;
}
</style>

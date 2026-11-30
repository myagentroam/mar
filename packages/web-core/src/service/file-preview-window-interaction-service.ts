import { fileKeys, workspaceKeys } from './console-shortcut-keys.js';
import {
  consoleKeyboardShortcutService,
  invokeConsoleShortcut,
  type ConsoleShortcutBinding,
  type ConsoleShortcutResult
} from './console-keyboard-shortcut-service.js';
import { createMobileLayerHistoryService } from './mobile-layer-history-service.js';

interface FilePreviewWindowInteractionOptions {
  isOpen(): boolean;
  root?(): HTMLElement | undefined;
  closeWindow(): boolean | Promise<boolean>;
  closeTab(): boolean | Promise<boolean>;
}

export function createFilePreviewWindowInteractionService(
  options: FilePreviewWindowInteractionOptions
) {
  let mounted = false;
  let closing = false;
  let unregisterShortcut: (() => void) | undefined;
  let unregisterEscape: (() => void) | undefined;
  const history = createMobileLayerHistoryService({
    isOpen: options.isOpen,
    close: () => requestClose(true)
  });
  const frameBindings = new Map<HTMLIFrameElement, () => void>();

  function isOwnOverlay(element: Element): boolean {
    return element === options.root?.()?.closest('.mar-ui-dialog-overlay[open]');
  }

  function hasOverlay(): boolean {
    return [...document.querySelectorAll('.mar-ui-dialog-overlay[open]')].some(
      (overlay) => !isOwnOverlay(overlay) && overlay.getClientRects().length > 0
    );
  }

  async function requestClose(all: boolean): Promise<void> {
    if (closing || !options.isOpen() || hasOverlay()) return;
    closing = true;
    try {
      const closed = await (all ? options.closeWindow() : options.closeTab());
      if (all && closed && mounted) history.dispose();
    } finally {
      closing = false;
    }
  }

  const closeBinding: ConsoleShortcutBinding = {
    command: 'filePreview.close',
    priority: 110,
    scope: 'file-preview',
    modalOwner: () => options.root?.(),
    keys: workspaceKeys.close,
    when: options.isOpen,
    execute: (event) => {
      // Foreground ownership remains in effect while confirmation is pending.
      if (!event.repeat) void requestClose(event.shiftKey);
      return 'HANDLED';
    }
  };

  function handleShortcut(event: KeyboardEvent): ConsoleShortcutResult {
    return invokeConsoleShortcut(closeBinding, event);
  }

  function isEscapeBlocked(event: KeyboardEvent): boolean {
    return (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      // The window shortcut can run in capture; let the focused menu consume Escape first.
      event.composedPath().some((target) => {
        const menu = target as Element;
        return (
          menu.nodeType === 1 &&
          menu.matches('.mar-ui-dropdown__popup:is(:popover-open, [data-open]):not([inert])')
        );
      }) ||
      // A dialog can disappear before a listener sees Escape. The original
      // propagation path still identifies a dialog after it has been removed.
      event.composedPath().some((target) => {
        const element = target as Element;
        if (element.nodeType !== 1) return false;
        if (element.matches('.mar-ui-dialog-overlay[open]')) return !isOwnOverlay(element);
        // Renderer-owned dialogs in open shadow trees are invisible to the
        // document-wide overlay query. Leave Escape to the focused child dialog.
        if (!element.matches('[role="dialog"][aria-modal="true"]:not([aria-hidden="true"])')) {
          return false;
        }
        const root = element.getRootNode();
        return root.nodeType === 11 && 'host' in root;
      }) ||
      hasOverlay()
    );
  }

  const escapeBinding: ConsoleShortcutBinding = {
    command: 'filePreview.closeWindow',
    priority: 105,
    scope: 'file-preview',
    modalOwner: () => options.root?.(),
    keys: fileKeys.dismiss,
    when: (event) => options.isOpen() && !isEscapeBlocked(event),
    execute: (event) => {
      if (!event.repeat) void requestClose(true);
      return 'HANDLED';
    }
  };

  function handleEscape(event: KeyboardEvent): void {
    if (invokeConsoleShortcut(escapeBinding, event) !== 'HANDLED') return;
    event.preventDefault();
    event.stopPropagation();
  }

  function bindFrame(frame: HTMLIFrameElement): void {
    frameBindings.get(frame)?.();
    frameBindings.delete(frame);
    let frameDocument: Document | null;
    try {
      frameDocument = frame.contentDocument;
    } catch {
      // An isolated cross-origin preview cannot expose its keyboard events.
      return;
    }
    const frameWindow = frameDocument?.defaultView;
    if (frameDocument === null || frameWindow === null || frameWindow === undefined) return;
    // Events from a same-origin preview must not fall through to its background Workspace.
    const onKeydown = (event: KeyboardEvent): void =>
      consoleKeyboardShortcutService.handle(event, 'file-preview');
    frameDocument.addEventListener('keydown', onKeydown, { capture: true });
    frameBindings.set(frame, () => {
      frameDocument.removeEventListener('keydown', onKeydown, { capture: true });
    });
  }

  function mount(): void {
    if (mounted) return;
    mounted = true;
    unregisterShortcut = consoleKeyboardShortcutService.register(closeBinding);
    unregisterEscape = consoleKeyboardShortcutService.register(escapeBinding);
    history.start();
  }

  function dispose(): void {
    if (!mounted) return;
    mounted = false;
    unregisterShortcut?.();
    unregisterShortcut = undefined;
    unregisterEscape?.();
    unregisterEscape = undefined;
    for (const unbind of frameBindings.values()) unbind();
    frameBindings.clear();
    history.dispose();
  }

  return { mount, dispose, handleShortcut, handleEscape, isEscapeBlocked, bindFrame };
}

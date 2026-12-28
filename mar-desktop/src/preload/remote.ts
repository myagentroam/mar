import './external.ts';
import './first-paint.ts';
import { installNodeAction } from './node-action.ts';
import type { DownloadStatus } from '../download-entry.ts';
import { contextBridge, ipcRenderer, webFrame } from 'electron';
import { workbench } from '../main/policy.ts';
declare const MENU_ICONS: Record<string, string>;
const prefix = '--mar-origin=';
const server = process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
const captionLabels = { 'zh-CN': '更多', 'en-US': 'More' };
// Fusing the toolbar removes page padding, not the native caption buttons above dialogs.
if (process.isMainFrame && process.platform === 'win32') {
  let sheet: string | undefined;
  let more: HTMLButtonElement | undefined;
  // A slow module can delay dom-ready after the shell is already visible. Only the
  // latest caption state may mount a button when the HTML parser reaches the body.
  let waiting: MutationObserver | undefined;
  function caption(height: number, zoom = 1, enabled = false) {
    if (sheet !== undefined) webFrame.removeInsertedCSS(sheet);
    const standalone = height === 32;
    const inset = Math.ceil(146 / zoom);
    // Keep the control outside the contained body and the draggable region.
    waiting?.disconnect();
    if (standalone && enabled && !document.body) {
      waiting = new MutationObserver(() => {
        if (document.body) caption(height, zoom, enabled);
      });
      waiting.observe(document, { childList: true, subtree: true });
    } else if (standalone && enabled) {
      if (!more) {
        more = document.createElement('button');
        more.type = 'button';
        more.className = 'mar-caption-menu';
        more.setAttribute('aria-haspopup', 'menu');
        more.setAttribute('aria-keyshortcuts', 'Alt');
        more.innerHTML = `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24">${MENU_ICONS.more}</svg>`;
        more.addEventListener('click', (event) => {
          if (event.isTrusted)
            ipcRenderer.send('desktop:menu', event.detail === 0, anchor('.mar-caption-menu'));
        });
        const button = more;
        function updateLabel() {
          const label =
            captionLabels[document.documentElement.lang.startsWith('zh') ? 'zh-CN' : 'en-US'];
          button.setAttribute('aria-label', label);
          button.title = label + ' (Alt)';
        }
        updateLabel();
        new MutationObserver(updateLabel).observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['lang']
        });
      }
      if (!more.isConnected) document.documentElement.append(more);
    } else more?.remove();
    sheet = webFrame.insertCSS(
      `
      /* Match the Web workbench's wide layout instead of its transparent frame override. */
      .desktop-frame .desktop-actions { margin-inline-end: ${height ? inset : 0}px !important; }
      .desktop-frame > .desktop-titlebar { background: var(--mar-bg-chrome) !important; }
      .desktop-frame .workbench .workbench-header { background: var(--mar-bg-panel) !important; }
      body:has(> #mar-bootstrap) { margin: 0 !important; }
      .mar-ui-dialog-overlay { --mar-ui-dialog-inset-top:${height}px !important; inset-block-start:${height}px !important; }
      ${
        standalone
          ? `html { box-sizing: border-box !important; padding-top: 32px !important; }
        html::before { content: ''; position: fixed; inset: 0 0 auto; height: 32px;
          right: ${enabled ? inset + 32 : 0}px; -webkit-app-region: drag; z-index: 2147483647; }
        html > .mar-caption-menu { all: unset !important; position: fixed !important; top: 0 !important;
          right: ${inset}px !important; width: 32px !important; height: 32px !important;
          display: grid !important; place-items: center !important; cursor: pointer !important;
          color: var(--mar-text-primary, CanvasText) !important; -webkit-app-region: no-drag !important; z-index: 2147483647 !important; }
        html > .mar-caption-menu:hover { background: color-mix(in srgb,currentColor 10%, transparent) !important; }
        html > .mar-caption-menu:focus-visible { outline: 2px solid currentColor !important; outline-offset: -3px !important; }
        body:has(> #mar-bootstrap, > #app > .console-shell) { contain: layout !important; }
        /* Console sets a full-viewport body minimum before the shell mounts. */
        body, .console-shell { height: calc(100dvh - 32px) !important; min-height: 0 !important; }
        @media (max-width: 767px) {
          html.console-ui #app:has(> .console-shell) { height: 100% !important; }
        }`
          : ''
      }
    `,
      { cssOrigin: 'user' }
    );
  }
  ipcRenderer.on('desktop:caption', (_, height: number, zoom: number, enabled: boolean) =>
    caption(height, zoom, enabled)
  );
  caption(32, webFrame.getZoomFactor(), !!server && workbench(server, location.href));
}
// Only fixed UI intents cross the bridge, never local paths or native command names.
function anchor(selector: string) {
  const rect = document.querySelector(selector)?.getBoundingClientRect();
  if (rect?.width) return { right: rect.right, bottom: rect.bottom };
}
if (process.isMainFrame && server && workbench(server, location.href)) {
  // A click on non-focusable workbench content need not blur a sibling view.
  window.addEventListener(
    'pointerdown',
    (event) => {
      if (
        event.target instanceof Element &&
        !event.target.closest('.desktop-menu,.desktop-downloads,.mar-caption-menu')
      )
        ipcRenderer.send('desktop:dismiss');
    },
    true
  );
  if (process.platform === 'win32' && process.arch === 'x64') {
    window.addEventListener(
      'DOMContentLoaded',
      () => installNodeAction(() => ipcRenderer.send('desktop:nodes')),
      { once: true }
    );
  }
  let next = 0;
  const clicks = new Map<number, () => void>();
  ipcRenderer.on('desktop:notification-click', (_, id: number) => {
    const click = clicks.get(id);
    clicks.delete(id);
    click?.();
  });
  contextBridge.exposeInMainWorld('marDesktop', {
    version: 1,
    desktopVersion: process.argv
      .find((arg) => arg.startsWith('--mar-desktop-version='))
      ?.split('=')[1],
    // Electron's Worker notification enumeration can stall even with an active registration.
    pageNotifications: true,
    ...(process.platform === 'win32'
      ? {
          notify: (title: string, body: string, click: () => void) => {
            const id = ++next;
            clicks.set(id, click);
            ipcRenderer.send('desktop:notification', id, title, body);
            return () => {
              if (clicks.delete(id)) ipcRenderer.send('desktop:notification', id);
            };
          }
        }
      : {}),
    platform: process.platform,
    showMenu: (keyboard = false) =>
      ipcRenderer.send('desktop:menu', keyboard === true, anchor('.desktop-menu')),
    watchNodeResult: (notify: (success: boolean) => void) => {
      const receive = (_: Electron.IpcRendererEvent, success: boolean) => notify(success);
      ipcRenderer.on('desktop:node-result', receive);
      return () => {
        ipcRenderer.off('desktop:node-result', receive);
      };
    },
    watchDownloads: (notify: (status: DownloadStatus) => void) => {
      const receive = (_: Electron.IpcRendererEvent, status: DownloadStatus) => notify(status);
      ipcRenderer.on('desktop:download-status', receive);
      ipcRenderer.send('desktop:download-snapshot');
      return () => {
        ipcRenderer.off('desktop:download-status', receive);
      };
    },
    showDownloads: () => ipcRenderer.send('desktop:downloads', anchor('.desktop-downloads')),
    appearance: (colors: unknown) => ipcRenderer.send('desktop:appearance', colors),
    overlay: (ready: boolean) => ipcRenderer.send('desktop:overlay', ready)
  });
}

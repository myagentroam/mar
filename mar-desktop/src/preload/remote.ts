import { server as desktopServer } from './external.ts';
import './first-paint.ts';
import { appendDesktop } from './performance-report.ts';
import { installNodeAction } from './node-action.ts';
import type { DownloadStatus } from '../download-entry.ts';
import { contextBridge, ipcRenderer, webFrame } from 'electron';
import { workbench } from '../main/policy.ts';
const server = desktopServer;
// The remote page reserves space only. Both actions live in a trusted sibling view.
if (process.isMainFrame) {
  let sheet: string | undefined;
  function caption(height: number, zoom = 1) {
    if (sheet !== undefined) webFrame.removeInsertedCSS(sheet);
    const standalone = height === 32;
    const inset = process.platform === 'win32' && height ? Math.ceil(146 / zoom) : 0;
    sheet = webFrame.insertCSS(
      `
      /* Match the Web workbench's wide layout instead of its transparent frame override. */
      .desktop-frame .desktop-actions { visibility:hidden !important; margin-inline-end: ${inset}px !important; }
      .desktop-frame > .desktop-titlebar::after { content:''; grid-column:3; grid-row:1; justify-self:end; width:${inset + 68}px; height:100%; -webkit-app-region:no-drag; }
      .desktop-frame .desktop-actions { grid-row:1; }
      .desktop-frame > .desktop-titlebar { background: var(--mar-bg-chrome) !important; }
      .desktop-frame .workbench .workbench-header { background: var(--mar-bg-panel) !important; }
      body:has(> #mar-bootstrap) { margin: 0 !important; }
      .mar-ui-dialog-overlay { --mar-ui-dialog-inset-top:${height}px !important; inset-block-start:${height}px !important; }
      ${
        standalone
          ? `html { box-sizing: border-box !important; padding-top: 32px !important; }
        html::before { content: ''; position: fixed; inset: 0 0 auto; height: 32px;
          right: ${inset + 68}px; -webkit-app-region: drag; z-index: 2147483647; }
        /* A contained body would make the fixed loader follow stale restore bounds. */
        body > #mar-bootstrap { top: 32px !important; }
        body:has(> #app > .console-shell):not(:has(> #mar-bootstrap)) { contain: layout !important; }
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
  ipcRenderer.on('desktop:caption', (_, height: number, zoom: number) => caption(height, zoom));
  caption(32, webFrame.getZoomFactor());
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
        !event.target.closest('.desktop-menu,.desktop-downloads')
      )
        ipcRenderer.send('desktop:dismiss');
    },
    true
  );
  function publishLanguage() {
    const root = document.documentElement;
    const send = () =>
      ipcRenderer.send('desktop:language', root.lang.startsWith('zh') ? 'zh-CN' : 'en-US');
    new MutationObserver(send).observe(root, { attributes: true, attributeFilter: ['lang'] });
    send();
  }
  window.addEventListener('DOMContentLoaded', publishLanguage, { once: true });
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
  // Accept one synchronous request from the real copy button, including keyboard activation.
  // The remote page receives a success bit, never a host snapshot or clipboard handle.
  let copyClick: MouseEvent | undefined;
  window.addEventListener(
    'click',
    (event) => {
      if (
        event.isTrusted &&
        event.target instanceof Element &&
        event.target.closest('[data-performance-copy]')
      ) {
        copyClick = event;
        setTimeout(() => {
          copyClick = undefined;
        }, 0);
      }
    },
    true
  );
  contextBridge.exposeInMainWorld('marDesktop', {
    version: 1,
    async copyPerformanceReport(report: string) {
      if (!copyClick?.eventPhase || typeof report !== 'string' || !workbench(server, location.href))
        return false;
      copyClick = undefined;
      // Snapshot only at copy time, not per frame. Canvas/timer updates are not CSS animations.
      const running = document
        .getAnimations()
        .filter((animation) => animation.playState === 'running');
      const animationsAtCopy = {
        running: running.length,
        loadingRings: running.filter(
          (animation) =>
            animation instanceof CSSAnimation && animation.animationName === 'mar-loading-ring-spin'
        ).length
      };
      const data = await ipcRenderer.invoke('desktop:performance');
      if (!data || !workbench(server, location.href) || !document.hasFocus()) return false;
      await navigator.clipboard.writeText(appendDesktop(report, { ...data, animationsAtCopy }));
      return true;
    },
    ...(process.platform === 'win32'
      ? {
          appShortcuts: {
            version: 1,
            send: (intent: unknown) => ipcRenderer.invoke('desktop:app-keys', intent),
            watch: (callback: (state: unknown) => void) => {
              const listener = (_: unknown, state: unknown) => callback(state);
              ipcRenderer.on('desktop:app-state', listener);
              return () => {
                ipcRenderer.off('desktop:app-state', listener);
              };
            }
          }
        }
      : {}),
    savedLogin: {
      async fill() {
        const form = document.querySelector<HTMLFormElement>('form[data-desktop-login]');
        const user = form?.elements.namedItem('username');
        const secret = form?.elements.namedItem('password');
        if (
          !(user instanceof HTMLInputElement) ||
          !(secret instanceof HTMLInputElement) ||
          secret.type !== 'password'
        )
          return;
        const saved = await ipcRenderer.invoke('desktop:login', 'fill');
        if (!saved || !form?.isConnected || !workbench(server, location.href)) return;
        if (
          !saved.username ||
          user.value ||
          secret.value ||
          user.form !== form ||
          secret.form !== form ||
          secret.type !== 'password'
        )
          return false;
        user.value = saved.username;
        secret.value = saved.password;
        for (const input of [user, secret])
          input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      },
      forget: () => ipcRenderer.invoke('desktop:login', 'forget'),
      save: (username: string, password: string) =>
        ipcRenderer.invoke('desktop:login', 'save', username, password)
    },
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

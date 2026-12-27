import './first-paint.ts';
import type { DownloadStatus } from '../download-entry.ts';
import { contextBridge, ipcRenderer, webFrame } from 'electron';
import { workbench } from '../main/policy.ts';
// Reserve the native caption strip even on login, SSO and older Console pages.
// This isolated stylesheet grants no page API and is removed for the fused toolbar.
if (process.isMainFrame && process.platform === 'win32') {
  let sheet: string | undefined;
  function caption(reserved: boolean) {
    if (reserved && sheet === undefined) {
      sheet = webFrame.insertCSS(
        `
        html { --mar-ui-dialog-inset-top:32px; box-sizing: border-box !important; padding-top: 32px !important; }
        html::before { content: ''; position: fixed; inset: 0 0 auto; height: 32px;
          -webkit-app-region: drag; z-index: 2147483647; }
        body { contain: layout !important; height: calc(100dvh - 32px) !important; }
        .console-shell { height: calc(100dvh - 32px) !important; min-height: 0 !important; }
      `,
        { cssOrigin: 'user' }
      );
    } else if (!reserved && sheet !== undefined) {
      webFrame.removeInsertedCSS(sheet);
      sheet = undefined;
    }
  }
  ipcRenderer.on('desktop:caption', (_, reserved: boolean) => caption(reserved));
  caption(true);
}
// Only fixed UI intents cross the bridge, never local paths or native command names.
const prefix = '--mar-origin=';
const server = process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
if (process.isMainFrame && server && workbench(server, location.href))
  contextBridge.exposeInMainWorld('marDesktop', {
    version: 1,
    desktopVersion: process.argv
      .find((arg) => arg.startsWith('--mar-desktop-version='))
      ?.split('=')[1],
    // Electron's Worker notification enumeration can stall even with an active registration.
    pageNotifications: true,
    platform: process.platform,
    ...(process.platform === 'win32' && process.arch === 'x64'
      ? { showNodes: () => ipcRenderer.send('desktop:nodes') }
      : {}),
    showMenu: (keyboard = false) => ipcRenderer.send('desktop:menu', keyboard === true),
    watchDownloads: (notify: (status: DownloadStatus) => void) => {
      const receive = (_: Electron.IpcRendererEvent, status: DownloadStatus) => notify(status);
      ipcRenderer.on('desktop:download-status', receive);
      ipcRenderer.send('desktop:download-snapshot');
      return () => {
        ipcRenderer.off('desktop:download-status', receive);
      };
    },
    showDownloads: () => ipcRenderer.send('desktop:downloads'),
    appearance: (colors: unknown) => ipcRenderer.send('desktop:appearance', colors),
    overlay: (ready: boolean) => ipcRenderer.send('desktop:overlay', ready)
  });

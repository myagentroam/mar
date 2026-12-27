import './first-paint.ts';
import type { DownloadStatus } from '../download-entry.ts';
import { contextBridge, ipcRenderer } from 'electron';
import { workbench } from '../main/policy.ts';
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

import type { DownloadStatus } from '../download-entry.ts';
import { ipcMain, Menu, nativeTheme } from 'electron';
import { workbench, palette, type Palette } from './policy.ts';
import type { createFrame } from './frame.ts';
/** Resolve the active document at dispatch time. Never grant an old renderer host authority. */
export function installBridge(
  current: () => {
    main?: ReturnType<typeof createFrame>;
    address: string;
    colors?: Palette;
    files?: { status(): DownloadStatus };
  },
  publish: (colors?: Palette) => void,
  showDownloads: () => void,
  showNodes: () => void
) {
  function allowed(e: Electron.IpcMainEvent) {
    const { main, address } = current();
    if (
      main?.web === e.sender &&
      e.senderFrame === e.sender.mainFrame &&
      workbench(address, e.sender.getURL())
    )
      return main;
  }
  ipcMain.on('desktop:menu', (e) => {
    const frame = allowed(e);
    if (frame?.win.isFocused())
      Menu.getApplicationMenu()?.popup({
        window: frame.win,
        x: Math.max(0, frame.win.getContentBounds().width - 178),
        y: 40
      });
  });
  ipcMain.on('desktop:download-snapshot', (e) => {
    if (allowed(e)) e.reply('desktop:download-status', current().files?.status());
  });
  // The remote Console can only request focus. Local node commands require the
  // dedicated file-backed window and its own sender check in local-pages.
  ipcMain.on('desktop:nodes', (e) => {
    if (allowed(e)?.win.isFocused()) showNodes();
  });
  ipcMain.on('desktop:downloads', (e) => {
    if (allowed(e)?.win.isFocused()) showDownloads();
  });
  ipcMain.on('desktop:appearance', (e, value) => {
    const frame = allowed(e);
    if (!frame) return;
    const colors = palette(value);
    frame.appearance(colors);
    publish(colors);
  });
  ipcMain.on('desktop:overlay', (e, value) => {
    if (typeof value === 'boolean') allowed(e)?.layout(value, current().colors);
  });
  nativeTheme.on('updated', () => current().main?.appearance(current().colors));
  return (status: DownloadStatus) => {
    const { main, address } = current();
    if (main && !main.web.isDestroyed() && workbench(address, main.web.getURL()))
      main.web.send('desktop:download-status', status);
  };
}

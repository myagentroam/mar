import { savedLogin } from './saved-login.ts';
import type { Anchor } from './surface.ts';
import type { DownloadStatus } from '../download-entry.ts';
import { ipcMain, nativeTheme } from 'electron';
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
  showMenu: (
    win: Electron.BrowserWindow,
    web: Electron.WebContents,
    keyboard: boolean,
    anchor?: Anchor
  ) => void,
  publish: (colors?: Palette) => void,
  showDownloads: (anchor?: Anchor) => void,
  showNodes: () => void,
  shortcuts: ReturnType<typeof import('./app-shortcuts.ts').appShortcuts>
) {
  function allowed(e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) {
    const { main, address } = current();
    if (
      main?.web === e.sender &&
      e.senderFrame === e.sender.mainFrame &&
      workbench(address, e.sender.getURL())
    )
      return main;
  }
  ipcMain.handle('desktop:app-keys', (event, request) => {
    const frame = allowed(event);
    return frame
      ? shortcuts.receive(frame.win, current().address, request).catch(() => 'failed')
      : 'failed';
  });
  ipcMain.handle('desktop:login', async (e, action, username, password) => {
    const frame = allowed(e);
    if (!frame) return;
    try {
      return await savedLogin(current().address, frame.web.session, action, username, password);
    } catch {
      return undefined;
    }
  });
  ipcMain.on('desktop:menu', (e, keyboard, anchor) => {
    const frame = allowed(e);
    if (frame?.win.isFocused()) showMenu(frame.win, frame.web, keyboard === true, anchor);
  });
  ipcMain.on('desktop:download-snapshot', (e) => {
    if (allowed(e)) e.reply('desktop:download-status', current().files?.status());
  });
  // The remote Console can only request focus. Local node commands require the
  // dedicated file-backed view and its own sender check in local-pages.
  ipcMain.on('desktop:nodes', (e) => {
    if (allowed(e)?.win.isFocused()) showNodes();
  });
  ipcMain.on('desktop:downloads', (e, anchor) => {
    if (allowed(e)?.win.isFocused()) showDownloads(anchor);
  });
  ipcMain.on('desktop:language', (event, value) => {
    if (value === 'zh-CN' || value === 'en-US') allowed(event)?.actions.language(value);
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
  nativeTheme.on('updated', () => {
    const { main, colors } = current();
    main?.appearance(colors);
    if (!colors) publish();
  });
  return (status: DownloadStatus) => {
    const { main, address } = current();
    if (main && !main.web.isDestroyed() && workbench(address, main.web.getURL()))
      main.web.send('desktop:download-status', status);
  };
}

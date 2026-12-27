import { contextMenu } from './context-menu.ts';
import { BrowserWindow, ipcMain } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isolated } from './navigation.ts';
import { serverAddress, type Palette } from './policy.ts';
import type { downloads } from './downloads.ts';
import type { Messages } from '../messages.ts';
/** Local documents have their own partition and role-specific IPC, independent of remote content. */
export function localPages(
  locale: string,
  t: Messages,
  current: () => {
    address: string;
    failed: boolean;
    files?: ReturnType<typeof downloads>;
    colors?: Palette;
  },
  select: (value: string) => void
) {
  let setup: BrowserWindow | undefined, list: BrowserWindow | undefined;
  function focus(win?: BrowserWindow) {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  const localPath = join(__dirname, 'index.html');
  function local(kind: 'setup' | 'downloads') {
    const old = kind === 'setup' ? setup : list;
    if (old) {
      focus(old);
      return;
    }
    const win = new BrowserWindow({
      width: 560,
      height: kind === 'setup' ? 380 : 540,
      autoHideMenuBar: true,
      webPreferences: { ...isolated, partition: 'mar-local', preload: join(__dirname, 'local.cjs') }
    });
    if (kind === 'setup') setup = win;
    else list = win;
    contextMenu(win.webContents, t);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.once('closed', () => {
      if (kind === 'setup') setup = undefined;
      else list = undefined;
    });
    void win.loadFile(localPath, { hash: kind });
  }
  function state() {
    const { address, failed, colors, files } = current();
    return { locale, t, address, failed, colors, entries: files?.entries() ?? [] };
  }
  function update() {
    if (list) list.webContents.send('local:update', state());
  }
  function localSender(e: Electron.IpcMainInvokeEvent, win?: BrowserWindow) {
    return (
      !!win &&
      win.webContents === e.sender &&
      e.senderFrame === e.sender.mainFrame &&
      e.sender.getURL().split('#')[0] === pathToFileURL(localPath).href
    );
  }
  ipcMain.handle('local:init', (e) => {
    if (localSender(e, setup))
      return { locale, t, address: current().address, failed: current().failed };
    if (localSender(e, list)) return state();
  });
  ipcMain.handle(
    'local:download',
    (e, id, action) => localSender(e, list) && current().files?.action(id, action)
  );
  ipcMain.handle('local:icon', (e, id) =>
    localSender(e, list) ? current().files?.icon(id) : undefined
  );
  ipcMain.handle('local:connect', (e, input) => {
    if (!localSender(e, setup) || typeof input !== 'string') return 'invalid';
    const value = serverAddress(input.trim());
    if (!value) return 'invalid';
    select(value);
    return undefined;
  });
  return {
    get setup() {
      return setup;
    },
    get list() {
      return list;
    },
    local,
    update,
    focus
  };
}

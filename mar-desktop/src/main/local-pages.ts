import { localNodes } from './local-node/controller.ts';
import { nodeLabels } from '../node-labels.ts';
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
  locale: keyof typeof nodeLabels,
  t: Messages,
  current: () => {
    session?: Electron.Session;
    address: string;
    failed: boolean;
    files?: ReturnType<typeof downloads>;
    colors?: Palette;
  },
  select: (value: string) => void
) {
  let nodes: BrowserWindow | undefined;
  const manager = localNodes(current, nodeLabels[locale], () => {
    if (nodes && !nodes.isDestroyed()) nodes.webContents.send('local:nodes', manager.view());
  });
  let setup: BrowserWindow | undefined, list: BrowserWindow | undefined;
  function focus(win?: BrowserWindow) {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  const localPath = join(__dirname, 'index.html');
  function local(kind: 'setup' | 'downloads' | 'nodes') {
    const old = kind === 'setup' ? setup : kind === 'nodes' ? nodes : list;
    if (old) {
      focus(old);
      return;
    }
    const win = new BrowserWindow({
      width: kind === 'nodes' ? 680 : 560,
      height: kind === 'setup' ? 380 : kind === 'nodes' ? 620 : 540,
      autoHideMenuBar: true,
      webPreferences: { ...isolated, partition: 'mar-local', preload: join(__dirname, 'local.cjs') }
    });
    if (kind === 'setup') setup = win;
    else if (kind === 'nodes') nodes = win;
    else list = win;
    contextMenu(win.webContents, t);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.once('closed', () => {
      if (kind === 'setup') setup = undefined;
      else if (kind === 'nodes') nodes = undefined;
      else list = undefined;
    });
    void win.loadFile(localPath, { hash: kind });
  }
  function state() {
    const { address, failed, colors, files } = current();
    return { locale, t, address, failed, colors, entries: files?.entries() ?? [] };
  }
  function update() {
    if (nodes) nodes.webContents.send('local:nodes', manager.view());
    if (list) list.webContents.send('local:update', state());
  }
  function localSender(
    e: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
    win?: BrowserWindow
  ) {
    return (
      !!win &&
      win.webContents === e.sender &&
      e.senderFrame === e.sender.mainFrame &&
      e.sender.getURL().split('#')[0] === pathToFileURL(localPath).href
    );
  }
  ipcMain.handle('local:manage', (e, command) => {
    if (!localSender(e, nodes)) return;
    if (command.kind === 'background') {
      nodes?.close();
      return;
    }
    return manager.command(command);
  });
  ipcMain.on('local:show-nodes', (e) => {
    if (localSender(e, setup)) local('nodes');
  });
  ipcMain.handle('local:init', (e) => {
    if (localSender(e, nodes))
      return {
        locale,
        t,
        colors: current().colors,
        address: current().address,
        failed: false,
        entries: []
      };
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
    busy: manager.busy,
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

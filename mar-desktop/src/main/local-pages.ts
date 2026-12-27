import { localNodes } from './local-node/controller.ts';
import { nodeLabels } from '../node-labels.ts';
import { contextMenu } from './context-menu.ts';
import { app, BrowserWindow, nativeTheme, ipcMain } from 'electron';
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
  select: (value: string) => void,
  history: { recent: string[]; forget(value: string): string[] }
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
      if (kind === 'downloads' && !old.isVisible() && !old.isMinimized()) return;
      focus(old);
      return;
    }
    const win = new BrowserWindow({
      width: kind === 'setup' ? 440 : kind === 'nodes' ? 680 : 480,
      height: kind === 'setup' ? 250 : kind === 'nodes' ? 620 : 388,
      ...(kind === 'setup' ? { useContentSize: true, minWidth: 340, minHeight: 250 } : {}),
      show: false,
      backgroundColor:
        current().colors?.page ?? (nativeTheme.shouldUseDarkColors ? '#1a1a1a' : '#f8fbff'),
      ...(kind === 'downloads' ? { title: t.downloads, minWidth: 340, minHeight: 200 } : {}),
      autoHideMenuBar: true,
      webPreferences: { ...isolated, partition: 'mar-local', preload: join(__dirname, 'local.cjs') }
    });
    if (kind === 'setup') setup = win;
    else if (kind === 'nodes') nodes = win;
    else list = win;
    if (kind !== 'downloads') win.once('ready-to-show', () => win.show());
    contextMenu(win.webContents, t, () => current().colors);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.once('closed', () => {
      if (kind === 'setup') {
        setup = undefined;
        originalHeight = 0;
      } else if (kind === 'nodes') nodes = undefined;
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
  ipcMain.on('local:painted', (e) => {
    if (localSender(e, list)) list?.show();
  });
  ipcMain.handle('local:forget', (e, value) => {
    if (localSender(e, setup) && typeof value === 'string') return history.forget(value);
  });
  let originalHeight = 0;
  ipcMain.on('local:history-size', (e, rows) => {
    if (
      !setup ||
      !localSender(e, setup) ||
      !Number.isInteger(rows) ||
      rows < 0 ||
      rows > 5 ||
      setup.isMaximized()
    )
      return;
    const [width, height] = setup.getContentSize();
    if (rows && !originalHeight) originalHeight = height;
    if (originalHeight)
      setup.setContentSize(width, Math.max(originalHeight, rows ? 270 + rows * 32 : 0));
    if (!rows) originalHeight = 0;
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
      return {
        locale,
        t,
        version: app.getVersion(),
        recent: history.recent,
        colors: current().colors,
        address: current().address,
        failed: current().failed
      };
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
    busy: manager.busy,
    local,
    update,
    focus
  };
}

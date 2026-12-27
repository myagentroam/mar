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
  const setupHeight = 190;
  let historySize: { collapsed: number; expanded: number } | undefined;
  function local(kind: 'setup' | 'downloads' | 'nodes') {
    const old = kind === 'setup' ? setup : kind === 'nodes' ? nodes : list;
    if (old) {
      if (kind === 'downloads' && !old.isVisible() && !old.isMinimized()) return;
      focus(old);
      return;
    }
    const win = new BrowserWindow({
      width: kind === 'setup' ? 440 : kind === 'nodes' ? 680 : 480,
      height: kind === 'setup' ? setupHeight : kind === 'nodes' ? 620 : 388,
      ...(kind === 'setup' ? { useContentSize: true, minWidth: 340, minHeight: setupHeight } : {}),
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
        historySize = undefined;
      } else if (kind === 'nodes') nodes = undefined;
      else list = undefined;
    });
    void win.loadFile(localPath, { hash: kind });
  }
  function state() {
    const { address, failed, colors, files } = current();
    return { locale, t, address, failed, colors, entries: files?.entries() ?? [] };
  }
  function appearance(colors?: Palette) {
    for (const win of [setup, nodes, list]) {
      if (!win || win.isDestroyed()) continue;
      win.setBackgroundColor(
        colors?.page ?? (nativeTheme.shouldUseDarkColors ? '#1a1a1a' : '#f8fbff')
      );
      win.webContents.send('local:palette', colors);
    }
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
  ipcMain.on('local:history-height', (event, required: number) => {
    if (
      !setup ||
      !localSender(event, setup) ||
      !Number.isInteger(required) ||
      required < 0 ||
      required > 600
    )
      return;
    if (setup.isMaximized() || setup.isFullScreen()) {
      historySize = undefined;
      return;
    }
    const [width, height] = setup.getContentSize();
    // Restore only a height that the dropdown itself changed. A manual resize wins.
    const collapsed =
      historySize && Math.abs(historySize.expanded - height) <= 1 ? historySize.collapsed : height;
    const target = Math.max(collapsed, required);
    historySize = required ? { collapsed, expanded: target } : undefined;
    if (height !== target) setup.setContentSize(width, target);
  });
  ipcMain.handle('local:forget', (e, value) => {
    if (localSender(e, setup) && typeof value === 'string') return history.forget(value);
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
    appearance,
    busy: manager.busy,
    local,
    update,
    focus
  };
}

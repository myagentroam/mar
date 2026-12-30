import type { ShortcutApproval } from './app-shortcuts.ts';
import { surface, anchored, windowBackground, type Anchor } from './surface.ts';
import type { NodeConfirmation } from '../local-node.ts';
import { localNodes } from './local-node/controller.ts';
import { nodeLabels } from '../node-labels.ts';
import { contextMenu } from './context-menu.ts';
import { app, BrowserWindow, WebContentsView, ipcMain } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isolated } from './navigation.ts';
import { serverAddress, serverRoot, workbench, type Palette } from './policy.ts';
import type { downloads } from './downloads.ts';
import type { Messages } from '../messages.ts';
/** Local documents have their own partition and role-specific IPC, independent of remote content. */
export function localPages(
  locale: keyof typeof nodeLabels,
  t: Messages,
  current: () => {
    owner?: BrowserWindow;
    handleInput?: (event: Electron.Event, input: Electron.Input) => void;
    session?: Electron.Session;
    address: string;
    failed: boolean;
    files?: ReturnType<typeof downloads>;
    colors?: Palette;
  },
  select: (value: string) => void,
  prefs: { useDownloadsFolder: boolean; recent: string[]; forget(value: string): string[] }
) {
  let permission: Electron.WebContents | undefined;
  let nodes: Electron.WebContents | undefined,
    list: Electron.WebContents | undefined,
    setup: Electron.WebContents | undefined;
  let startup: BrowserWindow | undefined;
  const manager = localNodes(
    current,
    nodeLabels[locale],
    () => {
      if (nodes && !nodes.isDestroyed()) nodes.send('local:nodes', manager.view());
    },
    (server, success) => {
      const { owner, address } = current();
      if (nodes || !owner || owner.isDestroyed() || !address || serverRoot(address).href !== server)
        return;
      const web = owner.webContents;
      // Do not expose node identity, installation logs or paths to a remote document.
      if (web.isDestroyed() || !workbench(address, web.getURL())) return;
      const present = () => {
        web.off('did-navigate', discard);
        if (!nodes && !web.isDestroyed() && workbench(address, web.getURL()))
          web.send('desktop:node-result', success);
      };
      const discard = () => owner.off('focus', present);
      if (owner.isFocused() && !owner.isMinimized()) present();
      else {
        owner.once('focus', present);
        web.once('did-navigate', discard);
      }
    }
  );

  function focus(win?: BrowserWindow) {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  const localPath = join(__dirname, 'index.html');
  const setupHeight = 190;
  let historySize: { collapsed: number; expanded: number } | undefined;
  function dismissDownloads() {
    const current = list;
    if (!current) return;
    // Release the active slot immediately so another click can reopen during exit.
    list = undefined;
    if (current.isLoadingMainFrame()) current.close();
    else current.send('local:hide');
  }
  // Only this local document may approve the exact request owned by the main process.
  let keyDetails: ShortcutApproval | undefined;
  function askPermission(details?: ShortcutApproval, signal?: AbortSignal): Promise<boolean> {
    const { owner, address, failed } = current();
    if (signal?.aborted || permission || setup || nodes || !owner || failed)
      return Promise.resolve(false);
    keyDetails = details;
    local('permission');
    const web = permission as Electron.WebContents | undefined;
    if (!web) return Promise.resolve(false);
    return new Promise((resolve) => {
      let allowed = false;
      web.ipc.once('local:allow-permission', (event) => {
        if (localSender(event, permission)) allowed = true;
      });
      // A History API transition leaves the same main frame alive. Do not carry a
      // pending permission decision through a share page and back to the Console.
      const source = owner.webContents;
      const invalidate = () => {
        if (permission === web) {
          permission = undefined;
          keyDetails = undefined;
        }
        resolve(false);
        if (!web.isDestroyed()) web.close();
      };
      const onRoute = (_event: Electron.Event, url: string, main: boolean) => {
        if (main && !workbench(address, url)) invalidate();
      };
      signal?.addEventListener('abort', invalidate, { once: true });
      source.on('did-navigate-in-page', onRoute);
      source.once('render-process-gone', invalidate);
      web.once('destroyed', () => {
        signal?.removeEventListener('abort', invalidate);
        source.off('did-navigate-in-page', onRoute);
        source.off('render-process-gone', invalidate);
        resolve(allowed);
      });
      web.once('render-process-gone', invalidate);
      web.once('did-fail-load', invalidate);
    });
  }
  function local(kind: 'setup' | 'downloads' | 'nodes' | 'permission', anchor?: Anchor) {
    if (permission) return permission.focus();
    const { owner, failed, colors, handleInput } = current();
    if (kind === 'downloads') {
      if (nodes || setup) return;
      if (list) return dismissDownloads();
    } else {
      dismissDownloads();
      // A file window's Alt menu may target a minimized workbench. Keep its modal on top.
      if (startup || !failed) focus(startup ?? owner);
      if (nodes) return nodes.focus();
      if (setup && (kind === 'setup' || !startup)) return setup.focus();
    }
    const parent = kind === 'nodes' && startup ? startup : owner;
    let web: Electron.WebContents;
    if (kind === 'setup' && (!parent || failed)) {
      const win = (startup = new BrowserWindow({
        width: 440,
        height: setupHeight,
        useContentSize: true,
        minWidth: 340,
        minHeight: setupHeight,
        show: false,
        backgroundColor: windowBackground(colors),
        autoHideMenuBar: true,
        webPreferences: {
          ...isolated,
          partition: 'mar-local',
          preload: join(__dirname, 'local.cjs')
        }
      }));
      web = win.webContents;
      win.once('ready-to-show', () => win.show());
      win.once('closed', () => {
        startup = undefined;
        historySize = undefined;
      });
      web.setWindowOpenHandler(() => ({ action: 'deny' }));
      web.on('will-navigate', (e) => e.preventDefault());
    } else if (parent) {
      // The connection window is too short for node settings. Grow that same window
      // temporarily, restoring it only when the user has not resized it themselves.
      const original = parent === startup && !parent.isMaximized() ? parent.getBounds() : undefined;
      if (original)
        parent.setContentSize(Math.max(700, original.width), Math.max(620, original.height));
      const enlarged = original && parent.getBounds();
      // A slow first response must not dismiss the server picker while the user is typing.
      const view = surface(parent, 'local.cjs', kind === 'setup' ? 'window' : 'document');
      web = view.webContents;
      const downloads = kind === 'downloads';
      // Measure at the available limit, not a guessed height that can flash a scrollbar.
      const maxHeight = downloads ? anchored(parent, anchor, 380, 440).height : 0;
      let height = maxHeight;
      let loaded = false;
      let measured = !downloads;
      let attached = false;
      const layout = () => {
        const [width, h] = parent.getContentSize();
        const top =
          parent === owner && process.platform === 'win32' && !parent.isFullScreen()
            ? Math.round(40 * parent.webContents.getZoomFactor())
            : 0;
        view.setBounds(
          downloads
            ? anchored(parent, anchor, 380, height)
            : { x: 0, y: top, width, height: Math.max(0, h - top) }
        );
      };
      const attach = () => {
        if (!loaded || !measured || attached || parent.isDestroyed()) return;
        // A toggle or modal can retire the view while its initial measurement is in flight.
        if ((downloads && list !== web) || (kind === 'permission' && permission !== web)) return;
        attached = true;
        layout();
        parent.contentView.addChildView(view);
        web.focus();
        web.send('local:show', maxHeight);
        if (downloads) current().files?.acknowledge();
      };
      const close = () => {
        if (!web.isDestroyed()) web.close();
      };
      const hide = () => {
        if (list === web) dismissDownloads();
      };
      if (downloads) {
        if (handleInput) web.on('before-input-event', handleInput);
        web.ipc.on('local:hide', hide);
        view.setBorderRadius(10);
        layout();
        web.ipc.on('local:height', (_, h: number) => {
          // ResizeObserver can report the restored rows after the owner has already closed.
          if (list !== web || parent.isDestroyed() || web.isDestroyed()) return;
          height = Math.min(maxHeight, h);
          measured = true;
          if (attached) layout();
          else attach();
        });
        parent.on('blur', close);
        parent.on('resize', close);
        parent.webContents.ipc.on('desktop:dismiss', hide);
      }
      web.ipc.on('local:dismiss', close);
      web.once('did-finish-load', () => {
        loaded = true;
        attach();
      });
      if (!downloads) parent.on('resize', layout);
      web.once('destroyed', () => {
        parent.off('resize', layout);
        parent.off('resize', close);
        parent.off('blur', close);
        if (parent.isDestroyed()) return;
        parent.webContents.ipc.off('desktop:dismiss', hide);
        if (original && enlarged) {
          const now = parent.getBounds();
          if (now.width === enlarged.width && now.height === enlarged.height)
            parent.setBounds(original);
        }
        if (
          parent.isFocused() &&
          (kind !== 'permission' || !permission || permission === web) &&
          (!downloads ||
            !parent.contentView.children.some(
              (child) =>
                child !== view && child instanceof WebContentsView && child.webContents.isFocused()
            ))
        )
          parent.webContents.focus();
      });
    } else return;
    if (kind === 'permission') permission = web;
    else if (kind === 'setup') setup = web;
    else if (kind === 'nodes') nodes = web;
    else list = web;
    contextMenu(web, t, () => current().colors);
    web.once('destroyed', () => {
      if (permission === web) {
        permission = undefined;
        keyDetails = undefined;
      } else if (kind === 'setup') setup = undefined;
      else if (kind === 'nodes' && nodes === web) {
        manager.resetOwners();
        nodes = undefined;
      } else if (list === web) list = undefined;
    });
    const loading = web.loadFile(localPath, {
      hash: kind,
      search: web === startup?.webContents ? '' : 'embedded'
    });
    if (kind === 'permission')
      void loading.catch(() => {
        if (!web.isDestroyed() && permission === web) web.close();
      });
  }
  function state() {
    const { address, failed, colors, files } = current();
    return { locale, t, address, failed, colors, entries: files?.entries() ?? [] };
  }
  function appearance(colors?: Palette) {
    startup?.setBackgroundColor(windowBackground(colors));
    for (const web of [setup, nodes, list, permission]) web?.send('local:palette', colors);
  }
  function update() {
    if (nodes) nodes.send('local:nodes', manager.view());
    if (list) list.send('local:update', state());
  }
  function localSender(
    e: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
    win?: Electron.WebContents
  ) {
    return (
      !!win &&
      win === e.sender &&
      e.senderFrame === e.sender.mainFrame &&
      e.sender.getURL().split(/[?#]/)[0] === pathToFileURL(localPath).href
    );
  }
  // Bind approval to the initiating local document and one pending command.
  let confirmationId = 0;
  function askNode(web: Electron.WebContents, request: NodeConfirmation) {
    if (web !== nodes || web.isDestroyed()) return Promise.resolve(false);
    const id = ++confirmationId;
    return new Promise<boolean>((resolve) => {
      function cancel() {
        finish(false);
      }
      function reply(event: Electron.IpcMainEvent, key: number, approved: boolean) {
        if (key === id && localSender(event, nodes)) finish(approved === true);
      }
      const ipc = web.ipc;
      function finish(approved: boolean) {
        ipc.off('local:node-answer', reply);
        web.off('destroyed', cancel);
        web.off('did-start-navigation', cancel);
        web.off('render-process-gone', cancel);
        resolve(approved);
      }
      ipc.on('local:node-answer', reply);
      web.once('destroyed', cancel);
      web.once('did-start-navigation', cancel);
      web.once('render-process-gone', cancel);
      web.send('local:node-confirm', id, request);
    });
  }
  ipcMain.handle('local:manage', (e, command) => {
    if (!localSender(e, nodes)) return;
    if (command.kind === 'background') {
      nodes?.close();
      return;
    }
    return manager.command(command, (request) => askNode(e.sender, request));
  });
  ipcMain.on('local:show-nodes', (e) => {
    if (startup && localSender(e, startup.webContents)) local('nodes');
  });
  ipcMain.on('local:history-height', (event, required: number) => {
    if (
      !startup ||
      !localSender(event, setup) ||
      !Number.isInteger(required) ||
      required < 0 ||
      required > 600
    )
      return;
    if (startup.isMaximized() || startup.isFullScreen()) {
      historySize = undefined;
      return;
    }
    const [width, height] = startup.getContentSize();
    // Restore only a height that the dropdown itself changed. A manual resize wins.
    const collapsed =
      historySize && Math.abs(historySize.expanded - height) <= 1 ? historySize.collapsed : height;
    const target = Math.max(collapsed, required);
    historySize = required ? { collapsed, expanded: target } : undefined;
    if (height !== target) startup.setContentSize(width, target);
  });
  ipcMain.handle('local:forget', (e, value) => {
    if (localSender(e, setup) && typeof value === 'string') return prefs.forget(value);
  });
  ipcMain.handle('local:init', (e) => {
    if (localSender(e, permission))
      return { ...state(), entries: [], address: serverRoot(current().address).href, keyDetails };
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
        recent: prefs.recent,
        colors: current().colors,
        address: current().address,
        failed: current().failed
      };
    if (localSender(e, list)) return { ...state(), useDownloadsFolder: prefs.useDownloadsFolder };
  });
  ipcMain.on('local:use-downloads-folder', (e, value) => {
    if (localSender(e, list) && typeof value === 'boolean') prefs.useDownloadsFolder = value;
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
    askNotifications: () => askPermission(),
    confirmKey: askPermission,
    dismissDownloads,
    get setup() {
      return startup;
    },
    appearance,
    busy: manager.busy,
    local,
    update,
    focus
  };
}

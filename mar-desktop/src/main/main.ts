import { windowBackground, type Anchor } from './surface.ts';
import { prepareMenu, updateMenuPalette, type Command } from './popup.ts';
import { nodeLabels } from '../node-labels.ts';
import { contextMenu } from './context-menu.ts';
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  Notification,
  powerMonitor,
  session,
  shell,
  type WebContents
} from 'electron';
import manifest from '../../package.json' with { type: 'json' };
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { localPages } from './local-pages.ts';
import { installBridge } from './bridge.ts';
import { messages } from '../messages.ts';
import { inside, workbench, serverAddress, serverRoot, type Palette } from './policy.ts';
import {
  showAfterPaint,
  guardNavigation,
  remoteKeyboardActive,
  permissions,
  confirm,
  configureTransport
} from './navigation.ts';
import { preferences } from './preferences.ts';
import { downloadHistory } from './download-history.ts';
import { downloads } from './downloads.ts';
import { reloadShortcut } from './workbench-controls.ts';
import { nativeNotifications } from './native-notifications.ts';
import { monitorWorkbench } from './performance-diagnostics.ts';
import { createFrame } from './frame.ts';

import { appShortcuts } from './app-shortcuts.ts';
import { workbenchTray } from './workbench-tray.ts';
// Composition root: only one active server and one owning workbench at a time.
if (!app.isPackaged)
  app.setPath(
    'userData',
    join(app.getPath('appData'), 'mar-desktop-dev', process.env.MAR_TEST_RUN_ID || 'default')
  );
// Electron notification shortcuts must not claim the installed taskbar identity.
const { appId } = manifest.build;
app.setAppUserModelId(app.isPackaged ? appId : `${appId}.dev`);
if (!app.requestSingleInstanceLock()) app.quit();
else void app.whenReady().then(start);
function start() {
  // Installed windows inherit the shortcut and executable icon via the process AppUserModelID.
  if (process.platform === 'win32' && !app.isPackaged) {
    const icon = join(__dirname, '../../mar-web-console/public/favicon.ico');
    app.on('browser-window-created', (_, win) => win.setIcon(icon));
  }
  const prefs = preferences();
  const locale = app.getLocale().startsWith('zh') ? 'zh-CN' : 'en-US';
  const t = messages[locale];
  let address = serverAddress(prefs.address ?? '') ?? '',
    failed = false;
  let main: ReturnType<typeof createFrame> | undefined,
    files: ReturnType<typeof downloads> | undefined,
    colors: Palette | undefined;

  const children = new Set<BrowserWindow>();
  const pages = localPages(
    locale,
    t,
    () => ({
      address,
      failed,
      files,
      colors,
      owner: main?.win,
      handleInput: main?.controls.handleInput,
      session: main?.web.session
    }),
    (value) => stop(() => connect(value)),
    prefs
  );
  const { local, update } = pages;
  const history = downloadHistory(join(app.getPath('userData'), 'downloads.json'), update);
  powerMonitor.on('resume', history.resume);
  app.once('will-quit', () => {
    powerMonitor.off('resume', history.resume);
    history.dispose();
  });
  function publishAppearance(value?: Palette) {
    colors = value;
    if (main) updateMenuPalette(main.win, value);
    if (pages.setup) updateMenuPalette(pages.setup, value);
    for (const child of children) {
      child.setBackgroundColor(windowBackground(value));
      updateMenuPalette(child, value);
    }
    pages.appearance(value);
  }
  function showDownloads(anchor?: Anchor) {
    local('downloads', anchor);
  }
  const shortcuts = appShortcuts(pages.confirmKey, (win, placement) =>
    registerChild(win, placement, placement)
  );
  const restore = () => pages.focus(pages.setup ?? main?.win);
  const tray = workbenchTray(t, restore, () => stop(() => app.quit()));
  if (process.platform === 'win32' && prefs.closeToTray && !tray.enable())
    prefs.closeToTray = false;
  powerMonitor.on('lock-screen', () => shortcuts.pause('lock', true));
  powerMonitor.on('unlock-screen', () => shortcuts.pause('lock', false));
  app.once('will-quit', () => {
    shortcuts.reset(true);
    tray.dispose();
  });
  const publishDownloads = installBridge(
    () => ({ main, address, colors, files }),
    showMenu,
    publishAppearance,
    showDownloads,
    () => local('nodes'),
    shortcuts
  );
  app.on('second-instance', restore);
  app.on('window-all-closed', () => app.quit());
  let closing = false,
    afterClose: (() => void) | undefined;
  function stop(next?: () => void) {
    if (!main) {
      next?.();
      return;
    }
    if (closing) return;
    shortcuts.pause('closing', true);
    if (
      (pages.busy() && !confirm(t, nodeLabels[locale].leave)) ||
      (files?.busy() && !confirm(t, t.active))
    ) {
      shortcuts.pause('closing', false);
      return;
    }
    closing = true;
    afterClose = next;
    closeNext();
  }
  function closeNext() {
    const child = children.values().next().value;
    if (child) child.close();
    else main?.win.close();
  }
  // File popups do not own workbench zoom, downloads or remote desktop input.
  function filePage(web: WebContents) {
    const url = web.getURL();
    if (!inside(address, url)) return false;
    const { pathname, searchParams } = new URL(url);
    return (
      pathname === serverRoot(address).pathname + 'console' &&
      searchParams.get('standaloneFile') === '1' &&
      !searchParams.has('remoteDesktop')
    );
  }
  function showMenu(win: BrowserWindow, web: WebContents, keyboard = false, anchor?: Anchor) {
    pages.dismissDownloads();
    const commands: Command[] = [
      { icon: 'connection', label: t.change, click: () => local('setup') },
      { icon: 'node', label: nodeLabels[locale].title, click: () => local('nodes') },
      null,
      {
        icon: 'refresh',
        label: t.reload,
        reload: true,
        enabled: workbench(address, web.getURL()) || filePage(web),
        click: () => web.send('desktop:reload')
      },
      {
        icon: 'external-link',
        label: t.latest,
        click: () => {
          const url =
            'https://github.com/myagentroam/mar/releases?q=desktop+prerelease%3Afalse+draft%3Afalse';
          void shell.openExternal(url).catch(() => dialog.showErrorBox(t.latest, t.browserError));
        }
      },
      ...(process.platform === 'win32' && main?.win === win
        ? [
            {
              icon: 'node',
              label: tray.active() ? t.trayOn : t.trayOff,
              click: () => {
                if (tray.active()) {
                  pages.focus(win);
                  tray.dispose();
                  prefs.closeToTray = false;
                } else if (tray.enable()) prefs.closeToTray = true;
                else dialog.showErrorBox('MAR Desktop', t.trayError);
              }
            }
          ]
        : []),
      { icon: 'power', label: t.quit, click: () => stop(() => app.quit()) }
    ];
    const controls =
      main?.win === win && workbench(address, web.getURL()) ? main.controls : undefined;
    void prepareMenu(win)(
      web,
      commands,
      colors,
      undefined,
      keyboard,
      anchor,
      controls && {
        controls,
        labels: { zoom: t.zoom, out: t.zoomOut, reset: t.zoomReset, in: t.zoomIn }
      },
      locale
    );
  }
  // A bare Alt opens the same trusted menu even when the toolbar is hidden.
  function bindMenuKey(win: BrowserWindow, source: WebContents, web: WebContents) {
    let alt = false;
    source.on('before-input-event', (event, input) => {
      if (remoteKeyboardActive(source)) {
        alt = false;
        return;
      }
      // A hovered caption hint does not take keyboard focus from the workbench.
      if (
        input.type === 'keyDown' &&
        input.key === 'Escape' &&
        !input.isComposing &&
        main?.win === win &&
        source === main.web &&
        main.actions.dismissHint()
      ) {
        alt = false;
        event.preventDefault();
        return;
      }
      if (reloadShortcut(input) && filePage(web)) {
        event.preventDefault();
        if (!input.isAutoRepeat) web.send('desktop:reload');
        return;
      }
      if (input.type === 'keyDown')
        alt = input.key === 'Alt' && !input.control && !input.shift && !input.meta;
      if (input.type === 'keyUp' && input.key === 'Alt' && alt) {
        alt = false;
        if (win.isFocused()) {
          event.preventDefault();
          showMenu(win, web, true);
        }
      }
    });
  }
  function attach(win: BrowserWindow, web: WebContents, key: string) {
    contextMenu(web, t, () => colors, win);
    bindMenuKey(win, web, web);
    if (main?.win === win) bindMenuKey(win, main.actions.web, web);
    guardNavigation(
      web,
      address,
      t,
      (child, kind) => registerChild(child, key + kind, key, kind),
      (active) => shortcuts.pause('remote', active)
    );
    web.on('will-prevent-unload', (event) => {
      if (!event.defaultPrevented) {
        closing = false;
        afterClose = undefined;
        shortcuts.pause('closing', false);
      }
    });
  }
  function registerChild(win: BrowserWindow, placement: string, key: string, kind = 'app') {
    children.add(win);
    if (colors || kind === 'file') win.setBackgroundColor(windowBackground(colors));
    prefs.track(win, placement);
    attach(win, win.webContents, key);
    win.on('close', (e) => {
      if (!closing && files?.busy(win.webContents.id) && !confirm(t, t.active)) e.preventDefault();
    });
    win.once('closed', () => {
      children.delete(win);
      if (closing) closeNext();
    });
  }
  function connect(value: string) {
    address = value;
    failed = false;
    const key = createHash('sha256').update(serverRoot(address).href).digest('hex');
    const ses = session.fromPartition('persist:mar-' + key);

    configureTransport(ses, address);
    files = downloads(
      ses,
      update,
      (status) => {
        main?.actions.downloads(status);
        publishDownloads(status);
      },
      prefs,
      history,
      key
    );
    const frame = (main = createFrame(address, ses, prefs, {
      locale,
      menu: (keyboard, anchor) => showMenu(frame.win, frame.web, keyboard, anchor),
      downloads: showDownloads,
      dismiss: pages.dismissDownloads
    }));
    const { win, web } = frame;
    monitorWorkbench(win, address);
    const grant = prefs.notifications(key);
    permissions(ses, address, pages.askNotifications, web, grant);
    if (process.platform === 'win32') nativeNotifications(win, address, grant, Notification);
    const placement = prefs.track(win, key + 'main', true);
    attach(win, web, key);
    win.on('blur', shortcuts.blur);
    web.on('did-start-navigation', (event) => {
      if (event.isMainFrame && !event.isSameDocument) shortcuts.reset(false);
    });
    web.on('render-process-gone', () => shortcuts.reset(false));
    win.on('session-end', () => shortcuts.reset(true));
    function connectionFailed() {
      if (main !== frame || closing || win.isDestroyed()) return;
      frame.actions.connected();
      failed = true;
      // Settle first-paint presentation before the retry window takes focus.
      if (!win.isVisible()) win.showInactive();
      local('setup');
    }
    function resetDocument() {
      frame.actions.language();
      frame.layout(false);
      publishAppearance();
    }
    // Chromium also finishes error documents at the requested URL. Only a
    // successful main-frame response can become a startup address.
    let loaded = false;
    let recorded = false;
    web.on('did-navigate', (_, url, status) => {
      frame.actions.connected();
      resetDocument();
      loaded = status >= 200 && status < 300;
      if (status >= 400 && workbench(address, url)) connectionFailed();
    });
    web.on('did-fail-load', (_, code, _message, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      loaded = false;
      // The initial loadURL promise no longer observes failures after a successful connection.
      if (recorded && workbench(address, url)) connectionFailed();
    });
    web.on('did-navigate-in-page', (_, url, isMainFrame) => {
      if (isMainFrame && !workbench(address, url)) {
        shortcuts.reset(false);
        resetDocument();
      }
    });
    // Reloading the current page must not restore a forgotten server.
    web.on('did-finish-load', () => {
      if (loaded && workbench(address, web.getURL())) {
        if (!recorded) {
          prefs.remember(address);
        }
        recorded = true;
        failed = false;
      }
    });
    web.on('render-process-gone', () => {
      resetDocument();
      connectionFailed();
    });
    win.on('page-title-updated', (event, title) => {
      event.preventDefault();
      win.setTitle(title + ' — MAR Desktop');
    });
    win.on('close', (event) => {
      // Only the final close may proceed to Chromium's beforeunload guard.
      if (closing && !children.size) return;
      event.preventDefault();
      if (!closing && tray.active()) {
        win.hide();
        return;
      }
      if (!closing)
        queueMicrotask(() => {
          if (main === frame) stop();
        });
    });
    win.once('closed', () => {
      shortcuts.reset(true);
      shortcuts.pause('closing', false);
      main = undefined;
      files?.dispose();
      files = undefined;
      publishAppearance();
      update();
      const next = afterClose;
      afterClose = undefined;
      closing = false;
      next?.();
    });
    // Only time out the first response. Never replace a running workbench or dirty editor.
    const timeout = setTimeout(() => {
      if (main !== frame || closing || failed || web.isDestroyed()) return;
      web.stop();
      connectionFailed();
    }, 20000);
    const clearConnectionTimer = () => clearTimeout(timeout);
    web.once('did-navigate', clearConnectionTimer);
    win.once('closed', clearConnectionTimer);
    // A restored Windows workbench already owns its first-paint gate.
    if (!placement) showAfterPaint(win, web);
    pages.setup?.close();
    function navigate() {
      if (main !== frame || closing || win.isDestroyed()) return;
      void win.loadURL(address).catch((error) => {
        if (error.code !== 'ERR_ABORTED') connectionFailed();
      });
    }
    if (placement) void placement.then(navigate);
    else navigate();
  }
  Menu.setApplicationMenu(null);
  app.on('before-quit', (event) => {
    if (main) {
      event.preventDefault();
      stop(() => app.quit());
    }
  });
  if (address) connect(address);
  else local('setup');
}

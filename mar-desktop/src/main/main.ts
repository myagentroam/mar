import type { Anchor } from './surface.ts';
import { prepareMenu, type Command } from './popup.ts';
import { nodeLabels } from '../node-labels.ts';
import { contextMenu } from './context-menu.ts';
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  Notification,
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
  permissions,
  confirm,
  configureTransport
} from './navigation.ts';
import { preferences } from './preferences.ts';
import { downloads } from './downloads.ts';
import { reloadShortcut } from './workbench-controls.ts';
import { nativeNotifications } from './native-notifications.ts';
import { createFrame } from './frame.ts';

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
  function publishAppearance(value?: Palette) {
    colors = value;
    for (const child of children) child.setBackgroundColor(value?.page ?? '#1a1a1a');
    pages.appearance(value);
  }
  function showDownloads(anchor?: Anchor) {
    local('downloads', anchor);
  }
  const publishDownloads = installBridge(
    () => ({ main, address, colors, files }),
    showMenu,
    publishAppearance,
    showDownloads,
    () => local('nodes')
  );
  app.on('second-instance', () => pages.focus(pages.setup ?? main?.win));
  app.on('window-all-closed', () => app.quit());
  let closing = false,
    afterClose: (() => void) | undefined;
  function stop(next?: () => void) {
    if (!main) {
      next?.();
      return;
    }
    if (closing) return;
    if (pages.busy() && !confirm(t, nodeLabels[locale].leave)) return;
    if (files?.busy() && !confirm(t, t.active)) return;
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
  function attach(win: BrowserWindow, web: WebContents, key: string) {
    contextMenu(web, t, () => colors, win);
    // A bare Alt opens the same trusted menu even when the toolbar is hidden.
    let alt = false;
    web.on('before-input-event', (event, input) => {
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
    guardNavigation(web, address, t, (win, kind) => {
      children.add(win);
      if (colors || kind === 'file') win.setBackgroundColor(colors?.page ?? '#1a1a1a');
      prefs.track(win, key + kind);
      attach(win, win.webContents, key);
      win.on('close', (e) => {
        if (!closing && files?.busy(win.webContents.id) && !confirm(t, t.active))
          e.preventDefault();
      });
      win.once('closed', () => {
        children.delete(win);
        if (closing) closeNext();
      });
    });
    web.on('will-prevent-unload', (event) => {
      if (!event.defaultPrevented) {
        closing = false;
        afterClose = undefined;
      }
    });
  }
  function connect(value: string) {
    address = value;
    failed = false;
    const key = createHash('sha256').update(serverRoot(address).href).digest('hex');
    const ses = session.fromPartition('persist:mar-' + key);

    configureTransport(ses, address);
    files = downloads(ses, update, publishDownloads, prefs);
    const frame = (main = createFrame(address, ses, prefs, showDownloads));
    const { win, web } = frame;
    const grant = prefs.notifications(key);
    permissions(ses, address, pages.askNotifications, web, grant);
    if (process.platform === 'win32') nativeNotifications(win, address, grant, Notification);
    prefs.track(win, key + 'main', true);
    attach(win, web, key);
    function connectionFailed() {
      if (main !== frame || closing || win.isDestroyed()) return;
      failed = true;
      // Settle first-paint presentation before the retry window takes focus.
      if (!win.isVisible()) win.showInactive();
      local('setup');
    }
    function resetDocument() {
      frame.layout(false);
      publishAppearance();
    }
    // Chromium also finishes error documents at the requested URL. Only a
    // successful main-frame response can become a startup address.
    let loaded = false;
    let recorded = false;
    web.on('did-navigate', (_, url, status) => {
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
      if (isMainFrame && !workbench(address, url)) resetDocument();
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
    web.on('render-process-gone', connectionFailed);
    win.on('page-title-updated', (event, title) => {
      event.preventDefault();
      win.setTitle(title + ' — MAR Desktop');
    });
    win.on('close', (event) => {
      // Only the final close may proceed to Chromium's beforeunload guard.
      if (closing && !children.size) return;
      event.preventDefault();
      if (!closing)
        queueMicrotask(() => {
          if (main === frame) stop();
        });
    });
    win.once('closed', () => {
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
    showAfterPaint(win, web);
    pages.setup?.close();
    void win.loadURL(address).catch((error) => {
      if (error.code !== 'ERR_ABORTED') connectionFailed();
    });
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

import { prepareMenu, type Command } from './popup.ts';
import { nodeLabels } from '../node-labels.ts';
import { contextMenu } from './context-menu.ts';
import { app, BrowserWindow, Menu, session, type WebContents } from 'electron';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { localPages } from './local-pages.ts';
import { installBridge } from './bridge.ts';
import { messages } from '../messages.ts';
import { workbench, serverAddress, serverRoot, type Palette } from './policy.ts';
import {
  showAfterPaint,
  guardNavigation,
  permissions,
  confirm,
  configureTransport
} from './navigation.ts';
import { preferences } from './preferences.ts';
import { downloads } from './downloads.ts';
import { createFrame } from './frame.ts';

// Composition root: only one active server and one owning workbench at a time.
if (!app.isPackaged)
  app.setPath(
    'userData',
    join(app.getPath('appData'), 'mar-desktop-dev', process.env.MAR_TEST_RUN_ID || 'default')
  );
app.setAppUserModelId('org.myagentroam.desktop');
if (!app.requestSingleInstanceLock()) app.quit();
else void app.whenReady().then(start);
function start() {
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
    () => ({ address, failed, files, colors, session: main?.web.session }),
    (value) => stop(() => connect(value)),
    prefs
  );
  const { local, update } = pages;
  function publishAppearance(value?: Palette) {
    colors = value;
    for (const child of children) child.setBackgroundColor(value?.page ?? '#1a1a1a');
    update();
  }
  function showDownloads() {
    local('downloads');
    files?.acknowledge();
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
    else main?.web.close({ waitForBeforeUnload: true });
  }
  function showMenu(win: BrowserWindow, web: WebContents, keyboard = false) {
    const commands: Command[] = [
      { icon: 'connection', label: t.change, click: () => local('setup') },
      { icon: 'node', label: nodeLabels[locale].title, click: () => local('nodes') },
      null,
      {
        icon: 'pin',
        label: t.pin,
        checked: win.isAlwaysOnTop(),
        click: () => win.setAlwaysOnTop(!win.isAlwaysOnTop())
      },
      { icon: 'close', label: t.close, click: () => win.close() },
      null,
      { icon: 'power', label: t.quit, click: () => stop(() => app.quit()) }
    ];
    void prepareMenu(win)(web, commands, colors, undefined, keyboard);
  }
  function attach(win: BrowserWindow, web: WebContents, key: string) {
    contextMenu(web, t, () => colors, win);
    // A bare Alt opens the same trusted menu even when the toolbar is hidden.
    let alt = false;
    web.on('before-input-event', (event, input) => {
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
      if (colors) win.setBackgroundColor(colors.page);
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
    files = downloads(ses, update, publishDownloads);
    const frame = (main = createFrame(address, ses));
    const { win, web } = frame;
    permissions(ses, address, t, web, prefs.notifications(key));
    const remember = prefs.track(win, key + 'main');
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
    web.on('did-navigate', (_, url, status) => {
      resetDocument();
      loaded = status >= 200 && status < 300;
      if (status >= 400 && workbench(address, url)) connectionFailed();
    });
    web.on('did-fail-load', (_, code, _message, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) loaded = false;
    });
    web.on('did-navigate-in-page', (_, url, isMainFrame) => {
      if (isMainFrame && !workbench(address, url)) resetDocument();
    });
    // Reloading the current page must not restore a forgotten server.
    let recorded = false;
    web.on('did-finish-load', () => {
      if (loaded && workbench(address, web.getURL())) {
        if (!recorded) {
          prefs.remember(address);
          prepareMenu(win);
        }
        recorded = true;
        failed = false;
      }
    });
    web.on('render-process-gone', connectionFailed);
    web.on('page-title-updated', (_, title) => win.setTitle(title + ' — MAR Desktop'));
    web.on('destroyed', () => {
      if (!win.isDestroyed()) {
        remember();
        win.destroy();
      }
    });
    win.on('close', (e) => {
      if (!web.isDestroyed()) {
        e.preventDefault();
        stop();
      }
    });
    win.once('closed', () => {
      main = undefined;
      files?.dispose();
      files = undefined;
      colors = undefined;
      pages.list?.close();
      update();
      const next = afterClose;
      afterClose = undefined;
      closing = false;
      next?.();
    });
    showAfterPaint(win, web);
    pages.setup?.close();
    void web.loadURL(address).catch((error) => {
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

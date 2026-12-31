import { join } from 'node:path';
import { dialog, shell, type Session, BrowserWindow, type WebContents } from 'electron';
import {
  clipboardPage,
  browserDocument,
  browserPreview,
  inside,
  workbench,
  isMarCertificate,
  serverRoot
} from './policy.ts';
import type { Messages } from '../messages.ts';
export const isolated = {
  nodeIntegration: false,
  contextIsolation: true,
  sandbox: true,
  webSecurity: true,
  webviewTag: false
};
export function confirm(t: Messages, message: string, yes = t.leave, no = t.stay) {
  return (
    dialog.showMessageBoxSync({
      type: 'question',
      message,
      buttons: [no, yes],
      defaultId: 0,
      cancelId: 0
    }) === 1
  );
}
/** Never strand a window on a stalled network, failed script or unsupported document. */
export function showAfterPaint(win: BrowserWindow, web: WebContents) {
  const timeout = setTimeout(show, 2000);
  function cleanup() {
    clearTimeout(timeout);
    web.ipc.off('desktop:painted', painted);
    win.off('closed', cleanup);
    win.off('show', cleanup);
  }
  function show() {
    cleanup();
    if (!win.isDestroyed() && !web.isDestroyed()) win.show();
  }
  function painted(event: Electron.IpcMainEvent) {
    if (event.senderFrame === web.mainFrame) show();
  }
  web.ipc.on('desktop:painted', painted);
  win.once('closed', cleanup);
  win.once('show', cleanup);
}
type ClipboardRole = NonNullable<ReturnType<typeof clipboardPage>>;
const consoleWindows = new WeakMap<WebContents, ClipboardRole>();
// Grants are scoped to the remote document, not the persistent server partition.
const fullscreenRequests = new WeakMap<WebContents, string>();
const keyboardDocuments = new WeakMap<WebContents, string>();
export function remoteKeyboardActive(web: WebContents) {
  const grant = keyboardDocuments.get(web);
  return !!grant && grant === web.getURL() && web.isFocused();
}
const fileWindow = (name: string) => /^mar-(?:chat-)?file-preview(?:$|:)/.test(name);

/** Cross-site authentication may redirect over HTTPS, but it never receives a native bridge. */
export function guardNavigation(
  contents: WebContents,
  address: string,
  t: Messages,
  child: (win: BrowserWindow, kind: string) => void,
  keyboardChanged?: (active: boolean) => void
) {
  const allowed = (url: string) =>
    inside(address, url) || url.startsWith('https://') || url === 'about:blank';
  contents.on('will-navigate', (event) => {
    if (!allowed(event.url)) event.preventDefault();
  });
  contents.on('will-redirect', (event) => {
    if (event.isMainFrame && !allowed(event.url)) event.preventDefault();
  });
  contents.on('will-prevent-unload', (event) => {
    if (confirm(t, t.unsaved)) event.preventDefault();
  });
  // Only the isolated main-frame preload can grant a single launch during activation.
  let activation: boolean | string = false;
  contents.ipc.on('desktop:link-activation', (event, value: boolean | string) => {
    if (event.senderFrame === contents.mainFrame && inside(address, contents.getURL()))
      activation = value;
  });
  contents.on('did-start-navigation', (event) => {
    if (event.isMainFrame) activation = false;
  });
  // The issuing document cannot close its hidden reservations after reload or exit.
  const reservations = new Set<BrowserWindow>();
  function releaseReservations() {
    for (const win of reservations) if (!win.isDestroyed()) win.close();
    reservations.clear();
  }
  contents.on('did-navigate', releaseReservations);
  contents.once('destroyed', releaseReservations);
  function openBrowser(url: string) {
    void shell.openExternal(url).catch(() => dialog.showErrorBox(t.browserTitle, t.browserError));
  }
  contents.setWindowOpenHandler(({ url, frameName, postBody }) => {
    const activated = activation === true || activation === url;
    const previewAllowed = !postBody && (activated || activation === 'preview');
    activation = false;
    const blank = url === 'about:blank' || url === '';
    if (
      !inside(address, contents.getURL()) ||
      (!blank && (!inside(address, url) || browserDocument(address, url)))
    ) {
      if (activated && !postBody && URL.canParse(url)) {
        const link = new URL(url);
        if (['https:', 'http:'].includes(link.protocol) && !link.username && !link.password)
          openBrowser(link.href);
      }
      return { action: 'deny' };
    }
    if (!blank && browserPreview(address, url)) {
      if (previewAllowed) openBrowser(url);
      return { action: 'deny' };
    }
    // Always overwrite this option, including false: window features are untrusted.
    const options = {
      marPreviewAllowed: blank && previewAllowed,
      autoHideMenuBar: true,
      show: !blank && !fileWindow(frameName),
      webPreferences: {
        ...isolated,
        session: contents.session,
        additionalArguments: ['--mar-origin=' + address],
        preload: join(__dirname, fileWindow(frameName) ? 'file.cjs' : 'external.cjs')
      }
    };
    return { action: 'allow', overrideBrowserWindowOptions: options };
  });
  contents.on('did-create-window', (win, details) => {
    const kind = details.frameName.startsWith('mar-html-preview')
      ? 'html'
      : details.frameName.startsWith('mar-markdown-preview')
        ? 'markdown'
        : 'file';
    // A user gesture reserves about:blank before the HTTP grant resolves. Intercept
    // only its first navigation, never redirects or later navigation of an editor.
    if ((!details.url || details.url === 'about:blank') && !fileWindow(details.frameName)) {
      reservations.add(win);
      win.once('closed', () => reservations.delete(win));
      win.webContents.once('will-navigate', (event) => {
        if (!reservations.delete(win)) return event.preventDefault();
        if (!browserPreview(address, event.url)) {
          if (allowed(event.url)) win.show();
          else win.close();
          return;
        }
        event.preventDefault();
        if (
          'marPreviewAllowed' in details.options &&
          details.options.marPreviewAllowed === true &&
          !details.postBody
        )
          openBrowser(event.url);
        win.close();
      });
    }
    // Named editors start at about:blank; remote control opens its Console URL directly.
    const opener = clipboardPage(address, contents.getURL());
    if (
      opener &&
      consoleWindows.get(contents) === opener &&
      (opener === 'main' || opener === 'file')
    ) {
      const role = clipboardPage(address, details.url);
      if (fileWindow(details.frameName)) consoleWindows.set(win.webContents, 'file');
      else if (details.frameName.startsWith('mar-html-preview'))
        consoleWindows.set(win.webContents, 'html');
      else if (role && role !== 'main') consoleWindows.set(win.webContents, role);
    }
    const remote = win.webContents;
    if (consoleWindows.get(remote) === 'remote') {
      const revoke = () => {
        fullscreenRequests.delete(remote);
        if (keyboardDocuments.delete(remote)) keyboardChanged?.(false);
      };
      win.once('closed', revoke);
      win.on('blur', revoke);
      remote.on('did-start-navigation', (event) => {
        if (event.isMainFrame) revoke();
      });
      remote.on('did-navigate-in-page', (_event, _url, mainFrame) => {
        if (!mainFrame) return;
        revoke();
        remote.send('desktop:remote-navigation');
      });
      remote.on('render-process-gone', revoke);
      remote.ipc.handle('desktop:remote-keyboard', (event, action) => {
        const frame = event.senderFrame;
        if (!frame || frame !== remote.mainFrame) return false;
        if (action === 'cancel-fullscreen') {
          fullscreenRequests.delete(remote);
          return true;
        }
        if (action === 'release') {
          if (keyboardDocuments.delete(remote)) keyboardChanged?.(false);
          return true;
        }
        if (
          !win.isFocused() ||
          !remote.isFocused() ||
          frame.url !== remote.getURL() ||
          clipboardPage(address, frame.url) !== 'remote'
        )
          return false;
        if (action === 'fullscreen') {
          fullscreenRequests.set(remote, frame.url);
          return true;
        }
        if (action !== 'control') return false;
        if (!keyboardDocuments.has(remote)) keyboardChanged?.(true);
        keyboardDocuments.set(remote, frame.url);
        return true;
      });
    }
    child(win, kind);
    // Apply placement and the workbench background first, not the network-bound palette wait.
    if (fileWindow(details.frameName)) {
      win.webContents.ipc.on('file:activate', (event) => {
        const frame = event.senderFrame;
        if (
          !frame ||
          frame !== win.webContents.mainFrame ||
          !inside(address, frame.url) ||
          new URL(frame.url).searchParams.get('standaloneFile') !== '1'
        )
          return;
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      });
      win.show();
    }
  });
}
export function permissions(
  session: Session,
  address: string,
  askNotifications: () => Promise<boolean>,
  owner: WebContents,
  notifications: { readonly granted: boolean; grant(): void }
) {
  const server = serverRoot(address);
  consoleWindows.set(owner, 'main');
  function clipboardAllowed(
    wc: WebContents | null,
    details: { isMainFrame: boolean; requestingUrl?: string }
  ) {
    if (!wc || !details.isMainFrame || !details.requestingUrl || owner.isDestroyed()) return false;
    const role = consoleWindows.get(wc);
    return (
      !!role &&
      clipboardPage(address, wc.getURL()) === role &&
      clipboardPage(address, details.requestingUrl) === role
    );
  }
  // A full-screen gesture never grants keyboard access to a view-only session.
  function remoteAllowed(
    wc: WebContents,
    permission: 'fullscreen' | 'keyboardLock',
    details: { isMainFrame: boolean; requestingUrl?: string }
  ) {
    if (!clipboardAllowed(wc, details) || details.requestingUrl !== wc.getURL() || !wc.isFocused())
      return false;
    return permission === 'fullscreen'
      ? fullscreenRequests.get(wc) === wc.getURL()
      : remoteKeyboardActive(wc) && !!BrowserWindow.fromWebContents(wc)?.isFullScreen();
  }
  session.setPermissionCheckHandler((wc, permission, origin, details) => {
    if (
      (permission === 'fullscreen' || permission === 'keyboardLock') &&
      wc &&
      consoleWindows.get(wc) === 'remote'
    )
      return (
        URL.canParse(origin) &&
        new URL(origin).origin === server.origin &&
        remoteAllowed(wc, permission, details)
      );
    if (permission === 'clipboard-read' || permission === 'clipboard-sanitized-write')
      return (
        URL.canParse(origin) &&
        new URL(origin).origin === server.origin &&
        clipboardAllowed(wc, details)
      );
    if (
      permission !== 'notifications' ||
      !notifications.granted ||
      !URL.canParse(origin) ||
      new URL(origin).origin !== server.origin ||
      owner.isDestroyed() ||
      !workbench(address, owner.getURL())
    )
      return false;
    // A worker has no requesting document. It can check an existing grant, not prompt.
    if (!wc) return !details.requestingUrl;
    return wc === owner && details.isMainFrame;
  });
  session.setPermissionRequestHandler((wc, permission, reply, details) => {
    if (
      (permission === 'fullscreen' || permission === 'keyboardLock') &&
      consoleWindows.get(wc) === 'remote'
    ) {
      const granted = remoteAllowed(wc, permission, details);
      if (permission === 'fullscreen') fullscreenRequests.delete(wc);
      return reply(granted);
    }
    if (permission === 'clipboard-read' || permission === 'clipboard-sanitized-write')
      return reply(clipboardAllowed(wc, details));
    if (
      wc !== owner ||
      !details.isMainFrame ||
      !workbench(address, wc.getURL()) ||
      !workbench(address, details.requestingUrl)
    )
      return reply(false);
    if (permission === 'fullscreen') return reply(true);
    if (permission !== 'notifications') return reply(false);
    if (notifications.granted) return reply(true);
    const frame = owner.mainFrame;
    void askNotifications()
      .then((approved) => {
        if (
          !approved ||
          owner.isDestroyed() ||
          owner.mainFrame !== frame ||
          !workbench(address, owner.getURL())
        )
          return reply(false);
        notifications.grant();
        reply(true);
      })
      .catch(() => reply(false));
  });
}

/** Worker fetches do not have a WebContents. Scope TLS trust to the dedicated MAR partition.
 * Electron's certificate callback only reports the hostname, so enforce the port on requests. */
export function configureTransport(session: Session, address: string) {
  const server = new URL(address);
  if (server.protocol !== 'https:') return;
  session.webRequest.onBeforeRequest({ urls: ['https://*/*', 'wss://*/*'] }, ({ url }, reply) => {
    reply({ cancel: new URL(url).hostname === server.hostname && !isMarCertificate(address, url) });
  });
  session.setCertificateVerifyProc(({ hostname, errorCode }, reply) => {
    const sameHost = hostname === server.hostname || '[' + hostname + ']' === server.hostname;
    reply(sameHost ? 0 : errorCode);
  });
}

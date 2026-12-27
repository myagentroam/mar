import { dialog, shell, type Session, type BrowserWindow, type WebContents } from 'electron';
import { browserPreview, inside, workbench, isMarCertificate, serverRoot } from './policy.ts';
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
/** Cross-site authentication may redirect over HTTPS, but it never receives a native bridge. */
export function guardNavigation(
  contents: WebContents,
  address: string,
  t: Messages,
  child: (win: BrowserWindow, kind: string) => void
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
  contents.setWindowOpenHandler(({ url }) => {
    const blank = url === 'about:blank' || url === '';
    if (!inside(address, contents.getURL()) || (!blank && !inside(address, url))) {
      if (
        URL.canParse(url) &&
        /^https?:\/\//.test(url) &&
        confirm(t, t.open + '\n' + new URL(url).origin, t.allow, t.cancel)
      )
        void shell.openExternal(url);
      return { action: 'deny' };
    }
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        autoHideMenuBar: true,
        webPreferences: { ...isolated, session: contents.session, preload: '' }
      }
    };
  });
  contents.on('did-create-window', (win, details) => {
    const kind = details.frameName.startsWith('mar-html-preview')
      ? 'html'
      : details.frameName.startsWith('mar-markdown-preview')
        ? 'markdown'
        : 'file';
    // A user gesture reserves about:blank before the HTTP grant resolves. Intercept
    // only its first navigation, never redirects or later navigation of an editor.
    if (details.url === 'about:blank' || !details.url) {
      const pending = win.webContents;
      pending.once('will-navigate', (event) => {
        if (!browserPreview(address, event.url)) return;
        event.preventDefault();
        void shell.openExternal(event.url).then(
          () => {
            if (!win.isDestroyed()) win.close();
          },
          () => {
            if (!win.isDestroyed()) void pending.loadURL(event.url);
          }
        );
      });
    }
    child(win, kind);
  });
}
export function permissions(
  session: Session,
  address: string,
  t: Messages,
  owner: WebContents,
  notifications: { readonly granted: boolean; grant(): void }
) {
  const server = serverRoot(address);
  session.setPermissionCheckHandler((wc, permission, origin, details) => {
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
      wc !== owner ||
      !details.isMainFrame ||
      !workbench(address, wc.getURL()) ||
      !workbench(address, details.requestingUrl)
    )
      return reply(false);
    if (permission === 'clipboard-sanitized-write' || permission === 'fullscreen')
      return reply(true);
    if (permission !== 'notifications') return reply(false);
    if (!notifications.granted && confirm(t, t.notify + '\n' + server.href, t.allow, t.deny))
      notifications.grant();
    reply(notifications.granted);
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

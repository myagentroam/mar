import type { Notification as NativeToast, BrowserWindow } from 'electron';
import { workbench } from './policy.ts';

// Only text nodes receive workbench content; the launch attribute belongs to Electron.
function xmlText(text: string) {
  return text
    .replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '\ufffd')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/** One projection per document. Native clicks never supply a URL or command. */
export function nativeNotifications(
  win: BrowserWindow,
  address: string,
  grant: { readonly granted: boolean },
  Notification: typeof NativeToast
) {
  const web = win.webContents;
  const live = new Map<number, NativeToast>();
  function clear() {
    const items = [...live.values()];
    live.clear();
    for (const toast of items) toast.close();
  }
  function activate(id: number, toast: NativeToast) {
    if (live.get(id) !== toast || win.isDestroyed() || !workbench(address, web.getURL())) return;
    live.delete(id);
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    web.send('desktop:notification-click', id);
  }
  // Windows keeps the card after the banner expires. Match only an Electron-generated
  // tag from this document, never an IPC sequence number supplied by a previous page.
  Notification.handleActivation((details) => {
    if (details.type !== 'click') return;
    const tag = new URLSearchParams(details.arguments).get('tag');
    if (!tag) return;
    for (const [id, toast] of live) if (toast.id === tag) return activate(id, toast);
  });
  web.on('did-navigate', clear);
  web.on('did-navigate-in-page', (_event, url, main) => {
    if (main && !workbench(address, url)) clear();
  });
  web.on('render-process-gone', clear);
  web.once('destroyed', clear);
  web.ipc.on('desktop:notification', (event, id: number, title: string, body: string) => {
    if (
      event.senderFrame !== web.mainFrame ||
      !workbench(address, web.getURL()) ||
      !grant.granted ||
      !Number.isSafeInteger(id)
    )
      return;
    if (title === undefined) {
      const toast = live.get(id);
      live.delete(id);
      toast?.close();
      return;
    }
    if (
      typeof title !== 'string' ||
      typeof body !== 'string' ||
      live.has(id) ||
      live.size >= 2048 ||
      !Notification.isSupported() ||
      (win.isFocused() && web.isFocused() && !win.isMinimized())
    )
      return;
    const toast = new Notification({ title: title.slice(0, 256), body: body.slice(0, 1024) });
    // The default template omits launch arguments for clicks on the card body.
    toast.toastXml = `<toast launch="type=click&amp;tag=${toast.id}"><visual><binding template="ToastGeneric"><text>${xmlText(toast.title)}</text><text>${xmlText(toast.body)}</text></binding></visual></toast>`;
    live.set(id, toast);
    toast.once('click', () => activate(id, toast));
    const retire = () => {
      if (live.get(id) === toast) live.delete(id);
    };
    toast.once('failed', (_event, error) => {
      retire();
      console.warn('Desktop notification failed:', error);
    });
    toast.once('close', (event) => {
      if (event?.reason !== 'timedOut') retire();
    });
    toast.show();
  });
}

import { BrowserWindow, type Session } from 'electron';
import { join } from 'node:path';
import { isolated } from './navigation.ts';
import { serverRoot } from './policy.ts';

/** Windows are owned by one server/account lifetime. Manual popups are never adopted. */
export function appWindows(
  address: string,
  session: Session,
  scope: string,
  attach: (win: BrowserWindow, placement: string) => void,
  changed: () => void
) {
  const windows = new Map<string, BrowserWindow>();
  const pending = new Set<string>();
  function remove(id: string) {
    const win = windows.get(id);
    if (!win) return;
    windows.delete(id);
    pending.delete(id);
    win.destroy();
  }
  function pause(hide: boolean) {
    for (const id of pending) remove(id);
    if (hide) for (const win of windows.values()) win.hide();
  }
  function activate(id: string, existingOnly = false) {
    const old = windows.get(id);
    if (old) {
      if (pending.has(id)) return true;
      if (!existingOnly && old.isFocused()) {
        old.hide();
        return true;
      }
      if (old.isMinimized()) old.restore();
      old.show();
      old.focus();
      return true;
    }
    if (existingOnly) return false;
    const url = new URL('apps/' + id + '/', serverRoot(address)).href;
    const win = new BrowserWindow({
      show: false,
      width: 520,
      height: 620,
      autoHideMenuBar: true,
      webPreferences: {
        ...isolated,
        session,
        preload: join(__dirname, 'external.cjs'),
        additionalArguments: ['--mar-origin=' + address]
      }
    });
    windows.set(id, win);
    pending.add(id);
    const web = win.webContents;
    web.on('will-navigate', (event) => {
      if (event.url !== url) event.preventDefault();
    });
    web.on('will-redirect', (event) => {
      if (event.isMainFrame && event.url !== url) event.preventDefault();
    });
    attach(win, scope + ':app:' + id);
    function reveal() {
      clearTimeout(timer);
      if (windows.get(id) !== win || !pending.delete(id)) return;
      win.show();
    }
    const timer = setTimeout(reveal, 2000);
    win.once('ready-to-show', reveal);
    win.once('closed', () => {
      clearTimeout(timer);
      if (windows.get(id) === win) {
        windows.delete(id);
        pending.delete(id);
        changed();
      }
    });
    web.once('render-process-gone', () => {
      if (!win.isDestroyed()) win.destroy();
    });
    void win.loadURL(url).catch(() => {
      if (!win.isDestroyed()) win.destroy();
    });
    changed();
    return true;
  }
  return {
    ids: () => [...windows.keys()],
    activate,
    cancelOpening(id: string) {
      if (pending.has(id)) remove(id);
    },
    pause,
    remove,
    dispose() {
      for (const id of windows.keys()) remove(id);
    }
  };
}

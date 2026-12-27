import { BrowserWindow, nativeTheme, screen, type WebContents } from 'electron';
import { join } from 'node:path';
import { isolated } from './navigation.ts';
import type { Palette } from './policy.ts';

export type Command = {
  label: string;
  icon: string;
  enabled?: boolean;
  checked?: boolean;
  click: () => void;
} | null;
// One trusted renderer per owner. Never retain command closures between invocations.
const menus = new WeakMap<BrowserWindow, ReturnType<typeof createMenu>>();
export function prepareMenu(owner: BrowserWindow) {
  let menu = menus.get(owner);
  if (!menu) {
    menu = createMenu(owner);
    menus.set(owner, menu);
  }
  return menu;
}
function createMenu(owner: BrowserWindow) {
  const win = new BrowserWindow({
    parent: owner,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    skipTaskbar: true,
    hasShadow: false,
    width: 220,
    height: 360,
    webPreferences: { ...isolated, partition: 'mar-local', preload: join(__dirname, 'popup.cjs') }
  });
  const web = win.webContents;
  let sequence = 0;
  let request:
    { id: number; source: WebContents; items: Command[]; point?: Electron.Point } | undefined;
  function dismiss() {
    const last = request;
    request = undefined;
    last?.source.off('destroyed', dismiss);
    last?.source.off('did-start-navigation', dismiss);
    if (!win.isDestroyed() && win.isVisible()) win.hide();
  }
  const dispose = () => {
    if (!win.isDestroyed()) win.destroy();
  };
  owner.once('closed', dispose);
  win.once('closed', () => {
    dismiss();
    owner.off('closed', dispose);
    menus.delete(owner);
  });
  win.on('blur', dismiss);
  web.on('render-process-gone', dispose);
  web.setWindowOpenHandler(() => ({ action: 'deny' }));
  web.on('will-navigate', (e) => e.preventDefault());
  web.ipc.on('popup:size', (_, id: number, width: number, height: number) => {
    if (!request || request.id !== id) return;
    if (owner.isDestroyed() || !owner.isFocused()) return dismiss();
    const { point } = request;
    const bounds = owner.getContentBounds();
    const anchor = point ?? { x: bounds.x + bounds.width - 148, y: bounds.y + 40 };
    const area = screen.getDisplayNearestPoint(anchor).workArea;
    const x = Math.min(
      area.x + area.width - width,
      Math.max(area.x, anchor.x - (point ? 10 : width - 10))
    );
    const y = Math.min(area.y + area.height - height, Math.max(area.y, anchor.y - 7));
    win.setBounds({ x, y, width, height });
    win.show();
  });
  web.ipc.on('popup:select', (_, id: number, index: number) => {
    if (!request || request.id !== id || !win.isVisible()) return;
    const { source, items } = request;
    const item = items[index];
    dismiss();
    if (owner.isDestroyed() || source.isDestroyed()) return;
    owner.focus();
    source.focus();
    if (item && item.enabled !== false) item.click();
  });
  const ready = win.loadFile(join(__dirname, 'popup.html')).catch(dispose);
  return async (
    source: WebContents,
    items: Command[],
    colors?: Palette,
    point?: Electron.Point,
    keyboard = false
  ) => {
    dismiss();
    const id = ++sequence;
    request = { id, source, items, point };
    source.once('destroyed', dismiss);
    source.once('did-start-navigation', dismiss);
    await ready;
    if (request?.id !== id || win.isDestroyed()) return;
    web.send(
      'popup:open',
      id,
      keyboard,
      items.map(
        (item) =>
          item && {
            label: item.label,
            icon: item.icon,
            enabled: item.enabled,
            checked: item.checked
          }
      ),
      colors,
      nativeTheme.shouldUseDarkColors
    );
  };
}

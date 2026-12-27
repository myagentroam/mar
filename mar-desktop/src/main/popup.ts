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
let active: BrowserWindow | undefined;
/** Only the local popup can select an index in this invocation's command list. */
export function popup(
  owner: BrowserWindow,
  source: WebContents,
  items: Command[],
  colors?: Palette,
  point?: Electron.Point
) {
  active?.destroy();
  const bounds = owner.getContentBounds();
  const anchor = point ?? { x: bounds.x + bounds.width - 148, y: bounds.y + 40 };
  const area = screen.getDisplayNearestPoint(anchor).workArea;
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
  active = win;
  const web = win.webContents;
  const dismiss = () => win.destroy();
  source.once('destroyed', dismiss);
  source.once('did-start-navigation', dismiss);
  win.once('closed', () => {
    if (active === win) active = undefined;
    source.off('destroyed', dismiss);
    source.off('did-start-navigation', dismiss);
  });
  win.once('blur', dismiss);
  web.setWindowOpenHandler(() => ({ action: 'deny' }));
  web.on('will-navigate', (e) => e.preventDefault());
  web.ipc.once('popup:size', (_, width: number, height: number) => {
    if (owner.isDestroyed() || !owner.isFocused()) return dismiss();
    const x = Math.min(
      area.x + area.width - width,
      Math.max(area.x, anchor.x - (point ? 10 : width - 10))
    );
    const y = Math.min(area.y + area.height - height, Math.max(area.y, anchor.y - 7));
    win.setBounds({ x, y, width, height });
    win.show();
  });
  web.ipc.once('popup:select', (_, index: number) => {
    const item = items[index];
    dismiss();
    if (owner.isDestroyed() || source.isDestroyed()) return;
    owner.focus();
    source.focus();
    if (item && item.enabled !== false) item.click();
  });
  web.once('did-finish-load', () =>
    web.send(
      'popup:open',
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
    )
  );
  void win.loadFile(join(__dirname, 'popup.html')).catch(() => {
    if (!win.isDestroyed()) dismiss();
  });
}

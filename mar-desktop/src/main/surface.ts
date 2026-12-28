import { nativeTheme, WebContentsView, type BrowserWindow } from 'electron';
import { join } from 'node:path';
import { isolated } from './navigation.ts';
import type { Palette } from './policy.ts';

export function windowBackground(colors?: Palette) {
  return colors?.page ?? (nativeTheme.shouldUseDarkColors ? '#1a1a1a' : '#f8fbff');
}

export type Anchor = { right: number; bottom: number };

/** Local content stays isolated, but has no OS window, taskbar entry or native title bar. */
export function surface(
  owner: BrowserWindow,
  preload: string,
  lifetime: 'document' | 'window' = 'document'
) {
  const view = new WebContentsView({
    webPreferences: {
      ...isolated,
      partition: 'mar-local',
      preload: join(__dirname, preload)
    }
  });
  const web = view.webContents;
  view.setBackgroundColor('#00000000');
  web.setWindowOpenHandler(() => ({ action: 'deny' }));
  web.on('will-navigate', (e) => e.preventDefault());
  const close = () => {
    if (!web.isDestroyed()) web.close();
  };
  const source = owner.webContents;
  // Attachment navigations never commit a document and must keep the list alive.
  owner.once('closed', close);
  if (lifetime === 'document') source.on('did-navigate', close);
  web.once('destroyed', () => {
    owner.off('closed', close);
    source.off('did-navigate', close);
    if (!owner.isDestroyed()) owner.contentView.removeChildView(view);
  });
  return view;
}

/** Toolbar coordinates are CSS pixels; Electron child bounds are client DIPs. */
export function anchored(
  owner: BrowserWindow,
  anchor: Anchor | undefined,
  width: number,
  height: number
) {
  const [w, h] = owner.getContentSize();
  const scale = owner.webContents.getZoomFactor();
  const right = anchor ? Math.round(anchor.right * scale) : w - 148;
  const top = anchor ? Math.round(anchor.bottom * scale) + 5 : Math.round(40 * scale) + 4;
  const x = Math.max(0, Math.min(right, w - 8) - width);
  const y = Math.max(0, Math.min(top, h - 40));
  return { x, y, width: Math.min(w, width), height: Math.min(height, h - y) };
}

import {
  app,
  BrowserWindow,
  WebContentsView,
  type Session,
  systemPreferences,
  nativeTheme
} from 'electron';
import { join } from 'node:path';
import { isolated } from './navigation.ts';
import type { Palette } from './policy.ts';
/** Keep legacy and login pages below caption controls. Resize the same view after handshake. */
export function createFrame(address: string, session: Session) {
  const overlay = process.platform === 'win32';
  const height = 32;
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    show: false,
    autoHideMenuBar: true,
    title: 'MAR Desktop',
    backgroundColor: '#1a1a1a',
    ...(overlay
      ? {
          titleBarStyle: 'hidden',
          titleBarOverlay: { height, color: '#1a1a1a', symbolColor: '#ffffff' }
        }
      : {}),
    webPreferences: isolated
  });
  void win.loadFile(join(__dirname, 'frame.html'));
  const view = new WebContentsView({
    webPreferences: {
      ...isolated,
      session,
      preload: join(__dirname, 'remote.cjs'),
      additionalArguments: ['--mar-origin=' + address, '--mar-desktop-version=' + app.getVersion()]
    }
  });
  win.contentView.addChildView(view);
  const web = view.webContents;
  let fused = false;
  function resize() {
    const { width, height: h } = win.getContentBounds();
    const y = overlay && !fused && !win.isFullScreen() ? height : 0;
    view.setBounds({ x: 0, y, width, height: Math.max(0, h - y) });
  }
  function appearance(colors?: Palette) {
    const system = nativeTheme.shouldUseHighContrastColors;
    const background = system ? systemPreferences.getColor('window') : (colors?.page ?? '#1a1a1a');
    win.setBackgroundColor(background);
    view.setBackgroundColor(background);
    if (overlay)
      win.setTitleBarOverlay({
        // The integrated toolbar includes the workbench's 8 DIP top gutter.
        height: fused ? 40 : height,
        color: system ? background : fused ? '#00000000' : (colors?.chrome ?? background),
        symbolColor: system
          ? systemPreferences.getColor('window-text')
          : (colors?.text ?? '#ffffff')
      });
  }
  function layout(ready: boolean, colors?: Palette) {
    fused = ready;
    resize();
    appearance(colors);
  }
  win.on('resize', resize);
  win.on('enter-full-screen', resize);
  win.on('leave-full-screen', resize);
  win.on('focus', () => {
    if (!web.isDestroyed()) web.focus();
  });
  win.once('closed', () => {
    if (!web.isDestroyed()) web.close();
  });
  resize();
  return { win, web, layout, appearance };
}

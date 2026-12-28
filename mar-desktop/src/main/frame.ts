import { app, BrowserWindow, type Session, systemPreferences, nativeTheme } from 'electron';
import { join } from 'node:path';
import { workbenchControls } from './workbench-controls.ts';
import { isolated } from './navigation.ts';
import { workbench, type Palette } from './policy.ts';
/** The server document owns the native window directly, including its persistent session. */
export function createFrame(
  address: string,
  session: Session,
  prefs: { zoom: number },
  downloads: () => void
) {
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
    webPreferences: {
      ...isolated,
      session,
      preload: join(__dirname, 'remote.cjs'),
      additionalArguments: ['--mar-origin=' + address, '--mar-desktop-version=' + app.getVersion()]
    }
  });
  const web = win.webContents;
  let fused = false;
  let palette: Palette | undefined;
  function appearance(colors?: Palette) {
    palette = colors;
    const system = nativeTheme.shouldUseHighContrastColors;
    const background = system ? systemPreferences.getColor('window') : (colors?.page ?? '#1a1a1a');
    win.setBackgroundColor(background);
    if (overlay)
      win.setTitleBarOverlay({
        // The integrated toolbar includes the workbench's 8 DIP top gutter.
        height: Math.round((fused ? 40 : height) * web.getZoomFactor()),
        color: system ? background : fused ? '#00000000' : (colors?.chrome ?? background),
        symbolColor: system
          ? systemPreferences.getColor('window-text')
          : (colors?.text ?? '#ffffff')
      });
  }
  function layout(ready: boolean, colors?: Palette) {
    fused = ready;
    if (overlay) syncCaption();
    appearance(colors);
  }
  function syncCaption() {
    web.send(
      'desktop:caption',
      win.isFullScreen() ? 0 : fused ? 40 : height,
      web.getZoomFactor(),
      workbench(address, web.getURL())
    );
  }
  if (overlay) {
    win.on('enter-full-screen', syncCaption);
    win.on('leave-full-screen', syncCaption);
    web.on('dom-ready', syncCaption);
    web.on('did-navigate-in-page', (_event, _url, main) => {
      if (main) syncCaption();
    });
  }
  const controls = workbenchControls(win, address, prefs, downloads, () => {
    if (overlay) {
      appearance(palette);
      syncCaption();
    }
  });
  return { win, web, layout, appearance, controls };
}

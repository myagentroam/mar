import { windowBackground } from './surface.ts';
import { app, BrowserWindow, type Session, systemPreferences, nativeTheme } from 'electron';
import { join } from 'node:path';
import { workbenchControls } from './workbench-controls.ts';
import { hostActions } from './host-actions.ts';
import { isolated } from './navigation.ts';
import type { Palette } from './policy.ts';
/** Keep the server session in the main renderer and window controls in an isolated local view. */
export function createFrame(
  address: string,
  session: Session,
  prefs: { zoom: number },
  commands: Parameters<typeof hostActions>[1]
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
  const actions = hostActions(win, commands);
  let fused = false;
  let palette: Palette | undefined;
  function appearance(colors?: Palette) {
    palette = colors;
    actions.appearance(colors);
    const system = nativeTheme.shouldUseHighContrastColors;
    const background = system ? systemPreferences.getColor('window') : windowBackground(colors);
    win.setBackgroundColor(background);
    if (overlay)
      win.setTitleBarOverlay({
        // The integrated toolbar includes the workbench's 8 DIP top gutter.
        height: Math.round((fused ? 40 : height) * web.getZoomFactor()),
        color: system ? background : fused ? '#00000000' : (colors?.chrome ?? background),
        symbolColor: system
          ? systemPreferences.getColor('window-text')
          : (colors?.text ?? (nativeTheme.shouldUseDarkColors ? '#ffffff' : '#1a1a1a'))
      });
  }
  function layout(ready: boolean, colors?: Palette) {
    fused = ready;
    syncCaption();
    appearance(colors);
  }
  function syncCaption() {
    actions.layout(fused);
    web.send('desktop:caption', win.isFullScreen() ? 0 : fused ? 40 : height, web.getZoomFactor());
  }
  win.on('enter-full-screen', syncCaption);
  win.on('leave-full-screen', syncCaption);
  web.on('dom-ready', syncCaption);
  const controls = workbenchControls(
    win,
    address,
    prefs,
    () => commands.downloads(actions.downloadAnchor()),
    () => {
      appearance(palette);
      syncCaption();
    }
  );
  actions.web.on('before-input-event', controls.handleInput);
  appearance();
  return { win, web, layout, appearance, controls, actions };
}

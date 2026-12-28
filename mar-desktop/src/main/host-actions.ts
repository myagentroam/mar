import type { BrowserWindow } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { surface, type Anchor } from './surface.ts';
import type { DownloadStatus } from '../download-entry.ts';
import type { Palette } from './policy.ts';
import type { messages } from '../messages.ts';

// This view belongs to the window, not the server document. Before the first
// response it paints the local connecting screen; later it covers only the two actions.
export function hostActions(
  win: BrowserWindow,
  commands: {
    locale: keyof typeof messages;
    menu: (keyboard: boolean, anchor: Anchor) => void;
    downloads: (anchor: Anchor) => void;
    dismiss: () => void;
  }
) {
  const view = surface(win, 'local.cjs', 'window');
  const web = view.webContents;
  const path = join(__dirname, 'index.html');
  const url = pathToFileURL(path).href + '#actions';
  let locale = commands.locale;
  let loading = true,
    fused = false,
    ready = false;
  let colors: Palette | undefined;
  let status: DownloadStatus = { active: false, failed: false };
  let right = 0,
    bottom = 0;
  function render(event?: DownloadStatus['event']) {
    if (win.isDestroyed() || web.isDestroyed()) return;
    const [width, height] = win.getContentSize();
    const scale = win.webContents.getZoomFactor();
    const full = win.isFullScreen();
    const inset = process.platform === 'win32' && !full ? 146 : 0;
    right = width - inset;
    bottom = Math.round((fused ? 36 : 32) * scale);
    const w = Math.ceil(68 * scale),
      h = Math.ceil(32 * scale);
    view.setBounds(
      loading ? { x: 0, y: 0, width, height } : { x: right - w, y: bottom - h, width: w, height: h }
    );
    view.setVisible(loading || fused || !full);
    if (ready)
      web.send('actions:state', {
        locale,
        loading,
        scale,
        inset,
        colors,
        status: { ...status, event }
      });
  }
  const resize = () => render();
  win.on('resize', resize);
  web.once('destroyed', () => win.off('resize', resize));
  function downloadAnchor() {
    const scale = win.webContents.getZoomFactor();
    return { right: right / scale - 36, bottom: bottom / scale };
  }
  web.ipc.on('actions:open', (e, kind, keyboard) => {
    if (
      !ready ||
      e.senderFrame !== web.mainFrame ||
      web.getURL() !== url ||
      win.isDestroyed() ||
      !win.isFocused() ||
      !view.getVisible()
    )
      return;
    const scale = win.webContents.getZoomFactor();
    const anchor = { right: right / scale, bottom: bottom / scale };
    if (kind === 'dismiss') {
      commands.dismiss();
      win.webContents.focus();
    }
    if (kind === 'more') commands.menu(keyboard === true, anchor);
    if (kind === 'downloads') commands.downloads(downloadAnchor());
  });
  web.on('did-finish-load', () => {
    ready = true;
    render();
  });
  web.on('render-process-gone', () => {
    ready = false;
    if (!win.isDestroyed()) web.reload();
  });
  render();
  win.contentView.addChildView(view);
  void web.loadFile(path, { hash: 'actions' }).catch(() => {
    if (!web.isDestroyed()) web.reload();
  });
  return {
    web,
    downloadAnchor,
    language(value = commands.locale) {
      locale = value;
      render();
    },
    connected() {
      if (loading) {
        loading = false;
        render();
      }
    },
    layout(value: boolean) {
      fused = value;
      render();
    },
    appearance(value?: Palette) {
      colors = value;
      render();
    },
    downloads(value: DownloadStatus) {
      status = { active: value.active, failed: value.failed };
      render(value.event);
    }
  };
}

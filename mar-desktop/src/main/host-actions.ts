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
  // Resizing the button view under the pointer generates spurious leave/enter events.
  // Attach a read-only surface below it only for the lifetime of a visible hint.
  let bubble: ReturnType<typeof surface> | undefined;
  let hint: { text: string; center: number } | undefined;
  function hideHint() {
    if (!hint) return;
    hint = undefined;
    if (bubble && !win.isDestroyed()) {
      if (!bubble.webContents.isDestroyed()) bubble.webContents.send('actions:paint', '');
      win.contentView.removeChildView(bubble);
    }
  }
  function dismissHint() {
    if (!hint) return false;
    hideHint();
    if (ready && !web.isDestroyed()) web.send('actions:dismiss-hint');
    return true;
  }
  function paintHint() {
    if (!bubble || !hint || win.isDestroyed() || !view.getVisible()) return;
    const width = Math.min(right, 360);
    bubble.setBounds({ x: right - width, y: bottom, width, height: 96 });
    win.contentView.addChildView(bubble);
    bubble.webContents.send('actions:paint', hint.text, width - hint.center, colors);
  }
  web.ipc.on('actions:hint', (e, text, center) => {
    if (!ready || e.senderFrame !== web.mainFrame || web.getURL() !== url) return;
    if (!text) return hideHint();
    if (
      typeof text !== 'string' ||
      text.length > 256 ||
      !Number.isFinite(center) ||
      !view.getVisible()
    )
      return;
    hint = { text, center };
    if (!bubble) {
      bubble = surface(win, 'local.cjs', 'window');
      bubble.webContents.once('render-process-gone', () => bubble?.webContents.close());
      bubble.webContents.once('destroyed', () => {
        bubble = undefined;
      });
      void bubble.webContents
        .loadFile(path, { hash: 'hint' })
        .then(paintHint)
        .catch(() => bubble?.webContents.close());
    } else if (!bubble.webContents.isLoading()) paintHint();
  });
  win.on('blur', dismissHint);
  web.on('render-process-gone', hideHint);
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
    if (!view.getVisible()) dismissHint();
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
  const resize = () => {
    dismissHint();
    render();
  };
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
    dismissHint,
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
      if (hint && !bubble?.webContents.isLoading()) paintHint();
    },
    downloads(value: DownloadStatus) {
      status = { active: value.active, failed: value.failed };
      render(value.event);
    }
  };
}

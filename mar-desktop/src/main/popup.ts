import { type BrowserWindow, nativeTheme, type WebContents } from 'electron';
import { join } from 'node:path';
import { surface, anchored, type Anchor } from './surface.ts';
import type { Palette } from './policy.ts';

import { reloadShortcut, type workbenchControls, type ZoomAction } from './workbench-controls.ts';
type ZoomMenu = {
  controls: ReturnType<typeof workbenchControls>;
  labels: Record<ZoomAction | 'zoom', string>;
};
export type ZoomView = {
  labels: ZoomMenu['labels'];
  state: ReturnType<ZoomMenu['controls']['zoom']>;
};
export type Command = {
  label: string;
  icon: string;
  enabled?: boolean;
  reload?: boolean;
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
// Update existing surfaces only. A pending open must also use the latest palette.
export function updateMenuPalette(owner: BrowserWindow, colors?: Palette) {
  menus.get(owner)?.appearance(colors);
}
function createMenu(owner: BrowserWindow) {
  const view = surface(owner, 'popup.cjs');
  view.setBounds({ x: 0, y: 0, width: 220, height: 360 });
  const web = view.webContents;
  let sequence = 0;
  let request:
    | {
        id: number;
        colors?: Palette;
        source: WebContents;
        items: Command[];
        zoom?: ZoomMenu;
        point?: Electron.Point;
        anchor?: Anchor;
      }
    | undefined;
  function dismiss() {
    const last = request;
    request = undefined;
    last?.source.off('destroyed', dismiss);
    last?.source.off('did-start-navigation', dismiss);
    if (
      last &&
      !owner.isDestroyed() &&
      !web.isDestroyed() &&
      owner.contentView.children.includes(view)
    )
      web.send('popup:hide', last.id);
    if (last && !owner.isDestroyed() && !last.source.isDestroyed() && owner.isFocused())
      last.source.focus();
  }
  const dispose = () => {
    if (!web.isDestroyed()) web.close();
  };
  web.once('destroyed', () => {
    if (!owner.isDestroyed()) {
      owner.webContents.ipc.off('desktop:dismiss', dismiss);
      owner.webContents.ipc.off('desktop:downloads', dismiss);
    }
    owner.off('blur', dismiss);
    owner.off('resize', dismiss);
    dismiss();
    menus.delete(owner);
  });
  owner.webContents.ipc.on('desktop:dismiss', dismiss);
  owner.webContents.ipc.on('desktop:downloads', dismiss);
  owner.on('blur', dismiss);
  owner.on('resize', dismiss);
  web.on('blur', dismiss);
  web.on('render-process-gone', dispose);
  web.ipc.on('popup:hidden', (_, id: number) => {
    // An exit can finish after the same surface has already reopened.
    if (!request && sequence === id && !owner.isDestroyed())
      owner.contentView.removeChildView(view);
  });
  web.ipc.on('popup:size', (_, id: number, width: number, height: number) => {
    if (!request || request.id !== id) return;
    if (owner.isDestroyed() || !owner.isFocused()) return dismiss();
    const { point, anchor } = request;
    const bounds = owner.getContentBounds();
    const rect = anchored(owner, anchor, width, height);
    if (point) {
      rect.x = Math.max(0, Math.min(point.x - bounds.x - 10, bounds.width - width));
      rect.y = Math.max(0, Math.min(point.y - bounds.y - 10, bounds.height - height));
      rect.height = Math.min(bounds.height, height);
    } else {
      rect.x = Math.min(bounds.width - rect.width, rect.x + 10);
      rect.y = Math.max(0, rect.y - 10);
    }
    view.setBounds(rect);
    owner.contentView.addChildView(view);
    web.focus();
    web.send('popup:show', id);
  });
  web.on('before-input-event', (event, input) => {
    if (request && reloadShortcut(input)) {
      const reload = request.items.find((item) => item?.reload);
      if (!reload || reload.enabled === false) return;
      event.preventDefault();
      if (input.isAutoRepeat) return;
      const { source } = request;
      dismiss();
      if (!source.isDestroyed()) reload.click();
      return;
    }
    if (!request?.zoom) return;
    const { id, zoom } = request;
    const state = zoom.controls.handleInput(event, input);
    if (state) web.send('popup:zoom', id, state);
  });
  web.ipc.on('popup:zoom', (event, id, action) => {
    if (
      !request?.zoom ||
      request.id !== id ||
      event.senderFrame !== web.mainFrame ||
      !owner.contentView.children.includes(view)
    )
      return;
    if (action === 'in' || action === 'out' || action === 'reset')
      web.send('popup:zoom', id, request.zoom.controls.zoom(action));
  });
  web.ipc.on('popup:select', (_, id: number, index: number) => {
    if (!request || request.id !== id || !owner.contentView.children.includes(view)) return;
    const { source, items } = request;
    const item = items[index];
    dismiss();
    if (owner.isDestroyed() || source.isDestroyed()) return;
    owner.focus();
    source.focus();
    if (item && item.enabled !== false) item.click();
  });
  const ready = web.loadFile(join(__dirname, 'popup.html')).catch(dispose);
  const open = async (
    source: WebContents,
    items: Command[],
    colors?: Palette,
    point?: Electron.Point,
    keyboard = false,
    anchor?: Anchor,
    zoom?: ZoomMenu,
    locale?: string
  ) => {
    const toggle = request && !point && !request.point && !keyboard;
    dismiss();
    if (toggle) return;
    const id = ++sequence;
    request = { id, source, items, point, anchor, zoom, colors };
    source.once('destroyed', dismiss);
    source.once('did-start-navigation', dismiss);
    await ready;
    if (request?.id !== id || web.isDestroyed()) return;
    web.send(
      'popup:open',
      id,
      keyboard,
      items.map(
        (item) =>
          item && {
            label: item.label,
            icon: item.icon,
            reload: item.reload,
            enabled: item.enabled
          }
      ),
      request.colors,
      nativeTheme.shouldUseDarkColors,
      zoom && { labels: zoom.labels, state: zoom.controls.zoom() },
      locale
    );
  };
  return Object.assign(open, {
    appearance(colors?: Palette) {
      if (!request || web.isDestroyed()) return;
      request.colors = colors;
      web.send('popup:palette', request.id, colors, nativeTheme.shouldUseDarkColors);
    }
  });
}

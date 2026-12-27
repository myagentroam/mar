import { Menu, clipboard, type WebContents, type MenuItemConstructorOptions } from 'electron';
import type { Messages } from '../messages.ts';

/** Chromium emits context-menu only when the Web application's own menu did not consume the event. */
export function contextMenu(web: WebContents, t: Messages, downloads?: () => void) {
  web.on('context-menu', (_, params) => {
    const items: MenuItemConstructorOptions[] = [];
    const flags = params.editFlags;
    if (params.isEditable) {
      items.push(
        { label: t.undo, enabled: flags.canUndo, click: () => web.undo() },
        { label: t.redo, enabled: flags.canRedo, click: () => web.redo() },
        { type: 'separator' },
        { label: t.cut, enabled: flags.canCut, click: () => web.cut() }
      );
    }
    if (params.isEditable || params.selectionText)
      items.push({ label: t.copy, enabled: flags.canCopy, click: () => web.copy() });
    if (params.isEditable)
      items.push(
        { label: t.paste, enabled: flags.canPaste, click: () => web.paste() },
        { type: 'separator' },
        { label: t.all, enabled: flags.canSelectAll, click: () => web.selectAll() }
      );
    if (params.linkURL && /^https?:\/\//.test(params.linkURL))
      items.push({ label: t.copyLink, click: () => clipboard.writeText(params.linkURL) });
    if (params.mediaType === 'image' && params.hasImageContents)
      items.push({ label: t.copyImage, click: () => web.copyImageAt(params.x, params.y) });
    if (!items.length && downloads) {
      const nav = web.navigationHistory;
      items.push(
        { label: t.back, enabled: nav.canGoBack(), click: () => nav.goBack() },
        { label: t.forward, enabled: nav.canGoForward(), click: () => nav.goForward() },
        { label: t.reload, click: () => web.reload() },
        { type: 'separator' },
        { label: t.downloads, click: downloads }
      );
    }
    if (items.length) Menu.buildFromTemplate(items).popup({ x: params.x, y: params.y });
  });
}

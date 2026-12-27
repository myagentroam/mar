import { prepareMenu, type Command } from './popup.ts';
import type { Palette } from './policy.ts';
import { BrowserWindow, screen, clipboard, type WebContents } from 'electron';
import type { Messages } from '../messages.ts';

/** Chromium emits context-menu only when the Web application's own menu did not consume the event. */
export function contextMenu(
  web: WebContents,
  t: Messages,
  palette: () => Palette | undefined,
  parent?: BrowserWindow
) {
  web.on('context-menu', (_, params) => {
    const items: Command[] = [];
    const flags = params.editFlags;
    if (params.isEditable) {
      items.push(
        { icon: 'undo', label: t.undo, enabled: flags.canUndo, click: () => web.undo() },
        { icon: 'redo', label: t.redo, enabled: flags.canRedo, click: () => web.redo() },
        null,
        { icon: 'clear', label: t.cut, enabled: flags.canCut, click: () => web.cut() }
      );
    }
    if (params.isEditable || params.selectionText)
      items.push({ icon: 'copy', label: t.copy, enabled: flags.canCopy, click: () => web.copy() });
    if (params.isEditable)
      items.push(
        { icon: 'paste', label: t.paste, enabled: flags.canPaste, click: () => web.paste() },
        null,
        {
          icon: 'keyboard',
          label: t.all,
          enabled: flags.canSelectAll,
          click: () => web.selectAll()
        }
      );
    if (params.linkURL && /^https?:\/\//.test(params.linkURL))
      items.push({
        icon: 'link',
        label: t.copyLink,
        click: () => clipboard.writeText(params.linkURL)
      });
    if (params.mediaType === 'image' && params.hasImageContents)
      items.push({
        icon: 'image',
        label: t.copyImage,
        click: () => web.copyImageAt(params.x, params.y)
      });
    if (!items.length && parent) {
      const nav = web.navigationHistory;
      items.push(
        {
          icon: 'chevron-left',
          label: t.back,
          enabled: nav.canGoBack(),
          click: () => nav.goBack()
        },
        {
          icon: 'chevron-right',
          label: t.forward,
          enabled: nav.canGoForward(),
          click: () => nav.goForward()
        },
        { icon: 'refresh', label: t.reload, click: () => web.reload() }
      );
    }
    const owner = parent ?? BrowserWindow.fromWebContents(web);
    if (items.length && owner?.isFocused())
      void prepareMenu(owner)(web, items, palette(), screen.getCursorScreenPoint());
  });
}

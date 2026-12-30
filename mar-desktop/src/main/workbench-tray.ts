import { Menu, Tray, nativeImage } from 'electron';
import { join } from 'node:path';
import type { Messages } from '../messages.ts';

/** Own the native icon, not shutdown. A missing icon can never authorize hiding. */
export function workbenchTray(t: Messages, restore: () => void, quit: () => void) {
  let icon: Tray | undefined;
  function dispose() {
    icon?.destroy();
    icon = undefined;
  }
  function enable() {
    if (icon) return true;
    try {
      const image = nativeImage.createFromPath(join(__dirname, 'logo.png'));
      if (image.isEmpty()) return false;
      icon = new Tray(image.resize({ width: 32, height: 32 }));
      icon.setToolTip('MAR Desktop');
      icon.on('click', restore);
      icon.setContextMenu(
        Menu.buildFromTemplate([
          { label: t.restore, click: restore },
          { label: t.quit, click: quit }
        ])
      );
      return true;
    } catch {
      dispose();
      return false;
    }
  }
  return { enable, dispose, active: () => !!icon && !icon.isDestroyed() };
}

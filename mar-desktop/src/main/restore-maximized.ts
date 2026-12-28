import type { BrowserWindow, NativeImage } from 'electron';

/** Keep the normal-size frame off screen while Windows restores a maximized window. */
export function restoreMaximized(win: BrowserWindow, scale: () => number) {
  const web = win.webContents;
  win.setOpacity(0);
  win.once('show', () => {
    // A stalled renderer must not leave the native window invisible.
    let active = true;
    let subscribed = false;
    const timeout = setTimeout(reveal, 500);
    function reveal() {
      if (!active) return;
      active = false;
      clearTimeout(timeout);
      win.off('closed', reveal);
      if (!win.isDestroyed()) win.setOpacity(1);
      if (subscribed && !web.isDestroyed()) web.endFrameSubscription();
    }
    function painted(frame: NativeImage) {
      if (!active || win.isDestroyed() || !win.isMaximized()) return;
      // Electron reports content in DIP and captured frames in physical pixels.
      const [width, height] = win.getContentSize();
      const factor = scale();
      const size = frame.getSize();
      if (
        Math.abs(size.width - width * factor) <= factor &&
        Math.abs(size.height - height * factor) <= factor
      )
        reveal();
    }
    win.once('closed', reveal);
    try {
      web.beginFrameSubscription(false, painted);
      subscribed = true;
    } catch {
      // Frame capture is optional; native restoration must still run.
    }
    win.maximize();
    if (!subscribed) reveal();
  });
}

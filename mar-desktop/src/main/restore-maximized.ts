import type { BrowserWindow, NativeImage } from 'electron';

/** Keep the normal-size frame off screen while Windows restores a maximized window. */
export function restoreMaximized(win: BrowserWindow, scale: () => number, workbench: boolean) {
  const web = win.webContents;
  win.setOpacity(0);
  win.once('show', () => {
    // A stalled renderer must not leave the native window invisible.
    let active = true;
    let subscribed = false;
    let requested = false;
    const timeout = setTimeout(reveal, 500);
    function reveal() {
      if (!active) return;
      active = false;
      clearTimeout(timeout);
      win.off('closed', reveal);
      if (requested && !web.isDestroyed()) web.ipc.off('desktop:painted', layout);
      if (!win.isDestroyed()) win.setOpacity(1);
      if (subscribed && !web.isDestroyed()) web.endFrameSubscription();
    }
    function matches(w: number, h: number) {
      if (!active || win.isDestroyed() || !win.isMaximized()) return false;
      const [width, height] = win.getContentSize();
      const factor = scale();
      return Math.abs(w - width * factor) <= factor && Math.abs(h - height * factor) <= factor;
    }
    function layout(event: Electron.IpcMainEvent, width: number, height: number) {
      if (event.senderFrame === web.mainFrame && matches(width, height)) reveal();
    }
    function painted(frame: NativeImage) {
      if (!active || requested) return;
      const { width, height } = frame.getSize();
      if (!matches(width, height)) return;
      requestLayout(width, height);
    }
    function requestLayout(width: number, height: number) {
      if (!workbench) return reveal();
      // The compositor can resize before the workbench has laid out its new viewport.
      requested = true;
      web.ipc.on('desktop:painted', layout);
      web.send('desktop:restore', width, height);
    }
    win.once('closed', reveal);
    try {
      web.beginFrameSubscription(false, painted);
      subscribed = true;
    } catch {
      // Frame capture is optional; native restoration must still run.
    }
    win.maximize();
    if (!subscribed && active) {
      const [width, height] = win.getContentSize();
      const factor = scale();
      requestLayout(width * factor, height * factor);
    }
  });
}

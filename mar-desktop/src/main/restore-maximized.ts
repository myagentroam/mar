import type { BrowserWindow, NativeImage } from 'electron';

/** Restore normal bounds first (in preferences), but never navigate the workbench at that size. */
export function restoreMaximized(
  win: BrowserWindow,
  scale: () => number,
  workbench: boolean,
  fillsWorkArea: () => boolean
) {
  const web = win.webContents;
  win.setOpacity(0);
  function matches(w: number, h: number) {
    if (win.isDestroyed() || !win.isMaximized()) return false;
    const [width, height] = win.getContentSize();
    const factor = scale();
    return Math.abs(w - width * factor) <= factor && Math.abs(h - height * factor) <= factor;
  }
  if (workbench) {
    // The preload does not exist yet. Wait for its themed paint before requesting a
    // layout receipt; a compositor frame from about:blank cannot prove readiness.
    // Windows can report the maximized flag before the client rectangle changes.
    // Do not let loadURL create the first document in that intermediate rectangle.
    let placed = false;
    let resolve!: () => void;
    const placement = new Promise<void>((done) => {
      resolve = done;
    });
    // Falling back to the available native bounds must not expose an unpainted page.
    let timeout = setTimeout(release, 500);
    function release() {
      clearTimeout(timeout);
      timeout = setTimeout(reveal, 2000);
      placed = true;
      resolve();
    }
    let ready = false;
    function reveal() {
      if (!placed) resolve();
      clearTimeout(timeout);
      win.off('closed', reveal);
      win.off('resize', requestLayout);
      win.off('maximize', requestLayout);
      if (!web.isDestroyed()) web.ipc.off('desktop:painted', painted);
      if (!win.isDestroyed()) win.setOpacity(1);
    }
    function requestLayout() {
      if (web.isDestroyed() || !win.isMaximized()) return;
      if (!placed && fillsWorkArea()) release();
      if (!ready || !placed) return;
      const [width, height] = win.getContentSize();
      const factor = scale();
      web.send('desktop:restore', width * factor, height * factor);
    }
    function painted(event: Electron.IpcMainEvent, width?: number, height?: number) {
      if (event.senderFrame !== web.mainFrame) return;
      if (width === undefined) {
        ready = true;
        requestLayout();
      } else if (ready && height !== undefined && matches(width, height)) reveal();
    }
    win.once('closed', reveal);
    win.on('resize', requestLayout);
    win.on('maximize', requestLayout);
    web.ipc.on('desktop:painted', painted);
    win.maximize();
    if (!win.isVisible()) win.show();
    requestLayout();
    return placement;
  }
  // Child windows have no workbench preload and own their original show timing.
  win.once('show', () => {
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
      if (!active) return;
      const { width, height } = frame.getSize();
      if (matches(width, height)) reveal();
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

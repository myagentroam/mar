import { app, type BrowserWindow } from 'electron';
import { cpuSampler, cpuUsage, graphicsDevice } from './performance-samples.ts';
import { workbench } from './policy.ts';

/** Lifetime: one workbench window. All times are Unix milliseconds for correlation with Web. */
export function monitorWorkbench(win: BrowserWindow, address: string) {
  const web = win.webContents;
  const samples: {
    from: number;
    to: number;
    cpuPercent: ReturnType<typeof cpuUsage>;
    peakMainLoopDelayMs: number;
    peakAt: number;
  }[] = [];
  let timer: NodeJS.Timeout | undefined;
  let started = 0,
    previous = 0,
    peak = 0,
    peakAt = 0;
  function active() {
    return (
      !win.isDestroyed() &&
      !web.isDestroyed() &&
      win.isVisible() &&
      !win.isMinimized() &&
      workbench(address, web.getURL())
    );
  }
  function reset() {
    clearInterval(timer);
    timer = undefined;
    readCpu = undefined;
    samples.length = 0;
    peak = 0;
  }
  let readCpu: ReturnType<typeof cpuSampler> | undefined;
  function start() {
    if (timer || !active()) return;
    // Prime Electron's per-process CPU deltas; a first reading of zero is not a sample.
    readCpu = cpuSampler(() => cpuUsage(app.getAppMetrics(), web.getOSProcessId()));
    readCpu();
    started = peakAt = Date.now();
    previous = performance.now();
    timer = setInterval(() => sample(false), 100);
  }
  function sample(flush: boolean) {
    const now = performance.now(),
      at = Date.now();
    const delay = Math.max(0, Math.round(now - previous - 100));
    previous = now;
    if (delay > peak) {
      peak = delay;
      peakAt = at;
    }
    if (at === started || (!flush && at - started < 1000 && at > started)) return;
    if (!readCpu) return;
    const cpuPercent = readCpu();
    if (at > started && at - started < 10000) {
      samples.push({ from: started, to: at, cpuPercent, peakMainLoopDelayMs: peak, peakAt });
      while (samples.length > 12 || samples[0]!.to <= at - 10000) samples.shift();
    } else samples.length = 0;
    started = peakAt = at;
    peak = 0;
  }
  win.on('show', start);
  win.on('restore', start);
  win.on('hide', reset);
  win.on('minimize', reset);
  web.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) reset();
  });
  web.on('did-navigate', start);
  web.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
    if (isMainFrame) {
      if (active()) start();
      else reset();
    }
  });
  web.on('render-process-gone', reset);
  win.once('closed', reset);
  // Only the isolated preload receives this projection, never the page's JS world.
  web.ipc.handle('desktop:performance', async (event) => {
    if (!active() || event.senderFrame !== web.mainFrame || !win.isFocused()) return;
    // Capture the unfinished interval too: the user may copy immediately after a stall.
    if (timer) sample(true);
    const history = samples.slice();
    const features = app.getGPUFeatureStatus();
    const device = await Promise.race([
      app.getGPUInfo('complete').catch(() => undefined),
      new Promise<undefined>((resolve) => setTimeout(resolve, 800))
    ]);
    if (!active() || event.senderFrame !== web.mainFrame || !win.isFocused()) return;
    return {
      version: app.getVersion(),
      electron: process.versions.electron,
      chromium: process.versions.chrome,
      graphics: {
        ...graphicsDevice(device),
        accelerationEnabled: app.isHardwareAccelerationEnabled(),
        compositing: features.gpu_compositing,
        rasterization: features.rasterization
      },
      samples: history
    };
  });
}

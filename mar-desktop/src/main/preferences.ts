import { app, screen, type BrowserWindow, type Rectangle } from 'electron';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { mainMinimum, restoreBounds, serverAddress, serverRoot } from './policy.ts';
import { restoreMaximized } from './restore-maximized.ts';
interface Placement {
  bounds: Rectangle;
  maximized: boolean;
}
/** Store only native preferences. The Console restores the actual workbench. */
export function preferences() {
  const path = join(app.getPath('userData'), 'windows.json');
  let data: {
    closeToTray?: boolean;
    zoom?: number;
    useDownloadsFolder?: boolean;
    notificationGrants?: Record<string, true>;
    address?: string;
    recent?: string[];
    windows: Record<string, Placement>;
  } = { windows: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed?.windows && typeof parsed.windows === 'object') data = parsed;
  } catch {
    /* First launch or invalid settings. */
  }
  function save() {
    try {
      writeFileSync(path + '.tmp', JSON.stringify(data));
      renameSync(path + '.tmp', path);
    } catch {
      console.warn('Could not persist window preferences');
    }
  }
  const saved = Array.isArray(data.recent) ? data.recent : [data.address];
  let recent = saved.flatMap((value) =>
    typeof value === 'string' ? (serverAddress(value) ?? []) : []
  );
  const areas = () => screen.getAllDisplays().map((d) => d.workArea);
  return {
    address: data.address,
    get closeToTray() {
      return data.closeToTray === true;
    },
    set closeToTray(value: boolean) {
      data.closeToTray = value;
      save();
    },
    get zoom() {
      const value = data.zoom;
      return value && value >= 80 && value <= 150 && value % 10 === 0 ? value : 100;
    },
    set zoom(value: number) {
      data.zoom = value;
      save();
    },
    get useDownloadsFolder() {
      return data.useDownloadsFolder !== false;
    },
    set useDownloadsFolder(value: boolean) {
      data.useDownloadsFolder = value;
      save();
    },
    get recent() {
      return recent;
    },
    forget(value: string) {
      if (recent.includes(value)) {
        data.recent = recent = recent.filter((a) => a !== value);
        if (data.address === value) delete data.address;
        save();
      }
      return recent;
    },
    // Only a native confirmation may grant permission, never a Console account preference.
    notifications(key: string) {
      return {
        get granted() {
          return data.notificationGrants?.[key] === true;
        },
        grant() {
          data.notificationGrants = { ...data.notificationGrants, [key]: true };
          save();
        }
      };
    },
    remember(address: string) {
      data.address = address;
      const key = serverRoot(address).href;
      data.recent = recent = [address, ...recent.filter((a) => serverRoot(a).href !== key)].slice(
        0,
        20
      );
      save();
    },
    track(win: BrowserWindow, key: string, main = false) {
      function minimum(bounds: Rectangle) {
        if (!main) return;
        const { width, height } = screen.getDisplayMatching(bounds).workArea;
        win.setMinimumSize(
          Math.min(mainMinimum.width, width),
          Math.min(mainMinimum.height, height)
        );
      }
      function place(bounds: Rectangle) {
        const target = restoreBounds(bounds, areas(), main ? mainMinimum : undefined);
        minimum(target);
        win.setBounds(target);
        // Fractional Windows scaling can round the outward DIP edges up on each reopen.
        const actual = win.getBounds();
        if (
          process.platform === 'win32' &&
          (actual.width !== target.width || actual.height !== target.height)
        ) {
          win.setBounds({
            ...target,
            width: target.width - Math.sign(actual.width - target.width),
            height: target.height - Math.sign(actual.height - target.height)
          });
        }
      }
      const previous = data.windows[key];
      const bounds = previous?.bounds;
      if (bounds && [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isSafeInteger))
        place(bounds);
      else if (main) place(win.getBounds());
      let placement: Promise<void> | undefined;
      if (previous?.maximized) {
        if (process.platform === 'win32' && !win.isVisible())
          placement = restoreMaximized(
            win,
            () => screen.getDisplayMatching(win.getBounds()).scaleFactor,
            main,
            () => {
              const { workArea } = screen.getDisplayMatching(win.getBounds());
              const [width, height] = win.getContentSize();
              // Allow for the native resize border and fractional DIP rounding.
              return width >= workArea.width - 2 && height >= workArea.height - 2;
            }
          );
        else if (win.isVisible()) win.maximize();
        else win.once('show', () => win.maximize());
      }
      function adjust() {
        if (win.isMaximized() || win.isFullScreen()) minimum(win.getBounds());
        else place(win.getBounds());
      }
      const moved = () => minimum(win.getBounds());
      if (main) win.on('moved', moved);
      screen.on('display-removed', adjust);
      screen.on('display-metrics-changed', adjust);
      // A script or renderer can destroy the child without sending a native close event.
      const capture = () => {
        data.windows[key] = {
          bounds: win.getNormalBounds(),
          maximized: win.isMaximized()
        };
      };
      win.on('close', capture);
      win.on('move', capture);
      win.on('resize', capture);
      win.on('maximize', capture);
      win.on('unmaximize', capture);
      win.once('closed', () => {
        save();
        screen.off('display-removed', adjust);
        screen.off('display-metrics-changed', adjust);
      });
      return placement;
    }
  };
}

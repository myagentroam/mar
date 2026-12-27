import { app, screen, type BrowserWindow, type Rectangle } from 'electron';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { restoreBounds } from './policy.ts';
interface Placement {
  bounds: Rectangle;
  maximized: boolean;
  pin: boolean;
}
/** Store only native preferences. The Console restores the actual workbench. */
export function preferences() {
  const path = join(app.getPath('userData'), 'windows.json');
  let data: {
    notificationGrants?: Record<string, true>;
    address?: string;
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
  const areas = () => screen.getAllDisplays().map((d) => d.workArea);
  return {
    address: data.address,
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
      save();
    },
    track(win: BrowserWindow, key: string) {
      function place(bounds: Rectangle) {
        const target = restoreBounds(bounds, areas());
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
      if (previous?.maximized) win.maximize();
      if (previous?.pin) win.setAlwaysOnTop(true);
      function adjust() {
        if (!win.isMaximized() && !win.isFullScreen()) place(win.getBounds());
      }
      screen.on('display-removed', adjust);
      screen.on('display-metrics-changed', adjust);
      // A script or renderer can destroy the child without sending a native close event.
      const capture = () => {
        data.windows[key] = {
          bounds: win.getNormalBounds(),
          pin: win.isAlwaysOnTop(),
          maximized: win.isMaximized()
        };
      };
      win.on('close', capture);
      win.on('move', capture);
      win.on('resize', capture);
      win.on('always-on-top-changed', capture);
      win.on('maximize', capture);
      win.on('unmaximize', capture);
      win.once('closed', () => {
        save();
        screen.off('display-removed', adjust);
        screen.off('display-metrics-changed', adjust);
      });
      return capture;
    }
  };
}

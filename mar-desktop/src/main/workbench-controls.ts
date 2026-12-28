import type { BrowserWindow } from 'electron';
import { effectiveZoom, workbench } from './policy.ts';

export type ZoomAction = 'out' | 'reset' | 'in';

// The menu owns keyboard focus while open, including in file-only windows.
export function reloadShortcut(input: Electron.Input) {
  return (
    input.type === 'keyDown' &&
    !input.shift &&
    !input.meta &&
    !input.alt &&
    !input.isComposing &&
    input.key.toLowerCase() === (input.control ? 'r' : 'f5')
  );
}

/** Main-window commands only. Resize constrains the applied zoom, not the saved preference. */
export function workbenchControls(
  win: BrowserWindow,
  address: string,
  prefs: { zoom: number },
  downloads: () => void,
  caption: () => void
) {
  const web = win.webContents;
  const active = () => workbench(address, web.getURL());
  const width = () => win.getContentSize()[0];
  function apply() {
    if (!active()) return;
    const zoom = effectiveZoom(prefs.zoom, width()) / 100;
    if (Math.abs(web.getZoomFactor() - zoom) < 0.001) return;
    web.setZoomFactor(zoom);
    caption();
  }
  function zoom(action?: ZoomAction) {
    const available = width();
    const limit = effectiveZoom(150, available);
    const current = effectiveZoom(prefs.zoom, available);
    if (action && active()) {
      const next = action === 'reset' ? 100 : current + (action === 'in' ? 10 : -10);
      if (action === 'reset' || (next <= limit && next >= 80)) {
        prefs.zoom = next;
        apply();
      }
    }
    return { percent: effectiveZoom(prefs.zoom, available), limit, canReset: prefs.zoom !== 100 };
  }
  web.on('dom-ready', apply);
  win.on('resize', apply);
  function handleInput(event: Electron.Event, input: Electron.Input) {
    if (input.type !== 'keyDown' || input.alt || input.meta || input.isComposing || !active())
      return;
    const key = input.key.toLowerCase();
    let command: ZoomAction | 'reload' | 'downloads' | 'fullscreen' | undefined;
    if (reloadShortcut(input)) command = 'reload';
    else if (input.control) {
      if (key === '+' || key === '=') command = 'in';
      else if (input.shift) return;
      else if (key === '-') command = 'out';
      else if (key === '0') command = 'reset';
      else if (key === 'j') command = 'downloads';
    } else if (!input.shift) {
      if (key === 'f11') command = 'fullscreen';
    }
    if (!command) return;
    event.preventDefault();
    if (input.isAutoRepeat && command !== 'in' && command !== 'out') return;
    switch (command) {
      case 'reload':
        web.send('desktop:reload');
        break;
      case 'downloads':
        downloads();
        break;
      case 'fullscreen':
        win.setFullScreen(!win.isFullScreen());
        break;
      default:
        return zoom(command);
    }
  }
  web.on('before-input-event', handleInput);
  return { zoom, handleInput };
}

import './external.ts';
import { ipcRenderer } from 'electron';

// A reused WindowProxy delivers the intent in the child, without creating a new window.
if (process.isMainFrame)
  window.addEventListener(
    'mar-open-standalone-file',
    () => ipcRenderer.send('file:activate'),
    true
  );

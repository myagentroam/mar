import { ipcRenderer } from 'electron';

// No page API: a file window can only finish its own initial presentation.
if (process.isMainFrame && location.protocol !== 'about:') {
  window.addEventListener(
    'DOMContentLoaded',
    () => {
      const root = document.documentElement;
      const observer = new MutationObserver(check);
      function check() {
        if (root.dataset.marPalette === 'pending') return;
        observer.disconnect();
        requestAnimationFrame(() =>
          requestAnimationFrame(() => ipcRenderer.send('desktop:painted'))
        );
      }
      observer.observe(root, { attributes: true, attributeFilter: ['data-mar-palette'] });
      check();
    },
    { once: true }
  );
}

import { ipcRenderer } from 'electron';

// Signal the first themed workbench frame without exposing a page API.
if (process.isMainFrame && location.protocol !== 'about:') {
  if (process.platform === 'win32') {
    ipcRenderer.on('desktop:restore', (_, width: number, height: number) => {
      let frame: number;
      const timeout = setTimeout(stop, 500);
      function stop() {
        clearTimeout(timeout);
        cancelAnimationFrame(frame);
        window.removeEventListener('resize', schedule);
      }
      function schedule() {
        // A resize can also change the effective zoom. Wait for the latest layout to paint.
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(check);
        });
      }
      function check() {
        // devicePixelRatio includes both display scale and page zoom.
        const w = innerWidth * devicePixelRatio;
        const h = innerHeight * devicePixelRatio;
        if (Math.abs(w - width) > devicePixelRatio || Math.abs(h - height) > devicePixelRatio)
          return;
        stop();
        ipcRenderer.send('desktop:painted', w, h);
      }
      window.addEventListener('resize', schedule);
      schedule();
    });
  }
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

import { ipcRenderer } from 'electron';

// Native link activation includes Enter, middle click and touch. Do not treat
// typing or synthetic DOM clicks as permission to launch an external program.
if (process.isMainFrame) {
  // Give the active Console surface first refusal, including commands from the native menu.
  ipcRenderer.on('desktop:reload', () => {
    const event = new KeyboardEvent('keydown', {
      key: 'r',
      code: 'KeyR',
      ctrlKey: true,
      bubbles: true,
      cancelable: true
    });
    if ((document.activeElement ?? document).dispatchEvent(event)) location.reload();
  });
  function activate(event: MouseEvent) {
    if (!event.isTrusted || event.button > 1) return;
    const path = event.composedPath();
    // xterm opens links on mouseup, before the corresponding click arrives.
    const terminal = path.some(
      (node) => node instanceof Element && node.classList.contains('xterm')
    );
    if ((event.type === 'mouseup') !== (terminal && event.detail > 0)) return;
    const link = path.find((node) => node instanceof HTMLAnchorElement);
    ipcRenderer.send(
      'desktop:link-activation',
      link instanceof HTMLAnchorElement ? link.href : true
    );
    setTimeout(() => ipcRenderer.send('desktop:link-activation', false), 0);
  }
  window.addEventListener('mouseup', activate, true);
  window.addEventListener('click', activate, true);
  window.addEventListener('auxclick', activate, true);
}

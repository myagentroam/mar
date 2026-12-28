import { ipcRenderer } from 'electron';

// Native link activation includes Enter, middle click and touch. Do not treat
// typing or synthetic DOM clicks as permission to launch an external program.
if (process.isMainFrame) {
  // Give the active Console surface first refusal, including commands from the native menu.
  ipcRenderer.on('desktop:reload', () => {
    if (window.dispatchEvent(new Event('mar-desktop-reload', { cancelable: true })))
      location.reload();
  });
  function grant(value: true | string) {
    ipcRenderer.send('desktop:link-activation', value);
    setTimeout(() => ipcRenderer.send('desktop:link-activation', false), 0);
  }
  // The preview command is not permission to open arbitrary external links.
  window.addEventListener(
    'keydown',
    (event) => {
      if (
        !event.isTrusted ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        event.ctrlKey === event.metaKey ||
        !event.shiftKey ||
        event.key.toLowerCase() !== 'v'
      )
        return;
      // Only the file editor and its read-only fallback override paste as plain text.
      const target = event.composedPath()[0];
      if (target instanceof HTMLElement) {
        if (target.matches('input, textarea:not(.file-text-preview[readonly]), select')) return;
        if (target.isContentEditable && !target.closest('.file-preview-content-code .cm-content'))
          return;
      }
      grant('preview');
    },
    true
  );
  function activate(event: MouseEvent) {
    if (!event.isTrusted || event.button > 1) return;
    const path = event.composedPath();
    // xterm opens links on mouseup, before the corresponding click arrives.
    const terminal = path.some(
      (node) => node instanceof Element && node.classList.contains('xterm')
    );
    if ((event.type === 'mouseup') !== (terminal && event.detail > 0)) return;
    const link = path.find((node) => node instanceof HTMLAnchorElement);
    grant(link instanceof HTMLAnchorElement ? link.href : true);
  }
  window.addEventListener('mouseup', activate, true);
  window.addEventListener('click', activate, true);
  window.addEventListener('auxclick', activate, true);
}

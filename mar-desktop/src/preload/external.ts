import { installRemoteKeyboard } from './remote-keyboard.ts';
import { ipcRenderer } from 'electron';
import { browserDocument, clipboardPage, inside } from '../main/policy.ts';

const prefix = '--mar-origin=';
export const server = process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);

// Native link activation includes Enter, middle click and touch. Do not treat
// typing or synthetic DOM clicks as permission to launch an external program.
if (process.isMainFrame) {
  if (server && clipboardPage(server, location.href) === 'remote') {
    window.addEventListener(
      'DOMContentLoaded',
      () =>
        installRemoteKeyboard(
          () => clipboardPage(server, location.href) === 'remote',
          (active, full) => ipcRenderer.invoke('desktop:remote-keyboard', active, full),
          (listener) => ipcRenderer.on('desktop:remote-navigation', listener)
        ),
      { once: true }
    );
  }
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
    // Let Chromium perform the default action after page handlers, even when a
    // component stops bubbling. A cancelled click must not open the browser.
    if (
      event.type !== 'click' ||
      !server ||
      !(link instanceof HTMLAnchorElement) ||
      link.hasAttribute('download')
    )
      return;
    const target = link.getAttribute('target');
    if (target?.toLowerCase() === '_blank') return;
    if (!inside(server, location.href) || !browserDocument(server, link.href)) return;
    link.target = '_blank';
    setTimeout(() => {
      if (link.target !== '_blank') return;
      if (target === null) link.removeAttribute('target');
      else link.target = target;
    }, 0);
  }
  window.addEventListener('mouseup', activate, true);
  window.addEventListener('click', activate, true);
  window.addEventListener('auxclick', activate, true);
}

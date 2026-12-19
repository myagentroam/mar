// Runs only inside the opaque document, before its scripts. Never expose host APIs.
(() => {
  // Opt an unstyled document into the host scheme before the frame is revealed.
  // A page with its own canvas or scheme must keep its own default text contrast.
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      const root = document.documentElement;
      if (getComputedStyle(root).colorScheme !== 'normal') return;
      for (const element of [root, document.body]) {
        if (!element) return;
        const style = getComputedStyle(element);
        if (style.backgroundColor !== 'rgba(0, 0, 0, 0)' || style.backgroundImage !== 'none')
          return;
      }
      const defaults = document.createElement('style');
      defaults.textContent = ':where(:root){color-scheme:light dark}';
      document.head.append(defaults);
    },
    { once: true }
  );
  let port;
  let contextId = 0;
  let edit;
  let range;
  const send = (type, value) => port?.postMessage({ type, value });
  const title = () => send('title', document.title.slice(0, 256));
  window.addEventListener(
    'message',
    (event) => {
      if (
        event.source !== parent.parent ||
        event.data !== 'mar-html-preview' ||
        !event.ports[0] ||
        port
      )
        return;
      // Consume the port before the document's own message handlers run.
      event.stopImmediatePropagation();
      port = event.ports[0];
      port.onmessage = ({ data }) => {
        if (data.type === 'scroll') {
          const target =
            document.getElementById(data.value) ?? document.getElementsByName(data.value)[0];
          if (target) target.scrollIntoView();
          else window.scrollTo(0, 0);
        }
        if (data.type !== 'paste' || data.contextId !== contextId || !edit?.isConnected) return;
        edit.focus();
        if (edit.isContentEditable) {
          const selection = getSelection();
          if (range) {
            selection.removeAllRanges();
            selection.addRange(range);
          }
          document.execCommand('insertText', false, data.value);
        } else {
          edit.setRangeText(data.value, range[0], range[1], 'end');
          edit.dispatchEvent(
            new InputEvent('input', {
              bubbles: true,
              inputType: 'insertFromPaste',
              data: data.value
            })
          );
        }
      };
      const icon = document.querySelector('link[rel~="icon"]')?.href;
      if (icon?.startsWith('data:image/') && icon.length <= 65536) send('icon', icon);
      title();
      new MutationObserver(title).observe(document.head, {
        subtree: true,
        childList: true,
        characterData: true
      });
    },
    true
  );
  window.addEventListener('keydown', (event) => {
    if (!event.isTrusted || event.defaultPrevented || event.repeat || event.isComposing) return;
    if (
      event.key === 'Escape' &&
      !event
        .composedPath()
        .some(
          (el) =>
            el instanceof Element &&
            el.matches('dialog[open],.mar-ui-dialog-overlay[open],[role="dialog"],[role="menu"]')
        )
    )
      send('close');
    if (event.altKey && event.code === 'KeyW') send('close');
  });
  window.addEventListener(
    'pointerdown',
    () => {
      edit = range = undefined;
      send('dismiss');
    },
    true
  );
  function follow(event) {
    const link = event.target.closest?.('a[href],area[href]');
    if (!link) return;
    event.preventDefault();
    if (event.isTrusted && event.button === 0) send('navigate', link.getAttribute('href'));
  }
  window.addEventListener('click', follow, true);
  window.addEventListener('auxclick', follow, true);
  window.addEventListener(
    'contextmenu',
    (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.isTrusted) return;
      const el = event.target;
      const selection = getSelection();
      const input =
        (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) &&
        el.selectionStart !== null;
      const text = input
        ? el.type === 'password'
          ? ''
          : el.value.slice(el.selectionStart, el.selectionEnd)
        : selection.toString();
      edit = (input && !el.readOnly && !el.disabled) || el.isContentEditable ? el : undefined;
      range = input
        ? [el.selectionStart, el.selectionEnd]
        : selection.rangeCount
          ? selection.getRangeAt(0).cloneRange()
          : undefined;
      const keyboard = event.clientX === 0 && event.clientY === 0;
      const bounds = el.getBoundingClientRect();
      send('menu', {
        contextId: ++contextId,
        x: keyboard ? bounds.left : event.clientX,
        y: keyboard ? bounds.bottom : event.clientY,
        text,
        paste: !!edit,
        keyboard
      });
    },
    true
  );
})();

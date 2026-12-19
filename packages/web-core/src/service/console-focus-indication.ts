// Chromium can promote an already focused control to :focus-visible before
// dispatching Shift. Preserve the initial indication until a non-modifier key
// or a focus change, without interfering with native focus or key handling.
export function connectConsoleFocusIndication(doc: Document): () => void {
  const quiet = 'data-mar-quiet-focus';
  let target: Element | undefined;

  function clear(): void {
    target?.removeAttribute(quiet);
    target = undefined;
  }

  function onFocus(event: FocusEvent): void {
    clear();
    if (event.target instanceof Element && !event.target.matches(':focus-visible')) {
      target = event.target;
      target.setAttribute(quiet, '');
    }
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (target && !['Shift', 'Control', 'Alt', 'Meta', 'AltGraph'].includes(event.key)) clear();
  }

  doc.addEventListener('focus', onFocus, true);
  doc.addEventListener('blur', clear, true);
  doc.addEventListener('keydown', onKeyDown, true);
  return () => {
    clear();
    doc.removeEventListener('focus', onFocus, true);
    doc.removeEventListener('blur', clear, true);
    doc.removeEventListener('keydown', onKeyDown, true);
  };
}

// Chromium can promote pointer focus to :focus-visible on unrelated keystrokes.
// Only navigation or activation should reveal the ring on the same element.
const focusKeys = new Set([
  'Tab',
  'Enter',
  ' ',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown'
]);

export function connectConsoleFocusIndication(doc: Document): () => void {
  const quiet = 'data-mar-quiet-focus';
  let target: Element | undefined;

  function clear(): void {
    target?.removeAttribute(quiet);
    target = undefined;
  }

  function onBlur(): void {
    // Switching windows can blur the element without changing document focus.
    if (doc.activeElement !== target) clear();
  }

  function markQuiet(element: Element): void {
    target = element;
    target.setAttribute(quiet, '');
  }

  function onPointerDown(event: PointerEvent): void {
    // Re-clicking the same focus owner does not fire focus. Editing surfaces
    // still need their native indication while the pointer positions the caret.
    if (target || event.button !== 0) return;
    const active = doc.activeElement;
    if (
      active &&
      !(active instanceof HTMLElement && active.isContentEditable) &&
      active.matches(
        'button, a[href], summary, input[type=checkbox], input[type=radio], [tabindex]:not(input, textarea, select)'
      ) &&
      event.composedPath().includes(active)
    )
      markQuiet(active);
  }

  function onFocus(event: FocusEvent): void {
    if (event.target === target) return;
    clear();
    if (event.target instanceof Element && !event.target.matches(':focus-visible')) {
      markQuiet(event.target);
    }
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (!target || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    if (focusKeys.has(event.key)) clear();
  }

  doc.addEventListener('pointerdown', onPointerDown, true);
  doc.addEventListener('focus', onFocus, true);
  doc.addEventListener('blur', onBlur, true);
  doc.addEventListener('keydown', onKeyDown, true);
  return () => {
    clear();
    doc.removeEventListener('pointerdown', onPointerDown, true);
    doc.removeEventListener('focus', onFocus, true);
    doc.removeEventListener('blur', onBlur, true);
    doc.removeEventListener('keydown', onKeyDown, true);
  };
}

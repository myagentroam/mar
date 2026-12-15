// Escape can make an already-focused button match :focus-visible. Conversely,
// forcing focusVisible: false can keep it quiet even on the next Enter in Chromium.
// Keep the browser's focus and scope the return presentation to this focus only.
const pointerReturn = 'data-mar-pointer-return';

export function isPointerReturn(target: Element): boolean {
  return target.hasAttribute(pointerReturn);
}

export function hasPointerFocus(target: HTMLElement): boolean {
  return isPointerReturn(target) || !target.matches(':focus-visible');
}

function onPointerDown(this: HTMLElement) {
  this.setAttribute(pointerReturn, '');
}

function onKeyDown(this: HTMLElement, event: KeyboardEvent) {
  if (event.key !== 'Escape' && !event.isComposing) this.removeAttribute(pointerReturn);
}

function onBlur(this: HTMLElement) {
  this.removeAttribute(pointerReturn);
  this.removeEventListener('pointerdown', onPointerDown);
  this.removeEventListener('keydown', onKeyDown);
}

export function restoreSurfaceFocus(target: HTMLElement, pointer: boolean): void {
  const editable = target.matches('input, textarea') || target.isContentEditable;
  // focusin runs synchronously. Hint owners must see the return before it fires.
  if (!editable) target.toggleAttribute(pointerReturn, pointer);
  if (target.ownerDocument.activeElement !== target) target.focus({ preventScroll: true });
  if (editable) return;
  if (target.ownerDocument.activeElement !== target) {
    target.removeAttribute(pointerReturn);
    return;
  }
  target.addEventListener('pointerdown', onPointerDown);
  target.addEventListener('keydown', onKeyDown);
  target.addEventListener('blur', onBlur, { once: true });
}

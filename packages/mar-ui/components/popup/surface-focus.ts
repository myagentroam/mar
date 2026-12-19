// Escape can make an already-focused trigger match :focus-visible. Keep a pointer
// return quiet only for this focus; activation and typing do not move focus.
const pointerReturn = 'data-mar-pointer-return';

export function isPointerReturn(target: Element): boolean {
  return target.hasAttribute(pointerReturn);
}

export function hasPointerFocus(target: Element): boolean {
  // Modifier keys can change the native match without changing the focus indication.
  return (
    isPointerReturn(target) ||
    target.hasAttribute('data-mar-quiet-focus') ||
    !target.matches(':focus-visible')
  );
}

function clearPointerReturn(this: HTMLElement) {
  this.removeAttribute(pointerReturn);
}

export function restoreSurfaceFocus(target: HTMLElement, pointer: boolean): void {
  // focusin is synchronous. Mark the return before focusing, never an editable field.
  const quiet = pointer && !target.matches('input, textarea') && !target.isContentEditable;
  if (quiet) target.setAttribute(pointerReturn, '');
  if (target.ownerDocument.activeElement !== target) target.focus({ preventScroll: true });
  if (quiet && target.ownerDocument.activeElement === target)
    target.addEventListener('blur', clearPointerReturn, { once: true });
  else target.removeAttribute(pointerReturn);
}

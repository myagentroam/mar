import { watch } from 'vue';

/** Native selection can cancel the pointer before the finger lifts. Defer focus and
 * snapshot capture, not contextmenu admission, until the selecting touch ends. */
export function useSelectionTouch(root: () => HTMLElement | undefined, inspect: () => void) {
  let active = false;
  let pending: (() => void) | undefined;
  function cancel() {
    active = false;
    pending = undefined;
  }
  function start(event: TouchEvent) {
    cancel();
    active = event.touches.length === 1;
  }
  function finish() {
    if (!active) return;
    const open = pending;
    cancel();
    if (open) open();
    else inspect();
  }
  watch(
    root,
    (element, _, cleanup) => {
      if (!element) return;
      element.addEventListener('touchstart', start, true);
      element.addEventListener('touchend', finish, true);
      element.addEventListener('touchcancel', cancel, true);
      cleanup(() => {
        cancel();
        element.removeEventListener('touchstart', start, true);
        element.removeEventListener('touchend', finish, true);
        element.removeEventListener('touchcancel', cancel, true);
      });
    },
    { immediate: true, flush: 'post' }
  );
  return {
    get active() {
      return active;
    },
    cancel,
    open(open: () => void) {
      if (active) pending = open;
      else open();
    }
  };
}

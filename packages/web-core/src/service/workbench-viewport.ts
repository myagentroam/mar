// Distinguish keyboard occlusion from the smaller movement of browser chrome.
const KEYBOARD_GAP = 100;

/** Observe one edit at a time. Only the document can be reset, never the
 * conversation, input or drawer scroll containers. Safari and installed web
 * apps both expose keyboard panning through the visual viewport. */
export function observeWorkbenchViewport(shell: HTMLElement): () => void {
  const viewport = window.visualViewport;
  if (!viewport) return () => {};
  let frame = 0;
  let phase: 'idle' | 'keyboard' | 'settling' = 'idle';
  let settleTimer: number | undefined;

  function editing() {
    const active = document.activeElement;
    return (
      active instanceof HTMLElement &&
      (active.isContentEditable ||
        active.matches('textarea:read-write, input:read-write:not([inputmode="none"])'))
    );
  }

  function clearOffset() {
    shell.style.removeProperty('--mar-viewport-offset');
  }

  const update = () => {
    frame = 0;
    if (Math.abs(viewport.scale - 1) > 0.01) {
      // Zoom takes ownership of the viewport, including the return to 1x.
      phase = 'idle';
      window.clearTimeout(settleTimer);
      clearOffset();
      return;
    }
    // The live shell also changes height when the browser toolbar moves.
    if (shell.clientHeight - viewport.height > KEYBOARD_GAP) {
      if (editing()) phase = 'keyboard';
      clearOffset();
      return;
    }
    if (phase === 'keyboard') {
      phase = 'settling';
      // The last scroll can arrive after resize, even without focusout.
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        if (phase === 'settling') phase = 'idle';
      }, 500);
    }
    if (phase === 'settling' && window.scrollY > 0) {
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
    if (
      (phase === 'settling' || shell.style.getPropertyValue('--mar-viewport-offset')) &&
      viewport.offsetTop > 0 &&
      viewport.offsetTop <= KEYBOARD_GAP
    ) {
      shell.style.setProperty('--mar-viewport-offset', `${viewport.offsetTop}px`);
    } else if (viewport.offsetTop <= 0) {
      clearOffset();
    }
  };

  function schedule() {
    if (
      !frame &&
      (phase !== 'idle' || editing() || shell.style.getPropertyValue('--mar-viewport-offset'))
    ) {
      frame = requestAnimationFrame(update);
    }
  }
  document.addEventListener('focusin', schedule);
  viewport.addEventListener('resize', schedule);
  viewport.addEventListener('scroll', schedule);
  window.addEventListener('scroll', schedule);
  return () => {
    document.removeEventListener('focusin', schedule);
    viewport.removeEventListener('resize', schedule);
    viewport.removeEventListener('scroll', schedule);
    window.removeEventListener('scroll', schedule);
    cancelAnimationFrame(frame);
    window.clearTimeout(settleTimer);
    clearOffset();
  };
}

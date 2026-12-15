export function installIosFocusZoomGuard(): () => void {
  if (
    !('standalone' in navigator) ||
    !(navigator.standalone || /Version\/.*Safari\//u.test(navigator.userAgent))
  )
    return () => {};
  const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (!viewport || /maximum-scale/iu.test(viewport.content)) return () => {};
  const original = viewport.content;
  const guarded = `${original}, maximum-scale=1`;
  // In iOS Safari the focus limit is independent of manual pinch zoom.
  // Set it before mount so even autofocus sees the final viewport.
  if (!navigator.standalone) {
    viewport.content = guarded;
    return () => {
      if (viewport.content === guarded) viewport.content = original;
    };
  }

  // Installed web apps may enforce scale limits on gestures. Keep their
  // limit transient and release it immediately on multi-touch.
  let pinching = false;
  let timer: number | undefined;
  function release() {
    window.clearTimeout(timer);
    if (viewport?.content === guarded) viewport.content = original;
  }
  function arm(event: Event) {
    if (
      pinching ||
      !(event.target instanceof HTMLElement) ||
      !(
        event.target.isContentEditable ||
        event.target.matches('input:read-write, textarea:read-write')
      ) ||
      window.visualViewport?.scale !== 1 ||
      !viewport ||
      (viewport.content !== original && viewport.content !== guarded)
    )
      return;
    if (viewport.content === original) viewport.content = guarded;
    // Cover the keyboard transition, not the entire editing session. A tap
    // can also turn into a scroll without ever dispatching focus or blur.
    window.clearTimeout(timer);
    timer = window.setTimeout(release, 800);
  }
  function touch(event: TouchEvent) {
    pinching = event.touches.length > 1;
    if (pinching) return release();
    arm(event);
  }
  function endTouch(event: TouchEvent) {
    if (!event.touches.length) pinching = false;
  }
  function reset() {
    pinching = false;
    release();
  }
  document.addEventListener('touchend', endTouch, true);
  document.addEventListener('touchcancel', endTouch, true);
  document.addEventListener('touchstart', touch, { capture: true, passive: true });
  document.addEventListener('focus', arm, true);
  document.addEventListener('blur', release, true);
  window.addEventListener('pagehide', reset);
  return () => {
    release();
    document.removeEventListener('touchend', endTouch, true);
    document.removeEventListener('touchcancel', endTouch, true);
    document.removeEventListener('touchstart', touch, true);
    document.removeEventListener('focus', arm, true);
    document.removeEventListener('blur', release, true);
    window.removeEventListener('pagehide', reset);
  };
}

// Shared by CSS first frames and DOM animations, including the isolated React
// runtime. The host owns live/history eligibility, not the preview renderer.
// A dense patch should not start hundreds of simultaneous effects.
export const revealBatchLimit = 12;
export const contentReveal = { opacity: 0.65, duration: 100, easing: 'ease-out' };
const { opacity, duration, easing } = contentReveal;
export const contentRevealStyle = {
  '--mar-content-start': opacity,
  '--mar-content-motion': `${duration}ms ${easing}`
};

export function animateContent(node: HTMLElement, id = 'mar-content-reveal'): Animation {
  return node.animate({ opacity: [opacity, 1] }, { id, duration, easing });
}

function contentRevealMode(node: HTMLElement) {
  return node.closest<HTMLElement>('[data-content-reveal]')?.dataset.contentReveal;
}

// The holder survives redraws. Arm it once, never on a restored reading
// surface or on a later motion preference change.
export function revealFirstFrame(holder: HTMLElement): void {
  if (
    document.hidden ||
    contentRevealMode(holder) === 'off' ||
    !matchMedia('(prefers-reduced-motion: no-preference)').matches
  )
    return;
  holder.dataset.streamingReveal = '';
  function finish(event: AnimationEvent) {
    if (event.target !== holder) return;
    delete holder.dataset.streamingReveal;
    holder.removeEventListener('animationend', finish);
    holder.removeEventListener('animationcancel', finish);
  }
  holder.addEventListener('animationend', finish);
  holder.addEventListener('animationcancel', finish);
}

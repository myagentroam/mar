// Shared by CSS first frames and DOM animations, including the isolated React
// runtime. The host owns live/history eligibility, not the preview renderer.
// A dense patch should not start hundreds of simultaneous effects.
export const revealBatchLimit = 12;
// Schedule relative to the current append, never to a global queue. Each
// renderer keeps ownership of its targets, visibility and cleanup.
export const textReveal = {
  opacity: 0.3,
  duration: 160,
  easing: 'ease-out',
  cadence: 200,
  limit: 256
};
export function revealWindow(count: number, gap: number) {
  if (count <= 2) return 0;
  return Math.min((count - 1) * 24, Math.max(16, Math.min(textReveal.cadence, gap) - 16));
}
export const contentReveal = { opacity: 0.35, duration: 200, easing: 'ease-out' };
const { opacity, duration, easing } = contentReveal;
// Sample the reading edge once. The CSS ranges use the same start opacity
// as syntax tokens and cell continuations, with no per-frame style writes.
const shades = 8;
export const edgeBands = [
  'mar-reply-tail',
  ...Array.from({ length: shades }, (_, i) => 'mar-reply-edge' + (i ? i + 1 : ''))
];
const inkSteps = Array.from({ length: shades }, (_, i) => [
  '--mar-ink-' + (i + 1),
  (1 - (1 - textReveal.opacity) * (1 - i / shades) ** 2) * 100 + '%'
]);
export const contentRevealStyle = {
  ...Object.fromEntries(inkSteps),
  '--mar-content-start': opacity,
  '--mar-content-motion': `${duration}ms ${easing}`
};

export function animateContent(node: HTMLElement, id = 'mar-content-reveal', order = 0): Animation {
  return node.animate(
    { opacity: [opacity, 1] },
    { id, duration, easing, delay: Math.min(order * 24, 72), fill: 'backwards' }
  );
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

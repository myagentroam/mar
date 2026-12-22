// Shared by CSS first frames and DOM animations, including the isolated React
// runtime. The host owns live/history eligibility, not the preview renderer.
// A dense patch should not start hundreds of simultaneous effects.
export const revealBatchLimit = 12;
// Schedule relative to the current append, never to a global queue. Each
// renderer keeps ownership of its targets, visibility and cleanup.
export const textReveal = {
  opacity: 0.15,
  duration: 400,
  cadence: 200,
  limit: 256
};
export function revealWindow(count: number, gap: number) {
  if (count <= 4) return 0;
  return Math.min(64, (count - 1) * 8, Math.max(16, gap - 16));
}
export const contentReveal = {
  opacity: 0.2,
  duration: 360,
  easing: 'cubic-bezier(0.33, 0.33, 0.67, 1)'
};
const { opacity, duration, easing } = contentReveal;
// Sample the reading edge once. The CSS ranges use the same start opacity
// as syntax tokens and cell continuations, with no per-frame style writes.
// One shade per 20 ms, independent of callback frequency.
const shades = 20;
export const edgeBands = [
  'mar-reply-tail',
  ...Array.from({ length: shades }, (_, i) => 'mar-reply-edge' + (i ? i + 1 : ''))
];
// Match the element curve with a gentle onset, then ease into the final ink.
const inkSteps = Array.from({ length: shades }, (_, i) => {
  const t = i / shades;
  const progress = t + t * t * (1 - t);
  return [
    '--mar-ink-' + (i + 1),
    (textReveal.opacity + (1 - textReveal.opacity) * progress) * 100 + '%'
  ];
});
export const contentRevealStyle = {
  ...Object.fromEntries(inkSteps),
  '--mar-content-start': opacity,
  '--mar-tail-ink': '10%',
  '--mar-content-motion': `${duration}ms ${easing}`
};

export function revealDelay(order: number) {
  return Math.min(order * 24, 96);
}

export function animateContent(node: HTMLElement, id = 'mar-content-reveal', order = 0): Animation {
  return node.animate(
    { opacity: [opacity, 1] },
    { id, duration, easing, delay: revealDelay(order), fill: 'backwards' }
  );
}

// One paint loop per surface, shared by all active text fragments. Each
// range keeps its own clock, including fragments in the same syntax token.
export type InkRun = { node: Text; start: number; end: number; at: number };
export function paintText(runs: InkRun[], done: () => void) {
  const colors = new Map<HTMLElement, string>();
  const spans = runs.map(({ node, start, end, at }) => {
    const parent = node.parentElement!;
    if (!colors.has(parent)) colors.set(parent, getComputedStyle(parent).color);
    const range = new Range();
    range.setStart(node, start);
    range.setEnd(node, end);
    return { range, at, key: '' };
  });
  for (const [el, color] of colors) el.style.setProperty('--mar-batch-ink', color);
  let frame = 0;
  function remove(span: (typeof spans)[number]) {
    const h = CSS.highlights.get(span.key);
    if (h?.delete(span.range) && !h.size) CSS.highlights.delete(span.key);
    span.key = '';
  }
  function stop() {
    cancelAnimationFrame(frame);
    for (const span of spans) if (span.key) remove(span);
    for (const el of colors.keys()) el.style.removeProperty('--mar-batch-ink');
  }
  function tick() {
    const now = performance.now();
    let pending = false;
    for (const span of spans) {
      const step = Math.floor((Math.max(0, now - span.at) * shades) / textReveal.duration);
      const key = step >= shades ? '' : 'mar-reply-batch' + (step ? step + 1 : '');
      if (key) pending = true;
      if (key === span.key) continue;
      if (span.key) remove(span);
      if (!key) continue;
      span.key = key;
      const h = CSS.highlights.get(key);
      if (h) h.add(span.range);
      else CSS.highlights.set(key, new Highlight(span.range));
    }
    if (pending) frame = requestAnimationFrame(tick);
    else {
      stop();
      done();
    }
  }
  tick();
  return stop;
}

function contentRevealMode(node: HTMLElement) {
  return node.closest<HTMLElement>('[data-content-reveal]')?.dataset.contentReveal;
}

// The holder survives redraws. Arm it once, never on a restored reading
// surface or on a later motion preference change.
export function revealFirstFrame(holder: HTMLElement, revealGroups?: () => boolean): void {
  if (
    document.hidden ||
    contentRevealMode(holder) === 'off' ||
    !matchMedia('(prefers-reduced-motion: no-preference)').matches
  )
    return;
  if (revealGroups?.()) return;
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

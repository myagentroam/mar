import type { ObjectDirective } from 'vue';
import {
  captureStructure,
  clearStructure,
  revealStructure
} from './conversation-structured-reveal.js';
import type { liveReplyAppend } from './conversation-projection-service.js';

// Own only transient live paint. Markdown, selection, copy and scroll always see the
// complete batch. A new patch supersedes the previous range rather than queuing animation.
const name = 'mar-reply-tail';
// Spread each batch across the callback interval. Only the soft leading edge
// may outlive it; a new batch never has to wait for invisible characters.
const cadence = 200;
const edgeDuration = 48;
// Leave a paint opportunity before the next callback even for short bursts.
const stepInterval = 16;
const edgeName = 'mar-reply-edge';
const active = new WeakMap<HTMLElement, () => void>();
let segmenter: Intl.Segmenter | undefined;
type Append = ReturnType<typeof liveReplyAppend>;
type Reply = { text: string; append: Append };

const boundaries = new WeakMap<HTMLElement, ReturnType<typeof captureStructure>>();

function clear(body: HTMLElement) {
  clearStructure(body);
  active.get(body)?.();
}

// Completion stops the text sweep, but pending media still belong to the same
// reply. Only a replacement body should lose its first-frame eligibility.
function markLive(
  body: HTMLElement,
  { value, oldValue }: { value: Reply; oldValue: Reply | null }
) {
  if (
    value.append &&
    value.append !== oldValue?.append &&
    performance.now() - value.append.at < cadence
  ) {
    body.dataset.contentReveal = 'on';
    if (oldValue && !document.hidden) boundaries.set(body, captureStructure(body));
  } else if (oldValue && value.text !== oldValue.text) body.dataset.contentReveal = 'off';
}

function reveal(body: HTMLElement, append: Append, previous?: Append | null) {
  const structure = boundaries.get(body);
  boundaries.delete(body);
  if (
    !append ||
    performance.now() - append.at >= cadence ||
    document.hidden ||
    !globalThis.CSS?.highlights
  )
    return;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  if (reducedMotion.matches) return;
  revealStructure(body, structure);
  if (append.text.length < 3 || append.text.length > 256 || !Intl.Segmenter) return;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  let last = walker.lastChild() as Text | null;
  while (last && !last.data.trim()) last = walker.previousNode() as Text | null;
  if (!last) return;
  const tail = last;
  if (
    !tail.parentElement?.matches('p, li, strong, em') ||
    tail.parentElement.closest('pre, table, [data-fence-key]')
  )
    return;

  // Markdown may have consumed delimiters or trailing whitespace. Never hide old prose
  // when the appended source is not the suffix of the last rendered text node.
  // Leading spaces are already laid out and must not consume the first visible step.
  const text = append.text.trim().slice(-tail.length);
  if (!text || !tail.data.endsWith(text)) return;
  const start = tail.length - text.length;
  const started = append.at;
  // A burst can arrive faster than the normal callback. Reuse the measured
  // gap for this reply only; a pause must never lengthen the next reveal.
  const duration =
    previous && started > previous.at ? Math.min(cadence, started - previous.at) : cadence;
  segmenter ??= new Intl.Segmenter();
  // A delta can complete the preceding grapheme. Check the join in context without
  // enumerating the old prose; never paint a partial emoji or combining sequence.
  if (start > 0 && segmenter.segment(tail.data).containing(start)?.index !== start) return;
  const offsets = Array.from(segmenter.segment(text), (part) => start + part.index);
  if (offsets.length < 3) return;

  // Distribute complete graphemes evenly, with the first visible immediately.
  const steps = Math.min(Math.floor(duration / stepInterval), offsets.length);
  if (steps < 2) return;
  const boundary = (elapsed: number) => {
    if (elapsed < 0) return start;
    if (elapsed >= duration) return tail.length;
    const step = Math.floor((elapsed * steps) / duration);
    return offsets[1 + Math.floor((step * (offsets.length - 1)) / (steps - 1))] ?? tail.length;
  };
  const range = new Range();
  range.setStart(tail, offsets[1]!);
  range.setEnd(tail, tail.length);
  const edge = new Range();
  edge.setStart(tail, start);
  edge.setEnd(tail, offsets[1]!);
  const highlight = CSS.highlights.get(name) ?? new Highlight();
  const soft = CSS.highlights.get(edgeName) ?? new Highlight();
  highlight.add(range);
  soft.add(edge);
  CSS.highlights.set(name, highlight);
  CSS.highlights.set(edgeName, soft);
  let frame = requestAnimationFrame(tick);
  // Hidden pages can suspend frames, so release the range on the transition itself.
  active.set(body, finish);
  document.addEventListener('visibilitychange', finish);
  reducedMotion.addEventListener('change', finish);

  function releaseTail() {
    if (highlight.delete(range) && !highlight.size) CSS.highlights.delete(name);
  }

  function finish() {
    document.removeEventListener('visibilitychange', finish);
    reducedMotion.removeEventListener('change', finish);
    cancelAnimationFrame(frame);
    releaseTail();
    soft.delete(edge);
    if (!soft.size) CSS.highlights.delete(edgeName);
    active.delete(body);
  }

  function tick(now: number) {
    const elapsed = Math.max(0, now - started);
    if (!tail.isConnected) return finish();
    const shown = boundary(elapsed);
    const solid = boundary(elapsed - edgeDuration);
    if (solid === tail.length) return finish();
    if (range.startOffset !== shown) {
      range.setStart(tail, shown);
      edge.setEnd(tail, shown);
      if (shown === tail.length) releaseTail();
    }
    if (edge.startOffset !== solid) edge.setStart(tail, solid);
    frame = requestAnimationFrame(tick);
  }
}

export const vReplyReveal: ObjectDirective<HTMLElement, Reply> = {
  beforeMount: markLive,
  beforeUpdate: markLive,
  mounted(body, { value }) {
    reveal(body, value.append);
  },
  updated(body, { value, oldValue }) {
    if (value.append === oldValue?.append) return;
    clear(body);
    reveal(body, value.append, oldValue?.append);
  },
  beforeUnmount: clear
};

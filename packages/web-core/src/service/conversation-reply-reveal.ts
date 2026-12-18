import type { ObjectDirective } from 'vue';
import type { liveReplyAppend } from './conversation-projection-service.js';

// Own only the transient paint range. Markdown, selection, copy and scroll always see the
// complete batch. A new patch supersedes the previous range rather than queuing animation.
const name = 'mar-reply-tail';
const duration = 165;
const maxIntervals = 5;
const active = new WeakMap<HTMLElement, () => void>();
let segmenter: Intl.Segmenter | undefined;
type Append = ReturnType<typeof liveReplyAppend>;

function clear(body: HTMLElement) {
  active.get(body)?.();
}

function reveal(body: HTMLElement, append: Append) {
  if (
    !append ||
    append.text.length < 3 ||
    append.text.length > 256 ||
    performance.now() - append.at >= duration ||
    document.hidden ||
    !globalThis.CSS?.highlights ||
    !Intl.Segmenter
  )
    return;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  if (reducedMotion.matches) return;

  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  let tail = walker.lastChild() as Text | null;
  while (tail && !tail.data.trim()) tail = walker.previousNode() as Text | null;
  if (
    !tail?.parentElement?.matches('p, li, strong, em') ||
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
  segmenter ??= new Intl.Segmenter();
  // A delta can complete the preceding grapheme. Check the join in context without
  // enumerating the old prose; never paint a partial emoji or combining sequence.
  if (start > 0 && segmenter.segment(tail.data).containing(start)?.index !== start) return;
  const offsets = Array.from(segmenter.segment(text), (part) => start + part.index);
  if (offsets.length < 3) return;

  // Bound repaint frequency even on high-refresh displays; catch up by elapsed time.
  const intervals = Math.min(maxIntervals, offsets.length - 1);
  const range = new Range();
  range.setStart(tail, offsets[1]!);
  range.setEnd(tail, tail.length);
  const highlight = CSS.highlights.get(name) ?? new Highlight();
  highlight.add(range);
  CSS.highlights.set(name, highlight);
  let frame = requestAnimationFrame(tick);
  // Hidden pages can suspend frames, so release the range on the transition itself.
  active.set(body, finish);
  document.addEventListener('visibilitychange', finish);
  reducedMotion.addEventListener('change', finish);

  function finish() {
    document.removeEventListener('visibilitychange', finish);
    reducedMotion.removeEventListener('change', finish);
    cancelAnimationFrame(frame);
    highlight.delete(range);
    if (!highlight.size) CSS.highlights.delete(name);
    active.delete(body);
  }

  function tick(now: number) {
    const progress = (now - started) / duration;
    if (progress >= 1 || range.collapsed) return finish();
    const step = Math.max(0, Math.floor(progress * intervals));
    const shown = 1 + Math.floor((step * (offsets.length - 1)) / intervals);
    if (range.startOffset !== offsets[shown]) range.setStart(range.endContainer, offsets[shown]!);
    frame = requestAnimationFrame(tick);
  }
}

export const vReplyReveal: ObjectDirective<HTMLElement, Append> = {
  mounted(body, { value }) {
    reveal(body, value);
  },
  updated(body, { value, oldValue }) {
    if (value === oldValue) return;
    clear(body);
    reveal(body, value);
  },
  beforeUnmount: clear
};

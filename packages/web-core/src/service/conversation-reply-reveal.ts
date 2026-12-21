import { textReveal, revealWindow, edgeBands } from '@myagentroam/markdown-preview/reveal';
import type { ObjectDirective } from 'vue';
import {
  captureStructure,
  clearStructure,
  revealFinalProse,
  revealStructure
} from './conversation-structured-reveal.js';
import type { liveReplyAppend } from './conversation-projection-service.js';

// Markdown can replace even an unchanged paragraph. Carry only the bounded
// trailing suffix and its original reveal times, never stale DOM ranges.
const { cadence, duration } = textReveal;
type Edge = { text: string; times: number[]; offsets: number[] };
const active = new WeakMap<HTMLElement, { finish: () => void; complete: () => void; edge: Edge }>();
let segmenter: Intl.Segmenter | undefined;
type Append = ReturnType<typeof liveReplyAppend>;
type Reply = { text: string; append: Append; final: boolean; entering: boolean };

type Boundary = {
  structure: ReturnType<typeof captureStructure>;
  tail: ReturnType<typeof proseTail>;
};
const boundaries = new WeakMap<HTMLElement, Boundary>();

function proseTail(body: HTMLElement) {
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  let last = walker.lastChild() as Text | null;
  while (last && !last.data.trim()) last = walker.previousNode() as Text | null;
  if (
    !last?.parentElement?.matches('p,li,strong,em,a,h1,h2,h3,h4,h5,h6') ||
    last.parentElement.closest('pre, table, [data-fence-key]')
  )
    return;
  // The tail follows the last branch. Snapshot its sibling counts, not DOM
  // identity: a repeated line or list item can change only an inner level.
  const path: number[] = [];
  for (
    let parent: Element | null = last.parentElement;
    parent && parent !== body;
    parent = parent.parentElement
  ) {
    path.push(parent.childNodes.length);
    if (parent.hasAttribute('data-reply')) break;
  }
  return { node: last, text: last.data, position: path.join('/') };
}

function clear(body: HTMLElement) {
  clearStructure(body);
  active.get(body)?.finish();
}

// Completion releases the hidden tail, but pending media still belong to the same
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
    if (oldValue && !document.hidden)
      boundaries.set(body, { structure: captureStructure(body), tail: proseTail(body) });
  } else if (oldValue && value.text !== oldValue.text) body.dataset.contentReveal = 'off';
}

function reveal(body: HTMLElement, append: Append, previous?: Append | null, prior?: Edge) {
  const before = boundaries.get(body);
  boundaries.delete(body);
  if (
    !append ||
    performance.now() - append.at >= cadence ||
    document.hidden ||
    !globalThis.CSS?.highlights
  )
    return clearStructure(body);
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  if (reducedMotion.matches) return clearStructure(body);
  const tail = revealText(body, append, previous, prior, reducedMotion, before);
  revealStructure(body, before?.structure, tail, append.text.length <= textReveal.limit);
}

function revealText(
  body: HTMLElement,
  append: NonNullable<Append>,
  previous: Append | null | undefined,
  prior: Edge | undefined,
  reducedMotion: MediaQueryList,
  context: Boundary | undefined | 'completion'
) {
  if (!append.text || !Intl.Segmenter) return;
  const last = proseTail(body);
  if (!last) return;
  const tail = last.node;
  // A non-rendering Markdown append may end with the same word as the old
  // tail. An identical paragraph at a new position is still new content.
  const completing = context === 'completion';
  if (!completing && context?.tail?.text === last.text && context.tail.position === last.position)
    return;
  const parent = tail.parentElement!;
  // A reference destination can end in an existing label. Only treat a
  // link as literal prose when its visible text is itself the destination.
  const link = parent.closest('a');
  if (link && link.textContent !== link.getAttribute('href')) return;
  const delta = append.text.trim();
  const text = delta.slice(-tail.length).trimStart();
  if (!text || !tail.data.endsWith(text)) return;
  const start = tail.length - text.length;
  segmenter ??= new Intl.Segmenter();
  if (start > 0 && segmenter.segment(tail.data).containing(start)?.index !== start) return;
  // Count visible graphemes, not UTF-16 units or surrounding Markdown.
  // Stop before building a schedule for a bulk append.
  const offsets: number[] = [];
  for (const part of segmenter.segment(text)) {
    if (offsets.length === textReveal.limit) return;
    offsets.push(start + part.index);
  }
  const now = append.at;
  const gap = previous ? Math.max(0, now - previous.at) : cadence;
  const span = completing ? 0 : revealWindow(offsets.length, gap);
  const times = offsets.map((_, i) => now + (span * i) / Math.max(1, offsets.length - 1));
  // Catch up pending glyphs at the lightest shade, not at full ink. Already
  // visible glyphs keep their age even if callbacks arrive faster than paint.
  // Markdown drops trailing spaces until the next word arrives. Match the
  // rendered prefix rather than subtracting the raw delta (which may include
  // either separator). Never carry across a new node with no matching prefix.
  const prefix = tail.data.slice(0, start).trimEnd();
  const continues = prior && prefix.endsWith(prior.text);
  if (completing && !continues) return;
  if (continues) {
    const base = prefix.length - prior.text.length;
    const first = prior.times.findIndex((at) => now - at < duration);
    if (first >= 0) {
      const keep = Math.max(first, prior.times.length + times.length - textReveal.limit);
      offsets.unshift(...prior.offsets.slice(keep).map((offset) => base + offset));
      times.unshift(...prior.times.slice(keep).map((at) => Math.min(now, at)));
    }
  }
  const first = offsets[0]!;
  const edge = { text: tail.data.slice(first), times, offsets: offsets.map((x) => x - first) };
  // Highlight currentColor inherits the parent highlight, which would compound
  // opacity on nested emphasis and links. Preserve the actual foreground once.
  parent.style.setProperty('--mar-edge-ink', getComputedStyle(parent).color);
  // Use a fixed number of adjacent ranges, not one animation per character.
  const ranges = edgeBands.map(() => new Range());
  let frame = 0;
  function remove(i: number) {
    const key = edgeBands[i]!;
    const h = CSS.highlights.get(key);
    if (h?.delete(ranges[i]!) && !h.size) CSS.highlights.delete(key);
  }
  function finish() {
    document.removeEventListener('visibilitychange', finish);
    reducedMotion.removeEventListener('change', finish);
    cancelAnimationFrame(frame);
    parent.style.removeProperty('--mar-edge-ink');
    ranges.forEach((_, i) => remove(i));
    active.delete(body);
  }
  let floor = now;
  function tick(t: number) {
    t = Math.max(floor, t);
    if (!tail.isConnected || t - times.at(-1)! >= duration) return finish();
    let end = times.length;
    for (let i = 0; i < edgeBands.length; i++) {
      const right = end;
      while (end > 0 && t - times[end - 1]! < (i * duration) / (edgeBands.length - 1)) end--;
      if (end === right) {
        remove(i);
        continue;
      }
      const range = ranges[i]!;
      const from = offsets[end]!,
        to = offsets[right] ?? tail.length;
      if (range.startContainer !== tail || range.startOffset !== from) range.setStart(tail, from);
      if (range.endOffset !== to) range.setEnd(tail, to);
      const key = edgeBands[i]!;
      const h = CSS.highlights.get(key);
      if (!h) CSS.highlights.set(key, new Highlight(range));
      else if (!h.has(range)) h.add(range);
    }
    frame = requestAnimationFrame(tick);
  }
  // Release pending glyphs together without resetting the age of visible ink.
  function complete() {
    // The next frame timestamp can predate this patch. Never hide a released glyph again.
    floor = performance.now();
    for (let i = times.length - 1; i >= 0 && times[i]! > floor; i--) times[i] = floor;
    cancelAnimationFrame(frame);
    tick(floor);
  }
  active.set(body, { finish, complete, edge });
  document.addEventListener('visibilitychange', finish);
  reducedMotion.addEventListener('change', finish);
  tick(now);
  return tail;
}

export const vReplyReveal: ObjectDirective<HTMLElement, Reply> = {
  beforeMount: markLive,
  beforeUpdate: markLive,
  mounted(body, { value }) {
    if (value.entering && value.final) return revealFinalProse(body);
    reveal(body, value.append);
  },
  updated(body, { value, oldValue }) {
    const prior = active.get(body);
    if (value.final && oldValue && !oldValue.final) {
      // Structural fades have no prose edge but must also survive completion.
      if (value.text === oldValue.text) return prior?.complete();
      // Vue can coalesce the last delta and completion. Only carry a live edge
      // into a matching prose suffix, never replay a replacement snapshot.
      if (prior && value.text.startsWith(oldValue.text)) {
        const text = value.text.slice(oldValue.text.length);
        if (!text.trim()) return prior.complete();
        prior.finish();
        const motion = matchMedia('(prefers-reduced-motion: reduce)');
        if (!document.hidden && !motion.matches) {
          revealText(
            body,
            { text, at: performance.now() },
            oldValue.append,
            prior.edge,
            motion,
            'completion'
          );
        }
        return;
      }
    }
    if (value.append === oldValue?.append) return;
    // A whitespace-only delta can leave the rendered DOM untouched. Let the
    // existing reveal finish rather than clearing it on an invisible update.
    if (
      value.append &&
      !value.append.text.trim() &&
      value.text.trimEnd() === oldValue?.text.trimEnd()
    ) {
      boundaries.delete(body);
      return;
    }
    prior?.finish();
    reveal(body, value.append, oldValue?.append, prior?.edge);
  },
  beforeUnmount: clear
};

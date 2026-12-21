import { animateContent, textReveal, revealBatchLimit } from '@myagentroam/markdown-preview/reveal';

// Bound work by painted text runs, not rows or bytes: syntax highlighting
// can split a short code block into many independently colored nodes.
const rangeBudget = textReveal.limit;
const name = 'mar-reply-batch';
const ink = '--mar-batch-ink';
const active = new WeakMap<HTMLElement, () => void>();

// Only the final block of an append-only reply can continue. Capture its
// rendered text before Markdown replaces the DOM, not syntax token identities.
function structures(body: HTMLElement) {
  return body.querySelectorAll<HTMLElement>(
    'pre > code:not([data-fence-key] *), table:not([data-fence-key] *)'
  );
}

// Markdown may replace every DOM node. Record the path down the trailing
// containers so a sibling quote with identical labels remains a new table.
function trailingParagraph(body: HTMLElement) {
  let parent = body.querySelector('[data-reply]');
  const path: number[] = [];
  while (parent?.lastElementChild) {
    const child: Element = parent.lastElementChild;
    const index = parent.childElementCount - 1;
    if (child.tagName === 'P') return { text: child.textContent.trimEnd(), index, path };
    if (!child.matches('blockquote, ul, ol, li')) break;
    path.push(index);
    parent = child;
  }
}

export function captureStructure(body: HTMLElement) {
  const blocks = structures(body);
  const last = blocks[blocks.length - 1];
  const header = trailingParagraph(body);
  const children = body.querySelector('[data-reply]')?.childElementCount ?? 0;
  if (last instanceof HTMLTableElement) {
    const row = last.rows[last.rows.length - 1];
    return {
      count: blocks.length,
      children,
      header,
      rows: last.rows.length,
      cells: row ? Array.from(row.cells, (cell) => cell.textContent) : []
    };
  }
  return { count: blocks.length, children, header, code: last?.textContent };
}

type Boundary = ReturnType<typeof captureStructure>;

// Let Markdown decide where cells end: a rendered label can itself contain
// a pipe. A table appended after the old paragraph has a different position.
function retainedLabels(table: HTMLTableElement, header: Boundary['header']) {
  const reply = table.parentElement;
  if (!header || !reply) return;
  let parent = table.closest('[data-reply]');
  for (const index of header.path) parent = parent?.children[index] ?? null;
  if (parent !== reply) return;
  const split = header.text.lastIndexOf('\n');
  // A standalone paragraph is replaced in place. A multi-line paragraph
  // leaves its earlier lines in front of the table, unlike a separate append.
  if (split < 0) {
    if (reply.children[header.index] !== table) return;
  } else if (
    reply.children[header.index + 1] !== table ||
    reply.children[header.index]?.textContent?.trimEnd() !== header.text.slice(0, split).trimEnd()
  )
    return;
  let line = header.text
    .slice(split + 1)
    .trimStart()
    .replace(/^\|/, '');
  return Array.from(table.rows[0]!.cells, (cell) => {
    line = line.trimStart();
    const label = cell.textContent;
    if (!line.startsWith(label)) {
      const partial = label.startsWith(line) ? line : '';
      line = '';
      return partial;
    }
    line = line.slice(label.length).trimStart().replace(/^\|/, '');
    return label;
  });
}

export function clearStructure(body: HTMLElement) {
  active.get(body)?.();
}

// A callback can contain whole paragraphs before the trailing text. Only
// group newly appended siblings, never a rewritten block or a media owner.
function addedBlocks(body: HTMLElement, before: Boundary | undefined, tail: Text | undefined) {
  const reply = body.querySelector('[data-reply]');
  const added: HTMLElement[] = [];
  const start = before?.children ?? 0;
  if (!reply || reply.childElementCount - start > revealBatchLimit) return added;
  for (let i = start; i < reply.childElementCount; i++) {
    const child = reply.children[i]!;
    if (
      child instanceof HTMLElement &&
      child.matches('p,h1,h2,h3,h4,h5,h6,blockquote,ul,ol') &&
      !(tail && child.contains(tail)) &&
      !child.querySelector('pre,table,img,svg,button,input,[data-fence-key]')
    )
      added.push(child);
  }
  return added;
}

export function revealStructure(
  body: HTMLElement,
  before?: Boundary,
  tail?: Text,
  allowBlocks = true
) {
  const blocks = structures(body);
  const added = allowBlocks ? addedBlocks(body, before, tail) : [];
  if ((!blocks.length && !added.length) || typeof CSS.registerProperty !== 'function') return;
  const rowsToFade = new Set<HTMLTableRowElement>();
  const runs: { node: Text; start: number; end: number }[] = [];
  function collect(element: HTMLElement, previous = ''): boolean {
    // Markdown adds a newline even to an unfinished code line.
    const text = element.textContent.replace(/\n$/, '');
    const prefix = previous.replace(/\n$/, '');
    if (text === prefix) return true;
    let retained = prefix.length;
    if (!text.startsWith(prefix)) {
      if (!(element instanceof HTMLTableCellElement)) return true;
      // Closing inline markup can remove literal delimiters. Never search
      // through a link destination for matches with newly appended text.
      retained = 0;
      for (const char of prefix) {
        if (text.startsWith(char, retained)) retained += char.length;
        else if (!'[*_~`'.includes(char)) break;
      }
    }
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let offset = 0;
    for (
      let node = walker.nextNode() as Text | null;
      node;
      node = walker.nextNode() as Text | null
    ) {
      const start = Math.max(0, retained - offset);
      const end = Math.min(node.length, text.length - offset);
      offset += node.length;
      if (end <= start) continue;
      const parent = node.parentElement!;
      if (parent.closest('svg, button')) continue;
      if (runs.length === rangeBudget) return false;
      runs.push({ node, start, end });
    }
    return true;
  }
  const count = before?.count ?? 0;
  for (let i = Math.max(0, count - 1); i < blocks.length; i++) {
    const block = blocks[i]!;
    const prior = i < count ? before : undefined;
    if (!(block instanceof HTMLTableElement)) {
      if (!collect(block, prior?.code)) return;
      continue;
    }
    const rows = prior?.rows ?? 0;
    for (let j = Math.max(0, rows - 1); j < block.rows.length; j++) {
      const previous =
        j < rows
          ? prior?.cells
          : i === count && j === 0
            ? retainedLabels(block, before?.header)
            : undefined;
      const row = block.rows[j]!;
      // Keep existing labels and independently loaded media out of a group fade.
      if (
        j >= rows &&
        !previous?.some(Boolean) &&
        rowsToFade.size <= revealBatchLimit &&
        !row.querySelector('img,svg,button,[data-fence-key]')
      )
        rowsToFade.add(row);
      for (const cell of row.cells) {
        if (!collect(cell, previous?.[cell.cellIndex])) return;
      }
    }
  }
  // No live ranges, computed style reads or mutations until the whole batch fits.
  if (!runs.length && !added.length) return;
  if (rowsToFade.size + added.length > revealBatchLimit) rowsToFade.clear();
  const colors = new Map<HTMLElement, string>();
  const ranges: Range[] = [];
  for (const { node, start, end } of runs) {
    if (rowsToFade.size && rowsToFade.has(node.parentElement!.closest('tr')!)) continue;
    const parent = node.parentElement!;
    // Highlight currentColor does not inherit the syntax token's original color.
    if (!colors.has(parent)) colors.set(parent, getComputedStyle(parent).color);
    const range = new Range();
    range.setStart(node, start);
    range.setEnd(node, end);
    ranges.push(range);
  }
  // A table can precede or follow a new paragraph in the same append.
  const groups = [...added, ...rowsToFade];
  if (added.length && rowsToFade.size)
    groups.sort((a, b) =>
      a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
    );
  const effects = groups.map((el, i) =>
    animateContent(el, el instanceof HTMLTableRowElement ? 'mar-reply-row' : 'mar-reply-block', i)
  );
  const highlight = CSS.highlights.get(name) ?? new Highlight();
  if (ranges.length) {
    for (const range of ranges) highlight.add(range);
    CSS.highlights.set(name, highlight);
    for (const [element, color] of colors) element.style.setProperty(ink, color);
    const { opacity, duration, easing } = textReveal;
    effects.push(
      body.animate(
        { '--mar-batch-progress': [String(opacity * 100) + '%', '100%'] },
        { id: name, duration, easing }
      )
    );
  }
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  function finish() {
    motion.removeEventListener('change', finish);
    document.removeEventListener('visibilitychange', finish);
    for (const animation of effects) {
      animation.onfinish = animation.oncancel = null;
      animation.cancel();
    }
    for (const range of ranges) highlight.delete(range);
    if (!highlight.size && CSS.highlights.get(name) === highlight) CSS.highlights.delete(name);
    for (const element of colors.keys()) element.style.removeProperty(ink);
    active.delete(body);
  }
  active.set(body, finish);
  motion.addEventListener('change', finish);
  document.addEventListener('visibilitychange', finish);
  let remaining = effects.length;
  for (const animation of effects)
    animation.onfinish = animation.oncancel = () => {
      if (!--remaining) finish();
    };
}

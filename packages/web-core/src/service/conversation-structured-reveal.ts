import { contentReveal } from '@myagentroam/markdown-preview/reveal';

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

export function captureStructure(body: HTMLElement) {
  const blocks = structures(body);
  const last = blocks[blocks.length - 1];
  // A delimiter on the next line can turn the visible final paragraph into
  // a table header. Compare rendered labels, not the raw Markdown markers.
  const reply = body.querySelector('[data-reply]');
  const paragraph = reply?.lastElementChild;
  const line = paragraph?.tagName === 'P' ? paragraph.textContent?.trimEnd() : undefined;
  const header =
    reply && line?.includes('|')
      ? { line: line.slice(line.lastIndexOf('\n') + 1), position: reply.childElementCount }
      : undefined;
  if (last instanceof HTMLTableElement) {
    const row = last.rows[last.rows.length - 1];
    return {
      count: blocks.length,
      header,
      rows: last.rows.length,
      cells: row ? Array.from(row.cells, (cell) => cell.textContent) : []
    };
  }
  return { count: blocks.length, header, code: last?.textContent };
}

type Boundary = ReturnType<typeof captureStructure>;

// Let Markdown decide where cells end: a rendered label can itself contain
// a pipe. A table appended after the old paragraph has a different position.
function retainedLabels(table: HTMLTableElement, header: Boundary['header']) {
  if (!header || table.parentElement?.children[header.position - 1] !== table) return;
  let line = header.line.trimStart().replace(/^\|/, '');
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

export function revealStructure(body: HTMLElement, before?: Boundary) {
  const blocks = structures(body);
  if (!blocks.length || typeof CSS.registerProperty !== 'function') return;
  const ranges: Range[] = [];
  const colors = new Map<HTMLElement, string>();
  function add(element: HTMLElement, previous = '') {
    // Markdown adds a newline even to an unfinished code line.
    const text = element.textContent.replace(/\n$/, '');
    const prefix = previous.replace(/\n$/, '');
    if (text === prefix) return;
    let retained = prefix.length;
    if (!text.startsWith(prefix)) {
      if (!(element instanceof HTMLTableCellElement)) return;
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
      const range = new Range();
      range.setStart(node, start);
      range.setEnd(node, end);
      ranges.push(range);
      // Highlight currentColor inherits through other highlights, not the
      // token. Read all original colors before writing any style.
      if (!colors.has(parent)) colors.set(parent, getComputedStyle(parent).color);
    }
  }
  const count = before?.count ?? 0;
  for (let i = Math.max(0, count - 1); i < blocks.length; i++) {
    const block = blocks[i]!;
    const prior = i < count ? before : undefined;
    if (!(block instanceof HTMLTableElement)) {
      add(block, prior?.code);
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
      for (const cell of block.rows[j]!.cells) add(cell, previous?.[cell.cellIndex]);
    }
  }
  if (!ranges.length) return;
  const highlight = CSS.highlights.get(name) ?? new Highlight();
  for (const range of ranges) highlight.add(range);
  CSS.highlights.set(name, highlight);
  for (const [element, color] of colors) element.style.setProperty(ink, color);
  const { opacity, duration, easing } = contentReveal;
  const animation = body.animate(
    { '--mar-batch-progress': [String(opacity * 100) + '%', '100%'] },
    { id: name, duration, easing }
  );
  function finish() {
    animation.onfinish = animation.oncancel = null;
    animation.cancel();
    for (const range of ranges) highlight.delete(range);
    if (!highlight.size) CSS.highlights.delete(name);
    for (const element of colors.keys()) element.style.removeProperty(ink);
    active.delete(body);
  }
  active.set(body, finish);
  animation.onfinish = animation.oncancel = finish;
}

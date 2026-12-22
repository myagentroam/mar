import {
  animateContent,
  contentReveal,
  textReveal,
  revealBatchLimit,
  revealDelay,
  paintText,
  type InkRun
} from '@myagentroam/markdown-preview/reveal';

// Bound work by painted text runs, not rows or bytes: syntax highlighting
// can split a short code block into many independently colored nodes.
const rangeBudget = textReveal.limit;
// Retain logical positions, not DOM ranges: Markdown may rebuild the tree
// and a syntax tokenizer can repartition an existing line on every patch.
type Group = {
  animation: Animation;
  index: number;
  row?: number;
  item?: number;
  tag: string;
  text: string;
};
type Slice = {
  index: number;
  row?: number;
  cell?: number;
  start: number;
  text: string;
  at: number;
};
type Paint = { groups: Set<Group>; slices: Slice[]; stop: () => void };
const active = new WeakMap<HTMLElement, Paint>();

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
  const reply = body.querySelector('[data-reply]');
  const children = reply?.childElementCount ?? 0;
  const list = reply?.lastElementChild;
  const items = list?.matches('ul,ol') ? list.childElementCount : undefined;
  if (last instanceof HTMLTableElement) {
    const row = last.rows[last.rows.length - 1];
    return {
      count: blocks.length,
      children,
      items,
      header,
      rows: last.rows.length,
      cells: row ? Array.from(row.cells, (cell) => cell.textContent) : []
    };
  }
  return { count: blocks.length, children, items, header, code: last?.textContent };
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
  const paint = active.get(body);
  if (!paint) return;
  for (const group of paint.groups) group.animation.cancel();
  paint.stop();
}

// A callback can contain whole paragraphs before the trailing text. Only
// group newly appended siblings, never a rewritten block or a media owner.
function addedBlocks(body: HTMLElement, before: Boundary | undefined, tail: Text | undefined) {
  const reply = body.querySelector('[data-reply]');
  const added: HTMLElement[] = [];
  const start = before?.children ?? 0;
  if (!reply || reply.childElementCount - start > revealBatchLimit) return added;
  // A list can grow in place. Fade only direct new items; the trailing prose
  // already owns its text, and nested lists stay inside their parent item.
  const first = before?.items === undefined ? start : start - 1;
  function include(node: Element) {
    if (
      node instanceof HTMLElement &&
      !node.contains(tail ?? null) &&
      !node.querySelector('pre,table,img,svg,button,input,[data-fence-key]')
    )
      added.push(node);
  }
  for (let i = first; i < reply.childElementCount; i++) {
    const child = reply.children[i]!;
    if (child.matches('ul,ol')) {
      const from = i < start ? before!.items! : 0;
      if (child.childElementCount - from + added.length > revealBatchLimit) continue;
      for (let j = from; j < child.childElementCount; j++) include(child.children[j]!);
    } else if (i >= start && child.matches('p,h1,h2,h3,h4,h5,h6,blockquote')) include(child);
    if (added.length > revealBatchLimit) return [];
  }
  return added;
}

function proseGroup(el: HTMLElement, animation: Animation): Group {
  const item = el instanceof HTMLLIElement;
  const block = item ? el.parentElement! : el;
  return {
    animation,
    index: Array.prototype.indexOf.call(block.parentElement!.children, block),
    ...(item ? { item: Array.prototype.indexOf.call(block.children, el) } : {}),
    tag: el.tagName,
    text: el.textContent
  };
}

// A complete live message has no delta. Only fade its prose, never the row or embeds.
export function revealFinalProse(body: HTMLElement) {
  const blocks = addedBlocks(body, undefined, undefined);
  if (!blocks.length) return;
  const groups = new Set<Group>();
  for (const [order, block] of blocks.entries()) {
    const animation = block.animate(
      { opacity: [textReveal.opacity, 1] },
      {
        id: 'mar-reply-final',
        duration: textReveal.duration,
        easing: contentReveal.easing,
        delay: revealDelay(order),
        fill: 'backwards'
      }
    );
    groups.add(proseGroup(block, animation));
  }
  trackPaint(body, groups, [], []);
}

export function revealStructure(
  body: HTMLElement,
  before?: Boundary,
  tail?: Text,
  allowBlocks = true
) {
  const priorPaint = active.get(body);
  priorPaint?.stop();
  const blocks = structures(body);
  const reply = body.querySelector('[data-reply]');
  const added = allowBlocks ? addedBlocks(body, before, tail) : [];
  const rowsToFade = new Set<HTMLTableRowElement>();
  const groups = new Set<Group>();
  const now = performance.now();
  const resolve = (index: number, row?: number) => {
    const table = blocks[index];
    return row === undefined
      ? reply?.children[index]
      : table instanceof HTMLTableElement
        ? table.rows[row]
        : undefined;
  };
  // Retarget the original effect without changing currentTime or its delay.
  // An unfinished row owns its suffix until it settles. Never multiply
  // the row opacity by a second text fade inside the same cell.
  const carriedRows = new Set<HTMLTableRowElement>();
  for (const group of priorPaint?.groups ?? []) {
    const parent = resolve(group.index, group.row);
    const node = group.item === undefined ? parent : parent?.children[group.item];
    const effect = group.animation.effect as KeyframeEffect;
    if (
      !node ||
      node.tagName !== group.tag ||
      !(node instanceof HTMLTableRowElement
        ? node.textContent.startsWith(group.text.trimEnd())
        : node.textContent === group.text) ||
      node.contains(tail ?? null) ||
      node.querySelector('img,svg,button,input,[data-fence-key]') ||
      group.animation.playState === 'finished'
    ) {
      group.animation.cancel();
      continue;
    }
    if (effect.target !== node) effect.target = node;
    if (node instanceof HTMLTableRowElement) {
      carriedRows.add(node);
      group.text = node.textContent;
    }
    groups.add(group);
  }
  let appended = 0;
  const runs: InkRun[] = [];
  let rangeCount = 0;
  const targets = new Map<HTMLElement, Slice[]>();
  function add(element: HTMLElement, slice: Slice) {
    const list = targets.get(element) ?? [];
    list.push(slice);
    targets.set(element, list);
  }
  // Reading textContent traverses all syntax tokens. Cache it once per
  // affected block, even if many lines are still fading at different times.
  const rendered = new Map<HTMLElement, string>();
  function read(el: HTMLElement) {
    let text = rendered.get(el);
    if (text === undefined) {
      text = el.textContent;
      rendered.set(el, text);
    }
    return text;
  }
  for (const slice of priorPaint?.slices ?? []) {
    if (now - slice.at >= textReveal.duration) continue;
    const el =
      slice.row === undefined
        ? blocks[slice.index]
        : (resolve(slice.index, slice.row) as HTMLTableRowElement | undefined)?.cells[slice.cell!];
    if (
      el &&
      (slice.row !== undefined || el.tagName === 'CODE') &&
      read(el).startsWith(slice.text, slice.start)
    )
      add(el, slice);
  }
  // Carried ranges must not consume the next append's independent budget.
  // At the shared paint limit settle the oldest fragments, not the whole batch.
  const carried = new Set(priorPaint?.slices);
  const continuing: (InkRun & { slice: Slice })[] = [];
  function collect(
    element: HTMLElement,
    position: Pick<Slice, 'index' | 'row' | 'cell'>,
    previous = ''
  ) {
    // Markdown adds a newline even to an unfinished code line.
    const text = read(element).replace(/\n$/, '');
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
    // Split only the appended suffix. Keep the newline with the previous
    // line and cap the stagger even on very long pastes.
    let order = 0;
    while (retained < text.length) {
      if (++appended > rangeBudget) return false;
      const newline = element instanceof HTMLTableCellElement ? -1 : text.indexOf('\n', retained);
      const end = newline < 0 ? text.length : newline + 1;
      add(element, {
        ...position,
        start: retained,
        text: text.slice(retained, end),
        at: now + revealDelay(order)
      });
      if (end - retained > 1 || newline < 0) order++;
      retained = end;
    }
    return true;
  }
  function prepare() {
    const count = before?.count ?? 0;
    for (let i = Math.max(0, count - 1); i < blocks.length; i++) {
      const block = blocks[i]!;
      const prior = i < count ? before : undefined;
      if (!(block instanceof HTMLTableElement)) {
        if (!collect(block, { index: i }, prior?.code)) return false;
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
        if (carriedRows.has(row)) continue;
        // Keep existing labels and independently loaded media out of a group fade.
        if (
          j >= rows &&
          !previous?.some(Boolean) &&
          rowsToFade.size <= revealBatchLimit &&
          !row.querySelector('img,svg,button,[data-fence-key]')
        )
          rowsToFade.add(row);
        for (const cell of row.cells) {
          if (
            !collect(cell, { index: i, row: j, cell: cell.cellIndex }, previous?.[cell.cellIndex])
          )
            return false;
        }
      }
    }
    if (rowsToFade.size + added.length > revealBatchLimit) rowsToFade.clear();
    // Map offsets to the current token boundaries in one pass per target.
    for (const [element, parts] of targets) {
      const row = element.closest('tr');
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let offset = 0,
        i = 0;
      for (
        let n = walker.nextNode() as Text | null;
        n && i < parts.length;
        n = walker.nextNode() as Text | null
      ) {
        const limit = offset + n.length;
        while (i < parts.length && parts[i]!.start < limit) {
          const part = parts[i]!;
          const end = part.start + part.text.length;
          if (end > offset && !n.parentElement!.closest('svg,button')) {
            const old = carried.has(part);
            if (!old && ++rangeCount > rangeBudget) return false;
            if (!row || !rowsToFade.has(row)) {
              const run = {
                node: n,
                start: Math.max(0, part.start - offset),
                end: Math.min(end, limit) - offset,
                at: part.at
              };
              if (old) continuing.push({ ...run, slice: part });
              else runs.push(run);
            }
          }
          if (end > limit) break;
          i++;
        }
        offset = limit;
      }
      if (row && rowsToFade.has(row)) targets.delete(element);
    }
    return true;
  }
  if (!prepare()) {
    for (const group of groups) group.animation.cancel();
    return;
  }
  // Drop complete slices so a later remap cannot replay a settled token.
  const settled = new Set(
    continuing
      .slice(0, Math.max(0, continuing.length + runs.length - rangeBudget))
      .map((run) => run.slice)
  );
  runs.unshift(...continuing.filter((run) => !settled.has(run.slice)));
  const fresh = [...added, ...rowsToFade];
  if (added.length && rowsToFade.size)
    fresh.sort((a, b) =>
      a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
    );
  while (groups.size + fresh.length > revealBatchLimit) {
    const oldest = groups.values().next().value!;
    groups.delete(oldest);
    oldest.animation.cancel();
  }
  for (const [i, el] of fresh.entries()) {
    const row = el instanceof HTMLTableRowElement;
    const animation = animateContent(el, row ? 'mar-reply-row' : 'mar-reply-block', i);
    groups.add(
      row
        ? {
            animation,
            index: Array.prototype.indexOf.call(blocks, el.closest('table')),
            row: el.rowIndex,
            tag: el.tagName,
            text: el.textContent
          }
        : proseGroup(el, animation)
    );
  }
  if (!runs.length && !groups.size) return;
  const slices = runs.length
    ? Array.from(targets.values())
        .flat()
        .filter((slice) => !settled.has(slice))
    : [];
  trackPaint(body, groups, slices, runs);
}

// One-shot replies have no append boundary, but must share motion and unmount cleanup.
function trackPaint(body: HTMLElement, groups: Set<Group>, slices: Slice[], runs: InkRun[]) {
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let stopText: (() => void) | undefined;
  function cancel() {
    clearStructure(body);
  }
  function stop() {
    motion.removeEventListener('change', cancel);
    document.removeEventListener('visibilitychange', cancel);
    stopText?.();
    for (const { animation } of groups) animation.onfinish = animation.oncancel = null;
    active.delete(body);
  }
  const paint = { groups, slices, stop };
  active.set(body, paint);
  motion.addEventListener('change', cancel);
  document.addEventListener('visibilitychange', cancel);
  for (const group of groups)
    group.animation.onfinish = group.animation.oncancel = () => {
      groups.delete(group);
      if (!groups.size && !paint.slices.length) stop();
    };
  if (runs.length)
    stopText = paintText(runs, () => {
      paint.slices = [];
      if (!groups.size) stop();
    });
}

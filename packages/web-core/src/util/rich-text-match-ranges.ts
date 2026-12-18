const block = 'p,div,pre,li,dt,dd,th,td,h1,h2,h3,h4,h5,h6,blockquote';
const boundary = 'br,hr,button,img,[hidden],[aria-hidden="true"],.agent-markdown-code-header';

/** Match visible rich text across inline styles without spanning block or media boundaries. */
export function richTextMatchRanges(body: HTMLElement, match: string, limit = Infinity): Range[] {
  if (!match) return [];
  const doc = body.ownerDocument;
  const pattern = new RegExp(match.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      const element = node as Element;
      return element.matches(boundary) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    }
  });
  const ranges: Range[] = [];
  const nodes: { readonly text: Text; readonly start: number }[] = [];
  let text = '';
  let parent: Element | null = null;

  function flush(): void {
    let index = 0;
    for (const hit of text.matchAll(pattern)) {
      const end = hit.index + hit[0].length;
      while (nodes[index + 1] && nodes[index + 1]!.start <= hit.index) index++;
      const first = nodes[index]!;
      while (nodes[index + 1] && nodes[index + 1]!.start < end) index++;
      const last = nodes[index]!;
      const range = doc.createRange();
      range.setStart(first.text, hit.index - first.start);
      range.setEnd(last.text, end - last.start);
      ranges.push(range);
      if (ranges.length >= limit) break;
    }
    text = '';
    nodes.length = 0;
  }

  for (
    let node = walker.nextNode();
    node !== null && ranges.length < limit;
    node = walker.nextNode()
  ) {
    // Keep inline formatting transparent, but never join separate paragraphs/lines/cells.
    if (node.nodeType !== Node.TEXT_NODE) {
      flush();
      // Omitted content is a boundary, not a join between text on either side of it.
      let end = node;
      while (end.lastChild) end = end.lastChild;
      walker.currentNode = end;
      continue;
    }
    const part = node as Text;
    if (!part.data) continue;
    const nextParent = part.parentElement?.closest(block) ?? body;
    if (nextParent !== parent) {
      flush();
      parent = nextParent;
    }
    nodes.push({ text: part, start: text.length });
    text += part.data;
  }
  if (ranges.length < limit) flush();
  return ranges;
}

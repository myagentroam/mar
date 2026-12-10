import type { ObjectDirective } from 'vue';

const highlightName = 'mar-history-match';
const block = 'p,div,pre,li,dt,dd,th,td,h1,h2,h3,h4,h5,h6,blockquote';
const boundary = 'br,hr,button,img,[hidden],[aria-hidden="true"],.agent-markdown-code-header';

/** The matched message body owns its live DOM ranges, not the Markdown cache or the reader. */
function matchRanges(body: HTMLElement, match: string): Range[] {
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
    }
    text = '';
    nodes.length = 0;
  }

  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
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
  flush();
  return ranges;
}

const attached = new WeakMap<HTMLElement, { ranges: Range[]; dispose: () => void }>();

function detach(body: HTMLElement): void {
  attached.get(body)?.dispose();
  attached.delete(body);
}

function attach(body: HTMLElement, match: string): void {
  const registry = body.ownerDocument.defaultView?.CSS?.highlights;
  const state = {
    ranges: [] as Range[],
    dispose() {
      observer.disconnect();
      removeHighlight();
    }
  };
  function removeHighlight(): void {
    const highlight = registry?.get(highlightName);
    if (!highlight) return;
    for (const range of state.ranges) highlight.delete(range);
    if (highlight.size === 0) registry?.delete(highlightName);
  }
  function refresh(): void {
    removeHighlight();
    state.ranges = matchRanges(body, match);
    if (!registry || typeof Highlight === 'undefined' || state.ranges.length === 0) return;
    const highlight = registry.get(highlightName) ?? new Highlight();
    for (const range of state.ranges) highlight.add(range);
    registry.set(highlightName, highlight);
  }
  // Rich text can replace its rendered nodes after mounting; refresh only this active body.
  const observer = new MutationObserver(refresh);
  observer.observe(body, { childList: true, characterData: true, subtree: true });
  attached.set(body, state);
  refresh();
}

export const vHistoryMatch: ObjectDirective<HTMLElement, string | undefined> = {
  mounted(body, { value }) {
    if (value) attach(body, value);
  },
  updated(body, { value, oldValue }) {
    if (value === oldValue) return;
    detach(body);
    if (value) attach(body, value);
  },
  beforeUnmount: detach
};

export function firstHistoryMatch(item: HTMLElement) {
  const body = item.querySelector<HTMLElement>('[data-history-match-body]');
  const ranges = body && attached.get(body)?.ranges;
  if (!ranges) return undefined;
  for (const range of ranges) {
    for (const bounds of range.getClientRects()) {
      if (bounds.width > 0 && bounds.height > 0) {
        return { bounds, range };
      }
    }
  }
  return undefined;
}

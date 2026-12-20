import morphdom from 'morphdom';
import { animateContent, contentRevealMode, revealBatchLimit } from '../content-reveal.js';

// Match repeated references independently, without retaining URLs outside this patch.
function indexImages(root: HTMLElement, keys: Map<Node, string>) {
  const occurrences = new Map<string, number>();
  for (const image of root.querySelectorAll<HTMLImageElement>('img[data-image-source]')) {
    const source = image.dataset.imageSource!;
    const index = occurrences.get(source) ?? 0;
    occurrences.set(source, index + 1);
    keys.set(
      image,
      `image:${index}:${image.hasAttribute('data-image-deferred') ? 'deferred' : 'native'}:${source}`
    );
  }
}

// Preserve live image nodes and runtime-owned fence views across sanitized HTML patches.
function replaceMarkdown(element: HTMLElement, value: string): void {
  const images =
    value.includes('data-image-source=') && element.querySelector('img[data-image-source]');
  if (
    !images &&
    !(value.includes('data-fence-key=') && element.querySelector('[data-fence-key]'))
  ) {
    element.innerHTML = value;
    return;
  }
  // Parse in an inert document so speculative image nodes cannot start their own requests.
  const template = document.createElement('template');
  template.innerHTML = value;
  const next = template.content.ownerDocument.createElement('div');
  next.append(template.content);
  const keys = new Map<Node, string>();
  if (images) {
    indexImages(element, keys);
    indexImages(next, keys);
  }
  morphdom(element, next, {
    childrenOnly: true,
    getNodeKey(node) {
      return keys.get(node) ?? (node instanceof HTMLElement ? node.dataset.fenceKey : undefined);
    },
    onBeforeElUpdated(from, to) {
      if (from instanceof HTMLImageElement && keys.has(from)) {
        // The GIF observer owns the blob URL. Keep load state but update alt/title normally.
        if (from.hasAttribute('data-image-deferred') && from.hasAttribute('src'))
          to.setAttribute('src', from.src);
        if (from.dataset.imageState) to.dataset.imageState = from.dataset.imageState;
      }
      if (from.hasAttribute('data-fence-ready')) {
        to.setAttribute('data-fence-ready', '');
        to.querySelector('pre')?.setAttribute('hidden', '');
      }
      if (from.hasAttribute('data-fence-failed')) to.setAttribute('data-fence-failed', '');
      return true;
    },
    // A custom fence's children belong to its Vue Teleport, not to the Markdown patcher.
    onBeforeElChildrenUpdated(_from, to) {
      return !to.hasAttribute('data-custom-fence');
    },
    onBeforeNodeDiscarded(node) {
      return !(node instanceof HTMLElement && node.hasAttribute('data-fence-view'));
    }
  });
}

// A thumbnail fades when its pixels are ready. Fading its table or row as
// well would multiply opacity on cache hits and flash twice on slow loads.
function revealBlock(block: HTMLElement) {
  if (!block.querySelector('img[data-image-source]')) animateContent(block);
}

// A patch can replace every DOM node. Only new structural positions in a live
// append own an entrance; normal prose never needs a structural DOM scan.
function patchMarkdown(element: HTMLElement, value: string): void {
  if (
    (!value.includes('data-code-block') && !value.includes('<table')) ||
    contentRevealMode(element) !== 'on' ||
    document.hidden ||
    matchMedia('(prefers-reduced-motion: reduce)').matches
  )
    return replaceMarkdown(element, value);
  // New tables enter as a unit. Only the last existing table can grow at
  // the append boundary; never re-fade its heading or its previous rows.
  const selector = '[data-code-block]:not([data-fence-key]), table';
  const previous = element.querySelectorAll<HTMLElement>(selector);
  const last = previous[previous.length - 1];
  const rowCount = last instanceof HTMLTableElement ? last.rows.length : 0;
  replaceMarkdown(element, value);
  const blocks = element.querySelectorAll<HTMLElement>(selector);
  const table = blocks[previous.length - 1];
  const rows = rowCount && table instanceof HTMLTableElement ? table.rows : [];
  const additions = blocks.length - previous.length + Math.max(0, rows.length - rowCount);
  if (additions > revealBatchLimit) return;
  for (let index = rowCount; index < rows.length; index++) revealBlock(rows[index]!);
  for (let index = previous.length; index < blocks.length; index++) revealBlock(blocks[index]!);
}

export const vMarkdown = {
  getSSRProps({ value }: { value: string }) {
    return { innerHTML: value };
  },
  mounted(element: HTMLElement, { value }: { value: string }) {
    patchMarkdown(element, value);
  },
  beforeUpdate(element: HTMLElement, { value, oldValue }: { value: string; oldValue: string }) {
    if (value !== oldValue) patchMarkdown(element, value);
  }
};

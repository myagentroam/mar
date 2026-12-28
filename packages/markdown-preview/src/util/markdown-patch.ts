import type { MarkdownFrame } from './markdown-renderer.js';
import morphdom from 'morphdom';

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
function patchMarkdown(element: HTMLElement, value: string): void {
  const images =
    value.includes('data-image-source=') && element.querySelector('img[data-image-source]');
  if (
    !images &&
    !(value.includes('<table') && element.querySelector('table')) &&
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

// The renderer emits one root element per visible block. Keep intervening
// whitespace with its preceding block and replace only the changed suffix.
function patchTail(element: HTMLElement, frame: MarkdownFrame, old: MarkdownFrame) {
  const { blocks } = frame;
  if (!blocks || !old.blocks || element.childElementCount !== old.blocks.length) return false;
  let keep = 0;
  while (keep < blocks.length && blocks[keep] === old.blocks[keep]) keep++;
  if (!keep) return false;
  // Only mounted media and cards need the full patcher's lifecycle handling.
  // The same attribute names inside escaped code samples are just text.
  if (element.querySelector('img[data-image-source], [data-fence-key], [data-custom-fence]'))
    return false;
  const first = element.children[keep];
  const suffix = blocks
    .slice(keep)
    .map((block) => block.html)
    .join('');
  // Only a table in the changing suffix needs morphing to retain its rows
  // and horizontal scroll offset. A completed table above it stays untouched.
  if (first && suffix.includes('<table') && element.querySelector('table')) return false;
  if (first) {
    // Install the new suffix before removing the old one. An intermediate
    // shorter scroll range can otherwise displace a reader during a live edit.
    first.insertAdjacentHTML('beforebegin', suffix);
    const range = document.createRange();
    range.setStartBefore(first);
    range.setEnd(element, element.childNodes.length);
    range.deleteContents();
  } else element.insertAdjacentHTML('beforeend', suffix);
  return true;
}

export const vMarkdown = {
  getSSRProps({ value }: { value: MarkdownFrame }) {
    return { innerHTML: value.html };
  },
  // Populate the detached root before parent mount hooks measure the scroll range.
  beforeMount(element: HTMLElement, { value }: { value: MarkdownFrame }) {
    patchMarkdown(element, value.html);
  },
  beforeUpdate(
    element: HTMLElement,
    { value, oldValue }: { value: MarkdownFrame; oldValue: MarkdownFrame }
  ) {
    if (value.html !== oldValue.html && !patchTail(element, value, oldValue))
      patchMarkdown(element, value.html);
  }
};

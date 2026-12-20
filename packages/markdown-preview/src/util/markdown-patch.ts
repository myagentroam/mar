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

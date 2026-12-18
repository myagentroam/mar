import { shallowRef, watch, type Ref } from 'vue';
import { richTextMatchRanges } from '../../util/rich-text-match-ranges.js';

/** Owns the active rendered document's find ranges; the file page owns the shared find bar. */
export function createRenderedFileFind(
  activeBody: () => HTMLElement | undefined,
  query: Ref<string>,
  index: Ref<number>
) {
  const matches = shallowRef<Range[]>([]);
  // Markdown and diagrams can finish rendering after Find opens. Observe only the active search.
  watch(
    activeBody,
    (body, _, cleanup) => {
      if (!body) return;
      const refresh = () => {
        matches.value = richTextMatchRanges(body, query.value, 5_000);
        // Query changes reset the shared find index. Reattaching a tab or finishing a
        // diagram should only adjust it if the selected match no longer exists.
        if (index.value >= matches.value.length)
          index.value = Math.max(0, matches.value.length - 1);
      };
      const observer = new MutationObserver(refresh);
      observer.observe(body, { childList: true, characterData: true, subtree: true });
      const stop = watch(query, refresh, { immediate: true });
      cleanup(() => {
        stop();
        observer.disconnect();
        matches.value = [];
      });
    },
    { flush: 'post' }
  );
  watch(
    () => matches.value[index.value],
    (range, _, cleanup) => {
      const body = activeBody();
      if (!range || !body) return;
      const registry = body.ownerDocument.defaultView?.CSS?.highlights;
      if (registry && typeof Highlight !== 'undefined') {
        const name = 'mar-file-find';
        const highlight = registry.get(name) ?? new Highlight();
        highlight.add(range);
        registry.set(name, highlight);
        cleanup(() => {
          highlight.delete(range);
          if (!highlight.size) registry.delete(name);
        });
      } else {
        const selection = body.ownerDocument.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        cleanup(() => {
          if (selection?.rangeCount && selection.getRangeAt(0) === range)
            selection.removeAllRanges();
        });
      }
      const bounds = range.getBoundingClientRect();
      const viewport = body.getBoundingClientRect();
      if (bounds.top < viewport.top || bounds.bottom > viewport.bottom)
        body.scrollTop += bounds.top - viewport.top - viewport.height / 2;
      const horizontal = range.startContainer.parentElement?.closest('pre,table');
      if (horizontal) {
        const box = horizontal.getBoundingClientRect();
        if (bounds.left < box.left || bounds.right > box.right)
          horizontal.scrollLeft += bounds.left - box.left;
      }
    },
    { flush: 'post' }
  );
  return matches;
}

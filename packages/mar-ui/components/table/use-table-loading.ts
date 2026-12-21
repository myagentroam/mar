import { shallowRef, watch, type Ref } from 'vue';

/** Center feedback in the visible body, including when a surrounding page owns scrolling. */
export function useTableLoading(viewport: Ref<HTMLElement | undefined>) {
  const layer = shallowRef<HTMLElement>();
  const head = shallowRef<HTMLTableSectionElement>();
  let place: (() => void) | undefined;

  watch([layer, viewport, head], ([element, box, header], _, cleanup) => {
    const view = element?.ownerDocument.defaultView;
    if (!view || !element || !box || !header) return;

    const clips: HTMLElement[] = [];
    const update = () => {
      const origin = box.getBoundingClientRect().top;
      let top = Math.max(origin + header.offsetHeight, 0);
      let bottom = Math.min(origin + box.clientHeight, view.innerHeight);
      for (const clip of clips) {
        const start = clip.getBoundingClientRect().top + clip.clientTop;
        top = Math.max(top, start);
        bottom = Math.min(bottom, start + clip.clientHeight);
      }
      element.style.top = `${top - origin}px`;
      element.style.height = `${Math.max(0, bottom - top)}px`;
    };

    const controller = new AbortController();
    const { signal } = controller;
    const resize = new ResizeObserver(update);
    resize.observe(header);
    for (let node = element.parentElement; node; node = node.parentElement) {
      if (view.getComputedStyle(node).overflowY === 'visible') continue;
      clips.push(node);
      resize.observe(node);
      node.addEventListener('scroll', update, { signal });
    }
    view.addEventListener('scroll', update, { signal });
    view.addEventListener('resize', update, { signal });
    place = update;
    update();
    cleanup(() => {
      place = undefined;
      controller.abort();
      resize.disconnect();
    });
  });

  return { layer, head, place: () => place?.() };
}

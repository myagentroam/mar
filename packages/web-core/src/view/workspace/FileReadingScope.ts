import { defineComponent, inject, onBeforeUnmount, provide, type InjectionKey } from 'vue';

type Position = { x: number; y: number; change?: number };
type View = 'source' | 'markdown' | 'diff';
type Positions = Partial<Record<View, Position>>;
const scope: InjectionKey<Positions> = Symbol('file-position');

const key = 'mar:file-position';
// A malformed snapshot must not disable future writes for this session.
function readTabs(entry: string): Record<string, Positions> {
  try {
    const stored = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (
      stored?.entry === entry &&
      stored.tabs &&
      typeof stored.tabs === 'object' &&
      !Array.isArray(stored.tabs)
    )
      return stored.tabs;
  } catch {
    /* Start a new snapshot on pagehide. */
  }
  return {};
}

// Only a reload of the same history entry can consume a tab's snapshot. No
// document text, URL, or preview ticket is stored. In-page refresh works offline.
export function useFileReadingScope(identity: string) {
  const positions: Positions = {};
  provide(scope, positions);
  if (typeof window === 'undefined') return positions;
  try {
    const state = history.state;
    const entry = state?.marReadingEntry ?? Math.random().toString(36).slice(2);
    if (!state?.marReadingEntry) history.replaceState({ ...state, marReadingEntry: entry }, '');
    if (
      (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming)?.type ===
      'reload'
    ) {
      const tabs = readTabs(entry);
      const previous = tabs[identity];
      for (const view of ['source', 'markdown', 'diff'] as const) {
        const point = previous?.[view];
        if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) positions[view] = point;
      }
      if (previous) {
        delete tabs[identity];
        sessionStorage.setItem(key, JSON.stringify({ entry, tabs }));
      }
    }
    function save() {
      if (!Object.keys(positions).length) return;
      try {
        const tabs = readTabs(entry);
        tabs[identity] = positions;
        sessionStorage.setItem(key, JSON.stringify({ entry, tabs }));
      } catch {
        /* Storage is optional. */
      }
    }
    // beforeunload may be cancelled. Capture offsets in memory there, but only
    // hand them to a subsequent document when this one actually leaves.
    window.addEventListener('pagehide', save);
    onBeforeUnmount(() => window.removeEventListener('pagehide', save));
  } catch {
    /* Restricted browser contexts still support in-page refresh. */
  }
  return positions;
}
export function useScrollPosition(
  view: View,
  positions = inject(scope, undefined),
  currentChange?: () => number
) {
  let current: Element | undefined;
  let cancel: (() => void) | undefined;
  let pendingStartY: number | undefined;
  function remember() {
    if (!positions || !current?.clientHeight) return;
    // A reload, view switch or image completion can precede the scroll event.
    // Preserve the original target unless the reader actually moved.
    if (pendingStartY !== undefined) {
      if (current.scrollTop === pendingStartY) return;
      cancel?.();
      cancel = undefined;
    }
    positions[view] = {
      x: current.scrollLeft,
      y: current.scrollTop,
      ...(currentChange ? { change: currentChange() } : {})
    };
  }
  function detach() {
    remember();
    cancel?.();
    cancel = undefined;
    current?.removeEventListener('scroll', remember);
    current = undefined;
  }
  function attach(el: Element | null | undefined) {
    if (!el || !positions || el === current) return;
    detach();
    const saved = positions[view];
    function listen(element: Element) {
      current = element;
      element.addEventListener('scroll', remember, { passive: true });
    }
    if (!saved) {
      listen(el);
      return;
    }
    // CodeMirror measures and positions its selection in the first frame. Hidden
    // tabs have no scroll range until their panel becomes visible again.
    const article = view === 'markdown' ? el.querySelector('.markdown-file-preview') : null;
    if (article) {
      pendingStartY = el.scrollTop;
      listen(el);
    }
    let images: HTMLImageElement[] | undefined;
    const restore = () => {
      if (!el.clientHeight) return;
      if (article) {
        if (el.scrollTop !== pendingStartY) return remember();
        if (positions[view] === saved && el.scrollHeight - el.clientHeight < saved.y) {
          // The document can grow without resizing its viewport. A failed image
          // can settle without resizing either, so observe both outcomes.
          if (!images) {
            images = Array.from(article.querySelectorAll('img'));
            observer.observe(article);
            article.addEventListener('load', restore, true);
            article.addEventListener('error', restore, true);
          }
          if (images.some((image) => !image.complete)) return;
        }
      }
      cancel?.();
      cancel = undefined;
      if (!article) listen(el);
      // A newer explicit jump can supersede restoration while the editor mounts.
      if (positions[view] === saved) {
        el.scrollTop = saved.y;
        el.scrollLeft = saved.x;
      }
    };
    const observer = new ResizeObserver(restore);
    const frame = requestAnimationFrame(() => {
      observer.observe(el);
      restore();
    });
    cancel = () => {
      pendingStartY = undefined;
      cancelAnimationFrame(frame);
      observer.disconnect();
      article?.removeEventListener('load', restore, true);
      article?.removeEventListener('error', restore, true);
    };
  }
  if (typeof window !== 'undefined')
    for (const event of ['beforeunload', 'pagehide'])
      window.addEventListener(event, remember, true);
  onBeforeUnmount(() => {
    if (typeof window !== 'undefined')
      for (const event of ['beforeunload', 'pagehide'])
        window.removeEventListener(event, remember, true);
    detach();
  });
  function discardPosition() {
    if (positions) delete positions[view];
  }
  return { attach, detach, discardPosition, savedChange: () => positions?.[view]?.change };
}
export default defineComponent({
  props: { identity: { type: String, required: true } },
  setup(props, { slots }) {
    useFileReadingScope(props.identity);
    return () => slots.default?.();
  }
});

import { nextTick, onBeforeUnmount, watch, type Ref } from 'vue';
import type {
  ConversationDirectoryScope,
  createConversationDirectoryService
} from './conversation-directory-service.js';

type Directory = Pick<
  ReturnType<typeof createConversationDirectoryService>,
  | 'searchRange'
  | 'rangeRevision'
  | 'projectRevision'
  | 'projectsLoaded'
  | 'projectsStale'
  | 'projectsCursor'
  | 'projectsError'
  | 'loadingProjects'
  | 'loadingMoreProjects'
  | 'loadProjects'
  | 'loadMoreProjects'
  | 'getRange'
  | 'loadDirectoryPage'
  | 'loadMoreDirectory'
>;
interface Marker {
  readonly element: Element;
  readonly scope?: ConversationDirectoryScope;
}

/** Serialize ordinary branches. A search has one range and owns its own loading state. */
export function useConversationWaterfall(
  root: Readonly<Ref<HTMLElement | undefined>>,
  directory: Directory,
  enabled: () => boolean
) {
  const markers = new Map<string, Marker>();
  let observer: IntersectionObserver | undefined;
  let loadingBranch = false;
  let disposed = false;

  function setWaterfallMarker(
    key: string,
    kind: 'projects' | 'directory',
    element: Element | null,
    scope?: ConversationDirectoryScope
  ) {
    const previous = markers.get(key);
    if (previous?.element === element) return;
    if (previous) observer?.unobserve(previous.element);
    if (!element) {
      markers.delete(key);
      return;
    }
    if (kind === 'directory' && !scope) throw new Error('CONVERSATION_SCOPE_REQUIRED');
    markers.set(key, scope ? { element, scope } : { element });
    observer?.observe(element);
  }
  function request(scope: ConversationDirectoryScope | undefined, retry = false) {
    if (!scope) {
      if (
        directory.loadingProjects.value ||
        directory.loadingMoreProjects.value ||
        (!retry && directory.projectsError.value !== undefined)
      )
        return;
      if (!directory.projectsLoaded.value || directory.projectsStale.value)
        return directory.loadProjects();
      if (directory.projectsCursor.value !== null) return directory.loadMoreProjects();
    } else {
      if (
        scope.kind === 'ungrouped' &&
        markers.has('projects') &&
        (!directory.projectsLoaded.value ||
          directory.projectsCursor.value !== null ||
          directory.projectsStale.value)
      )
        return;
      const range = directory.getRange(scope);
      if (range.loading || (!retry && range.error !== undefined)) return null;
      if (!range.loaded || range.stale) return directory.loadDirectoryPage(scope);
      if (range.nextCursor !== null) return directory.loadMoreDirectory(scope);
    }
  }
  async function load(candidates: Pick<Marker, 'scope'>[], retry = false) {
    if (disposed || !enabled()) return;
    for (const { scope } of candidates) {
      const search = scope?.kind === 'search';
      if (search ? scope !== directory.searchRange.value?.scope : loadingBranch) continue;
      const pending = request(scope, retry);
      if (pending === null) return;
      if (!pending) continue;
      if (!search) loadingBranch = true;
      try {
        await pending;
      } catch {
        /* The range owns its inline failure and explicit retry. */
      } finally {
        await nextTick();
        if (!search) loadingBranch = false;
        // Inserting a page can move every later marker out of view. Ask the browser for
        // fresh intersections rather than draining cursors from the previous layout.
        advanceVisibleWaterfall();
      }
      return;
    }
  }
  function advanceVisibleWaterfall() {
    observer?.disconnect();
    observer = undefined;
    const viewport = root.value;
    const search = directory.searchRange.value;
    if (disposed || !viewport || !enabled() || (loadingBranch && !search)) return;
    // Invalidation affects the displayed hits. Only appending depends on the bottom marker.
    if (search?.stale) {
      void load([search]);
      return;
    }
    if (typeof IntersectionObserver === 'undefined') return;
    observer = new IntersectionObserver(
      (entries, source) => {
        if (source !== observer) return;
        const visible = new Set(
          entries.filter((entry) => entry.isIntersecting).map((entry) => entry.target)
        );
        const candidates = [...markers.values()].filter(
          (m) => visible.has(m.element) && viewport.contains(m.element)
        );
        candidates.sort((a, b) =>
          a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
        );
        void load(candidates);
      },
      { root: viewport, rootMargin: '0px 0px 120px 0px' }
    );
    for (const marker of markers.values()) observer.observe(marker.element);
  }
  watch(
    [
      root,
      enabled,
      directory.searchRange,
      directory.loadingProjects,
      directory.loadingMoreProjects,
      directory.rangeRevision,
      directory.projectRevision
    ],
    advanceVisibleWaterfall,
    { flush: 'post', immediate: true }
  );
  onBeforeUnmount(() => {
    disposed = true;
    observer?.disconnect();
    markers.clear();
  });
  return {
    setWaterfallMarker,
    advanceVisibleWaterfall,
    retryWaterfallMarker(key: string) {
      const marker = markers.get(key);
      if (marker) return load([marker], true);
    }
  };
}

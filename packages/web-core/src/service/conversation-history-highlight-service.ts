import type { ObjectDirective } from 'vue';

import { richTextMatchRanges } from '../util/rich-text-match-ranges.js';

const highlightName = 'mar-history-match';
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
    state.ranges = richTextMatchRanges(body, match);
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

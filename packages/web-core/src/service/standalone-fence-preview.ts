import type { MarkdownFencePreview } from '@myagentroam/markdown-preview';

const standaloneFencePreviewUrl = '/console?fencePreview=1';
const snapshotKey = 'mar.standaloneFencePreview';

/** Transfers only the clicked fence to a fresh tab, without putting source in the URL. */
export function openStandaloneFencePreview(
  snapshot: MarkdownFencePreview
): 'opened' | 'blocked' | 'handoff-failed' {
  // Open synchronously from the click and sever opener access before loading the preview page.
  const tab = window.open('', '_blank');
  if (!tab) return 'blocked';
  try {
    tab.opener = null;
    // A new auxiliary tab starts with a copy of the opener's session storage.
    const storage = tab.sessionStorage;
    storage.clear();
    storage.setItem(snapshotKey, JSON.stringify(snapshot));
    tab.location.replace(standaloneFencePreviewUrl);
    return 'opened';
  } catch {
    tab.close();
    return 'handoff-failed';
  }
}

export function readStandaloneFencePreview(): MarkdownFencePreview | undefined {
  try {
    const snapshot = JSON.parse(sessionStorage.getItem(snapshotKey) ?? 'null');
    if (
      (snapshot?.kind === 'mermaid' || snapshot?.kind === 'interactive') &&
      typeof snapshot.source === 'string'
    )
      return { kind: snapshot.kind, source: snapshot.source };
  } catch {
    // Storage may be unavailable, or the page may have been opened without a valid snapshot.
  }
}

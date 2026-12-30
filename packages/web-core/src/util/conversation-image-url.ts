import type { ImageResizeOptions } from '@myagentroam/protocol';

// Several previews can start in a single browser clock tick.
let lastTimestamp = 0;
export function nextPreviewTimestamp(): number {
  lastTimestamp = Math.max(Date.now(), lastTimestamp + 1);
  return lastTimestamp;
}

/** Stamp only new API image loads. Keep the source used for opening and downloading intact. */
export function conversationPreviewUrl(
  source: string,
  bounds?: ImageResizeOptions,
  ts?: number
): string {
  if (!source.startsWith('/api/')) return source;
  const url = new URL(source, 'http://localhost');
  if (bounds) {
    url.searchParams.set('maxWidth', String(bounds.maxWidth));
    url.searchParams.set('maxHeight', String(bounds.maxHeight));
  }
  url.searchParams.set('ts', String(ts ?? nextPreviewTimestamp()));
  return `${url.pathname}${url.search}${url.hash}`;
}

export function conversationThumbnailUrl(source: string, direct = false, ts?: number): string {
  return direct ? source : conversationPreviewUrl(source, { maxWidth: 320, maxHeight: 240 }, ts);
}

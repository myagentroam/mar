import type { Cost } from './media-window.js';

/** v1 counts images. v2 counts ordered payload groups (one slot per video segment). */
export type InlineMediaCursor = { sourceId: string } & (
  { imageIndex: number } | { mediaIndex: number }
);

/** Processing progress, not evidence that the provider inspected an image. */
export interface InlineMediaState {
  version: 1 | 2;
  consideredThrough?: InlineMediaCursor;
  evictedThrough?: InlineMediaCursor;
}

export interface InlineMediaGcCheckpoint {
  readonly reason: 'SOFT_LIMIT' | 'HARD_LIMIT' | 'TEXT_GC';
  readonly state: InlineMediaState;
  readonly budget?: { before: Cost; after: Cost; fresh: Cost };
  readonly beforeBytes: number;
  readonly afterBytes: number;
}

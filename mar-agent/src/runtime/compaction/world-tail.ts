import type { ContextualWorldState } from '../context/world-state.js';
import type { SessionRecord } from '../../session/record-contract.js';

type Entry = ContextualWorldState['entries'][number];

/** The checkpoint carries only replay coordinates; private text stays in the world-state sidecar. */
export interface CompactWorldTail {
  readonly generation: string | null;
  readonly entries: readonly { readonly deliveryId: string; readonly index: number }[];
}

export function captureCompactWorldBoundary(world: ContextualWorldState, cut: number): string[] {
  return world.entries.flatMap(({ index, deliveryId }) =>
    index === cut && deliveryId ? [deliveryId] : []
  );
}

export function retainCompactWorldTail(
  world: ContextualWorldState,
  cut: number,
  boundary: readonly string[],
  rebase: (index: number) => number
): CompactWorldTail {
  const alreadyCaptured = new Set(boundary);
  return {
    generation: world.generation ?? null,
    entries: world.entries.flatMap(({ index, deliveryId }) =>
      deliveryId && (index > cut || (index === cut && !alreadyCaptured.has(deliveryId)))
        ? [{ deliveryId, index: rebase(index) }]
        : []
    )
  };
}

export function projectCompactWorldTail(
  previous: ContextualWorldState,
  tail: CompactWorldTail
): Entry[] {
  if ((previous.generation ?? null) !== tail.generation) return [];
  const anchors = new Map(tail.entries.map(({ deliveryId, index }) => [deliveryId, index]));
  return previous.entries.flatMap((entry) => {
    const index = entry.deliveryId === undefined ? undefined : anchors.get(entry.deliveryId);
    return index === undefined ? [] : [{ ...entry, index }];
  });
}

export function recoverCompactWorldTail(
  previous: ContextualWorldState | undefined,
  checkpoint: SessionRecord | undefined
): Entry[] {
  if (!previous || checkpoint?.type !== 'compact.completed') return [];
  const tail = (checkpoint.payload as { worldTail?: CompactWorldTail } | null)?.worldTail;
  if (!tail || !Array.isArray(tail.entries)) return [];
  if (
    tail.entries.some(
      (entry) =>
        !entry ||
        typeof entry.deliveryId !== 'string' ||
        !Number.isSafeInteger(entry.index) ||
        entry.index < 0
    )
  )
    return [];
  return projectCompactWorldTail(previous, tail);
}

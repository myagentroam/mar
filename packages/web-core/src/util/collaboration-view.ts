import type { SessionCollaborationEdge } from '@myagentroam/protocol';

export type CollaborationViewMode = 'running' | 'all';

interface ViewSession {
  readonly id: string;
  readonly parentSessionId: string | null;
}

export function isLargeCollaborationNetwork(sessions: readonly ViewSession[]): boolean {
  if (sessions.length > 32) return true;
  const siblingCounts = new Map<string, number>();
  for (const { parentSessionId } of sessions) {
    if (parentSessionId === null) continue;
    const count = (siblingCounts.get(parentSessionId) ?? 0) + 1;
    if (count > 8) return true;
    siblingCounts.set(parentSessionId, count);
  }
  return false;
}

/** Keeps running sessions and the real relationships needed to connect them to the anchor. */
export function collectRunningCollaborationSessions(input: {
  anchor: string;
  sessions: readonly ViewSession[];
  sharing: readonly SessionCollaborationEdge[];
  running: readonly string[];
}): ReadonlySet<string> {
  const { anchor, sessions, sharing, running } = input;
  const parents = new Map<string, string | null>(sessions.map(({ id }) => [id, null]));
  const neighbors = new Map<string, string[]>();
  function link(left: string, right: string) {
    neighbors.set(left, [...(neighbors.get(left) ?? []), right]);
    neighbors.set(right, [...(neighbors.get(right) ?? []), left]);
  }
  for (const { id, parentSessionId } of sessions) {
    const parent =
      parentSessionId !== null && parentSessionId !== id && parents.has(parentSessionId)
        ? parentSessionId
        : null;
    parents.set(id, parent);
    if (parent !== null) link(parent, id);
  }
  for (const { ownerSessionId: owner, followerSessionId: follower } of sharing) {
    if (parents.has(owner) && parents.has(follower) && owner !== follower) link(owner, follower);
  }

  const previous = new Map<string, string | null>([[anchor, null]]);
  const queue = [anchor];
  for (const id of queue) {
    for (const next of neighbors.get(id) ?? []) {
      if (previous.has(next)) continue;
      previous.set(next, id);
      queue.push(next);
    }
  }

  const visible = new Set<string>();
  function keepLineage(id: string) {
    for (let next: string | null = id; next !== null && !visible.has(next);) {
      if (!parents.has(next)) return;
      visible.add(next);
      next = parents.get(next) ?? null;
    }
  }
  keepLineage(anchor);
  const seenPaths = new Set([anchor]);
  for (const id of running) {
    // Formal ancestors give context; the traversal also keeps real sharing bridges to other trees.
    for (let next: string | null = id; next !== null && !seenPaths.has(next);) {
      keepLineage(next);
      seenPaths.add(next);
      next = previous.get(next) ?? null;
    }
  }

  return visible;
}

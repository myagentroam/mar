import type { SessionCollaborationEdge } from '@myagentroam/protocol';

export type CollaborationViewMode = 'running' | 'all';

interface ViewSession {
  readonly id: string;
  readonly parentSessionId: string | null;
}

export interface CollaborationBranchGroup extends ViewSession {
  readonly count: number;
  readonly expanded: boolean;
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

/** Projects one view of the loaded network. Aggregates never become sessions or board targets. */
export function projectCollaborationView(input: {
  anchor: string;
  sessions: readonly ViewSession[];
  sharing: readonly SessionCollaborationEdge[];
  running: readonly string[];
  mode: CollaborationViewMode;
  large: boolean;
  expanded: ReadonlySet<string | null>;
}): { visible: ReadonlySet<string>; groups: readonly CollaborationBranchGroup[] } {
  const { anchor, sessions, sharing, running, mode, large, expanded } = input;
  if (mode === 'all' && !large) {
    return { visible: new Set(sessions.map(({ id }) => id)), groups: [] };
  }

  const parents = new Map<string, string | null>(sessions.map(({ id }) => [id, null]));
  const neighbors = new Map<string, string[]>();
  const children = new Map<string | null, string[]>();
  function link(left: string, right: string) {
    neighbors.set(left, [...(neighbors.get(left) ?? []), right]);
    neighbors.set(right, [...(neighbors.get(right) ?? []), left]);
  }
  for (const { id, parentSessionId } of sessions) {
    const parent = parentSessionId !== id && parents.has(parentSessionId!) ? parentSessionId : null;
    parents.set(id, parent);
    const siblings = children.get(parent) ?? [];
    siblings.push(id);
    children.set(parent, siblings);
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

  const groups: CollaborationBranchGroup[] = [];
  if (mode === 'running') return { visible, groups };

  const core = new Set(visible);
  const pending = [null, ...visible];
  const identifiers = new Set(parents.keys());
  for (const parentSessionId of pending) {
    const roots = (children.get(parentSessionId) ?? []).filter((id) => !core.has(id));
    if (!roots.length) continue;
    const members = new Set(roots);
    for (const member of members) {
      for (const child of children.get(member) ?? []) members.add(child);
    }
    let id = `branch-group:${parentSessionId ?? ''}`;
    while (identifiers.has(id)) id = `:${id}`;
    identifiers.add(id);
    const open = expanded.has(parentSessionId);
    groups.push({ id, parentSessionId, count: members.size, expanded: open });
    if (!open) continue;
    for (const root of roots) {
      visible.add(root);
      pending.push(root);
    }
  }
  return { visible, groups };
}

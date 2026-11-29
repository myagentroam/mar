import type { SessionCollaborationEdge } from '@myagentroam/protocol';
import type { NodeDatabase } from '../database.js';

type Session = ReturnType<NodeDatabase['listSessionRecords']>[number];
const maxPeers = 32;
const maxSharing = 134;

/** Connects only relevant ancestor paths and live sharing edges, without scanning idle descendants. */
export function runningCollaborators(input: {
  get: (id: string) => Session | undefined;
  sharing: readonly SessionCollaborationEdge[];
  running: readonly string[];
}) {
  const components = new Map<string, string>();
  const lineage = new Set<string>();
  function component(id: string): string {
    let root = id;
    while (components.has(root)) root = components.get(root)!;
    while (id !== root) {
      const parent = components.get(id)!;
      components.set(id, root);
      id = parent;
    }
    return root;
  }
  function connect(left: string, right: string) {
    const a = component(left);
    const b = component(right);
    if (a !== b) components.set(a, b);
  }
  function addLineage(session: Session) {
    let record: Session | undefined = session;
    while (record && !lineage.has(record.id)) {
      lineage.add(record.id);
      const parentId: string | null | undefined = record.metadata.parentSessionId;
      const parent: Session | undefined = parentId ? input.get(parentId) : undefined;
      if (parent) connect(record.id, parent.id);
      record = parent;
    }
  }
  if (!input.running.length) return () => false;
  for (const { ownerSessionId, followerSessionId } of input.sharing) {
    const owner = input.get(ownerSessionId);
    const follower = input.get(followerSessionId);
    if (!owner || !follower) continue;
    addLineage(owner);
    addLineage(follower);
    connect(owner.id, follower.id);
  }
  const running = input.running.flatMap((id) => {
    const session = input.get(id);
    if (!session) return [];
    addLineage(session);
    return [id];
  });
  return (session: Session) => {
    addLineage(session);
    const root = component(session.id);
    return running.some((id) => id !== session.id && component(id) === root);
  };
}

/** Selects a bounded connected network without traversing unrelated Workspace sessions. */
export function collectSessionCollaborationScope(input: {
  anchor: Session;
  limit: number;
  get: (id: string) => Session | undefined;
  children: (id: string, limit: number) => readonly Session[];
  sharing: readonly SessionCollaborationEdge[];
}) {
  const { anchor, limit, get, children } = input;
  const parent = anchor.metadata.parentSessionId ? get(anchor.metadata.parentSessionId) : undefined;
  const capacity = 1 + limit + maxPeers + (parent ? 1 : 0);
  const compareId = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
  const sharing = [
    ...new Map(
      input.sharing
        .filter(({ ownerSessionId, followerSessionId }) => ownerSessionId !== followerSessionId)
        .map((edge) => [JSON.stringify([edge.ownerSessionId, edge.followerSessionId]), edge])
    ).values()
  ].sort(
    (left, right) =>
      compareId(left.ownerSessionId, right.ownerSessionId) ||
      compareId(left.followerSessionId, right.followerSessionId)
  );
  const sharedNeighbors = new Map<string, Map<string, SessionCollaborationEdge>>();
  function link(from: string, to: string, edge: SessionCollaborationEdge) {
    const adjacent = sharedNeighbors.get(from) ?? new Map<string, SessionCollaborationEdge>();
    if (!adjacent.has(to)) adjacent.set(to, edge);
    sharedNeighbors.set(from, adjacent);
  }
  for (const edge of sharing) {
    link(edge.ownerSessionId, edge.followerSessionId, edge);
    link(edge.followerSessionId, edge.ownerSessionId, edge);
  }

  const visited = new Set([anchor.id]);
  const queue = [anchor];
  const connecting = new Set<SessionCollaborationEdge>();
  let truncated = false;
  function add(record: Session | undefined, via?: SessionCollaborationEdge) {
    if (!record || visited.has(record.id)) return;
    if (queue.length >= capacity) {
      truncated = true;
      return;
    }
    visited.add(record.id);
    queue.push(record);
    if (via) connecting.add(via);
  }
  for (let index = 0; index < queue.length && !truncated; index++) {
    const record = queue[index]!;
    if (record.metadata.parentSessionId) add(get(record.metadata.parentSessionId));
    // One extra child is sufficient to detect overflow even if every admitted node is its child.
    for (const child of children(record.id, capacity + 1)) {
      add(child);
      if (truncated) break;
    }
    if (truncated) break;
    for (const [id, edge] of sharedNeighbors.get(record.id) ?? []) {
      if (!visited.has(id)) add(get(id), edge);
      if (truncated) break;
    }
  }

  const network = queue.slice(1).filter(({ id }) => id !== parent?.id);
  const edges = sharing.filter(
    ({ ownerSessionId, followerSessionId }) =>
      visited.has(ownerSessionId) && visited.has(followerSessionId)
  );
  const edgeOverflow = edges.length > maxSharing;
  // Keep viewport limits from changing which board a visible follower is viewing.
  const shownSharing = edgeOverflow
    ? [...connecting, ...edges.filter((edge) => !connecting.has(edge))].slice(0, maxSharing)
    : edges;
  const shown = new Set(shownSharing);
  const omittedFollowedBoards =
    truncated || edgeOverflow
      ? sharing.filter(
          (edge) =>
            !shown.has(edge) && visited.has(edge.followerSessionId) && get(edge.ownerSessionId)
        )
      : [];
  return {
    parent,
    nodes: network.slice(0, limit),
    peers: network.slice(limit),
    sharing: shownSharing,
    omittedFollowedBoards,
    truncated: truncated || edgeOverflow
  };
}

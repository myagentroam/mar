import { shallowRef } from 'vue';
import type { WorkspaceTarget } from '../model/workbench.js';
import {
  collaborationWhiteboardChangeDetailsSchema,
  collaborationWhiteboardSchema,
  sessionCollaborationEdgeSchema,
  type CollaborationWhiteboard,
  type CollaborationWhiteboardChangeDetail,
  type SessionCollaborationEdge,
  type WorkspaceSessionNavigationQuery
} from '@myagentroam/protocol';
import { sameNavigation } from './workspace-watch-service.js';

export function sessionNavigationQuery(options: {
  readonly enabled: boolean;
  readonly asideSessionIds: readonly string[];
  readonly visibleAnchors: readonly string[];
  readonly collaborationAnchor?: string | undefined;
  readonly collaborationEnabled: boolean;
  readonly boardSessionId?: string | undefined;
}): WorkspaceSessionNavigationQuery | undefined {
  if (!options.enabled) return undefined;
  const anchor = options.collaborationEnabled ? options.collaborationAnchor : undefined;
  const summaries = new Set(options.collaborationEnabled ? options.visibleAnchors : []);
  if (anchor !== undefined) summaries.add(anchor);
  if (!summaries.size && !options.asideSessionIds.length) return undefined;
  return {
    sessionIds: [...new Set(options.asideSessionIds)],
    summaryAnchors: [...summaries],
    // The navigation protocol carries the graph's parent and descendants under treeAnchor.
    ...(anchor === undefined
      ? {}
      : {
          treeAnchor: anchor,
          collaboration:
            options.boardSessionId === undefined ? {} : { boardSessionId: options.boardSessionId }
        }),
    limit: 100
  };
}

export interface NavigationSession {
  readonly id: string;
  readonly parentSessionId: string | null;
  readonly title: string;
  readonly runner: string;
  readonly modelId?: string;
  readonly effort?: string;
  readonly activity: string;
  readonly status: string;
  readonly lastActivityAt: number;
}

export interface NavigationSummary {
  readonly anchorSessionId: string;
  readonly descendantCount: number;
  readonly activeCount: number;
  readonly runningCount: number;
  readonly sleepingCount: number;
  readonly hasActiveDescendants: boolean;
  readonly hasRunningCollaborators?: boolean;
}

export interface NavigationSnapshot extends WorkspaceTarget {
  readonly sessions: readonly NavigationSession[];
  readonly summaries: readonly NavigationSummary[];
  readonly tree: NavigationTree | null;
  readonly collaboration?: NavigationCollaboration;
  readonly missingSessionIds: readonly string[];
}

export interface NavigationTree {
  readonly anchorSessionId: string;
  readonly parent: NavigationSession | null;
  readonly nodes: readonly NavigationSession[];
  readonly truncated: boolean;
}

export interface NavigationCollaboration {
  readonly anchor: NavigationSession;
  readonly peers: readonly NavigationSession[];
  readonly sharing: readonly SessionCollaborationEdge[];
  readonly omittedFollowedBoards?: readonly SessionCollaborationEdge[];
  readonly board?: CollaborationWhiteboard | null;
  readonly boardChangeDetails?: readonly CollaborationWhiteboardChangeDetail[];
  readonly truncated: boolean;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function session(value: unknown): value is NavigationSession {
  return (
    record(value) &&
    typeof value.id === 'string' &&
    (value.parentSessionId === null || typeof value.parentSessionId === 'string') &&
    typeof value.title === 'string' &&
    typeof value.runner === 'string' &&
    (value.modelId === undefined || typeof value.modelId === 'string') &&
    (value.effort === undefined || typeof value.effort === 'string') &&
    typeof value.activity === 'string' &&
    typeof value.status === 'string' &&
    typeof value.lastActivityAt === 'number'
  );
}

function summary(value: unknown): value is NavigationSummary {
  return (
    record(value) &&
    typeof value.anchorSessionId === 'string' &&
    typeof value.descendantCount === 'number' &&
    typeof value.activeCount === 'number' &&
    typeof value.runningCount === 'number' &&
    typeof value.sleepingCount === 'number' &&
    typeof value.hasActiveDescendants === 'boolean' &&
    (value.hasRunningCollaborators === undefined ||
      typeof value.hasRunningCollaborators === 'boolean')
  );
}

function collaborationEdges(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= 134 &&
    value.every((edge: unknown) => sessionCollaborationEdgeSchema.safeParse(edge).success)
  );
}

function collaboration(
  value: unknown,
  tree: unknown,
  query: WorkspaceSessionNavigationQuery
): boolean {
  if (query.collaboration === undefined || tree === null) return value === undefined;
  return (
    record(value) &&
    session(value.anchor) &&
    value.anchor.id === query.treeAnchor &&
    Array.isArray(value.peers) &&
    value.peers.length <= 32 &&
    value.peers.every(session) &&
    collaborationEdges(value.sharing) &&
    (value.omittedFollowedBoards === undefined ||
      collaborationEdges(value.omittedFollowedBoards)) &&
    typeof value.truncated === 'boolean' &&
    (value.boardChangeDetails === undefined ||
      (record(value.board) &&
        collaborationWhiteboardChangeDetailsSchema.safeParse(value.boardChangeDetails).success)) &&
    (query.collaboration.boardSessionId === undefined
      ? value.board === undefined
      : value.board === null ||
        (record(value.board) &&
          value.board.sessionId === query.collaboration.boardSessionId &&
          collaborationWhiteboardSchema.safeParse(value.board).success))
  );
}

export function createSessionNavigationProjection(
  onMissing: (workspace: WorkspaceTarget, sessionIds: readonly string[]) => void
) {
  const snapshot = shallowRef<NavigationSnapshot>();
  let acceptedQuery: WorkspaceSessionNavigationQuery | undefined;

  function accept(
    workspace: WorkspaceTarget,
    query: WorkspaceSessionNavigationQuery,
    value: unknown
  ): boolean {
    if (
      !record(value) ||
      !Array.isArray(value.sessions) ||
      !value.sessions.every(session) ||
      !Array.isArray(value.summaries) ||
      !value.summaries.every(summary) ||
      !Array.isArray(value.missingSessionIds) ||
      !value.missingSessionIds.every((id: unknown) => typeof id === 'string') ||
      (value.tree !== null &&
        (!record(value.tree) ||
          typeof value.tree.anchorSessionId !== 'string' ||
          value.tree.anchorSessionId !== query.treeAnchor ||
          (value.tree.parent !== null && !session(value.tree.parent)) ||
          !Array.isArray(value.tree.nodes) ||
          !value.tree.nodes.every(session) ||
          typeof value.tree.truncated !== 'boolean')) ||
      !collaboration(value.collaboration, value.tree, query)
    )
      return false;
    acceptedQuery = query;
    snapshot.value = { ...value, ...workspace } as NavigationSnapshot;
    onMissing(workspace, value.missingSessionIds);
    return true;
  }

  function current(
    workspace: WorkspaceTarget | undefined,
    query: WorkspaceSessionNavigationQuery | undefined
  ) {
    const value = snapshot.value;
    return workspace !== undefined &&
      query !== undefined &&
      workspace.nodeId === value?.nodeId &&
      workspace.workspaceId === value.workspaceId &&
      sameNavigation(query, acceptedQuery)
      ? value
      : undefined;
  }

  function inWorkspace(workspace: WorkspaceTarget | undefined) {
    const value = snapshot.value;
    if (
      workspace === undefined ||
      value === undefined ||
      workspace.nodeId !== value.nodeId ||
      workspace.workspaceId !== value.workspaceId
    )
      return undefined;
    return value;
  }

  function knownSummaries(
    workspace: WorkspaceTarget | undefined,
    query: WorkspaceSessionNavigationQuery | undefined
  ) {
    // Graph/board reads replace the watch query, but do not change what a retained anchor means.
    const value = inWorkspace(workspace);
    return (
      query &&
      value?.summaries.filter(({ anchorSessionId }) =>
        query.summaryAnchors.includes(anchorSessionId)
      )
    );
  }

  function knownSessions(workspace: WorkspaceTarget | undefined, sessionIds: readonly string[]) {
    const value = inWorkspace(workspace);
    if (!value) return [];
    const candidates = [
      ...value.sessions,
      ...(value.tree?.parent === null || value.tree?.parent === undefined
        ? []
        : [value.tree.parent]),
      ...(value.tree?.nodes ?? [])
    ];
    return sessionIds.flatMap((id) => {
      if (value.missingSessionIds.includes(id)) return [];
      const found = candidates.find((item) => item.id === id);
      return found === undefined ? [] : [found];
    });
  }

  return { snapshot, accept, current, knownSessions, knownSummaries };
}

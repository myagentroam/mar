import { describe, expect, it, vi } from 'vitest';
import {
  createSessionNavigationProjection,
  sessionNavigationQuery
} from '../../src/service/session-navigation-projection.js';

describe('Session Navigation projection', () => {
  it('retains only summaries for currently requested anchors in the same workspace during a board read', () => {
    const projection = createSessionNavigationProjection(vi.fn());
    const workspace = { nodeId: 'node', workspaceId: 'workspace' };
    const query = { sessionIds: [], summaryAnchors: ['main', 'aside'], limit: 100 };
    const main = {
      anchorSessionId: 'main',
      descendantCount: 0,
      activeCount: 0,
      runningCount: 0,
      sleepingCount: 0,
      hasActiveDescendants: false,
      hasRunningCollaborators: true
    };
    const value = {
      sessions: [],
      summaries: [main, { ...main, anchorSessionId: 'aside' }],
      missingSessionIds: [],
      tree: null
    };
    expect(projection.accept(workspace, query, value)).toBe(true);
    const selectingBoard = {
      ...query,
      summaryAnchors: ['main', 'new'],
      treeAnchor: 'main',
      collaboration: { boardSessionId: 'peer' }
    };
    expect(projection.current(workspace, selectingBoard)).toBeUndefined();
    expect(projection.knownSummaries(workspace, selectingBoard)).toEqual([main]);
    expect(
      projection.knownSummaries({ ...workspace, nodeId: 'other' }, selectingBoard)
    ).toBeUndefined();
    expect(projection.knownSummaries(workspace, undefined)).toBeUndefined();
    expect(projection.accept(workspace, query, { ...value, summaries: [] })).toBe(true);
    expect(projection.knownSummaries(workspace, selectingBoard)).toEqual([]);
  });

  it('does not surface a board from a different captured query or a mismatched response', () => {
    const projection = createSessionNavigationProjection(vi.fn());
    const workspace = { nodeId: 'node', workspaceId: 'workspace' };
    const anchor = {
      id: 'agent',
      parentSessionId: null,
      title: 'Owner',
      runner: 'mar-agent',
      activity: 'IDLE',
      status: 'IDLE',
      lastActivityAt: 0
    };
    const withoutBoard = {
      sessionIds: [],
      summaryAnchors: [],
      limit: 100,
      treeAnchor: 'agent',
      collaboration: {}
    };
    const readBoard = { ...withoutBoard, collaboration: { boardSessionId: 'agent' } };
    const payload = {
      sessions: [],
      summaries: [],
      missingSessionIds: [],
      tree: { anchorSessionId: 'agent', parent: null, nodes: [], truncated: false },
      collaboration: { anchor, peers: [], sharing: [], truncated: false }
    };
    for (const invalid of [{ modelId: 1 }, { effort: [] }]) {
      expect(
        projection.accept(workspace, withoutBoard, {
          ...payload,
          collaboration: { ...payload.collaboration, anchor: { ...anchor, ...invalid } }
        })
      ).toBe(false);
    }
    expect(projection.accept(workspace, withoutBoard, payload)).toBe(true);
    expect(projection.current(workspace, readBoard)).toBeUndefined();
    const board = {
      sessionId: 'other',
      title: 'Other Board',
      revision: 0,
      entries: [],
      recentChanges: []
    };
    const detail = (sessionId: string) => ({
      ...payload,
      collaboration: { ...payload.collaboration, board: { ...board, sessionId } }
    });
    expect(projection.accept(workspace, readBoard, detail('other'))).toBe(false);
    expect(projection.accept(workspace, withoutBoard, detail('agent'))).toBe(false);
    expect(projection.accept(workspace, readBoard, detail('agent'))).toBe(true);
    expect(projection.current(workspace, withoutBoard)).toBeUndefined();
    expect(projection.current(workspace, readBoard)?.collaboration?.board?.sessionId).toBe('agent');

    const operations = [{ op: 'add', id: 'w1', content: 'Release decision' }];
    const metadata = {
      boardChangeDetails: [{ revision: 1, operations }],
      omittedFollowedBoards: [{ ownerSessionId: 'other', followerSessionId: 'agent' }]
    };
    const enriched = {
      ...payload,
      collaboration: {
        ...payload.collaboration,
        ...metadata,
        truncated: true,
        board: {
          ...board,
          sessionId: 'agent',
          revision: 1,
          recentChanges: [{ revision: 1, at: 1, summary: 'add: 1' }]
        }
      }
    };
    expect(projection.accept(workspace, readBoard, enriched)).toBe(true);
    expect(projection.current(workspace, readBoard)?.collaboration).toMatchObject(metadata);
    expect(
      projection.accept(workspace, readBoard, {
        ...enriched,
        collaboration: { ...enriched.collaboration, board: null }
      })
    ).toBe(false);
    expect(
      projection.accept(workspace, readBoard, {
        ...payload,
        collaboration: { ...payload.collaboration, board: null }
      })
    ).toBe(true);
  });

  it('omits unsupported topics and does not request descendant summaries for background tabs', () => {
    const input = {
      asideSessionIds: ['front', 'background', 'front'],
      visibleAnchors: ['main', 'front'],
      collaborationAnchor: 'list-anchor',
      collaborationEnabled: true
    };
    expect(sessionNavigationQuery({ ...input, enabled: false })).toBeUndefined();
    const unsupported = { ...input, enabled: true, collaborationEnabled: false };
    expect(sessionNavigationQuery({ ...unsupported, asideSessionIds: [] })).toBeUndefined();
    expect(sessionNavigationQuery(unsupported)).toEqual({
      sessionIds: ['front', 'background'],
      summaryAnchors: [],
      limit: 100
    });
    expect(sessionNavigationQuery({ ...input, enabled: true })).toEqual({
      sessionIds: ['front', 'background'],
      summaryAnchors: ['main', 'front', 'list-anchor'],
      treeAnchor: 'list-anchor',
      collaboration: {},
      limit: 100
    });
  });
  it('publishes successful snapshots and reports only their explicit missing targets', () => {
    const missing = vi.fn();
    const projection = createSessionNavigationProjection(missing);
    const workspace = { nodeId: 'node', workspaceId: 'workspace' };
    const query = { sessionIds: ['live', 'gone'], summaryAnchors: ['live'], limit: 100 };
    const payload = {
      sessions: [
        {
          id: 'live',
          parentSessionId: null,
          title: 'Live',
          runner: 'codex',
          activity: 'IDLE',
          status: 'IDLE',
          lastActivityAt: 0
        }
      ],
      summaries: [
        {
          anchorSessionId: 'live',
          descendantCount: 2,
          activeCount: 0,
          runningCount: 0,
          sleepingCount: 0,
          hasActiveDescendants: false,
          hasRunningCollaborators: true
        }
      ],
      tree: null,
      missingSessionIds: ['gone']
    };
    expect(projection.accept(workspace, query, payload)).toBe(true);
    expect(projection.snapshot.value).toEqual({ ...workspace, ...payload });
    expect(missing).toHaveBeenCalledWith(workspace, ['gone']);
    expect(projection.accept(workspace, query, { ...payload, missingSessionIds: null })).toBe(
      false
    );
    expect(
      projection.accept(workspace, query, { ...payload, tree: { anchorSessionId: 'live' } })
    ).toBe(false);
    expect(projection.snapshot.value).toEqual({ ...workspace, ...payload });
    expect(missing).toHaveBeenCalledOnce();
  });

  it('uses the watch identity even when a payload includes different workspace fields', () => {
    const missing = vi.fn();
    const projection = createSessionNavigationProjection(missing);
    const workspace = { nodeId: 'node-a', workspaceId: 'workspace-a' };
    expect(
      projection.accept(
        workspace,
        { sessionIds: [], summaryAnchors: [], limit: 100 },
        {
          nodeId: 'node-b',
          workspaceId: 'workspace-b',
          sessions: [],
          summaries: [],
          tree: null,
          missingSessionIds: ['gone']
        }
      )
    ).toBe(true);
    expect(projection.snapshot.value).toMatchObject(workspace);
    expect(missing).toHaveBeenCalledWith(workspace, ['gone']);
  });

  it('exposes only the snapshot for the requested Workspace and complete captured query', () => {
    const projection = createSessionNavigationProjection(vi.fn());
    const workspace = { nodeId: 'node', workspaceId: 'workspace' };
    const query = { sessionIds: ['tab'], summaryAnchors: ['a'], treeAnchor: 'a', limit: 100 };
    const payload = {
      sessions: [],
      summaries: [],
      tree: { anchorSessionId: 'a', parent: null, nodes: [], truncated: false },
      missingSessionIds: []
    };
    expect(projection.accept(workspace, query, payload)).toBe(true);
    expect(projection.current(workspace, { ...query })).toMatchObject(payload);
    expect(projection.accept(workspace, { ...query, treeAnchor: 'b' }, payload)).toBe(false);
    expect(projection.current(workspace, query)).toMatchObject(payload);
    for (const next of [
      { ...query, treeAnchor: 'b' },
      { ...query, sessionIds: ['other'] },
      { ...query, summaryAnchors: ['b'] },
      { ...query, limit: 50 }
    ])
      expect(projection.current(workspace, next)).toBeUndefined();
    expect(projection.current({ ...workspace, nodeId: 'other' }, query)).toBeUndefined();
  });

  it('retains only requested same-Workspace metadata while a new tree query is pending', () => {
    const projection = createSessionNavigationProjection(vi.fn());
    const workspace = { nodeId: 'node', workspaceId: 'workspace' };
    const query = { sessionIds: ['tab'], summaryAnchors: ['main'], limit: 100 };
    const metadata = {
      id: 'tab',
      parentSessionId: null,
      title: 'Known title',
      runner: 'codex',
      activity: 'IDLE',
      status: 'IDLE',
      lastActivityAt: 0
    };
    const child = { ...metadata, id: 'child', title: 'Known child' };
    expect(
      projection.accept(workspace, query, {
        sessions: [metadata],
        summaries: [],
        tree: null,
        missingSessionIds: []
      })
    ).toBe(true);
    const treeQuery = { ...query, treeAnchor: 'main' };
    expect(projection.current(workspace, treeQuery)).toBeUndefined();
    expect(projection.knownSessions(workspace, ['tab'])).toEqual([metadata]);
    expect(projection.knownSessions({ ...workspace, nodeId: 'other' }, ['tab'])).toEqual([]);
    expect(
      projection.accept(workspace, treeQuery, {
        sessions: [metadata],
        summaries: [],
        tree: { anchorSessionId: 'main', parent: null, nodes: [child], truncated: false },
        missingSessionIds: []
      })
    ).toBe(true);
    expect(projection.knownSessions(workspace, ['child'])).toEqual([child]);
    expect(projection.knownSessions(workspace, ['unrequested'])).toEqual([]);
    expect(
      projection.accept(
        workspace,
        { ...query, sessionIds: ['tab'] },
        {
          sessions: [],
          summaries: [],
          tree: null,
          missingSessionIds: ['tab']
        }
      )
    ).toBe(true);
    expect(projection.knownSessions(workspace, ['tab', 'child'])).toEqual([]);
  });
});

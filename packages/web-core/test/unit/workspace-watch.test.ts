import { workspaceTargetRef } from './support/workspace-fixture.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { createWorkspaceWatchService } from '../../src/service/workspace-watch-service.js';
import { createSessionNavigationProjection } from '../../src/service/session-navigation-projection.js';
import { createWorkspaceWatchProjection } from '../../src/service/workspace-watch-projection.js';

describe('Shared Workspace Watch', () => {
  it('reports rejected navigation snapshots and can retry on a fresh lease', async () => {
    const workspace = { nodeId: 'node-1', workspaceId: 'workspace-1' };
    const query = {
      sessionIds: [],
      summaryAnchors: [],
      treeAnchor: 'agent',
      collaboration: { boardSessionId: 'agent' },
      limit: 100
    };
    const projection = createSessionNavigationProjection(vi.fn());
    const requests: RequestInit[] = [];
    const target = ref(workspace);
    const receiver = createWorkspaceWatchProjection({
      workspaceTarget: target,
      navigation: { query: () => query, accept: projection.accept },
      files: { acceptWatch: vi.fn() },
      updateBranch: vi.fn(),
      sessions: {
        current: ref([]),
        selectedId: ref(undefined),
        applySnapshot: vi.fn(),
        reconcile: vi.fn()
      }
    });
    const service = createWorkspaceWatchService({
      workspaceTarget: target,
      workspaces: ref([{ id: workspace.workspaceId, kind: 'DIRECTORY' }]),
      heartbeatMs: 60_000,
      sessionNavigation: () => query,
      request: async (_path, init) => {
        requests.push(init ?? {});
        return {} as never;
      },
      onSnapshot: receiver.accept
    });
    const frame = (index: number, payload: unknown, revision = 1) => ({
      ...workspace,
      type: 'watch.workspace.snapshot',
      topic: 'sessionNavigation',
      revision,
      workbenchConnectionId: 'local-test-connection',
      nodeGeneration: 'generation',
      watchId: JSON.parse(String(requests[index]?.body)).watchId,
      payload
    });
    try {
      await service.start(workspace.workspaceId);
      const valid = { sessions: [], summaries: [], missingSessionIds: ['agent'], tree: null };
      expect(service.handleEvent(frame(0, { ...valid, tree: {} }))).toBe(true);
      expect(service.topicStatus.sessionNavigation).toBe('failed');
      expect(projection.current(workspace, query)).toBeUndefined();
      expect(service.handleEvent(frame(0, valid, 0))).toBe(true);
      expect(service.topicStatus.sessionNavigation).toBe('failed');
      await service.retryFailed();
      expect(service.topicStatus.sessionNavigation).toBe('loading');
      expect(service.handleEvent(frame(0, valid, 2))).toBe(false);
      expect(service.handleEvent(frame(1, valid))).toBe(true);
      expect(service.topicStatus.sessionNavigation).toBe('ready');
      expect(projection.current(workspace, query)?.missingSessionIds).toEqual(['agent']);
    } finally {
      service.stop();
    }
  });

  it('retries failed topics through the same lease and accepts only the new watch snapshot', async () => {
    const requests: RequestInit[] = [];
    const service = createWorkspaceWatchService({
      workspaceTarget: workspaceTargetRef({ value: 'node-1' }, { value: 'workspace-1' }),
      workspaces: { value: [{ id: 'workspace-1', kind: 'GIT_WORKSPACE' }] } as never,
      heartbeatMs: 60_000,
      request: async (_path, init) => {
        requests.push(init ?? {});
        return { accepted: true } as never;
      },
      onSnapshot: vi.fn()
    });
    try {
      await service.start('workspace-1');
      const oldId = JSON.parse(String(requests[0]?.body)).watchId;
      const identity = {
        workbenchConnectionId: 'local-test-connection',
        nodeGeneration: 'generation',
        nodeId: 'node-1',
        workspaceId: 'workspace-1'
      };
      service.handleEvent({
        ...identity,
        type: 'watch.failed',
        watchType: 'workspace',
        topic: 'files',
        watchId: oldId
      });
      service.handleEvent({
        ...identity,
        type: 'watch.failed',
        watchType: 'workspace',
        topic: 'changes',
        watchId: oldId
      });
      expect(service.topicStatus.files).toBe('failed');
      expect(service.topicStatus.changes).toBe('failed');
      await service.retryFailed();
      expect(service.topicStatus.files).toBe('loading');
      expect(service.topicStatus.changes).toBe('loading');
      const newId = JSON.parse(String(requests[1]?.body)).watchId;
      service.handleEvent({
        ...identity,
        type: 'watch.workspace.snapshot',
        topic: 'files',
        watchId: oldId,
        revision: 1,
        payload: {}
      });
      expect(service.topicStatus.files).toBe('loading');
      service.handleEvent({
        ...identity,
        type: 'watch.workspace.snapshot',
        topic: 'files',
        watchId: newId,
        revision: 1,
        payload: {}
      });
      expect(service.topicStatus.files).toBe('ready');
      service.handleEvent({
        ...identity,
        type: 'watch.workspace.snapshot',
        topic: 'changes',
        watchId: newId,
        revision: 1,
        payload: {}
      });
      expect(service.topicStatus.changes).toBe('ready');
    } finally {
      service.stop();
    }
  });
  it('adds feature-gated prewarm to initial only and not to renew', async () => {
    vi.useFakeTimers();
    const initialBodies: Array<Record<string, unknown>> = [];
    const service = createWorkspaceWatchService({
      workspaceTarget: workspaceTargetRef({ value: 'node-1' }, { value: 'workspace-1' }),
      workspaces: { value: [{ id: 'workspace-1', kind: 'DIRECTORY' }] } as never,
      heartbeatMs: 1_000,
      prepareFiles: () => true,
      request: async (_path, init) => {
        if (init?.method === 'POST') initialBodies.push(JSON.parse(String(init.body)));
        return { accepted: true } as never;
      },
      onSnapshot: vi.fn()
    });
    try {
      await service.start('workspace-1');
      expect(initialBodies[0]?.prepareFiles).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(initialBodies[1]?.mode).toBe('renew');
      expect(initialBodies[1]).not.toHaveProperty('prepareFiles');
    } finally {
      service.stop();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
  afterEach(() => vi.useRealTimers());
  it('Workspace Watch renews its lease inside the service and releases the current watch on stop', async () => {
    vi.useFakeTimers();
    const requests: { path: string; init?: RequestInit }[] = [];
    const snapshots: unknown[] = [];
    const service = createWorkspaceWatchService({
      workspaceTarget: workspaceTargetRef({ value: 'node-1' }, { value: 'workspace-1' }),
      workspaces: {
        value: [{ id: 'workspace-1', path: '/project', kind: 'GIT_WORKSPACE' }]
      } as never,
      heartbeatMs: 100,
      request: (path, init) => {
        requests.push(init === undefined ? { path } : { path, init });
        return Promise.resolve({ accepted: true }) as never;
      },
      onSnapshot: (_nodeId, _workspaceId, snapshot) => {
        snapshots.push(snapshot);
      }
    });

    await service.start('workspace-1');
    expect(service.topicStatus).toMatchObject({
      sessions: 'loading',
      files: 'loading',
      changes: 'loading'
    });
    const initial = JSON.parse(String(requests[0]?.init?.body)) as { watchId: string };
    service.handleEvent({
      type: 'watch.workspace.snapshot',
      workbenchConnectionId: 'local-test-connection',
      nodeGeneration: 'test-generation',
      watchId: initial.watchId,
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      topic: 'sessions',
      revision: 1,
      payload: { sessions: [] }
    });
    expect(snapshots).toEqual([{ sessions: { sessions: [] } }]);
    expect(service.topicStatus).toMatchObject({
      sessions: 'ready',
      files: 'loading',
      changes: 'loading'
    });
    await vi.advanceTimersByTimeAsync(100);
    service.stop();
    expect(requests.map((entry) => entry.init?.method)).toEqual(['POST', 'POST', 'DELETE']);
    vi.useRealTimers();
  });

  it('Workspace Watch drops late revisions per topic without affecting readiness of other topics', async () => {
    const snapshots: unknown[] = [];
    const requests: RequestInit[] = [];
    const service = createWorkspaceWatchService({
      workspaceTarget: workspaceTargetRef({ value: 'node-1' }, { value: 'workspace-1' }),
      workspaces: {
        value: [{ id: 'workspace-1', path: '/project', kind: 'GIT_WORKSPACE' }]
      } as never,
      heartbeatMs: 15_000,
      request: async (_path, init) => {
        requests.push(init ?? {});
        return { accepted: true } as never;
      },
      onSnapshot: (_nodeId, _workspaceId, snapshot) => {
        snapshots.push(snapshot);
      }
    });
    await service.start('workspace-1');
    const initial = JSON.parse(String(requests[0]?.body)) as { watchId: string };
    const identity = {
      type: 'watch.workspace.snapshot',
      workbenchConnectionId: 'local-test-connection',
      nodeGeneration: 'test-generation',
      watchId: initial.watchId,
      nodeId: 'node-1',
      workspaceId: 'workspace-1'
    };

    service.handleEvent({ ...identity, topic: 'files', revision: 3, payload: { files: ['new'] } });
    service.handleEvent({
      ...identity,
      topic: 'files',
      revision: 2,
      payload: { files: ['stale'] }
    });
    service.handleEvent({
      ...identity,
      topic: 'changes',
      revision: 1,
      payload: { branch: 'main' }
    });

    expect(snapshots).toEqual([{ files: { files: ['new'] } }, { changes: { branch: 'main' } }]);
    expect(service.topicStatus).toMatchObject({
      sessions: 'loading',
      files: 'ready',
      changes: 'ready'
    });
    service.stop();
  });

  it('allows preview refresh during a group change but not after a connection change', async () => {
    const target = { nodeId: 'node-1', workspaceId: 'workspace-1' };
    let group: 'MAIN' | 'CHILD' = 'MAIN';
    let connection = 'connection-1';
    const service = createWorkspaceWatchService({
      workspaceTarget: ref(target),
      workspaces: ref([{ id: target.workspaceId, kind: 'DIRECTORY' as const }]),
      heartbeatMs: 15000,
      sessionGroup: () => group,
      workbenchConnectionId: () => connection,
      request: async <T>(path: string) =>
        (path.endsWith('/html-preview') ? { url: '/site' } : { nodeGeneration: 'gen' }) as T,
      onSnapshot: vi.fn()
    });
    const controller = new AbortController();
    const open = () => service.openHtmlPreview('index.html', 'preview-1', controller.signal);
    try {
      await service.start(target.workspaceId);
      group = 'CHILD';
      const change = {
        ...target,
        type: 'watch.workspace.html.changed',
        workbenchConnectionId: connection,
        nodeGeneration: 'gen',
        watchId: service.previewWatchId.value,
        previewId: 'preview-1'
      };
      expect(service.handleEvent(change)).toBe(true);
      await expect(open()).resolves.toEqual({ url: '/site' });
      connection = 'connection-2';
      expect(service.handleEvent(change)).toBe(false);
      await expect(open()).rejects.toThrow('WORKSPACE_WATCH_NOT_FOUND');
    } finally {
      controller.abort();
      service.stop();
    }
  });

  it('keeps the preview identity only across accepted Workspace handoffs', async () => {
    const target = { nodeId: 'node-1', workspaceId: 'workspace-1' };
    const requests: Array<{
      watchId: string;
      workbenchConnectionId: string;
      topics: { handoff?: { previewWatchId?: string } };
    }> = [];
    vi.useFakeTimers();
    let accept = true;
    const service = createWorkspaceWatchService({
      workspaceTarget: ref(target),
      workspaces: ref([{ id: target.workspaceId, kind: 'DIRECTORY' as const }]),
      heartbeatMs: 15000,
      request: (_path, init) => {
        const data = JSON.parse(String(init?.body));
        requests.push(data);
        if (data.mode === 'renew') return Promise.resolve(undefined) as never;
        return Promise.resolve({
          accepted: true,
          nodeGeneration: 'gen',
          previewWatchId: accept ? data.topics?.handoff?.previewWatchId : undefined
        }) as never;
      },
      onSnapshot: vi.fn()
    });
    try {
      await service.start(target.workspaceId);
      const first = requests[0]!;
      for (const path of ['src', 'docs']) {
        const switching = service.start(target.workspaceId, path);
        expect(service.previewWatchId.value).toBe(first.watchId);
        await switching;
        expect(requests.at(-1)?.topics.handoff?.previewWatchId).toBe(first.watchId);
        expect(service.previewWatchId.value).toBe(first.watchId);
      }
      await vi.advanceTimersByTimeAsync(4 * 15000);
      expect(requests).toHaveLength(7);
      expect(service.previewWatchId.value).toBe(first.watchId);
      const changed = {
        ...target,
        type: 'watch.workspace.html.changed',
        workbenchConnectionId: first.workbenchConnectionId,
        nodeGeneration: 'gen',
        watchId: first.watchId,
        previewId: 'preview-1'
      };
      expect(service.handleEvent(changed)).toBe(true);
      expect(service.handleEvent({ ...changed, nodeGeneration: 'old' })).toBe(false);
      accept = false;
      await service.start(target.workspaceId, 'other');
      expect(service.previewWatchId.value).toBe(requests.at(-1)?.watchId);
      expect(service.handleEvent(changed)).toBe(false);
      await service.restart(target.workspaceId);
      expect(requests.at(-1)?.topics.handoff).toBeUndefined();
    } finally {
      service.stop();
    }
  });

  it('acknowledges ready snapshots across consecutive navigation switches, not restarts', async () => {
    const target = { nodeId: 'node-1', workspaceId: 'workspace-1' };
    let anchor = 'one';
    const requests: Array<{
      watchId: string;
      workbenchConnectionId: string;
      topics: { handoff?: unknown };
    }> = [];
    const service = createWorkspaceWatchService({
      workspaceTarget: ref(target),
      workspaces: ref([{ id: target.workspaceId, kind: 'GIT_WORKSPACE' as const }]),
      heartbeatMs: 15_000,
      sessionNavigation: () => ({ sessionIds: [], summaryAnchors: [anchor], limit: 100 }),
      request: (_path, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return Promise.resolve({ accepted: true }) as never;
      },
      onSnapshot: vi.fn()
    });
    try {
      await service.start(target.workspaceId);
      const first = requests[0]!;
      expect(first.topics.handoff).toBeUndefined();
      const event = {
        ...target,
        type: 'watch.workspace.snapshot',
        nodeGeneration: 'node-gen',
        workbenchConnectionId: first.workbenchConnectionId,
        watchId: first.watchId,
        topic: 'changes',
        revision: 7,
        payload: {}
      };
      expect(service.handleEvent(event)).toBe(true);
      anchor = 'two';
      await service.start(target.workspaceId);
      expect(requests[1]!.topics.handoff).toEqual({
        previewWatchId: first.watchId,
        changes: { watchId: first.watchId, revision: 7 }
      });
      expect(service.topicStatus.changes).toBe('ready');
      expect(service.handleEvent({ ...event, revision: 8 })).toBe(false);
      anchor = 'three';
      await service.start(target.workspaceId);
      expect(requests[2]!.topics.handoff).toEqual({
        previewWatchId: requests[1]!.watchId,
        changes: { watchId: first.watchId, revision: 7 }
      });
      expect(service.handleEvent({ ...event, watchId: requests[2]!.watchId, revision: 1 })).toBe(
        true
      );
      await service.restart(target.workspaceId);
      expect(requests[3]!.topics.handoff).toBeUndefined();
    } finally {
      service.stop();
    }
  });

  it('replaces the navigation query without losing a lower-revision initial snapshot', async () => {
    let navigation:
      | { sessionIds: string[]; summaryAnchors: string[]; treeAnchor?: string; limit: number }
      | undefined;
    const requests: RequestInit[] = [];
    const snapshots: unknown[] = [];
    const service = createWorkspaceWatchService({
      workspaceTarget: workspaceTargetRef({ value: 'node-1' }, { value: 'workspace-1' }),
      workspaces: { value: [{ id: 'workspace-1', path: '/project', kind: 'DIRECTORY' }] } as never,
      heartbeatMs: 15_000,
      sessionNavigation: () => navigation,
      request: (_path, init) => {
        if (init) requests.push(init);
        return Promise.resolve({ accepted: true }) as never;
      },
      onSnapshot: (_node, _workspace, snapshot) => {
        snapshots.push(snapshot);
      }
    });
    await service.start('workspace-1');
    const first = JSON.parse(String(requests[0]?.body));
    expect(first.topics.sessionNavigation).toBeUndefined();
    navigation = { sessionIds: ['one'], summaryAnchors: ['one'], limit: 100 };
    await service.start('workspace-1');
    const second = JSON.parse(String(requests[1]?.body));
    expect(second.topics.sessionNavigation).toEqual(navigation);
    const event = {
      type: 'watch.workspace.snapshot',
      workbenchConnectionId: second.workbenchConnectionId,
      nodeGeneration: 'generation',
      watchId: second.watchId,
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      topic: 'sessionNavigation',
      revision: 7,
      payload: { tree: null }
    };
    expect(service.handleEvent(event)).toBe(true);
    navigation = { ...navigation, treeAnchor: 'one' };
    await service.start('workspace-1');
    const third = JSON.parse(String(requests[2]?.body));
    expect(service.handleEvent(event)).toBe(false);
    expect(
      service.handleEvent({
        ...event,
        watchId: third.watchId,
        revision: 1,
        payload: { tree: { anchor: 'one' } }
      })
    ).toBe(true);
    expect(snapshots).toEqual([
      { sessionNavigation: { tree: null } },
      { sessionNavigation: { tree: { anchor: 'one' } } }
    ]);
    service.stop();
  });

  it('hides the old tree while a new captured query waits and rejects a late old frame', async () => {
    const workspace = { nodeId: 'node-1', workspaceId: 'workspace-1' };
    let query = { sessionIds: ['tab-a'], summaryAnchors: ['a'], treeAnchor: 'a', limit: 100 };
    const missing = vi.fn();
    const projection = createSessionNavigationProjection(missing);
    const requests: RequestInit[] = [];
    let resolveSecond!: (value: unknown) => void;
    const secondRequest = new Promise((resolve) => {
      resolveSecond = resolve;
    });
    const service = createWorkspaceWatchService({
      workspaceTarget: ref(workspace),
      workspaces: ref([{ id: 'workspace-1', kind: 'DIRECTORY' as const }]),
      heartbeatMs: 60_000,
      sessionNavigation: () => query,
      request: (_path, init) => {
        requests.push(init ?? {});
        return (
          requests.length === 1 ? Promise.resolve({ accepted: true }) : secondRequest
        ) as never;
      },
      onSnapshot: (nodeId, workspaceId, snapshot, topic, _revision, captured) => {
        if (topic === 'sessionNavigation' && captured !== undefined)
          projection.accept({ nodeId, workspaceId }, captured, snapshot.sessionNavigation);
      }
    });
    await service.start(workspace.workspaceId);
    const first = JSON.parse(String(requests[0]!.body));
    const frame = (
      watchId: string,
      anchor: string,
      revision: number,
      missingSessionIds: string[] = []
    ) => ({
      type: 'watch.workspace.snapshot',
      workbenchConnectionId: first.workbenchConnectionId,
      nodeGeneration: 'generation',
      watchId,
      ...workspace,
      topic: 'sessionNavigation',
      revision,
      payload: {
        sessions: [],
        summaries: [],
        tree: { anchorSessionId: anchor, parent: null, nodes: [], truncated: false },
        missingSessionIds
      }
    });
    expect(service.handleEvent(frame(first.watchId, 'a', 7))).toBe(true);
    expect(projection.current(workspace, query)?.tree?.anchorSessionId).toBe('a');
    query = { sessionIds: ['tab-b'], summaryAnchors: ['b'], treeAnchor: 'b', limit: 100 };
    expect(projection.current(workspace, query)).toBeUndefined();
    expect(service.handleEvent(frame(first.watchId, 'a', 8, ['tab-b']))).toBe(false);
    const starting = service.start(workspace.workspaceId);
    const second = JSON.parse(String(requests[1]!.body));
    expect(projection.current(workspace, query)).toBeUndefined();
    expect(service.handleEvent(frame(first.watchId, 'a', 9, ['tab-b']))).toBe(false);
    expect(missing).toHaveBeenCalledTimes(1);
    resolveSecond({ accepted: true });
    await starting;
    expect(projection.current(workspace, query)).toBeUndefined();
    expect(service.handleEvent(frame(second.watchId, 'b', 1))).toBe(true);
    expect(projection.current(workspace, query)?.tree?.anchorSessionId).toBe('b');
    service.stop();
  });

  it('keeps grouped sessions on the shared Workspace Watch and rejects a late previous-group snapshot', async () => {
    let sessionGroup: 'MAIN' | 'CHILD' = 'MAIN';
    const requests: { path: string; init?: RequestInit }[] = [];
    const snapshots: unknown[] = [];
    const service = createWorkspaceWatchService({
      workspaceTarget: workspaceTargetRef({ value: 'node-1' }, { value: 'workspace-1' }),
      workspaces: {
        value: [{ id: 'workspace-1', path: '/project', kind: 'GIT_WORKSPACE' }]
      } as never,
      heartbeatMs: 15_000,
      sessionGroup: () => sessionGroup,
      request: (path, init) => {
        requests.push(init === undefined ? { path } : { path, init });
        return Promise.resolve({ accepted: true }) as never;
      },
      onSnapshot: (_nodeId, _workspaceId, snapshot) => {
        snapshots.push(snapshot);
      }
    });

    await service.start('workspace-1', 'src');
    const mainWatch = JSON.parse(String(requests[0]?.init?.body)) as {
      watchId: string;
      workbenchConnectionId: string;
      topics: Record<string, unknown>;
    };
    expect(requests.filter(({ init }) => init?.method === 'POST')).toHaveLength(1);
    expect(mainWatch.topics).toEqual({
      sessions: true,
      sessionGroup: 'MAIN',
      files: { path: 'src', limit: 200 },
      changes: true
    });

    for (const topic of ['files', 'changes'] as const)
      service.handleEvent({
        type: 'watch.workspace.snapshot',
        workbenchConnectionId: mainWatch.workbenchConnectionId,
        nodeGeneration: 'test-generation',
        watchId: mainWatch.watchId,
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        topic,
        revision: 1,
        payload: {}
      });
    snapshots.length = 0;
    sessionGroup = 'CHILD';
    expect(
      service.handleEvent({
        type: 'watch.workspace.snapshot',
        workbenchConnectionId: mainWatch.workbenchConnectionId,
        nodeGeneration: 'test-generation',
        watchId: mainWatch.watchId,
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        topic: 'sessions',
        revision: 1,
        payload: { sessions: [{ id: 'stale-main-session' }] }
      })
    ).toBe(false);
    expect(snapshots).toEqual([]);

    await service.start('workspace-1');
    expect(service.topicStatus).toEqual({
      sessions: 'loading',
      files: 'ready',
      changes: 'ready',
      sessionNavigation: 'idle'
    });
    const posts = requests.filter(({ init }) => init?.method === 'POST');
    expect(posts).toHaveLength(2);
    const childWatch = JSON.parse(String(posts[1]?.init?.body)) as {
      watchId: string;
      workbenchConnectionId: string;
      mode: string;
      topics: Record<string, unknown>;
    };
    expect(childWatch).toMatchObject({
      workbenchConnectionId: mainWatch.workbenchConnectionId,
      mode: 'initial',
      topics: { sessions: true, sessionGroup: 'CHILD' }
    });
    expect(childWatch.topics).toEqual({
      handoff: { previewWatchId: mainWatch.watchId },
      sessions: true,
      sessionGroup: 'CHILD',
      files: { path: 'src', limit: 200 },
      changes: true
    });
    expect(
      service.handleEvent({
        type: 'watch.workspace.snapshot',
        workbenchConnectionId: childWatch.workbenchConnectionId,
        nodeGeneration: 'test-generation',
        watchId: childWatch.watchId,
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        topic: 'sessions',
        revision: 1,
        payload: { sessions: [{ id: 'child-session' }] }
      })
    ).toBe(true);
    expect(snapshots).toEqual([{ sessions: { sessions: [{ id: 'child-session' }] } }]);
    service.stop();
  });

  it('Preserves a ready topic when the initial Workspace snapshot arrives before a failed ACK', async () => {
    vi.useFakeTimers();
    let rejectRequest!: (error: Error) => void;
    const requests: RequestInit[] = [];
    const service = createWorkspaceWatchService({
      workspaceTarget: workspaceTargetRef({ value: 'node-1' }, { value: 'workspace-1' }),
      workspaces: { value: [{ id: 'workspace-1', path: '/project', kind: 'DIRECTORY' }] } as never,
      heartbeatMs: 15_000,
      request: (_path, init) => {
        requests.push(init ?? {});
        return new Promise((_resolve, reject) => (rejectRequest = reject)) as never;
      },
      onSnapshot: vi.fn()
    });
    const starting = service.start('workspace-1');
    const initial = JSON.parse(String(requests[0]?.body)) as { watchId: string };
    service.handleEvent({
      type: 'watch.workspace.snapshot',
      workbenchConnectionId: 'local-test-connection',
      watchId: initial.watchId,
      nodeGeneration: 'test-generation',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      topic: 'sessions',
      revision: 1,
      payload: { sessions: [] }
    });
    rejectRequest(new Error('response lost'));
    await starting;

    expect(service.topicStatus.sessions).toBe('ready');
    expect(service.topicStatus.files).toBe('failed');
    service.stop();
    vi.useRealTimers();
  });

  it('Uses bounded backoff and rebuilds the lease with a new generation when an async Workspace snapshot fails', async () => {
    vi.useFakeTimers();
    const requests: RequestInit[] = [];
    const service = createWorkspaceWatchService({
      workspaceTarget: workspaceTargetRef({ value: 'node-1' }, { value: 'workspace-1' }),
      workspaces: { value: [{ id: 'workspace-1', path: '/project', kind: 'DIRECTORY' }] } as never,
      heartbeatMs: 15_000,
      request: async (_path, init) => {
        requests.push(init ?? {});
        return { accepted: true } as never;
      },
      onSnapshot: vi.fn()
    });
    await service.start('workspace-1');
    const first = JSON.parse(String(requests[0]?.body)) as { watchId: string };
    service.handleEvent({
      type: 'watch.workspace.snapshot',
      workbenchConnectionId: 'local-test-connection',
      watchId: first.watchId,
      nodeGeneration: 'test-generation',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      topic: 'sessions',
      revision: 1,
      payload: { sessions: [] }
    });
    expect(service.topicStatus.sessions).toBe('ready');
    expect(
      service.handleEvent({
        type: 'watch.failed',
        watchType: 'workspace',
        workbenchConnectionId: 'local-test-connection',
        watchId: first.watchId,
        nodeGeneration: 'test-generation',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        topic: 'files',
        code: 'WORKSPACE_WATCH_SNAPSHOT_FAILED',
        message: 'Workspace watch snapshot failed.'
      })
    ).toBe(true);
    expect(service.topicStatus.files).toBe('failed');
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    const replacement = JSON.parse(String(requests[1]?.body)) as {
      watchId: string;
      mode: string;
    };
    expect(replacement).toMatchObject({ mode: 'initial' });
    expect(replacement.watchId).not.toBe(first.watchId);
    expect(service.topicStatus.files).toBe('loading');
    expect(service.topicStatus.sessions).toBe('ready');
    service.stop();
    vi.useRealTimers();
  });

  it('Does not send Workspace Watch until Workbench connection identity is ready', async () => {
    const connection = { id: undefined as string | undefined };
    const request = vi.fn();
    const service = createWorkspaceWatchService({
      workspaceTarget: workspaceTargetRef({ value: 'node-1' }, { value: 'workspace-1' }),
      workspaces: { value: [{ id: 'workspace-1', path: '/project', kind: 'DIRECTORY' }] } as never,
      heartbeatMs: 15_000,
      workbenchConnectionId: () => connection.id,
      request,
      onSnapshot: vi.fn()
    });
    await service.start('workspace-1');
    expect(request).not.toHaveBeenCalled();
    connection.id = 'connection-ready';
    request.mockResolvedValue({ accepted: true });
    await service.start('workspace-1');
    expect(request).toHaveBeenCalledOnce();
    service.stop();
  });

  it('Recreates the same target with a new generation after Workspace Watch is paused', async () => {
    const requests: RequestInit[] = [];
    const service = createWorkspaceWatchService({
      workspaceTarget: workspaceTargetRef({ value: 'node-1' }, { value: 'workspace-1' }),
      workspaces: { value: [{ id: 'workspace-1', path: '/project', kind: 'DIRECTORY' }] } as never,
      heartbeatMs: 15_000,
      request: async (_path, init) => {
        requests.push(init ?? {});
        return { accepted: true } as never;
      },
      onSnapshot: vi.fn()
    });

    await service.start('workspace-1');
    const first = JSON.parse(String(requests[0]?.body)) as { watchId: string };
    service.pause();
    await service.start('workspace-1');
    const resumed = JSON.parse(String(requests[1]?.body)) as { watchId: string };

    expect(resumed.watchId).not.toBe(first.watchId);
    expect(requests).toHaveLength(2);
    service.stop();
  });
});

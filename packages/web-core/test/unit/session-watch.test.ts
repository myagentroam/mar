import { workspaceTargetRef } from './support/workspace-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import { createWorkbenchSessionWatchController } from '../../src/service/workbench-session-watch-controller.js';
import { createWorkbenchWatchCoordinator } from '../../src/service/workbench-watch-coordinator.js';
import type { Session } from '../../src/model/workbench.js';
import { ApiError } from '../../src/util/api-error.js';
import { ref } from 'vue';

function segment(id: string, index = 0) {
  return {
    id,
    turnId: id.split(':segment:')[0] ?? id,
    sessionId: 'session-1',
    runId: null,
    index,
    status: 'SUCCEEDED',
    items: []
  };
}

describe('Web Session Watch Lifecycle', () => {
  it('routes an event to the matching Watch during a same-session pane handoff', async () => {
    const target = workspaceTargetRef(ref('node-1'), ref('workspace-1'));
    const requests: Array<{ position?: string; watchId: string }> = [];
    const primaryEvents = vi.fn();
    const secondaryEvents = vi.fn();
    const create = (position: 'secondary' | undefined, applyEvent: typeof primaryEvents) =>
      createWorkbenchSessionWatchController({
        workspaceTarget: target,
        selectedSessionId: ref('session-1'),
        followConversation: ref(false),
        heartbeatMs: 15_000,
        requestTimeoutMs: 10_000,
        confirmationTimeoutMs: 45_000,
        ...(position === undefined ? {} : { position }),
        enabled: () => true,
        request: async (_path, init) => {
          if (init?.method === 'POST') requests.push(JSON.parse(String(init.body)));
          return { nodeGeneration: 'generation' } as never;
        },
        sessionPathId: (value) => value,
        applySnapshot: vi.fn(() => ({ accepted: true, changed: true })),
        applyEvent,
        scrollAfterLayout: vi.fn(async () => undefined),
        refreshSnapshot: vi.fn(),
        openSession: vi.fn(async () => undefined)
      });
    const primary = create(undefined, primaryEvents);
    const secondary = create('secondary', secondaryEvents);
    const coordinator = createWorkbenchWatchCoordinator({
      workspace: {
        start: vi.fn(),
        restart: vi.fn(),
        pause: vi.fn(),
        stop: vi.fn(),
        handleEvent: () => false
      },
      session: primary,
      secondary
    });
    const first = coordinator.restartSession('session-1');
    const second = coordinator.restartSecondarySession('session-1');
    try {
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      const primaryId = requests.find((request) => request.position === undefined)!.watchId;
      const secondaryId = requests.find((request) => request.position === 'secondary')!.watchId;
      const base = {
        workbenchConnectionId: 'local-test-connection',
        nodeGeneration: 'generation',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        sessionId: 'session-1'
      };
      const update = {
        sequence: 2,
        category: 'queue',
        payload: { sessionId: 'session-1', queue: { version: 2 } }
      };
      expect(
        coordinator.handleEvent({
          ...base,
          type: 'watch.session.event',
          watchId: 'stale',
          event: update
        })
      ).toBe(false);
      expect(
        coordinator.handleEvent({
          ...base,
          type: 'watch.session.event',
          watchId: secondaryId,
          event: update
        })
      ).toBe(true);
      for (const watchId of [primaryId, secondaryId])
        coordinator.handleEvent({
          ...base,
          type: 'watch.session.snapshot',
          watchId,
          payload: {
            kind: 'session-watch-snapshot',
            sequence: 1,
            session: { id: 'session-1', workspaceId: 'workspace-1' },
            runs: [],
            conversation: {
              unit: 'SEGMENT',
              segments: [],
              nextCursor: null,
              source: 'runtime',
              snapshotSequence: 1
            }
          }
        });
      await Promise.all([first, second]);
      const projected = { nodeId: 'node-1', ...update };
      expect(primaryEvents).not.toHaveBeenCalledWith(projected);
      expect(secondaryEvents).toHaveBeenCalledWith(projected);
      coordinator.stopSecondarySession();
      const next = {
        ...update,
        sequence: 3,
        payload: { sessionId: 'session-1', queue: { version: 3 } }
      };
      expect(
        coordinator.handleEvent({
          ...base,
          type: 'watch.session.event',
          watchId: primaryId,
          event: next
        })
      ).toBe(true);
      expect(primaryEvents).toHaveBeenCalledWith({ nodeId: 'node-1', ...next });
      expect(
        coordinator.handleEvent({
          ...base,
          type: 'watch.session.event',
          watchId: secondaryId,
          event: next
        })
      ).toBe(false);
    } finally {
      coordinator.dispose();
    }
  });
  it('releases the captured secondary lease after its Workspace and connection change', async () => {
    const node = ref('node-1');
    const workspace = ref('workspace-1');
    const connection = ref('connection-1');
    const requests: RequestInit[] = [];
    const controller = createWorkbenchSessionWatchController({
      workspaceTarget: workspaceTargetRef(node, workspace),
      selectedSessionId: ref('session-1'),
      followConversation: ref(false),
      heartbeatMs: 15_000,
      requestTimeoutMs: 10_000,
      confirmationTimeoutMs: 45_000,
      position: 'secondary',
      enabled: () => true,
      workbenchConnectionId: () => connection.value,
      request: async (_path, init) => {
        requests.push(init ?? {});
        return { nodeGeneration: 'generation' } as never;
      },
      sessionPathId: (value) => value,
      applySnapshot: vi.fn(() => ({ accepted: true, changed: true })),
      scrollAfterLayout: vi.fn(async () => undefined),
      refreshSnapshot: vi.fn(),
      openSession: vi.fn(async () => undefined)
    });
    const pending = controller.beginSelectedSessionWatch('session-1');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const watchId = JSON.parse(String(requests[0]?.body)).watchId;
    node.value = 'node-2';
    workspace.value = 'workspace-2';
    connection.value = 'connection-2';
    controller.stopSelectedSessionWatch();
    expect(JSON.parse(String(requests.at(-1)?.body))).toMatchObject({
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      workbenchConnectionId: 'connection-1',
      watchId,
      position: 'secondary'
    });
    await expect(pending).rejects.toMatchObject({ code: 'WATCH_CANCELLED' });
  });
  it('gates a secondary lease and includes its position on initial, renewal and release', async () => {
    vi.useFakeTimers();
    const enabled = ref(false);
    const requests: RequestInit[] = [];
    const controller = createWorkbenchSessionWatchController({
      workspaceTarget: workspaceTargetRef(ref('node-1'), ref('workspace-1')),
      selectedSessionId: ref('session-1'),
      followConversation: ref(false),
      heartbeatMs: 15_000,
      requestTimeoutMs: 10_000,
      confirmationTimeoutMs: 45_000,
      position: 'secondary',
      enabled: () => enabled.value,
      request: async (_path, init) => {
        requests.push(init ?? {});
        return { nodeGeneration: 'generation' } as never;
      },
      sessionPathId: (value) => value,
      applySnapshot: vi.fn(() => ({ accepted: true, changed: true })),
      scrollAfterLayout: vi.fn(async () => undefined),
      refreshSnapshot: vi.fn(),
      openSession: vi.fn(async () => undefined)
    });
    try {
      await controller.beginSelectedSessionWatch('session-1');
      controller.stopSelectedSessionWatch();
      expect(requests).toHaveLength(0);
      enabled.value = true;
      const pending = controller.beginSelectedSessionWatch('session-1');
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      const initial = JSON.parse(String(requests[0]?.body));
      expect(initial).toMatchObject({ mode: 'initial', position: 'secondary' });
      controller.handleEvent({
        type: 'watch.session.snapshot',
        workbenchConnectionId: 'local-test-connection',
        nodeGeneration: 'generation',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        watchId: initial.watchId,
        payload: {
          kind: 'session-watch-snapshot',
          sequence: 1,
          session: { id: 'session-1', workspaceId: 'workspace-1' },
          runs: [],
          conversation: { unit: 'SEGMENT', segments: [], nextCursor: null, source: 'runtime' }
        }
      });
      await pending;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(JSON.parse(String(requests[1]?.body))).toMatchObject({
        mode: 'renew',
        position: 'secondary'
      });
      enabled.value = false;
      controller.stopSelectedSessionWatch();
      expect(requests.at(-1)?.method).toBe('DELETE');
      expect(JSON.parse(String(requests.at(-1)?.body))).toMatchObject({
        position: 'secondary',
        watchId: initial.watchId
      });
    } finally {
      controller.stopSelectedSessionWatch();
      vi.useRealTimers();
    }
  });
  it('Does not create a Session initial watch when the connection is unavailable, the feature is disabled, the session is a draft, or the page is hidden', async () => {
    for (const scenario of [
      { connectionId: undefined, enabled: true, id: 'session-1', visibility: 'visible' },
      { connectionId: 'connection-1', enabled: false, id: 'session-1', visibility: 'visible' },
      { connectionId: 'connection-1', enabled: true, id: 'draft:session-1', visibility: 'visible' },
      { connectionId: 'connection-1', enabled: true, id: 'session-1', visibility: 'hidden' }
    ]) {
      vi.useFakeTimers();
      vi.stubGlobal('document', { visibilityState: scenario.visibility });
      const request = vi.fn(async () => undefined as never);
      const controller = createWorkbenchSessionWatchController({
        workspaceTarget: workspaceTargetRef(ref('node-1'), ref('workspace-1')),
        selectedSessionId: ref(scenario.id),
        followConversation: ref(false),
        heartbeatMs: 15_000,
        requestTimeoutMs: 10_000,
        confirmationTimeoutMs: 45_000,
        enabled: () => scenario.enabled,
        workbenchConnectionId: () => scenario.connectionId,
        request,
        sessionPathId: (value) => value,
        applySnapshot: vi.fn(() => ({ accepted: true, changed: true })),
        scrollAfterLayout: vi.fn(async () => undefined),
        refreshSnapshot: vi.fn(),
        openSession: vi.fn(async () => undefined)
      });
      try {
        await controller.beginSelectedSessionWatch(scenario.id);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(request).not.toHaveBeenCalled();
      } finally {
        controller.stopSelectedSessionWatch();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    }
  });

  it('Keeps the existing Watch and does not trigger an authoritative reload when renew receives a real 204 response', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('document', { visibilityState: 'visible' });
    const requests: RequestInit[] = [];
    const refreshSnapshot = vi.fn();
    const applySnapshot = vi.fn(() => ({ accepted: true, changed: true }));
    const applyEvent = vi.fn();
    const applyRunsSnapshot = vi.fn();
    const controller = createWorkbenchSessionWatchController({
      workspaceTarget: workspaceTargetRef(ref('node-1'), ref('workspace-1')),
      selectedSessionId: ref('session-1'),
      followConversation: ref(false),
      heartbeatMs: 15_000,
      requestTimeoutMs: 10_000,
      confirmationTimeoutMs: 45_000,
      request: async (_path, init) => {
        requests.push(init ?? {});
        const mode = JSON.parse(String(init?.body)).mode as 'initial' | 'renew';
        return (mode === 'initial' ? { nodeGeneration: 'test-generation' } : undefined) as never;
      },
      sessionPathId: (value) => value,
      applyRunsSnapshot,
      applySnapshot,
      applyEvent,
      scrollAfterLayout: vi.fn(),
      refreshSnapshot,
      openSession: vi.fn()
    });

    controller.beginSelectedSessionWatch('session-1');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const watchId = JSON.parse(String(requests[0]?.body)).watchId as string;
    controller.handleEvent({
      type: 'watch.session.snapshot',
      workbenchConnectionId: 'local-test-connection',
      nodeGeneration: 'test-generation',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      watchId,
      sessionId: 'session-1',
      payload: {
        kind: 'session-watch-snapshot',
        sequence: 2,
        session: { id: 'session-1', workspaceId: 'workspace-1', activity: 'RUNNING' },
        runs: [{ id: 'run-1', sessionId: 'session-1', status: 'RUNNING' }],
        performance: { runId: 'run-1', latencyMs: 80, tokensPerSecond: 42 },
        queue: { version: 3, paused: false, items: [] },
        context: { model: 'gpt-5', usedTokens: 120, maxTokens: 1_000, percentage: 12 },
        conversation: { unit: 'SEGMENT', segments: [], nextCursor: null, source: 'runtime' }
      }
    });
    await vi.waitFor(() => expect(applySnapshot).toHaveBeenCalledTimes(1));
    expect(applyEvent).toHaveBeenCalledWith({
      nodeId: 'node-1',
      sequence: 2,
      category: 'session',
      payload: {
        session: { id: 'session-1', workspaceId: 'workspace-1', activity: 'RUNNING' }
      }
    });
    expect(applyRunsSnapshot).toHaveBeenCalledWith([
      { id: 'run-1', sessionId: 'session-1', status: 'RUNNING' }
    ]);
    expect(applyEvent).toHaveBeenCalledWith({
      nodeId: 'node-1',
      sequence: 2,
      category: 'conversation',
      payload: {
        sessionId: 'session-1',
        performance: { runId: 'run-1', latencyMs: 80, tokensPerSecond: 42 }
      }
    });
    expect(applyEvent).toHaveBeenCalledWith(
      {
        nodeId: 'node-1',
        sequence: 2,
        category: 'queue',
        payload: {
          sessionId: 'session-1',
          queue: { version: 3, paused: false, items: [] }
        }
      },
      'initial'
    );
    expect(applyEvent).toHaveBeenCalledWith({
      nodeId: 'node-1',
      sequence: 2,
      category: 'session',
      payload: {
        sessionId: 'session-1',
        context: { model: 'gpt-5', usedTokens: 120, maxTokens: 1_000, percentage: 12 }
      }
    });

    expect(
      controller.handleEvent({
        type: 'watch.session.event',
        workbenchConnectionId: 'local-test-connection',
        nodeGeneration: 'test-generation',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        watchId,
        sessionId: 'session-1',
        event: { sequence: 3, category: 'run', payload: { run: { id: 'run-1' } } }
      })
    ).toBe(true);
    expect(applyEvent).toHaveBeenCalledWith({
      nodeId: 'node-1',
      sequence: 3,
      category: 'run',
      payload: { run: { id: 'run-1' } }
    });
    expect(
      controller.handleEvent({
        type: 'watch.session.event',
        workbenchConnectionId: 'local-test-connection',
        nodeGeneration: 'test-generation',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        watchId: 'replaced-watch-id',
        sessionId: 'session-1',
        event: { sequence: 4, category: 'queue', payload: { queue: { version: 4 } } }
      })
    ).toBe(false);
    expect(applyEvent).not.toHaveBeenCalledWith({
      nodeId: 'node-1',
      sequence: 4,
      category: 'queue',
      payload: { queue: { version: 4 } }
    });
    expect(
      controller.handleEvent({
        type: 'watch.session.snapshot',
        workbenchConnectionId: 'local-test-connection',
        nodeGeneration: 'test-generation',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        watchId: 'replaced-watch-id',
        sessionId: 'session-1',
        payload: {
          unit: 'SEGMENT',
          segments: [],
          nextCursor: null,
          source: 'native'
        }
      })
    ).toBe(false);
    expect(
      controller.handleEvent({
        type: 'watch.session.event',
        workbenchConnectionId: 'another-connection',
        nodeGeneration: 'test-generation',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        watchId,
        sessionId: 'session-1',
        event: { sequence: 5, category: 'run', payload: {} }
      })
    ).toBe(false);

    await vi.advanceTimersByTimeAsync(45_000);

    expect(requests).toHaveLength(4);
    expect(requests.slice(1).map((request) => JSON.parse(String(request.body)))).toEqual(
      Array.from({ length: 3 }, () => expect.objectContaining({ mode: 'renew', watchId }))
    );
    expect(refreshSnapshot).not.toHaveBeenCalled();
    controller.stopSelectedSessionWatch();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('reopens an expired lease with an initial snapshot on the same connection', async () => {
    vi.useFakeTimers();
    const requests: { mode: string; watchId: string }[] = [];
    let reopen: Promise<void> | undefined;
    const applySnapshot = vi.fn(() => ({ accepted: true, changed: true }));
    const controller = createWorkbenchSessionWatchController({
      workspaceTarget: workspaceTargetRef(ref('node-1'), ref('workspace-1')),
      selectedSessionId: ref('session-1'),
      followConversation: ref(false),
      heartbeatMs: 15_000,
      requestTimeoutMs: 10_000,
      confirmationTimeoutMs: 45_000,
      request: async (_path, init) => {
        if (init?.method !== 'POST') return undefined as never;
        const body = JSON.parse(String(init.body));
        requests.push(body);
        if (body.mode === 'renew') throw new ApiError('SESSION_WATCH_NOT_FOUND', 'Lease expired.');
        return { nodeGeneration: 'generation' } as never;
      },
      sessionPathId: (value) => value,
      applySnapshot,
      scrollAfterLayout: vi.fn(),
      refreshSnapshot: () => {
        setTimeout(() => (reopen = controller.beginSelectedSessionWatch('session-1')), 0);
      },
      openSession: vi.fn()
    });
    const confirm = (watchId: string) =>
      controller.handleEvent({
        type: 'watch.session.snapshot',
        workbenchConnectionId: 'local-test-connection',
        nodeGeneration: 'generation',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        watchId,
        payload: { unit: 'SEGMENT', segments: [], nextCursor: null, source: 'native' }
      });
    try {
      const initial = controller.beginSelectedSessionWatch('session-1');
      const expiredId = requests[0]!.watchId;
      expect(confirm(expiredId)).toBe(true);
      await initial;
      await vi.advanceTimersByTimeAsync(45_001);
      expect(requests.map(({ mode }) => mode)).toEqual([
        'initial',
        'renew',
        'renew',
        'renew',
        'initial'
      ]);
      const nextId = requests.at(-1)!.watchId;
      expect(nextId).not.toBe(expiredId);
      expect(confirm(expiredId)).toBe(false);
      expect(confirm(nextId)).toBe(true);
      await reopen;
      expect(applySnapshot).toHaveBeenCalledTimes(2);
    } finally {
      controller.stopSelectedSessionWatch();
      vi.useRealTimers();
    }
  });

  it('Continues the Session initial watch after the Workspace snapshot changes the selected session from active to idle', async () => {
    vi.stubGlobal('document', { visibilityState: 'visible' });
    const sessions = ref<Session[]>([
      { id: 'session-1', workspaceId: 'workspace-1', activity: 'IDLE' } as Session
    ]);
    const requests: RequestInit[] = [];
    const controller = createWorkbenchSessionWatchController({
      workspaceTarget: workspaceTargetRef(ref('node-1'), ref('workspace-1')),
      selectedSessionId: ref('session-1'),
      followConversation: ref(false),
      heartbeatMs: 15_000,
      requestTimeoutMs: 10_000,
      confirmationTimeoutMs: 45_000,
      request: async (_path, init) => {
        requests.push(init ?? {});
        return { accepted: true } as never;
      },
      sessionPathId: (value) => value,
      applySnapshot: vi.fn(() => ({ accepted: true, changed: true })),
      scrollAfterLayout: vi.fn(),
      refreshSnapshot: vi.fn(),
      openSession: vi.fn()
    });

    controller.reconcileWorkspaceSnapshot(
      { id: 'session-1', workspaceId: 'workspace-1', activity: 'RUNNING' } as never,
      sessions.value[0]
    );

    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(JSON.parse(String(requests[0]?.body))).toMatchObject({
      mode: 'initial',
      nodeId: 'node-1',
      workspaceId: 'workspace-1'
    });
    controller.stopSelectedSessionWatch();
    vi.unstubAllGlobals();
  });

  it('Applies Node ordering through the unified authoritative snapshot entry point', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('document', { visibilityState: 'visible' });
    const applySnapshot = vi.fn(() => ({ accepted: true, changed: true }));
    const scrollAfterLayout = vi.fn(async () => undefined);
    const requests: RequestInit[] = [];
    const controller = createWorkbenchSessionWatchController({
      workspaceTarget: workspaceTargetRef(ref('node-1'), ref('workspace-1')),
      selectedSessionId: ref('session-1'),
      followConversation: ref(true),
      heartbeatMs: 15_000,
      requestTimeoutMs: 10_000,
      confirmationTimeoutMs: 45_000,
      request: async (_path, init) => {
        requests.push(init ?? {});
        return { accepted: true } as never;
      },
      sessionPathId: (value) => value,
      applySnapshot,
      scrollAfterLayout,
      refreshSnapshot: vi.fn(),
      openSession: vi.fn()
    });

    controller.beginSelectedSessionWatch('session-1');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const watchId = JSON.parse(String(requests[0]?.body)).watchId as string;
    controller.handleEvent({
      type: 'watch.session.snapshot',
      workbenchConnectionId: 'local-test-connection',
      nodeGeneration: 'test-generation',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      watchId,
      sessionId: 'session-1',
      payload: {
        unit: 'SEGMENT',
        segments: [segment('turn-2:segment:0'), segment('turn-1:segment:0')],
        nextCursor: null,
        source: 'native'
      }
    });
    await vi.waitFor(() => expect(applySnapshot).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(applySnapshot).toHaveBeenCalledWith(
        'session-1',
        expect.objectContaining({
          turns: [
            expect.objectContaining({ id: 'turn-2:segment:0' }),
            expect.objectContaining({ id: 'turn-1:segment:0' })
          ]
        }),
        'initial'
      )
    );
    expect(scrollAfterLayout).not.toHaveBeenCalled();
    controller.handleEvent({
      type: 'watch.session.snapshot',
      workbenchConnectionId: 'local-test-connection',
      nodeGeneration: 'test-generation',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      watchId,
      sessionId: 'session-1',
      payload: {
        unit: 'SEGMENT',
        segments: [segment('turn-3:segment:0')],
        nextCursor: null,
        source: 'native'
      }
    });
    await vi.waitFor(() => expect(scrollAfterLayout).toHaveBeenCalledTimes(1));
    expect(applySnapshot).toHaveBeenLastCalledWith(
      'session-1',
      expect.objectContaining({
        turns: [expect.objectContaining({ id: 'turn-3:segment:0' })]
      }),
      'refresh'
    );
    controller.handleEvent({
      type: 'watch.failed',
      watchType: 'session',
      workbenchConnectionId: 'local-test-connection',
      nodeGeneration: 'test-generation',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      watchId,
      sessionId: 'session-1',
      code: 'NATIVE_TRANSCRIPT_UNAVAILABLE',
      message: 'Session watch snapshot failed.'
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(JSON.parse(String(requests[1]?.body))).toMatchObject({ mode: 'initial' });
    expect(JSON.parse(String(requests[1]?.body)).watchId).not.toBe(watchId);
    controller.stopSelectedSessionWatch();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('Requests the initial watch directly and maps the Segment snapshot', async () => {
    const requests: RequestInit[] = [];
    const applySnapshot = vi.fn(() => ({ accepted: true, changed: true }));
    const controller = createWorkbenchSessionWatchController({
      workspaceTarget: workspaceTargetRef(ref('node-1'), ref('workspace-1')),
      selectedSessionId: ref('session-1'),
      followConversation: ref(false),
      heartbeatMs: 15_000,
      requestTimeoutMs: 10_000,
      confirmationTimeoutMs: 45_000,
      request: async (_path, init) => {
        requests.push(init ?? {});
        return { accepted: true } as never;
      },
      sessionPathId: (value) => value,
      applySnapshot,
      scrollAfterLayout: vi.fn(),
      refreshSnapshot: vi.fn(),
      openSession: vi.fn()
    });

    controller.beginSelectedSessionWatch('session-1');
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    expect(JSON.parse(String(requests[0]?.body))).toMatchObject({
      nodeId: 'node-1',
      mode: 'initial',
      unit: 'SEGMENT'
    });
    const watchId = JSON.parse(String(requests[0]?.body)).watchId as string;
    controller.handleEvent({
      type: 'watch.session.snapshot',
      workbenchConnectionId: 'local-test-connection',
      nodeGeneration: 'test-generation',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      watchId,
      sessionId: 'session-1',
      payload: {
        unit: 'SEGMENT',
        segments: [
          {
            id: 'turn-1:segment:0',
            turnId: 'turn-1',
            sessionId: 'session-1',
            runId: null,
            index: 0,
            status: 'SUCCEEDED',
            items: [],
            startedAt: 1,
            completedAt: 2
          }
        ],
        nextCursor: null,
        snapshotSequence: 1,
        source: 'native',
        readAt: 2,
        latestVisibleAt: 2
      }
    });
    await vi.waitFor(() =>
      expect(applySnapshot).toHaveBeenCalledWith(
        'session-1',
        expect.objectContaining({
          turns: [expect.objectContaining({ id: 'turn-1:segment:0', segmentIndex: 0 })]
        }),
        'initial'
      )
    );
    controller.stopSelectedSessionWatch();
  });

  it('Waits for the matching asynchronous snapshot after initial request confirmation before completing', async () => {
    vi.stubGlobal('document', { visibilityState: 'visible' });
    const requests: RequestInit[] = [];
    const controller = createWorkbenchSessionWatchController({
      workspaceTarget: workspaceTargetRef(ref('node-1'), ref('workspace-1')),
      selectedSessionId: ref('session-1'),
      followConversation: ref(false),
      heartbeatMs: 15_000,
      requestTimeoutMs: 10_000,
      confirmationTimeoutMs: 45_000,
      request: async (_path, init) => {
        requests.push(init ?? {});
        return { accepted: true } as never;
      },
      sessionPathId: (value) => value,
      applySnapshot: vi.fn(() => ({ accepted: true, changed: true })),
      scrollAfterLayout: vi.fn(),
      refreshSnapshot: vi.fn(),
      openSession: vi.fn()
    });

    let completed = false;
    const pending = controller.initializeSelectedSessionWatch('session-1').then(() => {
      completed = true;
    });
    let joinedCompleted = false;
    const joined = Promise.resolve(controller.beginSelectedSessionWatch('session-1')).then(() => {
      joinedCompleted = true;
    });
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(joinedCompleted).toBe(false);
    const watchId = JSON.parse(String(requests[0]?.body)).watchId as string;
    controller.handleEvent({
      type: 'watch.session.snapshot',
      workbenchConnectionId: 'local-test-connection',
      nodeGeneration: 'test-generation',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      watchId,
      sessionId: 'session-1',
      payload: { unit: 'SEGMENT', segments: [], nextCursor: null, source: 'native' }
    });

    await expect(pending).resolves.toBeUndefined();
    await expect(joined).resolves.toBeUndefined();
    expect(completed).toBe(true);
    expect(joinedCompleted).toBe(true);
    const reopened = controller.initializeSelectedSessionWatch('session-1');
    await Promise.resolve();
    const replacementWatchId = JSON.parse(String(requests[1]?.body)).watchId as string;
    expect(replacementWatchId).not.toBe(watchId);
    expect(
      controller.handleEvent({
        type: 'watch.session.snapshot',
        workbenchConnectionId: 'local-test-connection',
        nodeGeneration: 'test-generation',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        watchId,
        payload: { unit: 'SEGMENT', segments: [], nextCursor: null }
      })
    ).toBe(false);
    controller.handleEvent({
      type: 'watch.session.snapshot',
      workbenchConnectionId: 'local-test-connection',
      nodeGeneration: 'test-generation',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      watchId: replacementWatchId,
      payload: { unit: 'SEGMENT', segments: [], nextCursor: null }
    });
    await reopened;
    controller.stopSelectedSessionWatch();
    vi.unstubAllGlobals();
  });

  it('Replays newer live events received during initial snapshot application in sequence order', async () => {
    vi.stubGlobal('document', { visibilityState: 'visible' });
    const requests: RequestInit[] = [];
    const operations: string[] = [];
    const applySnapshot = vi.fn(() => {
      operations.push('snapshot');
      return { accepted: true, changed: true };
    });
    const applyEvent = vi.fn((event: { readonly sequence: number }) => {
      operations.push(`event:${event.sequence}`);
    });
    const controller = createWorkbenchSessionWatchController({
      workspaceTarget: workspaceTargetRef(ref('node-1'), ref('workspace-1')),
      selectedSessionId: ref('session-1'),
      followConversation: ref(false),
      heartbeatMs: 15_000,
      requestTimeoutMs: 10_000,
      confirmationTimeoutMs: 45_000,
      request: async (_path, init) => {
        requests.push(init ?? {});
        return { nodeGeneration: 'test-generation' } as never;
      },
      sessionPathId: (value) => value,
      applySnapshot,
      applyEvent,
      scrollAfterLayout: vi.fn(),
      refreshSnapshot: vi.fn(),
      openSession: vi.fn()
    });

    const initial = controller.initializeSelectedSessionWatch('session-1');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const watchId = JSON.parse(String(requests[0]?.body)).watchId as string;
    const realtime = (sequence: number) => ({
      type: 'watch.session.event',
      workbenchConnectionId: 'local-test-connection',
      nodeGeneration: 'test-generation',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      watchId,
      sessionId: 'session-1',
      event: { sequence, category: 'conversation', payload: { sessionId: 'session-1' } }
    });

    controller.handleEvent(realtime(1));
    controller.handleEvent(realtime(2));
    controller.handleEvent(realtime(3));
    expect(applyEvent).not.toHaveBeenCalled();

    controller.handleEvent({
      type: 'watch.session.snapshot',
      workbenchConnectionId: 'local-test-connection',
      nodeGeneration: 'test-generation',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      watchId,
      sessionId: 'session-1',
      payload: {
        unit: 'SEGMENT',
        segments: [],
        nextCursor: null,
        snapshotSequence: 1,
        source: 'runtime'
      }
    });

    await expect(initial).resolves.toBeUndefined();
    expect(operations).toEqual(['snapshot', 'event:2', 'event:3']);
    controller.stopSelectedSessionWatch();
    vi.unstubAllGlobals();
  });

  it.each([
    { label: 'Main', position: undefined, reconcile: true },
    { label: 'Aside', position: 'secondary', reconcile: true },
    { label: 'Share', position: undefined, reconcile: false }
  ] as const)(
    'uses only the new Node generation for Watch events: $label',
    async ({ position, reconcile }) => {
      let nodeGeneration = 'generation-old';
      const requests: Array<Record<string, unknown>> = [];
      const applySnapshot = vi.fn(() => ({ accepted: true, changed: true }));
      const applyEvent = vi.fn();
      const rebaseConversation = vi.fn();
      const controller = createWorkbenchSessionWatchController({
        workspaceTarget: workspaceTargetRef(ref('node-1'), ref('workspace-1')),
        selectedSessionId: ref('session-1'),
        followConversation: ref(false),
        heartbeatMs: 15_000,
        requestTimeoutMs: 10_000,
        confirmationTimeoutMs: 45_000,
        ...(position === undefined ? {} : { position }),
        enabled: () => true,
        request: async (_path, init) => {
          if (init?.method === 'POST') requests.push(JSON.parse(String(init.body)));
          return { nodeGeneration } as never;
        },
        sessionPathId: (value) => value,
        ...(reconcile ? { rebaseConversation } : {}),
        applySnapshot,
        applyEvent,
        scrollAfterLayout: vi.fn(),
        refreshSnapshot: vi.fn(),
        openSession: vi.fn()
      });
      try {
        const identity = () => ({
          workbenchConnectionId: 'local-test-connection',
          nodeGeneration,
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          sessionId: 'session-1',
          watchId: requests.at(-1)!.watchId
        });
        const snapshot = (snapshotSequence: number) => ({
          ...identity(),
          type: 'watch.session.snapshot',
          payload: {
            unit: 'SEGMENT',
            segments: [segment('shared:segment:0')],
            nextCursor: null,
            snapshotSequence
          }
        });
        const live = (from: ReturnType<typeof identity>, sequence: number) => ({
          ...from,
          type: 'watch.session.event',
          event: { sequence, category: 'conversation', payload: { sessionId: 'session-1' } }
        });
        const initial = controller.initializeSelectedSessionWatch('session-1');
        expect(controller.handleEvent(snapshot(100))).toBe(true);
        await initial;
        const retiringLease = identity();
        applySnapshot.mockClear();
        nodeGeneration = 'generation-new';
        const reopened = controller.initializeSelectedSessionWatch('session-1');
        expect(requests.at(-1)).toMatchObject({ mode: 'initial', unit: 'SEGMENT' });
        expect(requests.at(-1)).not.toHaveProperty('resume');
        expect(requests.at(-1)!.position).toBe(position);
        expect(controller.handleEvent(live(retiringLease, 101))).toBe(true);
        for (const sequence of [23, 21, 20, 23])
          expect(controller.handleEvent(live(identity(), sequence))).toBe(true);
        expect(controller.handleEvent(snapshot(20))).toBe(true);
        await reopened;
        expect(applySnapshot).toHaveBeenCalledExactlyOnceWith(
          'session-1',
          expect.objectContaining({ snapshotSequence: 20 }),
          reconcile ? 'initial' : 'reset'
        );
        if (reconcile) expect(rebaseConversation).toHaveBeenCalledBefore(applySnapshot);
        else expect(rebaseConversation).not.toHaveBeenCalled();
        expect(applyEvent.mock.calls.map(([event]) => event.sequence)).toEqual([21, 23]);
      } finally {
        controller.stopSelectedSessionWatch();
      }
    }
  );

  it.each([true, false])(
    'filters only events covered by the adopted page: adopted=%s',
    async (accepted) => {
      const requests: RequestInit[] = [];
      const applyEvent = vi.fn();
      const controller = createWorkbenchSessionWatchController({
        workspaceTarget: workspaceTargetRef(ref('node-1'), ref('workspace-1')),
        selectedSessionId: ref('session-1'),
        followConversation: ref(false),
        heartbeatMs: 15_000,
        requestTimeoutMs: 10_000,
        confirmationTimeoutMs: 45_000,
        request: async (_path, init) => {
          requests.push(init ?? {});
          return { nodeGeneration: 'generation' } as never;
        },
        sessionPathId: (value) => value,
        applySnapshot: () => ({ accepted, changed: false }),
        applyEvent,
        scrollAfterLayout: vi.fn(),
        refreshSnapshot: vi.fn(),
        openSession: vi.fn()
      });
      try {
        const pending = controller.initializeSelectedSessionWatch('session-1');
        const identity = {
          workbenchConnectionId: 'local-test-connection',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          sessionId: 'session-1',
          nodeGeneration: 'generation',
          watchId: JSON.parse(String(requests[0]?.body)).watchId as string
        };
        for (const [sequence, segmentId] of [
          [8, 'outside'],
          [7, 'inside']
        ] as const) {
          expect(
            controller.handleEvent({
              ...identity,
              type: 'watch.session.event',
              event: {
                sequence,
                category: 'conversation',
                payload: {
                  sessionId: 'session-1',
                  delta: { segmentId, runId: 'run-1', itemId: 'reply', text: ' delta' }
                }
              }
            })
          ).toBe(true);
        }
        expect(
          controller.handleEvent({
            ...identity,
            type: 'watch.session.snapshot',
            payload: {
              unit: 'SEGMENT',
              segments: [segment('inside')],
              nextCursor: null,
              snapshotSequence: 9
            }
          })
        ).toBe(true);
        await pending;
        expect(applyEvent.mock.calls.map(([event]) => event.sequence)).toEqual(
          accepted ? [8] : [7, 8]
        );
      } finally {
        controller.stopSelectedSessionWatch();
      }
    }
  );

  it('Replays Conversation events newer than the nested Conversation snapshot boundary', async () => {
    vi.stubGlobal('document', { visibilityState: 'visible' });
    const requests: RequestInit[] = [];
    const applyEvent = vi.fn();
    const controller = createWorkbenchSessionWatchController({
      workspaceTarget: workspaceTargetRef(ref('node-1'), ref('workspace-1')),
      selectedSessionId: ref('session-1'),
      followConversation: ref(false),
      heartbeatMs: 15_000,
      requestTimeoutMs: 10_000,
      confirmationTimeoutMs: 45_000,
      request: async (_path, init) => {
        requests.push(init ?? {});
        return { nodeGeneration: 'test-generation' } as never;
      },
      sessionPathId: (value) => value,
      applySnapshot: vi.fn(() => ({ accepted: true, changed: true })),
      applyEvent,
      scrollAfterLayout: vi.fn(),
      refreshSnapshot: vi.fn(),
      openSession: vi.fn()
    });

    const initial = controller.initializeSelectedSessionWatch('session-1');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const watchId = JSON.parse(String(requests[0]?.body)).watchId as string;
    const turn = {
      id: 'turn-2',
      sessionId: 'session-1',
      runId: 'run-1',
      status: 'RUNNING',
      items: []
    };

    controller.handleEvent({
      type: 'watch.session.event',
      workbenchConnectionId: 'local-test-connection',
      nodeGeneration: 'test-generation',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      watchId,
      sessionId: 'session-1',
      event: { sequence: 2, category: 'conversation', payload: { turn } }
    });
    controller.handleEvent({
      type: 'watch.session.snapshot',
      workbenchConnectionId: 'local-test-connection',
      nodeGeneration: 'test-generation',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      watchId,
      sessionId: 'session-1',
      payload: {
        kind: 'session-watch-snapshot',
        sequence: 3,
        session: { id: 'session-1', workspaceId: 'workspace-1', activity: 'RUNNING' },
        runs: [{ id: 'run-1', sessionId: 'session-1', status: 'RUNNING' }],
        queue: { version: 1, paused: false, items: [] },
        conversation: {
          unit: 'SEGMENT',
          segments: [],
          nextCursor: null,
          snapshotSequence: 1,
          source: 'runtime'
        }
      }
    });

    await expect(initial).resolves.toBeUndefined();
    expect(applyEvent).toHaveBeenCalledWith({
      nodeId: 'node-1',
      sequence: 2,
      category: 'conversation',
      payload: { turn }
    });
    controller.stopSelectedSessionWatch();
    vi.unstubAllGlobals();
  });

  it('Ignores a duplicate begin for the same session while an explicit initial watch is in flight', async () => {
    vi.stubGlobal('document', { visibilityState: 'visible' });
    const requests: RequestInit[] = [];
    const controller = createWorkbenchSessionWatchController({
      workspaceTarget: workspaceTargetRef(ref('node-1'), ref('workspace-1')),
      selectedSessionId: ref('session-1'),
      followConversation: ref(false),
      heartbeatMs: 15_000,
      requestTimeoutMs: 10_000,
      confirmationTimeoutMs: 45_000,
      request: async (_path, init) => {
        requests.push(init ?? {});
        return { accepted: true } as never;
      },
      sessionPathId: (value) => value,
      applySnapshot: vi.fn(() => ({ accepted: true, changed: true })),
      scrollAfterLayout: vi.fn(),
      refreshSnapshot: vi.fn(),
      openSession: vi.fn()
    });

    const pending = controller.initializeSelectedSessionWatch('session-1');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    controller.beginSelectedSessionWatch('session-1');
    await Promise.resolve();
    expect(requests).toHaveLength(1);

    const watchId = JSON.parse(String(requests[0]?.body)).watchId as string;
    controller.handleEvent({
      type: 'watch.session.snapshot',
      workbenchConnectionId: 'local-test-connection',
      nodeGeneration: 'test-generation',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      watchId,
      sessionId: 'session-1',
      payload: { unit: 'SEGMENT', segments: [], nextCursor: null, source: 'native' }
    });
    await expect(pending).resolves.toBeUndefined();
    controller.stopSelectedSessionWatch();
    vi.unstubAllGlobals();
  });

  it('Ignores a late initial-watch response for the same session after switching Nodes', async () => {
    const selectedNodeId = ref('node-1');
    let resolveRequest!: (value: unknown) => void;
    const mergeSessions = vi.fn();
    const controller = createWorkbenchSessionWatchController({
      workspaceTarget: workspaceTargetRef(selectedNodeId, ref('workspace-1')),
      selectedSessionId: ref('session-1'),
      followConversation: ref(false),
      heartbeatMs: 15_000,
      requestTimeoutMs: 10_000,
      confirmationTimeoutMs: 45_000,
      request: <T>() =>
        new Promise<T>((resolve) => {
          resolveRequest = (value) => resolve(value as T);
        }),
      sessionPathId: (value) => value,
      applySnapshot: vi.fn(() => ({ accepted: true, changed: true })),
      scrollAfterLayout: vi.fn(),
      refreshSnapshot: vi.fn(),
      openSession: vi.fn()
    });

    const pending = controller.initializeSelectedSessionWatch('session-1');
    selectedNodeId.value = 'node-2';
    resolveRequest({
      session: { id: 'session-1', activity: 'EXTERNAL_IDLE' },
      watch: { expiresAt: Date.now() + 45_000 }
    });

    await expect(pending).resolves.toBeUndefined();
    expect(mergeSessions).not.toHaveBeenCalled();
    controller.stopSelectedSessionWatch();
  });

  it('Reestablishes an initial Watch for the current session after the connection ID changes', async () => {
    vi.stubGlobal('document', { visibilityState: 'visible' });
    const workbenchConnectionId = ref('connection-1');
    const requests: RequestInit[] = [];
    const controller = createWorkbenchSessionWatchController({
      workspaceTarget: workspaceTargetRef(ref('node-1'), ref('workspace-1')),
      selectedSessionId: ref('session-1'),
      followConversation: ref(false),
      workbenchConnectionId: () => workbenchConnectionId.value,
      heartbeatMs: 15_000,
      requestTimeoutMs: 10_000,
      confirmationTimeoutMs: 45_000,
      request: async (_path, init) => {
        requests.push(init ?? {});
        return { nodeGeneration: 'test-generation' } as never;
      },
      sessionPathId: (value) => value,
      applySnapshot: vi.fn(() => ({ accepted: true, changed: true })),
      scrollAfterLayout: vi.fn(),
      refreshSnapshot: vi.fn(),
      openSession: vi.fn()
    });

    const initial = controller.beginSelectedSessionWatch('session-1');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const firstWatchId = JSON.parse(String(requests[0]?.body)).watchId as string;
    controller.handleEvent({
      type: 'watch.session.snapshot',
      workbenchConnectionId: 'connection-1',
      nodeGeneration: 'test-generation',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      watchId: firstWatchId,
      sessionId: 'session-1',
      payload: { unit: 'SEGMENT', segments: [], nextCursor: null, source: 'native' }
    });
    await initial;

    workbenchConnectionId.value = 'connection-2';
    controller.beginSelectedSessionWatch('session-1');

    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(JSON.parse(String(requests[1]?.body))).toMatchObject({
      workbenchConnectionId: 'connection-2',
      mode: 'initial'
    });
    controller.stopSelectedSessionWatch();
    vi.unstubAllGlobals();
  });

  it.each(['initial', 'renew'] as const)(
    'loads a fresh snapshot after a same-connection reconnect with an in-flight %s',
    async (mode) => {
      vi.useFakeTimers();
      const requests: RequestInit[] = [];
      const workspaceTarget = workspaceTargetRef(ref('node-1'), ref('workspace-1'));
      const applySnapshot = vi.fn(() => ({ accepted: true, changed: true }));
      let readyConnectionId: string | undefined = 'connection-1';
      const controller = createWorkbenchSessionWatchController({
        workspaceTarget,
        selectedSessionId: ref('session-1'),
        followConversation: ref(false),
        workbenchConnectionId: () => readyConnectionId,
        heartbeatMs: 15_000,
        requestTimeoutMs: 10_000,
        confirmationTimeoutMs: 45_000,
        request: <T>(_path: string, init?: RequestInit) => {
          if (init?.method !== 'POST') return Promise.resolve(undefined as T);
          requests.push(init);
          if (requests.length !== (mode === 'initial' ? 1 : 2))
            return Promise.resolve({ nodeGeneration: 'generation' } as T);
          return new Promise<T>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true
            });
          });
        },
        sessionPathId: (id) => id,
        applySnapshot,
        scrollAfterLayout: vi.fn(),
        refreshSnapshot: vi.fn(),
        openSession: vi.fn()
      });
      const watchRequest = (index: number) => JSON.parse(String(requests[index]?.body));
      const emitSnapshot = (watchId: string) =>
        controller.handleEvent({
          type: 'watch.session.snapshot',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          sessionId: 'session-1',
          workbenchConnectionId: 'connection-1',
          nodeGeneration: 'generation',
          watchId,
          payload: { unit: 'SEGMENT', segments: [], nextCursor: null, source: 'official' }
        });
      try {
        const initial = controller.beginSelectedSessionWatch('session-1')?.catch((error) => error);
        const oldWatchId = watchRequest(0).watchId;
        if (mode === 'renew') {
          expect(emitSnapshot(oldWatchId)).toBe(true);
          await initial;
          await vi.advanceTimersByTimeAsync(15_000);
        }
        expect(watchRequest(requests.length - 1)).toMatchObject({ mode });
        const inFlight = requests.at(-1);
        applySnapshot.mockClear();

        controller.pauseSelectedSessionWatch();
        readyConnectionId = undefined;
        // A navigation-driven start before readiness must not consume the recovery.
        expect(controller.beginSelectedSessionWatch('session-1')).toBeUndefined();
        readyConnectionId = 'connection-1';
        const recovered = controller.beginSelectedSessionWatch('session-1');
        expect(watchRequest(requests.length - 1)).toMatchObject({ mode: 'initial' });
        const newWatchId = watchRequest(requests.length - 1).watchId;
        expect(newWatchId).not.toBe(oldWatchId);
        expect(inFlight?.signal?.aborted).toBe(true);
        expect(emitSnapshot(oldWatchId)).toBe(false);
        expect(emitSnapshot(newWatchId)).toBe(true);
        await recovered;
        expect(applySnapshot).toHaveBeenCalledOnce();
        if (mode === 'initial') expect(await initial).toMatchObject({ code: 'WATCH_CANCELLED' });
      } finally {
        controller.stopSelectedSessionWatch();
        vi.useRealTimers();
      }
    }
  );

  it('Cancels the in-flight initial watch and immediately creates a new Watch when the connection ID changes', async () => {
    vi.stubGlobal('document', { visibilityState: 'visible' });
    const workbenchConnectionId = ref('connection-1');
    const requests: RequestInit[] = [];
    const resolveRequests: Array<(value: unknown) => void> = [];
    const applySnapshot = vi.fn(() => ({ accepted: true, changed: true }));
    const controller = createWorkbenchSessionWatchController({
      workspaceTarget: workspaceTargetRef(ref('node-1'), ref('workspace-1')),
      selectedSessionId: ref('session-1'),
      followConversation: ref(false),
      workbenchConnectionId: () => workbenchConnectionId.value,
      heartbeatMs: 15_000,
      requestTimeoutMs: 10_000,
      confirmationTimeoutMs: 45_000,
      request: <T>(_path: string, init?: RequestInit) => {
        requests.push(init ?? {});
        return new Promise<T>((resolve) => resolveRequests.push((value) => resolve(value as T)));
      },
      sessionPathId: (value) => value,
      applySnapshot,
      scrollAfterLayout: vi.fn(),
      refreshSnapshot: vi.fn(),
      openSession: vi.fn()
    });

    const firstInitial = controller.beginSelectedSessionWatch('session-1')?.catch((error) => error);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(controller.hasInitialSessionSnapshot('session-1')).toBe(false);
    const firstWatchId = JSON.parse(String(requests[0]?.body)).watchId as string;

    workbenchConnectionId.value = 'connection-2';
    const replacementInitial = controller.beginSelectedSessionWatch('session-1');
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(controller.hasInitialSessionSnapshot('session-1')).toBe(false);
    const secondWatchId = JSON.parse(String(requests[1]?.body)).watchId as string;

    expect(
      controller.handleEvent({
        type: 'watch.session.snapshot',
        workbenchConnectionId: 'connection-1',
        nodeGeneration: 'test-generation',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        watchId: firstWatchId,
        sessionId: 'session-1',
        payload: { unit: 'SEGMENT', segments: [], nextCursor: null, source: 'native' }
      })
    ).toBe(false);
    expect(controller.hasInitialSessionSnapshot('session-1')).toBe(false);
    resolveRequests[1]?.({ nodeGeneration: 'test-generation' });
    await Promise.resolve();
    expect(controller.hasInitialSessionSnapshot('session-1')).toBe(false);
    controller.handleEvent({
      type: 'watch.session.snapshot',
      workbenchConnectionId: 'connection-2',
      nodeGeneration: 'test-generation',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      watchId: secondWatchId,
      sessionId: 'session-1',
      payload: { unit: 'SEGMENT', segments: [], nextCursor: null, source: 'native' }
    });
    expect(controller.hasInitialSessionSnapshot('session-1')).toBe(true);
    resolveRequests[0]?.({ nodeGeneration: 'test-generation' });

    expect(await firstInitial).toMatchObject({ code: 'WATCH_CANCELLED' });
    await replacementInitial;
    expect(applySnapshot).toHaveBeenCalledOnce();
    expect(controller.hasInitialSessionSnapshot('session-1')).toBe(true);
    controller.stopSelectedSessionWatch();
    vi.unstubAllGlobals();
  });
});

describe('Session Watch failure phases', () => {
  it.each(['request-timeout', 'snapshot-timeout', 'cancel-request', 'cancel-snapshot'] as const)(
    'handles %s at the shared lifecycle boundary',
    async (mode) => {
      vi.useFakeTimers();
      vi.stubGlobal('document', { visibilityState: 'visible' });
      const acknowledged = mode.endsWith('snapshot') || mode === 'snapshot-timeout';
      const request = vi.fn(async (_path: string, init?: RequestInit) => {
        if (init?.method === 'DELETE' || acknowledged)
          return { nodeGeneration: 'generation' } as never;
        return await new Promise<never>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true
          });
        });
      });
      const refreshSnapshot = vi.fn();
      const applySnapshot = vi.fn(() => ({ accepted: true, changed: true }));
      const applyEvent = vi.fn();
      const controller = createWorkbenchSessionWatchController({
        workspaceTarget: workspaceTargetRef(ref('node-1'), ref('workspace-1')),
        selectedSessionId: ref('session-1'),
        followConversation: ref(false),
        heartbeatMs: 15_000,
        requestTimeoutMs: 10_000,
        confirmationTimeoutMs: 45_000,
        request,
        sessionPathId: (value) => value,
        applySnapshot,
        applyEvent,
        scrollAfterLayout: vi.fn(),
        refreshSnapshot,
        openSession: vi.fn()
      });
      try {
        const result = controller.initializeSelectedSessionWatch('session-1').then(
          () => undefined,
          (error: unknown) => error
        );
        await Promise.resolve();
        if (mode.startsWith('cancel')) controller.stopSelectedSessionWatch();
        else await vi.advanceTimersByTimeAsync(10_000);
        if (mode.startsWith('cancel'))
          expect(await result).toMatchObject({ code: 'WATCH_CANCELLED' });
        else
          expect(await result).toMatchObject({
            code: acknowledged ? 'SESSION_WATCH_SNAPSHOT_TIMEOUT' : 'WATCH_REQUEST_TIMEOUT'
          });
        const watchId = JSON.parse(String(request.mock.calls[0]?.[1]?.body)).watchId;
        const late = {
          workbenchConnectionId: 'local-test-connection',
          nodeGeneration: 'generation',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          sessionId: 'session-1',
          watchId
        };
        expect(
          controller.handleEvent({
            ...late,
            type: 'watch.session.snapshot',
            payload: { unit: 'SEGMENT', segments: [segment('late')], nextCursor: null }
          })
        ).toBe(false);
        expect(
          controller.handleEvent({
            ...late,
            type: 'watch.session.event',
            event: { sequence: 3, category: 'run', payload: { run: { id: 'stale' } } }
          })
        ).toBe(false);
        expect(
          controller.handleEvent({ ...late, type: 'watch.failed', watchType: 'session' })
        ).toBe(false);
        expect(applySnapshot).not.toHaveBeenCalled();
        expect(applyEvent).not.toHaveBeenCalled();
        const count = request.mock.calls.length;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(request).toHaveBeenCalledTimes(count);
        expect(refreshSnapshot).not.toHaveBeenCalled();

        if (mode === 'snapshot-timeout') {
          const retry = controller.initializeSelectedSessionWatch('session-1');
          const nextWatchId = JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body)).watchId;
          expect(nextWatchId).not.toBe(watchId);
          expect(
            controller.handleEvent({
              ...late,
              type: 'watch.session.event',
              event: { sequence: 4, category: 'run', payload: { run: { id: 'still-stale' } } }
            })
          ).toBe(false);
          expect(
            controller.handleEvent({
              ...late,
              watchId: nextWatchId,
              type: 'watch.session.snapshot',
              payload: { unit: 'SEGMENT', segments: [segment('current')], nextCursor: null }
            })
          ).toBe(true);
          await retry;
          expect(applySnapshot).toHaveBeenCalledExactlyOnceWith(
            'session-1',
            expect.objectContaining({ turns: [expect.objectContaining({ id: 'current' })] }),
            'initial'
          );
          expect(applyEvent).not.toHaveBeenCalled();
        }
      } finally {
        controller.stopSelectedSessionWatch();
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    }
  );
});

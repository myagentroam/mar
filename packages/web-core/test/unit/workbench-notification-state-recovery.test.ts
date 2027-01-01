import {
  type SessionTarget,
  notification,
  conversationNotification,
  recoveryFixture
} from './support/workbench-notification-state-fixture.js';
import type { ServerNotification } from '@myagentroam/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  createWorkbenchNotificationService,
  parseStoredWorkbenchNotifications,
  type NotificationTarget,
  type RecentRun
} from '../../src/service/workbench-notification-service';
import {
  activeRecentRunStatus,
  elapsedDurationLabel,
  recentRunTimeReference
} from '../../src/util/notification-presentation';
import { ApiError } from '../../src/util/api-error';
function workspaceRun(
  status: RecentRun['status'] = 'RUNNING'
): Exclude<RecentRun, { targetType: 'CONVERSATION' }> {
  return {
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    runId: 'workspace-run',
    sessionId: 'session-1',
    sessionTitle: 'Workspace task',
    runner: 'codex',
    status,
    createdAt: 100,
    startedAt: 110,
    completedAt: null,
    sortAt: 110,
    updatedAt: 110,
    version: 1
  };
}

describe('Web Workbench notification state', () => {
  it('invalidates Workspace files for each new Run notification regardless of selection or read state', async () => {
    const onWorkspaceRunCompleted = vi.fn();
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: vi.fn(async () => ({ notifications: [] })) as never,
      activeTargets: () => [
        {
          targetType: 'WORKSPACE_SESSION',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          sessionId: 'session-1'
        }
      ],
      onWorkspaceRunCompleted
    });
    try {
      const current = notification('current');
      const background = notification('background', 'session-2');
      const read = { ...notification('read', 'session-3'), read: true };
      for (const entry of [current, background, read]) {
        state.projectServerMessage({ type: 'notification.created', notification: entry });
        state.projectServerMessage({ type: 'notification.created', notification: entry });
      }
      expect(onWorkspaceRunCompleted.mock.calls).toEqual([
        ['node-1', 'workspace-1'],
        ['node-1', 'workspace-1'],
        ['node-1', 'workspace-1']
      ]);
      await state.load();
      state.projectServerMessage({ type: 'notification.created', notification: background });
      for (const kind of ['approval', 'plan', 'user-input', 'schedule', 'upload', 'web-update']) {
        state.projectServerMessage({
          type: 'notification.created',
          notification: { ...notification(kind), kind }
        });
      }
      state.projectServerMessage({
        type: 'notification.created',
        notification: conversationNotification('hosted')
      });
      state.projectServerMessage({ type: 'notification.updated', notification: current });
      state.projectServerMessage({ type: 'notification.created', notification: { kind: 'run' } });
      state.projectServerMessage({ type: 'recent-run.updated' });
      expect(onWorkspaceRunCompleted).toHaveBeenCalledTimes(3);
    } finally {
      state.dispose();
    }
  });
  it('formats elapsed runtime compactly', () => {
    expect(elapsedDurationLabel(59_999)).toBe('<1m');
    expect(elapsedDurationLabel(61_000)).toBe('1m');
    expect(elapsedDurationLabel((2 * 60 + 7) * 60_000)).toBe('2h 7m');
    expect(elapsedDurationLabel((3 * 24 + 4) * 60 * 60_000)).toBe('3d 4h');
  });
  it('accumulates elapsed time for active states and uses completion time for terminal states', () => {
    const base = { startedAt: 100, completedAt: null, updatedAt: 300 };
    expect(activeRecentRunStatus('RUNNING')).toBe(true);
    expect(activeRecentRunStatus('CANCELLING')).toBe(true);
    expect(recentRunTimeReference({ ...base, status: 'CANCELLING' })).toBe(100);
    expect(recentRunTimeReference({ ...base, status: 'SUCCEEDED', completedAt: 250 })).toBe(250);
  });
  it.each([
    ['RUNNING', 'running'],
    ['CANCELLING', 'running'],
    ['SUCCEEDED', undefined],
    ['FAILED', undefined],
    ['CANCELLED', undefined],
    ['INTERRUPTED', undefined]
  ] as const)(
    'queries Workspace activity from the full recent-task list: %s',
    async (status, activity) => {
      const request = vi.fn().mockResolvedValue({
        notifications: [],
        recentRuns: [
          { ...workspaceRun(), nodeId: 'node-2', runId: 'other-node' },
          { ...workspaceRun(), workspaceId: 'workspace-2', runId: 'other-workspace' },
          workspaceRun(status)
        ]
      });
      const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
        request: request as never
      });
      expect(state.workspaceRunActivity('node-1', 'workspace-1')).toBeUndefined();
      await state.load();
      expect(state.workspaceRunActivity('node-1', 'workspace-1')).toBe(activity);
      expect(state.workspaceRunActivity('node-2', 'workspace-1')).toBe('running');
      expect(state.workspaceRunActivity('node-1', 'workspace-2')).toBe('running');
      expect(state.workspaceRunActivity('node-2', 'workspace-2')).toBeUndefined();
    }
  );
  it('clears Workspace activity after a user stop even when children are still active', async () => {
    const child = {
      ...workspaceRun(),
      sessionGroup: 'CHILD' as const,
      sessionId: 'child',
      runId: 'child-run'
    };
    const parent = { ...workspaceRun('CANCELLING'), sessionGroup: 'MAIN' as const };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ notifications: [], recentRuns: [child, parent] })
      .mockResolvedValueOnce({
        notifications: [],
        recentRuns: [
          child,
          {
            ...parent,
            status: 'INTERRUPTED',
            interruptionReason: 'USER_STOP',
            completedAt: 120,
            updatedAt: 120
          }
        ]
      })
      .mockResolvedValueOnce({
        notifications: [],
        recentRuns: [{ ...child, status: 'CANCELLING' }]
      });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, { request });
    try {
      await state.load();
      expect(state.workspaceRunActivity('node-1', 'workspace-1')).toBe('running');
      await state.load();
      expect(state.workspaceRunActivity('node-1', 'workspace-1')).toBeUndefined();
      await state.load();
      expect(state.workspaceRunActivity('node-1', 'workspace-1')).toBeUndefined();
    } finally {
      state.dispose();
    }
  });
  it('queries Workspace unread state without counting expired, local, read, or hosted entries', async () => {
    const state = createWorkbenchNotificationService({ value: 'admin' } as never);
    const target = notification('target').target as Extract<
      NotificationTarget,
      { targetType: 'WORKSPACE_SESSION' }
    >;
    state.notifications.value = [
      { ...notification('read'), source: 'server', read: true },
      { ...notification('expired'), source: 'server', expiresAt: Date.now() },
      {
        id: 'local',
        kind: 'web-update',
        source: 'local',
        version: '0.9.5',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        expiresAt: Date.now() + 60000,
        read: false
      },
      { ...conversationNotification('hosted'), source: 'server' },
      { ...notification('other-node'), source: 'server', target: { ...target, nodeId: 'node-2' } },
      {
        ...notification('other-workspace'),
        source: 'server',
        target: { ...target, workspaceId: 'workspace-2' }
      }
    ];
    expect(state.hasUnreadWorkspace('node-1', 'workspace-1')).toBe(false);
    expect(state.hasUnreadWorkspace('node-2', 'workspace-1')).toBe(true);
    expect(state.hasUnreadWorkspace('node-1', 'workspace-2')).toBe(true);
    expect(state.hasUnreadWorkspace('node-2', 'workspace-2')).toBe(false);
    state.notifications.value.push({
      ...notification('tail', 'unloaded-session'),
      source: 'server'
    });
    expect(state.hasUnreadWorkspace('node-1', 'workspace-1')).toBe(true);
    expect(state.workspaceTabSession('node-1', 'workspace-1')).toBe('unloaded-session');
    state.notifications.value = state.notifications.value.map((entry) =>
      entry.id === 'tail' ? { ...entry, read: true } : entry
    );
    expect(state.hasUnreadWorkspace('node-1', 'workspace-1')).toBe(false);
  });
  it('uses one unread priority for badges and tab targets and skips matching live attention', async () => {
    const now = Date.now();
    const f = recoveryFixture([
      { ...notification('ordinary', 'ordinary'), createdAt: now },
      {
        ...notification('review', 'review'),
        kind: 'agent',
        label: 'review_requested',
        createdAt: now - 1
      },
      {
        ...notification('latest-urgent', 'child'),
        kind: 'agent',
        label: 'urgent',
        createdAt: now - 2
      },
      {
        ...notification('old-urgent', 'older'),
        kind: 'agent',
        label: 'urgent',
        createdAt: now - 3
      },
      { ...notification('approval', 'child'), kind: 'approval' },
      { ...notification('answer', 'child'), kind: 'user-input' },
      {
        ...notification('expired-urgent', 'expired'),
        kind: 'agent',
        label: 'urgent',
        expiresAt: now
      }
    ]);
    await f.state.load();
    expect(f.state.workspaceUnreadKind('node-1', 'workspace-1')).toBe('urgent');
    expect(f.state.workspaceTabSession('node-1', 'workspace-1')).toBe('child');
    expect(f.state.sessionUnreadKind('node-1', 'workspace-1', 'child', 'BOTH')).toBe('urgent');
    f.state.notifications.value = f.state.notifications.value.filter(
      (item) => item.id !== 'latest-urgent'
    );
    expect(f.state.sessionUnreadKind('node-1', 'workspace-1', 'child')).toBe('approval');
    expect(f.state.sessionUnreadKind('node-1', 'workspace-1', 'child', 'APPROVAL')).toBe(
      'userInput'
    );
    expect(f.state.sessionUnreadKind('node-1', 'workspace-1', 'child', 'BOTH')).toBeUndefined();
    await f.state.markSessionRead('node-1', 'workspace-1', 'child');
    expect(f.state.workspaceTabSession('node-1', 'workspace-1')).toBe('older');
    await f.state.markSessionRead('node-1', 'workspace-1', 'older');
    expect(f.state.workspaceUnreadKind('node-1', 'workspace-1')).toBe('reviewRequested');
    await f.state.markSessionRead('node-1', 'workspace-1', 'review');
    expect(f.state.workspaceUnreadKind('node-1', 'workspace-1')).toBe('unread');
    await f.state.markSessionRead('node-1', 'workspace-1', 'ordinary');
    expect(f.state.workspaceUnreadKind('node-1', 'workspace-1')).toBeUndefined();
  });
  it('chooses remaining unread sessions in order without falling back to active tasks', async () => {
    const f = recoveryFixture([
      { ...notification('expired'), expiresAt: Date.now() },
      { ...notification('already-read'), read: true },
      conversationNotification('hosted'),
      { ...notification('other-node'), target: { ...notification('n').target!, nodeId: 'node-2' } },
      notification('first', 'unloaded'),
      notification('duplicate', 'unloaded'),
      notification('second', 'second')
    ]);
    f.server.recentRuns = [workspaceRun()];
    await f.state.load();
    expect(f.state.workspaceTabSession('node-1', 'workspace-1')).toBe('unloaded');
    await f.state.markSessionRead('node-1', 'workspace-1', 'unloaded');
    expect(f.state.workspaceTabSession('node-1', 'workspace-1')).toBe('second');
    expect(f.state.hasUnreadWorkspace('node-1', 'workspace-1')).toBe(true);
    await f.state.markSessionRead('node-1', 'workspace-1', 'second');
    expect(f.state.workspaceTabSession('node-1', 'workspace-1')).toBeUndefined();
  });
  it('keeps active Run signals without treating them as navigation targets', async () => {
    let recentRuns = [
      { ...workspaceRun('SUCCEEDED'), runId: 'terminal', sortAt: 500 },
      { ...workspaceRun(), nodeId: 'node-2', runId: 'other-node', sortAt: 400 },
      { ...workspaceRun(), workspaceId: 'workspace-2', runId: 'other-workspace', sortAt: 300 },
      {
        ...workspaceRun('RUNNING'),
        runId: 'first',
        sessionId: 'first-session',
        startedAt: 200,
        sortAt: 200
      },
      {
        ...workspaceRun(),
        runId: 'duplicate',
        sessionId: 'first-session',
        startedAt: 190,
        sortAt: 190
      },
      { ...workspaceRun('CANCELLING'), runId: 'second', sessionId: 'second-session', sortAt: 100 }
    ];
    const request = vi.fn(async () => ({ notifications: [], recentRuns }));
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never
    });
    await state.load();
    expect(state.workspaceRunActivity('node-1', 'workspace-1')).toBe('running');
    expect(state.workspaceTabSession('node-1', 'workspace-1')).toBeUndefined();
    recentRuns = recentRuns.map((run) =>
      run.sessionId === 'first-session' ? { ...run, status: 'SUCCEEDED' as const } : run
    );
    await state.load();
    expect(state.workspaceRunActivity('node-1', 'workspace-1')).toBe('running');
    expect(state.workspaceTabSession('node-1', 'workspace-1')).toBeUndefined();
    recentRuns = [];
    await state.load();
    expect(state.workspaceTabSession('node-1', 'workspace-1')).toBeUndefined();
  });
  it.each(['RUNNING', 'CANCELLING'] as const)(
    'does not choose a %s Run without unread notifications',
    async (status) => {
      const f = recoveryFixture([]);
      f.server.recentRuns = [
        { ...workspaceRun(), runId: 'newer', sessionId: 'newer', sortAt: 200 },
        { ...workspaceRun(status), runId: 'last', sessionId: 'last', sortAt: 100 }
      ];
      await f.state.load();
      expect(f.state.workspaceTabSession('node-1', 'workspace-1')).toBeUndefined();
      expect(f.state.workspaceTabSession('node-1', 'workspace-1')).toBeUndefined();
      expect(f.state.workspaceTabSession('node-2', 'workspace-1')).toBeUndefined();
      expect(f.state.workspaceTabSession('node-1', 'workspace-2')).toBeUndefined();

      f.server.entries = [notification('unread', 'unread-session')];
      await f.state.load();
      expect(f.state.workspaceTabSession('node-1', 'workspace-1')).toBe('unread-session');
      await f.state.markSessionRead('node-1', 'workspace-1', 'unread-session');
      expect(f.state.workspaceTabSession('node-1', 'workspace-1')).toBeUndefined();

      f.server.recentRuns = f.server.recentRuns.map((run) =>
        run.sessionId === 'last' ? { ...run, status: 'SUCCEEDED' as const } : run
      );
      await f.state.load();
      expect(f.state.workspaceTabSession('node-1', 'workspace-1')).toBeUndefined();
    }
  );
  it('keeps Workspace activity independent of remaining unread sessions through authoritative refreshes', async () => {
    let entries = [notification('first', 'session-1'), notification('second', 'session-2')];
    let runs: RecentRun[] = [
      workspaceRun(),
      { ...workspaceRun(), runId: 'second-run', sessionId: 'session-2' }
    ];
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/notifications') return { notifications: entries, recentRuns: runs };
      if (path === '/api/notifications/session/read') {
        const { sessionId } = JSON.parse(String(init?.body)) as { sessionId: string };
        entries = entries.map((entry) =>
          entry.target?.targetType === 'WORKSPACE_SESSION' && entry.target.sessionId === sessionId
            ? { ...entry, read: true }
            : entry
        );
        return {};
      }
      throw new Error('Unexpected notification request');
    });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never
    });
    await state.load();
    expect(state.workspaceRunActivity('node-1', 'workspace-1')).toBe('running');
    expect(state.hasUnreadWorkspace('node-1', 'workspace-1')).toBe(true);
    state.markSessionRead('node-1', 'workspace-1', 'session-1');
    await vi.waitFor(() =>
      expect(state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(false)
    );
    expect(state.hasUnreadWorkspace('node-1', 'workspace-1')).toBe(true);
    state.markSessionRead('node-1', 'workspace-1', 'session-2');
    await vi.waitFor(() => expect(state.hasUnreadWorkspace('node-1', 'workspace-1')).toBe(false));
    expect(state.workspaceRunActivity('node-1', 'workspace-1')).toBe('running');
    runs = [{ ...workspaceRun('SUCCEEDED'), completedAt: 200 }, runs[1]!];
    state.projectServerMessage({ type: 'recent-run.updated', run: runs[0] });
    await state.load();
    expect(state.workspaceRunActivity('node-1', 'workspace-1')).toBe('running');
    runs = [];
    state.projectServerMessage({
      type: 'recent-run.removed',
      nodeId: 'node-1',
      runId: 'second-run'
    });
    await state.load();
    expect(state.workspaceRunActivity('node-1', 'workspace-1')).toBeUndefined();
    expect(state.hasUnreadWorkspace('node-1', 'workspace-1')).toBe(false);
  });
  it('loads authoritative recent tasks and keeps active tasks ahead of completed tasks on refresh', async () => {
    const run = (runId: string, sortAt: number, status = 'RUNNING') => ({
      nodeId: 'node-1',
      runId,
      workspaceId: 'workspace-1',
      workspaceName: 'Workspace',
      sessionId: `session-${runId}`,
      sessionTitle: `Session ${runId}`,
      userMessage: `Message ${runId}`,
      runner: 'codex',
      status,
      createdAt: sortAt - 10,
      startedAt: sortAt,
      completedAt: null,
      sortAt,
      updatedAt: sortAt,
      version: 1
    });
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        notifications: [],
        recentRuns: [run('older', 100), run('newer', 200)]
      })
      .mockResolvedValueOnce({
        notifications: [],
        recentRuns: [
          { ...run('older', 100, 'SUCCEEDED'), completedAt: 300, updatedAt: 300, version: 2 },
          run('newer', 200)
        ]
      })
      .mockResolvedValueOnce({
        notifications: [],
        recentRuns: [{ ...run('replacement', 300), sessionId: 'session-older' }, run('newer', 200)]
      })
      .mockResolvedValueOnce({
        notifications: [],
        recentRuns: [{ ...run('replacement', 300), sessionId: 'session-older' }]
      });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never
    });
    await state.load();
    expect(request).toHaveBeenCalledOnce();
    expect(state.recentRuns.value.map((item) => item.runId)).toEqual(['newer', 'older']);
    expect(state.recentRuns.value[0]?.userMessage).toBe('Message newer');

    state.projectServerMessage({
      type: 'recent-run.updated',
      run: { ...run('older', 100, 'SUCCEEDED'), completedAt: 300, updatedAt: 300, version: 2 }
    });
    expect(state.recentRuns.value.map((item) => item.runId)).toEqual(['newer', 'older']);
    await vi.waitFor(() => expect(state.recentRuns.value[1]?.status).toBe('SUCCEEDED'));
    state.projectServerMessage({
      type: 'recent-run.updated',
      run: { ...run('replacement', 300), sessionId: 'session-older' }
    });
    expect(state.recentRuns.value.map((item) => item.runId)).toEqual(['newer', 'older']);
    await vi.waitFor(() =>
      expect(state.recentRuns.value.map((item) => item.runId)).toEqual(['replacement', 'newer'])
    );
    state.projectServerMessage({ type: 'recent-run.removed', nodeId: 'node-1', runId: 'newer' });
    expect(state.recentRuns.value.map((item) => item.runId)).toEqual(['replacement', 'newer']);
    await vi.waitFor(() =>
      expect(state.recentRuns.value.map((item) => item.runId)).toEqual(['replacement'])
    );
    state.dispose();
    expect(state.recentRuns.value).toEqual([]);
  });
  it('keeps the authoritative stop reason on load and clears it when the recent Run is replaced', async () => {
    let recentRuns: RecentRun[] = [
      { ...workspaceRun('INTERRUPTED'), interruptionReason: 'USER_STOP', completedAt: 200 }
    ];
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: async <T>() => ({ notifications: [], recentRuns }) as T
    });
    await state.load();
    expect(state.recentRuns.value[0]?.interruptionReason).toBe('USER_STOP');
    expect(state.recentRuns.value[0]?.status).toBe('INTERRUPTED');
    recentRuns = [{ ...workspaceRun(), runId: 'replacement' }];
    await state.load();
    expect(state.recentRuns.value[0]?.runId).toBe('replacement');
    expect(state.recentRuns.value[0]).not.toHaveProperty('interruptionReason');
    state.dispose();
  });
  it('orders active tasks first and terminal tasks by completion time with a last-update fallback', async () => {
    const recentRuns = [
      ['completed-early', 'SUCCEEDED', 900, 300, 1000],
      ['running', 'RUNNING', 100, null, 100],
      ['completed-late', 'FAILED', 200, 600, 600],
      ['second-running', 'RUNNING', 150, null, 150],
      ['cancelling', 'CANCELLING', 50, null, 50],
      ['no-completion', 'INTERRUPTED', 300, null, 500],
      ['cancelled', 'CANCELLED', 800, 400, 400]
    ].map(([runId, status, startedAt, completedAt, updatedAt]) => ({
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: `session-${runId}`,
      sessionTitle: `Session ${runId}`,
      userMessage: '',
      runner: 'codex',
      runId,
      status,
      createdAt: startedAt,
      startedAt,
      sortAt: startedAt,
      completedAt,
      updatedAt,
      version: 1
    }));
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: async <T>() => ({ notifications: [], recentRuns }) as T
    });
    await state.load();
    expect(state.recentRuns.value.map((run) => run.runId)).toEqual([
      'second-running',
      'running',
      'cancelling',
      'completed-late',
      'no-completion',
      'cancelled',
      'completed-early'
    ]);
    state.dispose();
  });
  it('refreshes authoritative lists for Server messages and updates the unread badge afterward', async () => {
    const running = {
      nodeId: 'node-1',
      runId: 'run-1',
      workspaceId: 'workspace-1',
      workspaceName: 'Workspace',
      sessionId: 'session-1',
      sessionTitle: 'Session 1',
      userMessage: 'Check status',
      runner: 'codex',
      status: 'RUNNING',
      createdAt: 100,
      startedAt: 110,
      completedAt: null,
      sortAt: 110,
      updatedAt: 110,
      version: 1
    } as const;
    const completed = {
      ...running,
      status: 'SUCCEEDED' as const,
      completedAt: 200,
      updatedAt: 200,
      version: 2
    };
    const created = notification('server-created');
    const request = vi
      .fn()
      .mockResolvedValueOnce({ notifications: [], recentRuns: [running] })
      .mockResolvedValueOnce({ notifications: [created], recentRuns: [running] })
      .mockResolvedValueOnce({ notifications: [created], recentRuns: [completed] });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never
    });
    await state.load();

    state.projectServerMessage({ type: 'notification.created', notification: created });

    expect(state.notifications.value).toEqual([]);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(state.notifications.value.map((item) => item.id)).toEqual(['server-created']);
    expect(state.unreadCount.value).toBe(1);
    expect(state.notificationRevision.value).toBe(1);

    state.projectServerMessage({
      type: 'recent-run.updated',
      run: { ...completed, status: 'FAILED' }
    });
    expect(state.recentRuns.value[0]?.status).toBe('RUNNING');
    await vi.waitFor(() => expect(state.recentRuns.value[0]?.status).toBe('SUCCEEDED'));
    expect(request).toHaveBeenCalledTimes(3);
    state.dispose();
  });
  it('coalesces bursts of invalidations into one in-flight request and one trailing refresh', async () => {
    let resolveFirst!: (value: { notifications: []; recentRuns: [] }) => void;
    let resolveSecond!: (value: { notifications: []; recentRuns: [] }) => void;
    const request = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ notifications: []; recentRuns: [] }>((resolveRequest) => {
            resolveFirst = resolveRequest;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<{ notifications: []; recentRuns: [] }>((resolveRequest) => {
            resolveSecond = resolveRequest;
          })
      );
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never
    });

    const loading = state.load();
    expect(request).toHaveBeenCalledOnce();
    expect(state.projectServerMessage({ type: 'recent-run.invalidated' })).toBe(true);
    expect(state.projectServerMessage({ type: 'notification.read', id: 'notification-1' })).toBe(
      true
    );
    expect(state.projectServerMessage({ type: 'recent-run.removed' })).toBe(true);
    expect(request).toHaveBeenCalledOnce();

    resolveFirst({ notifications: [], recentRuns: [] });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    resolveSecond({ notifications: [], recentRuns: [] });
    await loading;
    expect(state.notifications.value).toEqual([]);
    expect(request).toHaveBeenCalledTimes(2);
    state.dispose();
  });
  it('restores valid uploads as read and discards legacy persisted application updates', async () => {
    const now = Date.now();
    const stored = [
      { ...notification('run-1'), createdAt: now - 1_000, expiresAt: now + 1_000 },
      { ...notification('invalid-upload'), kind: 'upload', expiresAt: now + 1_000 },
      {
        ...notification('invalid-update'),
        kind: 'web-update',
        target: undefined,
        action: 'UNKNOWN',
        expiresAt: now + 1_000
      },
      {
        ...notification('upload:1'),
        kind: 'upload' as const,
        target: { nodeId: 'node-1', workspaceId: 'workspace-1' },
        expiresAt: now + 1_000
      },
      {
        ...notification('web-update:0.9.5'),
        kind: 'web-update' as const,
        target: undefined,
        expiresAt: now + 1_000
      }
    ];
    expect(parseStoredWorkbenchNotifications(stored, now).map((item) => item.id)).toEqual([
      'upload:1'
    ]);
    vi.stubGlobal('localStorage', {
      getItem: () => JSON.stringify(stored),
      setItem: vi.fn(),
      removeItem: vi.fn()
    });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: vi.fn(async () => ({ notifications: [] })) as never
    });
    await state.start();
    expect(state.notifications.value.map((item) => item.id)).toEqual(['upload:1']);
    expect(state.notifications.value[0]?.read).toBe(true);
    expect(state.unreadCount.value).toBe(0);
    expect(JSON.parse(String(vi.mocked(localStorage.setItem).mock.calls.at(-1)?.[1]))).toEqual([
      expect.objectContaining({ id: 'upload:1', read: true })
    ]);
    state.dispose();
  });
  it('synchronizes the unread count to the browser application badge', async () => {
    const setAppBadge = vi.fn(async () => undefined);
    const clearAppBadge = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { setAppBadge, clearAppBadge });
    vi.stubGlobal('localStorage', {
      getItem: () => '[]',
      setItem: vi.fn(),
      removeItem: vi.fn()
    });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: vi.fn(async () => ({ notifications: [] })) as never
    });

    await state.start();
    const initialClears = clearAppBadge.mock.calls.length;
    expect(initialClears).toBeGreaterThan(0);

    state.notify({
      id: 'badge-notification',
      kind: 'web-update',
      version: '0.9.5'
    });
    await vi.waitFor(() => expect(setAppBadge).toHaveBeenCalledWith(1));

    state.clearWebUpdate();
    await vi.waitFor(() => expect(clearAppBadge).toHaveBeenCalledTimes(initialClears + 1));

    state.dispose();
    await vi.waitFor(() => expect(clearAppBadge).toHaveBeenCalledTimes(initialClears + 2));
  });
  it('reconciles a failed badge clear after an unchanged authoritative refresh', async () => {
    let badge = 1;
    const clearAppBadge = vi
      .fn()
      .mockRejectedValueOnce(new Error('Badge unavailable'))
      .mockImplementation(async () => {
        badge = 0;
      });
    vi.stubGlobal('navigator', { clearAppBadge });
    vi.stubGlobal('localStorage', {
      getItem: () => '[]',
      setItem: vi.fn(),
      removeItem: vi.fn()
    });
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error('Notifications unavailable'))
      .mockResolvedValue({ notifications: [] });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never
    });

    await state.start();
    expect(state.unreadCount.value).toBe(0);
    expect(badge).toBe(1);

    await state.load();
    await vi.waitFor(() => expect(badge).toBe(0));
    expect(clearAppBadge).toHaveBeenCalledTimes(2);
    state.dispose();
  });
  it('applies the latest badge after an earlier write finishes', async () => {
    let finishSetting!: () => void;
    const writes: number[] = [];
    const setAppBadge = vi.fn(
      (count: number) =>
        new Promise<void>((resolveBadge) => {
          finishSetting = () => {
            writes.push(count);
            resolveBadge();
          };
        })
    );
    const clearAppBadge = vi.fn(async () => {
      writes.push(0);
    });
    vi.stubGlobal('navigator', { setAppBadge, clearAppBadge });
    vi.stubGlobal('localStorage', {
      getItem: () => '[]',
      setItem: vi.fn(),
      removeItem: vi.fn()
    });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: vi.fn(async () => ({ notifications: [] })) as never
    });

    await state.start();
    const initialClears = clearAppBadge.mock.calls.length;
    state.notify({
      id: 'badge-notification',
      kind: 'web-update',
      version: '0.9.5'
    });
    await vi.waitFor(() => expect(setAppBadge).toHaveBeenCalledWith(1));

    state.clearWebUpdate();
    await vi.waitFor(() => expect(state.unreadCount.value).toBe(0));
    finishSetting();
    await vi.waitFor(() => expect(writes.at(-1)).toBe(0));
    expect(clearAppBadge).toHaveBeenCalledTimes(initialClears + 1);
    state.dispose();
  });
  it('reconciles an unchanged zero badge on focus and detaches on dispose', async () => {
    const window = Object.assign(new EventTarget(), {
      location: { href: 'https://example.test/console' }
    });
    const clearAppBadge = vi.fn(async () => undefined);
    vi.stubGlobal('window', window);
    vi.stubGlobal('navigator', { clearAppBadge });
    vi.stubGlobal('localStorage', {
      getItem: () => '[]',
      setItem: vi.fn(),
      removeItem: vi.fn()
    });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: vi.fn(async () => ({ notifications: [] })) as never
    });

    await state.start();
    const beforeFocus = clearAppBadge.mock.calls.length;
    window.dispatchEvent(new Event('focus'));
    await state.recover();
    expect(clearAppBadge.mock.calls.length).toBeGreaterThan(beforeFocus);

    const beforeDispose = clearAppBadge.mock.calls.length;
    state.dispose();
    await vi.waitFor(() => expect(clearAppBadge).toHaveBeenCalledTimes(beforeDispose + 1));
    const afterDispose = clearAppBadge.mock.calls.length;
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    expect(clearAppBadge).toHaveBeenCalledTimes(afterDispose);
  });
  it('does not toast or persist notifications loaded from Server', async () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { getItem: () => '[]', setItem, removeItem: vi.fn() });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: vi.fn(async () => ({ notifications: [notification('server-1')] })) as never
    });
    await state.start();
    expect(state.notifications.value[0]).toEqual(
      expect.objectContaining({ id: 'server-1', source: 'server' })
    );
    expect(state.notificationRevision.value).toBe(0);
    expect(JSON.parse(String(setItem.mock.calls.at(-1)?.[1] ?? '[]'))).toEqual([]);
    state.dispose();
  });
  it('toasts once after authoritative refresh when a create event follows an earlier refresh', async () => {
    const created = notification('loaded-before-event');
    const request = vi.fn(async () => ({ notifications: [created], recentRuns: [] }));
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never
    });

    await state.load();
    expect(state.notificationRevision.value).toBe(0);

    state.projectServerMessage({ type: 'notification.created', notification: created });
    await vi.waitFor(() => expect(state.notificationRevision.value).toBe(1));

    state.projectServerMessage({ type: 'notification.created', notification: created });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    expect(state.notificationRevision.value).toBe(1);
  });
  it('refreshes the authoritative list for an expired create without creation side effects', async () => {
    const expired = { ...notification('expired-create'), expiresAt: Date.now() - 1 };
    const request = vi.fn(async (path: string) => {
      if (path !== '/api/notifications') throw new Error(`unexpected request: ${path}`);
      return { notifications: [expired] };
    });
    const onWorkspaceRunCompleted = vi.fn();
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never,
      onWorkspaceRunCompleted
    });

    expect(
      state.projectServerMessage({ type: 'notification.created', notification: expired })
    ).toBe(true);
    await state.load();

    expect(request).toHaveBeenCalled();
    expect(request.mock.calls.every(([path]) => path === '/api/notifications')).toBe(true);
    expect(onWorkspaceRunCompleted).not.toHaveBeenCalled();
    expect(state.notificationRevision.value).toBe(0);
    expect(request.mock.calls.some(([path]) => path.endsWith('/read'))).toBe(false);
    state.dispose();
  });
  it('does not confirm a pending create when its authoritative refresh returns after expiry', async () => {
    vi.useFakeTimers();
    const now = 1_800_000_000_000;
    vi.setSystemTime(now);
    const created = { ...notification('late-create'), expiresAt: now + 100 };
    let resolveSnapshot!: (value: { notifications: ServerNotification[] }) => void;
    const request = vi.fn(
      () =>
        new Promise<{ notifications: ServerNotification[] }>((resolve) => {
          resolveSnapshot = resolve;
        })
    );
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never
    });

    state.projectServerMessage({ type: 'notification.created', notification: created });
    expect(request).toHaveBeenCalledOnce();
    vi.setSystemTime(now + 101);
    resolveSnapshot({ notifications: [created] });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(state.notificationRevision.value).toBe(0);
    state.dispose();
  });
  it('does not confirm a pending create from an already expired authoritative record', async () => {
    vi.useFakeTimers();
    const now = 1_800_000_000_000;
    vi.setSystemTime(now);
    const created = { ...notification('stale-record'), expiresAt: now + 10_000 };
    const expiredSnapshot = { ...created, expiresAt: now - 1 };
    const request = vi.fn(async () => ({ notifications: [expiredSnapshot] }));
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never
    });

    state.projectServerMessage({ type: 'notification.created', notification: created });
    await state.load();

    expect(state.notificationRevision.value).toBe(0);
    state.dispose();
  });
  it('does not retry an automatic read after the notification expires during the failed request', async () => {
    vi.useFakeTimers();
    const now = 1_800_000_000_000;
    vi.setSystemTime(now);
    const current = { ...notification('expired-read-retry'), expiresAt: now + 100 };
    let rejectRead!: (error: Error) => void;
    let resolveRefresh!: () => void;
    let readRequests = 0;
    const refreshObserved = new Promise<void>((resolve) => {
      resolveRefresh = resolve;
    });
    const request = vi.fn((path: string) => {
      if (path === '/api/notifications/expired-read-retry/read') {
        readRequests += 1;
        if (readRequests > 1) return Promise.reject(new Error('Retry should not be necessary'));
        return new Promise((_resolve, reject) => {
          rejectRead = reject;
        });
      }
      if (path === '/api/notifications') {
        resolveRefresh();
        return Promise.resolve({ notifications: [current] });
      }
      throw new Error(`unexpected request: ${path}`);
    });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never,
      activeTargets: () => [
        {
          targetType: 'WORKSPACE_SESSION',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          sessionId: 'session-1'
        }
      ]
    });

    state.projectServerMessage({ type: 'notification.created', notification: current });
    expect(readRequests).toBe(1);
    vi.setSystemTime(now + 101);
    rejectRead(new Error('Temporary read failure'));
    await refreshObserved;

    expect(readRequests).toBe(1);
    expect(state.notificationRevision.value).toBe(0);
    state.dispose();
  });
  it('does not reinstall the sweep timer when start resolves after disposal', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('localStorage', { getItem: () => '[]', setItem: vi.fn(), removeItem: vi.fn() });
    let resolveFirstRequest!: (value: { notifications: ServerNotification[] }) => void;
    const request = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ notifications: ServerNotification[] }>((resolve) => {
            resolveFirstRequest = resolve;
          })
      )
      .mockResolvedValue({ notifications: [] });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never
    });

    const staleStart = state.start();
    state.dispose();
    resolveFirstRequest({ notifications: [] });
    await staleStart;

    expect(vi.getTimerCount()).toBe(0);
    await state.start();
    expect(vi.getTimerCount()).toBe(1);
    state.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('preserves the conversation unread state returned by Server without a local override', async () => {
    const request = vi.fn(async () => ({
      notifications: [conversationNotification('hosted-current', 'conversation-current')]
    }));
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never,
      activeTargets: () => [
        {
          targetType: 'CONVERSATION',
          nodeId: 'node-1',
          conversationId: 'conversation-current'
        }
      ]
    });

    await state.load();

    expect(state.notifications.value[0]?.read).toBe(false);
    expect(state.hasUnreadConversation('node-1', 'conversation-current')).toBe(true);
    expect(request).toHaveBeenCalledOnce();
  });
  it('confirms one new-notification toast on a later refresh after the create refresh fails', async () => {
    const created = notification('retry-created');
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary unavailable'))
      .mockResolvedValueOnce({ notifications: [created] });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never
    });

    state.projectServerMessage({ type: 'notification.created', notification: created });
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    expect(state.notificationRevision.value).toBe(0);
    await state.load().catch(() => undefined);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(state.notifications.value.map((item) => item.id)).toEqual(['retry-created']);
    expect(state.notificationRevision.value).toBe(1);
  });
  it('does not overwrite realtime notifications received during a reconnect list request', async () => {
    let resolveRequest!: (value: { notifications: ServerNotification[] }) => void;
    const live = notification('live');
    const offline = notification('offline', 'session-offline');
    const request = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ notifications: ServerNotification[] }>((resolve) => {
            resolveRequest = resolve;
          })
      )
      .mockResolvedValueOnce({ notifications: [offline, live] });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never
    });
    const loading = state.load();
    state.projectServerMessage({
      type: 'notification.created',
      notification: live
    });
    resolveRequest({ notifications: [] });
    await loading;
    expect(state.notifications.value.map((item) => item.id)).toEqual(['offline', 'live']);
    expect(request).toHaveBeenCalledTimes(2);
  });
  it('ignores an in-flight recent-task list after logout disposal', async () => {
    let resolveRequest!: (value: { notifications: []; recentRuns: unknown[] }) => void;
    const request = vi.fn(
      () =>
        new Promise<{ notifications: []; recentRuns: unknown[] }>((resolve) => {
          resolveRequest = resolve;
        })
    );
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never
    });
    const loading = state.load();
    state.dispose();
    resolveRequest({
      notifications: [],
      recentRuns: [
        {
          nodeId: 'node-1',
          runId: 'run-1',
          workspaceId: 'workspace-1',
          sessionId: 'session-1',
          sessionTitle: 'Previous Account Session',
          runner: 'codex',
          status: 'RUNNING',
          createdAt: 100,
          startedAt: 110,
          completedAt: null,
          sortAt: 110,
          updatedAt: 110,
          version: 1
        }
      ]
    });
    await loading;
    expect(state.recentRuns.value).toEqual([]);
  });
  it('toasts realtime notifications once per stable ID and marks the active session read before refresh', async () => {
    const current = notification('current', 'session-current');
    const background = notification('background', 'session-background');
    let serverNotifications: ServerNotification[] = [];
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/notifications/current/read' && init?.method === 'POST') {
        serverNotifications = [{ ...current, read: true }];
        return undefined;
      }
      if (path === '/api/notifications')
        return { notifications: serverNotifications, recentRuns: [] };
      throw new Error(`unexpected request: ${path}`);
    });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never,
      activeTargets: () => [
        {
          targetType: 'WORKSPACE_SESSION',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          sessionId: 'session-current'
        }
      ]
    });
    expect(
      state.projectServerMessage({ type: 'notification.created', notification: current })
    ).toBe(true);
    expect(state.notifications.value).toEqual([]);
    await vi.waitFor(() =>
      expect(state.notifications.value.find((item) => item.id === 'current')?.read).toBe(true)
    );

    serverNotifications = [background, { ...current, read: true }];
    state.projectServerMessage({ type: 'notification.created', notification: background });
    await vi.waitFor(() => expect(state.notificationRevision.value).toBe(1));
    state.projectServerMessage({ type: 'notification.created', notification: background });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
    expect(state.notifications.value).toHaveLength(2);
    expect(state.notifications.value.find((item) => item.id === 'current')?.read).toBe(true);
    expect(state.unreadCount.value).toBe(1);
    expect(state.notificationRevision.value).toBe(1);
    expect(request).toHaveBeenCalledWith('/api/notifications/current/read', expect.any(Object));
  });
  it('retries a transient active-session notification read and refreshes the authoritative unread badge', async () => {
    const current = notification('transient-read');
    let serverNotifications: ServerNotification[] = [current];
    let writes = 0;
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/notifications/transient-read/read' && init?.method === 'POST') {
        if (++writes === 1) throw new Error('Temporary read failure');
        serverNotifications = [{ ...current, read: true }];
        return undefined;
      }
      if (path === '/api/notifications') return { notifications: serverNotifications };
      throw new Error(`unexpected request: ${path}`);
    });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never,
      activeTargets: () => [
        {
          targetType: 'WORKSPACE_SESSION',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          sessionId: 'session-1'
        }
      ]
    });

    state.projectServerMessage({ type: 'notification.created', notification: current });
    await vi.waitFor(() => expect(state.notifications.value[0]?.read).toBe(true));
    expect(writes).toBe(2);
    expect(state.unreadCount.value).toBe(0);
    expect(state.notificationRevision.value).toBe(0);
  });
  it('keeps a permanently failed auto-read unread without an optimistic badge clear or toast', async () => {
    const current = notification('failed-read');
    const request = vi.fn(async (path: string) => {
      if (path === '/api/notifications/failed-read/read') throw new Error('Read unavailable');
      if (path === '/api/notifications') return { notifications: [current] };
      throw new Error(`unexpected request: ${path}`);
    });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never,
      activeTargets: () => [
        {
          targetType: 'WORKSPACE_SESSION',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          sessionId: 'session-1'
        }
      ]
    });

    state.projectServerMessage({ type: 'notification.created', notification: current });
    await vi.waitFor(() => expect(state.notifications.value[0]?.read).toBe(false));
    await vi.waitFor(() =>
      expect(
        request.mock.calls.filter(([path]) => path === '/api/notifications/failed-read/read')
      ).toHaveLength(2)
    );
    expect(state.unreadCount.value).toBe(1);
    expect(state.notificationRevision.value).toBe(0);
  });
  it.each([
    ['authentication failure', new ApiError('UNAUTHENTICATED', 'Not signed in')],
    [
      'cancelled authentication context',
      Object.assign(new Error('Context changed'), { name: 'AbortError' })
    ]
  ])('does not retry an auto-read after %s', async (_description, failure) => {
    const current = notification('cancelled-read');
    const request = vi.fn(async (path: string) => {
      if (path === '/api/notifications/cancelled-read/read') throw failure;
      if (path === '/api/notifications') return { notifications: [current] };
      throw new Error(`unexpected request: ${path}`);
    });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never,
      activeTargets: () => [
        {
          targetType: 'WORKSPACE_SESSION',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          sessionId: 'session-1'
        }
      ]
    });

    state.projectServerMessage({ type: 'notification.created', notification: current });
    await vi.waitFor(() => expect(state.notifications.value[0]?.read).toBe(false));
    expect(
      request.mock.calls.filter(([path]) => path === '/api/notifications/cancelled-read/read')
    ).toHaveLength(1);
  });
  it.each(['workspace', 'hosted'] as const)(
    'recovers only the selected %s target when returning from another view',
    async (kind) => {
      const entry = kind === 'workspace' ? notification : conversationNotification;
      const current = entry('current');
      const f = recoveryFixture([current, entry('other', 'other-target')]);
      try {
        f.active.target = undefined;
        await f.state.recover();
        expect(f.reads()).toHaveLength(0);
        f.active.target = current.target as SessionTarget;
        await f.state.recover();
        expect(f.reads().map(([path]) => path)).toEqual([
          `/api/notifications/${kind === 'workspace' ? 'session' : 'conversation'}/read`
        ]);
        expect(f.state.notifications.value.find((item) => item.id === 'current')?.read).toBe(true);
        expect(f.state.notifications.value.find((item) => item.id === 'other')?.read).toBe(false);
        expect(f.state.unreadCount.value).toBe(1);
      } finally {
        f.state.dispose();
      }
    }
  );
  it('silently marks the active hosted conversation read and skips target reads without known unread', async () => {
    const current = conversationNotification('hosted-current', 'conversation-current');
    const background = conversationNotification('hosted-background', 'conversation-background');
    let serverNotifications: ServerNotification[] = [];
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/notifications/hosted-current/read' && init?.method === 'POST') {
        serverNotifications = [{ ...current, read: true }];
        return undefined;
      }
      if (path === '/api/notifications/conversation/read' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { conversationId: string };
        serverNotifications = serverNotifications.map((item) =>
          item.target?.targetType === 'CONVERSATION' &&
          item.target.conversationId === body.conversationId
            ? { ...item, read: true }
            : item
        );
        return undefined;
      }
      if (path === '/api/notifications')
        return { notifications: serverNotifications, recentRuns: [] };
      throw new Error(`unexpected request: ${path}`);
    });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never,
      activeTargets: () => [
        {
          targetType: 'CONVERSATION',
          nodeId: 'node-1',
          conversationId: 'conversation-current'
        }
      ]
    });
    state.projectServerMessage({
      type: 'notification.created',
      notification: current
    });
    await vi.waitFor(() =>
      expect(state.notifications.value.find((item) => item.id === 'hosted-current')?.read).toBe(
        true
      )
    );

    serverNotifications = [{ ...current, read: true }, background];
    state.projectServerMessage({
      type: 'notification.created',
      notification: background
    });
    await vi.waitFor(() =>
      expect(state.hasUnreadConversation('node-1', 'conversation-background')).toBe(true)
    );
    expect(state.hasUnreadConversation('node-1', 'conversation-background')).toBe(true);
    state.markConversationRead('node-1', 'conversation-background');
    expect(state.hasUnreadConversation('node-1', 'conversation-background')).toBe(true);
    await vi.waitFor(() =>
      expect(state.hasUnreadConversation('node-1', 'conversation-background')).toBe(false)
    );
    expect(request).toHaveBeenCalledWith('/api/notifications/conversation/read', {
      method: 'POST',
      body: JSON.stringify({
        nodeId: 'node-1',
        conversationId: 'conversation-background'
      })
    });
    const requests = request.mock.calls.length;
    state.markConversationRead('node-1', 'conversation-not-loaded');
    expect(request).toHaveBeenCalledTimes(requests);
  });
  it('still toasts after authoritative refresh when the session remains selected outside Workbench', async () => {
    const created = notification('settings-page');
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: vi.fn(async () => ({ notifications: [created] })) as never,
      activeTargets: () => {
        const target = undefined;
        return target === undefined ? [] : [target];
      }
    });
    state.projectServerMessage({
      type: 'notification.created',
      notification: created
    });
    await vi.waitFor(() => expect(state.notificationRevision.value).toBe(1));
    expect(state.notifications.value[0]?.read).toBe(false);
    expect(state.notificationRevision.value).toBe(1);
  });
  it('cancels a deferred preview after authoritative handling and never falls back to a late toast', async () => {
    vi.useFakeTimers();
    const now = 1_800_000_000_000;
    vi.setSystemTime(now);
    const entry = {
      ...notification('handled-attention'),
      kind: 'approval' as const,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 86_400_000
    };
    const f = recoveryFixture([entry]);
    f.active.target = undefined;
    try {
      f.state.projectServerMessage({
        type: 'notification.preview',
        notificationId: entry.id,
        disposition: 'deferred',
        deadline: now + 15_000,
        expiresAt: entry.expiresAt
      });
      f.state.projectServerMessage({ type: 'notification.created', notification: entry });
      await f.state.load();
      expect(f.state.notificationRevision.value).toBe(0);

      f.state.projectServerMessage({
        type: 'notification.preview',
        notificationId: entry.id,
        disposition: 'suppress'
      });
      f.state.projectServerMessage({
        type: 'notification.preview',
        notificationId: entry.id,
        disposition: 'deferred',
        deadline: now + 15_000,
        expiresAt: entry.expiresAt
      });
      f.state.projectServerMessage({ type: 'notification.created', notification: entry });
      await f.state.load();
      await vi.advanceTimersByTimeAsync(16_000);
      expect(f.state.notificationRevision.value).toBe(0);
      expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(true);
    } finally {
      f.state.dispose();
    }
  });
  it.each([
    [true, true],
    [false, false],
    [true, false],
    [false, true]
  ])('selects the deferred channel at display time (%s to %s)', async (initial, final) => {
    vi.useFakeTimers();
    let focused = initial;
    vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => focused });
    const entry = { ...notification('switch'), kind: 'approval' as const };
    const f = recoveryFixture([entry]);
    f.active.target = undefined;
    const system = vi.spyOn(f.state.systemNotifications, 'show').mockResolvedValue();
    try {
      f.state.projectServerMessage({
        type: 'notification.preview',
        notificationId: entry.id,
        disposition: 'deferred',
        deadline: Date.now() + 15000,
        expiresAt: entry.expiresAt
      });
      f.state.projectServerMessage({ type: 'notification.created', notification: entry });
      await f.state.load();
      focused = final;
      f.state.projectServerMessage({
        type: 'notification.preview',
        notificationId: entry.id,
        disposition: 'show'
      });
      await vi.advanceTimersByTimeAsync(16000);
      expect(f.state.notificationRevision.value).toBe(final ? 1 : 0);
      expect(system).toHaveBeenCalledTimes(final ? 0 : 1);
    } finally {
      f.state.dispose();
    }
  });
  it('shows a deferred preview only after the authoritative notification snapshot is confirmed', async () => {
    vi.useFakeTimers();
    const now = 1_800_000_000_000;
    vi.setSystemTime(now);
    const entry = {
      ...notification('accepted-attention'),
      kind: 'user-input' as const,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 86_400_000
    };
    const f = recoveryFixture([entry]);
    f.active.target = undefined;
    let release!: () => void;
    f.server.loadGate = () => new Promise<void>((resolve) => (release = resolve));
    try {
      f.state.projectServerMessage({
        type: 'notification.preview',
        notificationId: entry.id,
        disposition: 'deferred',
        deadline: now + 15_000,
        expiresAt: entry.expiresAt
      });
      f.state.projectServerMessage({ type: 'notification.created', notification: entry });
      await vi.waitFor(() => expect(release).toBeDefined());
      f.state.projectServerMessage({
        type: 'notification.preview',
        notificationId: entry.id,
        disposition: 'show'
      });
      expect(f.state.notificationRevision.value).toBe(0);
      f.server.loadGate = undefined;
      release();
      await f.state.load();
      expect(f.state.notificationRevision.value).toBe(1);
    } finally {
      f.server.loadGate = undefined;
      release?.();
      f.state.dispose();
    }
  });
  it('cancels the preview deadline as soon as Server confirms the exact notification read', async () => {
    vi.useFakeTimers();
    const now = 1_800_000_000_000;
    vi.setSystemTime(now);
    const entry = {
      ...notification('read-attention'),
      kind: 'approval' as const,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 86_400_000
    };
    const f = recoveryFixture([entry]);
    f.active.target = undefined;
    try {
      f.state.projectServerMessage({
        type: 'notification.preview',
        notificationId: entry.id,
        disposition: 'deferred',
        deadline: now + 15_000,
        expiresAt: entry.expiresAt
      });
      f.state.projectServerMessage({ type: 'notification.created', notification: entry });
      await f.state.load();
      expect(vi.getTimerCount()).toBe(1);

      f.state.projectServerMessage({
        type: 'notification.session-read',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        notificationIds: [entry.id],
        readAt: now
      });

      expect(f.state.notifications.value.find((item) => item.id === entry.id)?.read).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(f.state.notificationRevision.value).toBe(0);
    } finally {
      f.state.dispose();
    }
  });
  it('projects target-read confirmations while retaining list refresh for individual reads and deletes', async () => {
    const one = notification('one');
    const two = notification('two', 'session-2');
    const request = vi
      .fn()
      .mockResolvedValueOnce({ notifications: [one, two] })
      .mockResolvedValueOnce({ notifications: [{ ...one, read: true }, two] })
      .mockResolvedValueOnce({ notifications: [{ ...two, read: true }] });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never
    });
    await state.load();

    state.projectServerMessage({ type: 'notification.read', id: 'one' });
    expect(state.notifications.value.find((item) => item.id === 'one')?.read).toBe(false);
    await vi.waitFor(() =>
      expect(state.notifications.value.find((item) => item.id === 'one')?.read).toBe(true)
    );
    state.projectServerMessage({
      type: 'notification.session-read',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: 'session-2',
      notificationIds: ['two'],
      readAt: Date.now()
    });
    expect(state.notifications.value.find((item) => item.id === 'two')?.read).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    expect(state.notifications.value.find((item) => item.id === 'one')?.read).toBe(true);
    state.projectServerMessage({ type: 'notification.deleted', id: 'one' });
    expect(state.notifications.value.map((item) => item.id)).toEqual(['one', 'two']);
    await vi.waitFor(() =>
      expect(state.notifications.value.map((item) => item.id)).toEqual(['two'])
    );
  });
  it('converges individual read and delete writes through Server snapshots', async () => {
    const one = notification('one');
    const two = notification('two', 'session-2');
    let serverNotifications: ServerNotification[] = [one, two];
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/notifications/one/read' && init?.method === 'POST') {
        serverNotifications = serverNotifications.map((item) =>
          item.id === 'one' ? { ...item, read: true } : item
        );
        return undefined;
      }
      if (path === '/api/notifications/one' && init?.method === 'DELETE') {
        serverNotifications = serverNotifications.filter((item) => item.id !== 'one');
        return undefined;
      }
      if (path === '/api/notifications')
        return { notifications: serverNotifications, recentRuns: [] };
      throw new Error(`unexpected request: ${path}`);
    });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never
    });
    await state.load();

    state.markRead('one');
    expect(state.notifications.value.find((item) => item.id === 'one')?.read).toBe(false);
    await vi.waitFor(() =>
      expect(state.notifications.value.find((item) => item.id === 'one')?.read).toBe(true)
    );

    state.remove('one');
    expect(state.notifications.value.map((item) => item.id)).toContain('one');
    await vi.waitFor(() =>
      expect(state.notifications.value.map((item) => item.id)).toEqual(['two'])
    );
  });
  it('always writes mark-all but skips session-read without known unread notifications', async () => {
    const server = notification('server');
    let serverNotifications: ServerNotification[] = [];
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/notifications/read-all' && init?.method === 'POST') {
        serverNotifications = serverNotifications.map((item) => ({ ...item, read: true }));
        return undefined;
      }
      if (path === '/api/notifications/session/read' && init?.method === 'POST') return undefined;
      if (path === '/api/notifications')
        return { notifications: serverNotifications, recentRuns: [] };
      throw new Error(`unexpected request: ${path}`);
    });
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: request as never
    });
    state.notify({
      id: 'local',
      kind: 'web-update',
      version: '0.9.5',
      source: 'local',
      action: 'RELOAD_PAGE'
    });
    state.markAllRead();
    expect(state.notifications.value[0]?.read).toBe(false);
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith('/api/notifications/read-all', expect.any(Object))
    );

    serverNotifications = [server];
    await state.load();
    state.markAllRead();
    expect(state.notifications.value.find((item) => item.id === 'server')?.read).toBe(false);
    await vi.waitFor(() =>
      expect(state.notifications.value.find((item) => item.id === 'server')?.read).toBe(true)
    );

    const requests = request.mock.calls.length;
    await state.markSessionRead('node-1', 'workspace-1', 'session-not-loaded');
    expect(request).toHaveBeenCalledTimes(requests);
  });
  it('updates a single local download, restores only results, and never counts it as unread', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v)
    });
    const create = () => createWorkbenchNotificationService({ value: 'admin' } as never);
    const service = create(),
      restored = create();
    const task = { id: 'download:one', name: 'report.pdf', status: 'running' as const };
    try {
      service.recordDownload(task);
      expect(service.notificationRevision.value).toBe(1);
      expect(service.unreadCount.value).toBe(0);
      expect([...store.values()].join('')).not.toContain(task.id);
      service.recordDownload({ ...task, status: 'failed', error: 'timeout' });
      service.recordDownload(task);
      service.recordDownload({ ...task, status: 'done' });
      expect(service.notifications.value).toMatchObject([
        { id: task.id, kind: 'download', source: 'local', message: task.name, read: true }
      ]);
      expect(service.notificationRevision.value).toBe(1);
      await restored.start();
      expect(restored.notifications.value).toEqual(service.notifications.value);
      expect(restored.unreadCount.value).toBe(0);
      expect(
        restored.notifications.value[0]!.expiresAt - restored.notifications.value[0]!.updatedAt
      ).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
      restored.remove(task.id);
      expect([...store.values()].join('')).not.toContain(task.id);
      restored.recordDownload(task);
      restored.recordDownload({ ...task, status: 'cancelled' });
      expect(restored.notifications.value).toEqual([]);
    } finally {
      service.dispose();
      restored.dispose();
    }
  });
  it('keeps file notifications on the browser-local path', () => {
    const state = createWorkbenchNotificationService({ value: 'admin' } as never);
    const task = {
      id: 'upload-1',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      directory: '.',
      name: 'log.txt',
      size: 10,
      overwrite: false,
      receivedBytes: 3,
      status: 'UPLOADING' as const,
      cancelled: false
    };
    state.recordUpload(task);
    expect(state.notifications.value[0]).toEqual(
      expect.objectContaining({ id: 'upload:upload-1', source: 'local', read: true })
    );
    expect(state.unreadCount.value).toBe(0);
    expect(state.notificationRevision.value).toBe(1);
    state.recordUpload({ ...task, status: 'COMPLETED' });
    expect(state.notifications.value[0]?.read).toBe(true);
    expect(state.unreadCount.value).toBe(0);
    expect(state.notificationRevision.value).toBe(1);
    state.recordUpload({ ...task, status: 'FAILED' });
    expect(state.notifications.value[0]?.read).toBe(true);
    expect(state.notificationRevision.value).toBe(1);
    state.recordUpload({ ...task, status: 'CANCELLED' });
    expect(state.notifications.value).toEqual([]);
  });
  it('suppresses Web-version previews across reloads for 24 hours without expiring the pending card', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-25T00:00:00.000Z'));
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value)
    });
    const createState = () => createWorkbenchNotificationService({ value: 'admin' } as never);
    const state = createState();
    const resumed = createState();
    const later = createState();
    const input = {
      id: 'web-update:0.9.5',
      kind: 'web-update' as const,
      source: 'local' as const,
      version: '0.9.5',
      action: 'RELOAD_PAGE' as const
    };

    try {
      await state.start();
      state.notify(input);
      expect(state.takeWebUpdatePreview(input.id)).toBe(true);
      state.notify(input);
      expect(state.takeWebUpdatePreview(input.id)).toBe(false);

      await resumed.start();
      expect(resumed.notifications.value).toEqual([]);
      resumed.notify(input);
      expect(resumed.takeWebUpdatePreview(input.id)).toBe(false);
      expect(resumed.unreadCount.value).toBe(1);

      vi.advanceTimersByTime(24 * 60 * 60_000 + 1);
      expect(state.unreadCount.value).toBe(1);
      expect(state.notifications.value[0]).toMatchObject({ id: input.id, read: false });
      later.notify(input);
      expect(later.takeWebUpdatePreview(input.id)).toBe(true);
    } finally {
      state.dispose();
      resumed.dispose();
      later.dispose();
    }
  });
  it('pins the single update through other notifications, read and delete actions, and defers its preview until focus', async () => {
    const window = Object.assign(new EventTarget(), { location: new URL('http://localhost/') });
    let focused = false;
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => focused });
    const open = vi.fn().mockResolvedValue(undefined);
    let rows: ReturnType<typeof notification>[] = [];
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: vi.fn(async () => ({ notifications: rows })) as never,
      onNotificationClick: open
    });
    const input = {
      kind: 'web-update' as const,
      source: 'local' as const,
      version: '0.9.5',
      action: 'RELOAD_PAGE' as const
    };

    const id = 'web-update:0.9.6';
    try {
      await state.start();
      state.notify({ ...input, id: 'web-update:0.9.5' });
      state.notify({ ...input, id });
      expect(state.webUpdatePreviewId.value).toBeUndefined();
      focused = true;
      window.dispatchEvent(new Event('focus'));
      expect(state.webUpdatePreviewId.value).toBe(id);
      expect(state.takeWebUpdatePreview(id)).toBe(true);
      window.dispatchEvent(new Event('focus'));
      expect(state.webUpdatePreviewId.value).toBeUndefined();

      const newer = Date.now() + 100;
      state.notify({
        id: 'upload',
        kind: 'upload',
        title: 'Upload',
        message: 'Done',
        createdAt: newer
      });
      expect(state.notifications.value[0]?.id).toBe(id);
      rows = [{ ...notification('server'), createdAt: newer + 1, updatedAt: newer + 1 }];
      await state.load();
      expect(state.notifications.value.map((item) => item.id)).toEqual([id, 'server', 'upload']);
      await state.openNotification(state.notifications.value[0]!);
      expect(open).toHaveBeenCalledOnce();
      state.markAllRead();
      state.remove(id);
      expect(state.notifications.value[0]).toMatchObject({ id, read: false });
      state.clearWebUpdate();
      expect(state.notifications.value.map((item) => item.id)).toEqual(['server', 'upload']);
    } finally {
      state.dispose();
    }
  });
});

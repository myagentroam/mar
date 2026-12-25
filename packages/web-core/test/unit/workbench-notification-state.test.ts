import type { ServerNotification } from '@myagentroam/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '../../src/service/locale-preference-service';
import {
  createWorkbenchNotificationService,
  parseStoredWorkbenchNotifications,
  sweepExpiredNotificationIds,
  type NotificationTarget,
  type RecentRun,
  type WorkbenchNotification
} from '../../src/service/workbench-notification-service';
import {
  activeRecentRunStatus,
  elapsedDurationLabel,
  recentRunTimeReference
} from '../../src/util/notification-presentation';
import { unreadLabelKey } from '../../src/util/notification-unread';
import { ApiError } from '../../src/util/api-error';

type SessionTarget = Exclude<NotificationTarget, { targetType: 'SCHEDULED_TASK' }>;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function notification(
  id: string,
  sessionId = 'session-1'
): ServerNotification & {
  readonly target: Extract<NotificationTarget, { targetType: 'WORKSPACE_SESSION' }>;
} {
  const now = Date.now();
  return {
    id,
    kind: 'run',
    title: 'Run completed',
    message: 'Session: Test Session. Open the related session.',
    createdAt: now,
    updatedAt: now,
    expiresAt: now + 86_400_000,
    read: false,
    target: {
      targetType: 'WORKSPACE_SESSION',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId,
      sessionName: 'Test Session'
    }
  };
}

function conversationNotification(
  id: string,
  conversationId = 'conversation-1'
): ServerNotification & {
  readonly target: Extract<NotificationTarget, { targetType: 'CONVERSATION' }>;
} {
  const now = Date.now();
  return {
    id,
    kind: 'run',
    title: 'Hosted run completed',
    message: 'Run completed. Open the conversation.',
    createdAt: now,
    updatedAt: now,
    expiresAt: now + 86_400_000,
    read: false,
    target: {
      targetType: 'CONVERSATION',
      nodeId: 'node-1',
      conversationId,
      conversationName: 'Research Conversation'
    }
  };
}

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

function recoveryFixture(
  entries: ServerNotification[],
  onNotificationClick?: (notification: WorkbenchNotification) => Promise<void>
) {
  const active = {
    target: notification('active').target as SessionTarget | undefined,
    others: [] as SessionTarget[]
  };
  const server = {
    entries,
    recentRuns: [] as RecentRun[],
    readError: undefined as Error | undefined,
    readGate: undefined as (() => Promise<void>) | undefined,
    loadGate: undefined as (() => Promise<void>) | undefined
  };
  const request = vi.fn(async (path: string, init?: RequestInit): Promise<unknown> => {
    if (path === '/api/notifications') {
      await server.loadGate?.();
      return { notifications: server.entries, recentRuns: server.recentRuns };
    }
    if (path.endsWith('/read') && init?.method === 'POST') {
      await server.readGate?.();
      if (server.readError !== undefined) throw server.readError;
      const target = JSON.parse(String(init.body ?? '{}')) as Record<string, string>;
      server.entries = server.entries.map((entry) => {
        const current = entry.target;
        const matches =
          path === '/api/notifications/session/read'
            ? current?.targetType === 'WORKSPACE_SESSION' &&
              current.nodeId === target.nodeId &&
              current.workspaceId === target.workspaceId &&
              current.sessionId === target.sessionId
            : path === '/api/notifications/conversation/read'
              ? current?.targetType === 'CONVERSATION' &&
                current.nodeId === target.nodeId &&
                current.conversationId === target.conversationId
              : path === `/api/notifications/${encodeURIComponent(entry.id)}/read`;
        return matches ? { ...entry, read: true } : entry;
      });
      return {};
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  const onWorkspaceRunCompleted = vi.fn();
  const username = { value: 'admin' as string | undefined };
  const state = createWorkbenchNotificationService(username as never, {
    request: request as never,
    activeTargets: () =>
      active.target === undefined ? active.others : [active.target, ...active.others],
    onWorkspaceRunCompleted,
    onNotificationClick: async (item, begin) => {
      if (begin()) await onNotificationClick?.(item);
    }
  });
  return {
    active,
    server,
    request,
    state,
    onWorkspaceRunCompleted,
    username,
    reads: () => request.mock.calls.filter(([, init]) => init?.method === 'POST')
  };
}

describe('Workspace session unread queries', () => {
  it('does not start an old notification lookup after a newer workbench navigation', async () => {
    const open = vi.fn(async () => {});
    let revision = 1;
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      request: vi.fn(async () => ({ notifications: [notification('late')] })) as never,
      navigationRevision: () => revision,
      onNotificationClick: open
    });
    try {
      const loading = state.openNotification('late');
      revision++;
      await loading;
      expect(open).not.toHaveBeenCalled();
      expect(state.notifications.value[0]?.read).toBe(false);
    } finally {
      state.dispose();
    }
  });
  it('does not redirect a visible row to a replacement target before confirmation', async () => {
    const onNotificationClick = vi.fn(async () => {});
    const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
      onNotificationClick
    });
    try {
      const row = { ...notification('same'), source: 'server' as const };
      state.notifications.value = [{ ...notification('same', 'other'), source: 'server' }];
      await state.openNotification(row);
      expect(onNotificationClick).not.toHaveBeenCalled();
      expect(state.notifications.value[0]?.read).toBe(false);
    } finally {
      state.dispose();
    }
  });
  it.each(['removed', 'replaced', 'renamed'])(
    'keeps a cancelled target unread and rechecks a %s notification after dismissal',
    async (change) => {
      const open = vi.fn(async () => {});
      const pending = Promise.withResolvers<boolean>();
      const beforeTargetOpen = vi
        .fn()
        .mockResolvedValueOnce(false)
        .mockReturnValueOnce(pending.promise);
      let rows = [notification('guarded')];
      const state = createWorkbenchNotificationService({ value: 'admin' } as never, {
        request: vi.fn(async () => ({ notifications: rows })) as never,
        onNotificationClick: async (_, begin) => {
          if ((await beforeTargetOpen()) && begin()) await open();
        }
      });
      try {
        await state.load();
        const row = state.notifications.value[0]!;
        await state.openNotification(row);
        expect(state.notifications.value[0]?.read).toBe(false);
        expect(open).not.toHaveBeenCalled();
        const opening = state.openNotification(row);
        const original = rows[0]!;
        rows =
          change === 'removed'
            ? []
            : change === 'renamed'
              ? [{ ...original, target: { ...original.target, sessionName: 'Renamed' } }]
              : [notification('guarded', 'replacement')];
        await state.load();
        pending.resolve(true);
        await opening;
        expect(beforeTargetOpen).toHaveBeenCalledTimes(2);
        expect(open).toHaveBeenCalledTimes(change === 'renamed' ? 1 : 0);
      } finally {
        state.dispose();
      }
    }
  );
  it.each(['complete', 'cancel', 'fail'] as const)(
    'confirms an independent Aside while Main readiness stays pending, then %s',
    async (outcome) => {
      const main = notification('main');
      const aside = notification('aside', 'session-2');
      const f = recoveryFixture([main, aside]);
      f.active.others = [aside.target];
      let finishMain!: (completed: boolean) => void;
      let failMain!: (error: Error) => void;
      const ready = new Promise<boolean>((resolve, reject) => {
        finishMain = resolve;
        failMain = reject;
      });
      let confirmAside!: () => void;
      const asideRead = new Promise<void>((resolve) => (confirmAside = resolve));
      f.server.readGate = () => asideRead;
      const recovering = f.state.recover({ target: main.target, ready });
      try {
        await vi.waitFor(() => expect(f.reads()).toHaveLength(1));
        expect(JSON.parse(String(f.reads()[0]![1]?.body)).sessionId).toBe('session-2');
        expect(f.state.unreadCount.value).toBe(2);
        f.server.readGate = undefined;
        confirmAside();
        await vi.waitFor(() =>
          expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-2')).toBe(false)
        );
        expect(f.server.entries.find((entry) => entry.id === 'aside')?.read).toBe(true);
        expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(true);
        // Repeated focus recovery must not bypass the still-pending Main dependency.
        const focused = f.state.recover();
        expect(focused).toBe(recovering);
        expect(f.reads()).toHaveLength(1);
        if (outcome === 'fail') failMain(new Error('Snapshot failed'));
        else finishMain(outcome === 'complete');
        await recovering;
        expect(f.reads().map(([, init]) => JSON.parse(String(init?.body)).sessionId)).toEqual(
          outcome === 'complete' ? ['session-2', 'session-1'] : ['session-2']
        );
        expect(f.state.unreadCount.value).toBe(outcome === 'complete' ? 0 : 1);
      } finally {
        f.server.readGate = undefined;
        confirmAside?.();
        finishMain(false);
        await recovering;
        f.state.dispose();
      }
    }
  );

  it('recovers a newly visible Aside on focus while the previous Main recovery is still waiting', async () => {
    const main = notification('main');
    const aside = notification('aside', 'session-2');
    const f = recoveryFixture([main, aside]);
    let finishMain!: () => void;
    const ready = new Promise<void>((resolve) => (finishMain = resolve));
    const recovering = f.state.recover({ target: main.target, ready });
    try {
      await vi.waitFor(() => expect(f.state.notifications.value).toHaveLength(2));
      expect(f.reads()).toHaveLength(0);
      f.active.others = [aside.target];
      expect(f.state.recover()).toBe(recovering);
      await vi.waitFor(() =>
        expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-2')).toBe(false)
      );
      expect(f.reads().map(([, init]) => JSON.parse(String(init?.body)).sessionId)).toEqual([
        'session-2'
      ]);
      expect(f.server.entries.find((entry) => entry.id === 'aside')?.read).toBe(true);
      expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(true);
      finishMain();
      await recovering;
      expect(f.reads().map(([, init]) => JSON.parse(String(init?.body)).sessionId)).toEqual([
        'session-2',
        'session-1'
      ]);
    } finally {
      finishMain();
      await recovering;
      f.state.dispose();
    }
  });

  it('shares Main readiness and one confirmed write when the same target is also visible in Aside', async () => {
    const main = notification('main');
    const f = recoveryFixture([main]);
    f.active.others = [{ ...main.target, sessionName: 'Aside title' }];
    let finishMain!: () => void;
    const ready = new Promise<void>((resolve) => (finishMain = resolve));
    const recovering = f.state.recover({ target: main.target, ready });
    try {
      await vi.waitFor(() => expect(f.state.notifications.value).toHaveLength(1));
      expect(f.reads()).toHaveLength(0);
      f.state.recover();
      finishMain();
      await recovering;
      expect(f.reads()).toHaveLength(1);
      expect(f.state.unreadCount.value).toBe(0);
      expect(f.server.entries[0]?.read).toBe(true);
    } finally {
      finishMain();
      await recovering;
      f.state.dispose();
    }
  });

  it('keeps a pending Main dependency after the first list fails, without blocking a later Aside recovery', async () => {
    const main = notification('main');
    const aside = notification('aside', 'session-2');
    const f = recoveryFixture([main, aside]);
    f.active.others = [aside.target];
    let firstLoadFailed = false;
    f.request.mockImplementationOnce(() =>
      Promise.reject(new Error('list unavailable')).finally(() => {
        firstLoadFailed = true;
      })
    );
    let finishMain!: () => void;
    const ready = new Promise<void>((resolve) => (finishMain = resolve));
    const recovering = f.state.recover({ target: main.target, ready });
    void recovering.catch(() => undefined);
    let focusedRecovery: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(firstLoadFailed).toBe(true));
      focusedRecovery = f.state.recover();
      void focusedRecovery.catch(() => undefined);
      await vi.waitFor(() => expect(f.reads()).toHaveLength(1));
      await vi.waitFor(() =>
        expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-2')).toBe(false)
      );
      expect(f.reads().map(([, init]) => JSON.parse(String(init?.body)).sessionId)).toEqual([
        'session-2'
      ]);
      expect(f.server.entries.find((entry) => entry.id === 'aside')?.read).toBe(true);
      expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(true);
      finishMain();
      await recovering;
      expect(f.state.unreadCount.value).toBe(0);
    } finally {
      finishMain();
      await recovering.catch(() => undefined);
      await focusedRecovery?.catch(() => undefined);
      f.state.dispose();
    }
  });

  it('retains Main readiness across a failed focus list refresh and a later successful refresh', async () => {
    const main = notification('main');
    const aside = notification('aside', 'session-2');
    const f = recoveryFixture([main, aside]);
    f.active.others = [aside.target];
    let finishMain!: () => void;
    const ready = new Promise<void>((resolve) => (finishMain = resolve));
    const recovering = f.state.recover({ target: main.target, ready });
    try {
      await vi.waitFor(() => expect(f.reads()).toHaveLength(1));
      await vi.waitFor(() =>
        expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-2')).toBe(false)
      );
      f.request.mockRejectedValueOnce(new Error('list unavailable'));
      expect(f.state.recover()).toBe(recovering);
      await vi.waitFor(() => expect(f.request).toHaveBeenCalledTimes(3));
      f.state.recover();
      await vi.waitFor(() => expect(f.request).toHaveBeenCalledTimes(4));
      expect(f.reads().map(([, init]) => JSON.parse(String(init?.body)).sessionId)).toEqual([
        'session-2'
      ]);
      expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(true);
      finishMain();
      await recovering;
      expect(f.state.unreadCount.value).toBe(0);
    } finally {
      finishMain();
      await recovering;
      f.state.dispose();
    }
  });

  it('does not keep a new account recovery behind the previous account pending Main', async () => {
    const main = notification('main');
    const aside = notification('aside', 'session-2');
    const f = recoveryFixture([main, aside]);
    f.active.others = [aside.target];
    let finishMain!: () => void;
    const ready = new Promise<void>((resolve) => (finishMain = resolve));
    const recovering = f.state.recover({ target: main.target, ready });
    try {
      await vi.waitFor(() => expect(f.reads()).toHaveLength(1));
      await vi.waitFor(() =>
        expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-2')).toBe(false)
      );
      f.username.value = 'another-user';
      f.server.entries = [];
      expect(f.state.recover()).toBe(recovering);
      await recovering;
      expect(f.state.notifications.value).toEqual([]);
      expect(f.reads().map(([, init]) => JSON.parse(String(init?.body)).sessionId)).toEqual([
        'session-2'
      ]);
    } finally {
      finishMain();
      await recovering;
      f.state.dispose();
    }
  });

  it.each([
    'main-switch',
    'main-close',
    'aside-switch',
    'aside-close',
    'mobile-cover',
    'focus',
    'background',
    'account',
    'logout'
  ] as const)(
    'rechecks captured Main and Aside identities after %s during recovery',
    async (changed) => {
      let focused = true;
      let visibilityState = 'visible';
      vi.stubGlobal('document', {
        get visibilityState() {
          return visibilityState;
        },
        hasFocus: () => focused
      });
      const main = notification('main');
      const aside = notification('aside', 'session-2');
      const replacement = notification('replacement', 'session-3');
      const f = recoveryFixture([main, aside, replacement]);
      f.active.others = [aside.target];
      let finishMain!: () => void;
      const ready = new Promise<void>((resolve) => (finishMain = resolve));
      let finishLoad!: () => void;
      f.server.loadGate = () => new Promise<void>((resolve) => (finishLoad = resolve));
      const recovering = f.state.recover({ target: main.target, ready });
      try {
        await vi.waitFor(() => expect(finishLoad).toBeDefined());
        if (changed === 'main-switch') f.active.target = replacement.target;
        if (changed === 'main-close' || changed === 'mobile-cover') f.active.target = undefined;
        if (changed === 'aside-switch') f.active.others = [replacement.target];
        if (changed === 'aside-close') f.active.others = [];
        if (changed === 'focus') focused = false;
        if (changed === 'background') visibilityState = 'hidden';
        if (changed === 'account') f.username.value = 'another-user';
        if (changed === 'logout') {
          f.username.value = undefined;
          f.state.dispose();
        }
        f.server.loadGate = undefined;
        finishLoad();
        finishMain();
        await recovering;
        const sessions = f
          .reads()
          .map(([, init]) => JSON.parse(String(init?.body)).sessionId)
          .sort();
        const expected = ['main-switch', 'main-close', 'mobile-cover'].includes(changed)
          ? ['session-2']
          : ['aside-switch', 'aside-close'].includes(changed)
            ? ['session-1']
            : [];
        expect(sessions).toEqual(expected);
        expect(f.server.entries.find((entry) => entry.id === 'replacement')?.read).toBe(false);
      } finally {
        f.server.loadGate = undefined;
        finishLoad?.();
        finishMain();
        await recovering;
        f.state.dispose();
      }
    }
  );

  it('does not inherit a different account queued restoration barrier', async () => {
    const f = recoveryFixture([notification('current')]);
    let finishLoad!: () => void;
    try {
      f.server.loadGate = () => new Promise<void>((resolve) => (finishLoad = resolve));
      const recovering = f.state.recover();
      f.state.recover({ target: f.active.target!, ready: new Promise<void>(() => {}) });
      f.username.value = 'another-user';
      f.state.recover();
      await vi.waitFor(() => expect(finishLoad).toBeDefined());
      f.server.loadGate = undefined;
      finishLoad();
      await recovering;
      expect(f.reads()).toHaveLength(1);
      expect(f.state.unreadCount.value).toBe(0);
    } finally {
      f.server.loadGate = undefined;
      finishLoad?.();
      f.state.dispose();
    }
  });

  it('does not read after its snapshot refresh generation was cancelled', async () => {
    const f = recoveryFixture([notification('current')]);
    try {
      await f.state.recover({ target: f.active.target!, ready: Promise.resolve(false) });
      expect(f.reads()).toHaveLength(0);
      expect(f.state.unreadCount.value).toBe(1);
    } finally {
      f.state.dispose();
    }
  });

  it('waits for the captured visible session to finish its recovery refresh before reading', async () => {
    const f = recoveryFixture([notification('current'), notification('other', 'session-2')]);
    const target = f.active.target;
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => (finish = resolve));
    try {
      const recovering = f.state.recover({ target: f.active.target!, ready });
      f.active.target = undefined;
      await vi.waitFor(() => expect(f.request).toHaveBeenCalled());
      expect(f.reads()).toHaveLength(0);
      f.active.target = target;
      finish();
      await recovering;
      expect(f.reads()).toHaveLength(1);
      expect(JSON.parse(String(f.reads()[0]?.[1]?.body))).toEqual({
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        sessionId: 'session-1'
      });
      expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-2')).toBe(true);
    } finally {
      finish();
      f.state.dispose();
    }
  });

  it.each(['target', 'account', 'focus'] as const)(
    'rechecks %s after the session recovery refresh settles',
    async (changed) => {
      let focused = true;
      vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => focused });
      const f = recoveryFixture([notification('current'), notification('other', 'session-2')]);
      let finish!: () => void;
      const ready = new Promise<void>((resolve) => (finish = resolve));
      try {
        const recovering = f.state.recover({ target: f.active.target!, ready });
        await vi.waitFor(() => expect(f.request).toHaveBeenCalled());
        expect(f.reads()).toHaveLength(0);
        if (changed === 'target') f.active.target = notification('other', 'session-2').target;
        if (changed === 'account') f.username.value = 'another-user';
        if (changed === 'focus') focused = false;
        finish();
        await recovering;
        expect(f.reads()).toHaveLength(0);
        expect(f.state.unreadCount.value).toBe(2);
      } finally {
        finish();
        vi.restoreAllMocks();
        f.state.dispose();
      }
    }
  );

  it('preserves a queued refresh barrier and captured target across a focus recovery', async () => {
    const f = recoveryFixture([notification('current')]);
    let finishLoad!: () => void;
    f.server.loadGate = () => new Promise<void>((resolve) => (finishLoad = resolve));
    let finishRefresh!: () => void;
    const ready = new Promise<void>((resolve) => (finishRefresh = resolve));
    const target = f.active.target;
    try {
      const recovering = f.state.recover();
      f.state.recover({ target: f.active.target!, ready });
      f.active.target = undefined;
      f.state.recover();
      await vi.waitFor(() => expect(finishLoad).toBeDefined());
      f.server.loadGate = undefined;
      finishLoad();
      await vi.waitFor(() => expect(f.request).toHaveBeenCalledTimes(2));
      expect(f.reads()).toHaveLength(0);
      f.active.target = target;
      finishRefresh();
      await recovering;
      expect(f.reads()).toHaveLength(1);
      expect(f.state.unreadCount.value).toBe(0);
    } finally {
      finishLoad?.();
      finishRefresh();
      f.state.dispose();
    }
  });

  it('reads both visible targets on reconnect without reading targets hidden during the load', async () => {
    const first = notification('first', 'session-1');
    const second = notification('second', 'session-2');
    const background = notification('background', 'session-3');
    const f = recoveryFixture([first, second, background]);
    f.active.target = first.target;
    f.active.others = [second.target];
    let release!: () => void;
    f.server.loadGate = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const recovering = f.state.recover();
    await vi.waitFor(() => expect(release).toBeDefined());
    f.active.others = [background.target];
    f.server.loadGate = undefined;
    release();
    await recovering;
    expect(f.reads().map(([, init]) => JSON.parse(String(init?.body)).sessionId)).toEqual([
      'session-1'
    ]);
    expect(f.state.notifications.value.find((item) => item.id === 'second')?.read).toBe(false);
    expect(f.state.notifications.value.find((item) => item.id === 'background')?.read).toBe(false);
    await f.state.markVisibleRead();
    expect(f.reads().map(([, init]) => JSON.parse(String(init?.body)).sessionId)).toEqual([
      'session-1',
      'session-3'
    ]);
  });

  it.each(['run', 'agent'] as const)(
    'automatically reads %s notifications in both visible panes but leaves the hidden session unread',
    async (kind) => {
      const first = { ...notification('first', 'session-1'), kind };
      const second = { ...notification('second', 'session-2'), kind };
      const background = { ...notification('background', 'session-3'), kind };
      const f = recoveryFixture([first, second, background]);
      f.active.target = first.target;
      f.active.others = [second.target];
      f.state.projectServerMessage({ type: 'notification.created', notification: first });
      f.state.projectServerMessage({ type: 'notification.created', notification: second });
      f.state.projectServerMessage({ type: 'notification.created', notification: background });
      await vi.waitFor(() => expect(f.reads().length).toBe(2));
      expect(
        f
          .reads()
          .map(([path]) => path)
          .sort()
      ).toEqual(['/api/notifications/first/read', '/api/notifications/second/read']);
      await vi.waitFor(() => expect(f.state.notificationRevision.value).toBe(1));
      expect(f.state.unreadCount.value).toBe(1);
      expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-3')).toBe(true);
      expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(false);
      expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-2')).toBe(false);
      expect(f.onWorkspaceRunCompleted).toHaveBeenCalledTimes(kind === 'run' ? 3 : 0);
    }
  );
  it('isolates session identities and excludes read, expired, local and hosted notifications', () => {
    const state = createWorkbenchNotificationService({ value: 'admin' } as never);
    const target = notification('target').target;
    state.notifications.value = [
      { ...notification('read', 'read-only'), source: 'server', read: true },
      { ...notification('expired', 'expired-only'), source: 'server', expiresAt: Date.now() },
      { ...conversationNotification('hosted', 'hosted-only'), source: 'server' },
      {
        ...notification('local'),
        source: 'local',
        kind: 'upload',
        target: { nodeId: 'node-1', workspaceId: 'workspace-1', sessionId: 'local-only' }
      },
      { ...notification('match'), source: 'server' },
      {
        ...notification('scoped'),
        source: 'server',
        target: { ...target, nodeId: 'node:one', workspaceId: 'workspace' }
      }
    ];
    expect(state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(true);
    for (const id of ['read-only', 'expired-only', 'local-only', 'hosted-only', 'missing']) {
      expect(state.hasUnreadSession('node-1', 'workspace-1', id)).toBe(false);
    }
    expect(state.hasUnreadSession('node-2', 'workspace-1', 'session-1')).toBe(false);
    expect(state.hasUnreadSession('node-1', 'workspace-2', 'session-1')).toBe(false);
    expect(state.hasUnreadSession('node:one', 'workspace', 'session-1')).toBe(true);
    expect(state.hasUnreadSession('node', 'one:workspace', 'session-1')).toBe(false);
  });

  it.each([false, true])(
    'keeps a session unread until its last unread notification expires without a refresh: reversed=%s',
    (reversed) => {
      vi.useFakeTimers();
      const now = 1_800_000_000_000;
      vi.setSystemTime(now);
      const state = createWorkbenchNotificationService({ value: 'admin' } as never);
      const entries: WorkbenchNotification[] = [
        { ...notification('short'), source: 'server', expiresAt: now + 10 },
        { ...notification('long'), source: 'server', expiresAt: now + 20 },
        { ...notification('already-read'), source: 'server', read: true, expiresAt: now + 30 }
      ];
      state.notifications.value = reversed ? entries.reverse() : entries;
      expect(state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(true);
      vi.setSystemTime(now + 10);
      expect(state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(true);
      vi.setSystemTime(now + 20);
      expect(state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(false);
    }
  );

  it('reacts to appended and removed entries and authoritative read, refresh and disposal', async () => {
    const f = recoveryFixture([notification('initial')]);
    await f.state.load();
    expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(true);
    f.state.notifications.value.push({
      ...notification('appended', 'session-2'),
      source: 'server'
    });
    expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-2')).toBe(true);
    f.state.notifications.value.pop();
    expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-2')).toBe(false);
    await f.state.markSessionRead('node-1', 'workspace-1', 'session-1');
    expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(false);
    f.server.entries = [notification('replacement', 'session-2')];
    await f.state.load();
    expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(false);
    expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-2')).toBe(true);
    f.state.dispose();
    expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-2')).toBe(false);
    expect(f.request.mock.calls.filter(([path]) => path === '/api/notifications')).toHaveLength(2);
  });

  it.each([false, true])(
    'does not rescan unchanged notification records for each visible session: allRead=%s',
    (allRead) => {
      const state = createWorkbenchNotificationService({ value: 'admin' } as never);
      let recordReads = 0;
      state.notifications.value = Array.from({ length: 300 }, (_, index) => ({
        ...notification(`notification-${index}`, `session-${index % 150}`),
        source: 'server' as const,
        get read() {
          recordReads += 1;
          return allRead || index !== 299;
        }
      }));
      expect(state.hasUnreadSession('node-1', 'workspace-1', 'session-149')).toBe(!allRead);
      const initialReads = recordReads;
      for (let round = 0; round < 3; round += 1) {
        for (let index = 0; index < 150; index += 1) {
          expect(state.hasUnreadSession('node-1', 'workspace-1', `session-${index}`)).toBe(
            !allRead && index === 149
          );
        }
      }
      expect(recordReads).toBe(initialReads);
    }
  );
});

describe('expired notification ID cleanup', () => {
  it('reclaims expired IDs while preserving IDs whose server expiry is still in the future', () => {
    const now = 10_000;
    const ids = new Map<string, number>();
    for (let index = 0; index < 1_000; index += 1)
      ids.set(`notification-${index}`, now + (index % 4) - 1);

    sweepExpiredNotificationIds(ids, now);

    expect(ids.size).toBe(500);
    expect(ids.has('notification-0')).toBe(false);
    expect(ids.has('notification-1')).toBe(false);
    expect(ids.has('notification-2')).toBe(true);
    expect(ids.get('notification-2')).toBe(now + 1);
    expect(ids.has('notification-3')).toBe(true);
  });
});

describe('Web Workbench notification state', () => {
  it('uses single-word English labels for every unread badge', () => {
    const kinds = ['urgent', 'approval', 'userInput', 'reviewRequested', 'unread'] as const;
    expect(
      kinds.map((kind) => i18n.global.t(unreadLabelKey(kind), {}, { locale: 'en-US' }))
    ).toEqual(['Urgent', 'Approval', 'Question', 'Attention', 'Unread']);
    expect(i18n.global.t(unreadLabelKey('reviewRequested'), {}, { locale: 'zh-CN' })).toBe(
      '请留意'
    );
  });

  it('opens a scheduled-task notification by its own ID without reading another session', async () => {
    const entry = {
      ...notification('scheduled-result'),
      kind: 'schedule',
      target: {
        targetType: 'SCHEDULED_TASK',
        nodeId: 'node-2',
        workspaceId: 'work',
        taskId: 'task-2',
        taskName: 'Review',
        reference: { kind: 'occurrence', id: 'occurrence-1' }
      }
    } satisfies ServerNotification;
    const onClick = vi.fn(async () => {});
    const f = recoveryFixture([entry], onClick);
    try {
      await f.state.openNotification(entry.id);
      expect(onClick).toHaveBeenCalledExactlyOnceWith({ ...entry, source: 'server' });
      expect(f.reads().map(([path]) => path)).toEqual(['/api/notifications/scheduled-result/read']);
    } finally {
      f.state.dispose();
    }
  });

  it.each(['workspace', 'hosted'] as const)(
    'reads only the foreground %s target on focus without reconnecting and detaches on disposal',
    async (kind) => {
      const window = Object.assign(new EventTarget(), {
        location: { href: 'https://example.test/console' }
      });
      let focused = false;
      vi.stubGlobal('window', window);
      vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => focused });
      vi.stubGlobal('localStorage', {
        getItem: () => null,
        setItem: vi.fn(),
        removeItem: vi.fn()
      });
      const entry = kind === 'workspace' ? notification : conversationNotification;
      const current = entry('current');
      const f = recoveryFixture([current, entry('other', 'other-target')]);
      f.active.target = current.target as SessionTarget;
      try {
        await f.state.start();
        f.state.notify({ id: 'update', kind: 'web-update', version: '0.9.5' });
        await f.state.recover();
        expect(f.reads()).toHaveLength(0);
        expect(f.state.unreadCount.value).toBe(3);
        focused = true;
        window.dispatchEvent(new Event('focus'));
        await vi.waitFor(() => expect(f.state.unreadCount.value).toBe(2));
        expect(f.reads().map(([path]) => path)).toEqual([
          `/api/notifications/${kind === 'workspace' ? 'session' : 'conversation'}/read`
        ]);
        expect(f.state.notifications.value.find((item) => item.id === 'other')?.read).toBe(false);
        expect(f.state.notifications.value.find((item) => item.id === 'update')?.read).toBe(false);
        f.state.dispose();
        const calls = f.request.mock.calls.length;
        window.dispatchEvent(new Event('focus'));
        await Promise.resolve();
        expect(f.request).toHaveBeenCalledTimes(calls);
      } finally {
        f.state.dispose();
      }
    }
  );

  it.each(['hidden', 'unfocused', 'inactive'] as const)(
    'does not read notifications on a focus event while %s',
    async (state) => {
      const window = Object.assign(new EventTarget(), {
        location: { href: 'https://example.test/console' }
      });
      vi.stubGlobal('window', window);
      vi.stubGlobal('document', {
        visibilityState: state === 'hidden' ? 'hidden' : 'visible',
        hasFocus: () => state !== 'unfocused'
      });
      vi.stubGlobal('localStorage', {
        getItem: () => null,
        setItem: vi.fn(),
        removeItem: vi.fn()
      });
      const f = recoveryFixture([notification('current')]);
      if (state === 'inactive') f.active.target = undefined;
      try {
        await f.state.start();
        window.dispatchEvent(new Event('focus'));
        await f.state.load();
        expect(f.reads()).toHaveLength(0);
        expect(f.state.unreadCount.value).toBe(1);
      } finally {
        f.state.dispose();
      }
    }
  );

  it.each(['workspace', 'hosted'] as const)(
    'reads all and only the activated %s notifications during navigation and recovery',
    async (kind) => {
      const entry = kind === 'workspace' ? notification : conversationNotification;
      const clicked = entry('clicked');
      const f = recoveryFixture(
        [clicked, entry('same-target'), entry('other', 'another')],
        async () => {
          if (kind === 'workspace') f.state.markSessionRead('node-1', 'workspace-1', 'session-1');
          else f.state.markConversationRead('node-1', 'conversation-1');
          await f.state.recover();
        }
      );
      f.active.target = clicked.target as SessionTarget;
      try {
        await f.state.load();
        await f.state.openNotification({ ...clicked, source: 'server' });
        await f.state.load();
        expect(f.reads().map(([path]) => path)).toEqual([
          kind === 'workspace'
            ? '/api/notifications/session/read'
            : '/api/notifications/conversation/read'
        ]);
        expect(
          f.state.notifications.value.filter((item) => !item.read).map((item) => item.id)
        ).toEqual(['other']);
        await f.state.recover();
        expect(f.state.unreadCount.value).toBe(1);
      } finally {
        f.state.dispose();
      }
    }
  );

  it('opens a visible session during a pending refresh but ignores removed rows', async () => {
    const open = vi.fn().mockResolvedValue(undefined);
    const f = recoveryFixture([notification('visible')], open);
    const gate = Promise.withResolvers<void>();
    try {
      await f.state.load();
      const row = f.state.notifications.value[0]!;
      f.server.loadGate = () => gate.promise;
      const refresh = f.state.load();
      const opening = f.state.openNotification(row);
      expect(open).toHaveBeenCalledWith(row);
      expect(f.reads()).toHaveLength(0);
      f.server.entries = [];
      gate.resolve();
      await Promise.all([refresh, opening]);
      await f.state.openNotification(row);
      expect(open).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      f.state.dispose();
    }
  });

  it('allows only the latest activation while overlapping notification navigations defer recovery', async () => {
    const finish: (() => void)[] = [];
    const entries = [
      notification('first', 'old'),
      notification('second'),
      notification('remaining')
    ];
    const f = recoveryFixture(entries, async (item) => {
      await new Promise<void>((resolve) => finish.push(resolve));
      if (item.target?.targetType === 'WORKSPACE_SESSION')
        await f.state.markSessionRead('node-1', 'workspace-1', item.target.sessionId);
    });
    try {
      await f.state.load();
      const first = f.state.openNotification({ ...entries[0]!, source: 'server' });
      await vi.waitFor(() => expect(finish).toHaveLength(1));
      const second = f.state.openNotification({ ...entries[1]!, source: 'server' });
      await vi.waitFor(() => expect(finish).toHaveLength(2));
      finish[0]!();
      await first;
      await f.state.recover();
      expect(f.reads()).toHaveLength(0);
      expect(f.state.unreadCount.value).toBe(3);
      finish[1]!();
      await second;
      expect(f.reads().map(([path]) => path)).toEqual(['/api/notifications/session/read']);
      await f.state.recover();
      expect(f.state.unreadCount.value).toBe(1);
      expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'old')).toBe(true);
    } finally {
      for (const resolve of finish) resolve();
      f.state.dispose();
    }
  });

  it.each([
    { entry: 'notification navigation', sameTargetReplacement: false },
    { entry: 'notification navigation', sameTargetReplacement: true },
    { entry: 'pending system link', sameTargetReplacement: false },
    { entry: 'pending system link', sameTargetReplacement: true }
  ])(
    'preserves a deferred Main gate after active recovery ends through $entry, same target=$sameTargetReplacement',
    async ({ entry, sameTargetReplacement }) => {
      const location = { href: 'https://example.test/console' };
      const window = Object.assign(new EventTarget(), {
        location,
        history: {
          state: null,
          replaceState: (_state: unknown, _unused: string, url: string) => {
            location.href = new URL(url, location.href).href;
          }
        }
      });
      vi.stubGlobal('window', window);
      vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true });
      vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
      const oldMain = notification('old-main');
      const main = sameTargetReplacement ? oldMain : notification('new-main', 'session-4');
      const aside = notification('aside', 'session-2');
      const clicked = notification('clicked', 'session-3');
      let finishOpening!: () => void;
      const f = recoveryFixture(
        sameTargetReplacement ? [main, aside, clicked] : [oldMain, main, aside, clicked],
        () => new Promise<void>((resolve) => (finishOpening = resolve))
      );
      f.active.others = [aside.target];
      let finishOldMain!: (completed: boolean) => void;
      const oldReady = new Promise<boolean>((resolve) => (finishOldMain = resolve));
      let finishMain!: () => void;
      const ready = new Promise<void>((resolve) => (finishMain = resolve));
      const targetReads = () =>
        f
          .reads()
          .filter(([path]) => path === '/api/notifications/session/read')
          .map(([, init]) => JSON.parse(String(init?.body)).sessionId);
      let recovering: Promise<void> | undefined;
      let opening: Promise<unknown> | undefined;
      let focused: Promise<void> | undefined;
      try {
        await f.state.start();
        recovering = f.state.recover({ target: oldMain.target, ready: oldReady });
        await vi.waitFor(() =>
          expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-2')).toBe(false)
        );
        expect(targetReads()).toEqual(['session-2']);
        expect(f.server.entries.find((item) => item.id === oldMain.id)?.read).toBe(false);
        if (entry === 'notification navigation') {
          opening = f.state.openNotification({ ...clicked, source: 'server' });
          await vi.waitFor(() => expect(finishOpening).toBeDefined());
        } else {
          location.href += '?notification=clicked&notificationAccount=admin';
          expect(f.state.systemNotifications.hasPending()).toBe(true);
        }
        f.active.target = main.target;
        await f.state.recover({ target: main.target, ready });
        expect(targetReads()).toEqual(['session-2']);
        finishOldMain(false);
        await recovering;
        // The old recovery has ended, but the replacement's own gate is still pending.
        if (entry === 'pending system link') {
          opening = f.state.openPendingSystemNotification();
          await vi.waitFor(() => expect(finishOpening).toBeDefined());
          expect(f.state.systemNotifications.hasPending()).toBe(false);
        }
        finishOpening();
        await opening;
        const freshAside = notification('aside-after-navigation', 'session-2');
        f.server.entries.push(freshAside);
        window.dispatchEvent(new Event('focus'));
        focused = f.state.recover();
        expect(f.state.recover()).toBe(focused);
        await vi.waitFor(() =>
          expect(f.server.entries.find((item) => item.id === freshAside.id)?.read).toBe(true)
        );
        await vi.waitFor(() =>
          expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-2')).toBe(false)
        );
        expect(targetReads()).toEqual(['session-2', 'session-2']);
        expect(f.server.entries.find((item) => item.id === main.id)?.read).toBe(false);
        expect(f.state.hasUnreadSession('node-1', 'workspace-1', main.target.sessionId)).toBe(true);
        finishMain();
        await focused;
        expect(targetReads()).toEqual(['session-2', 'session-2', main.target.sessionId]);
        expect(f.server.entries.find((item) => item.id === main.id)?.read).toBe(true);
        expect(f.state.hasUnreadSession('node-1', 'workspace-1', main.target.sessionId)).toBe(
          false
        );
      } finally {
        finishOldMain(false);
        finishMain();
        finishOpening?.();
        await opening;
        await recovering;
        await focused;
        f.state.dispose();
      }
    }
  );

  it.each([
    { entry: 'notification navigation', replaceCancelled: false },
    { entry: 'notification navigation', replaceCancelled: true },
    { entry: 'pending system link', replaceCancelled: false },
    { entry: 'pending system link', replaceCancelled: true }
  ])(
    'retains deferred Main readiness through $entry with cancelled replacement=$replaceCancelled',
    async ({ entry, replaceCancelled }) => {
      const location = {
        href: `https://example.test/console${entry === 'pending system link' ? '?notification=clicked&notificationAccount=admin' : ''}`
      };
      const window = Object.assign(new EventTarget(), {
        location,
        history: {
          state: null,
          replaceState: (_state: unknown, _unused: string, url: string) => {
            location.href = new URL(url, location.href).href;
          }
        }
      });
      vi.stubGlobal('window', window);
      vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true });
      vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
      const main = notification('main');
      const aside = notification('aside', 'session-2');
      const clicked = notification('clicked', 'session-3');
      let finishOpening!: () => void;
      const f = recoveryFixture(
        [main, aside, clicked],
        () => new Promise<void>((resolve) => (finishOpening = resolve))
      );
      f.active.others = [aside.target];
      let finishMain!: (completed: boolean) => void;
      const ready = new Promise<boolean>((resolve) => (finishMain = resolve));
      let finishReplacement!: () => void;
      const replacement = new Promise<void>((resolve) => (finishReplacement = resolve));
      const targetReads = () =>
        f.reads().filter(([path]) => path === '/api/notifications/session/read');
      let opening: Promise<unknown> | undefined;
      try {
        await f.state.start();
        if (entry === 'notification navigation') {
          opening = f.state.openNotification({ ...clicked, source: 'server' });
          await vi.waitFor(() => expect(finishOpening).toBeDefined());
        } else expect(f.state.systemNotifications.hasPending()).toBe(true);
        await f.state.recover({ target: main.target, ready });
        expect(targetReads()).toHaveLength(0);
        if (replaceCancelled) {
          finishMain(false);
          await f.state.recover();
          await f.state.recover({ target: main.target, ready: replacement });
        }
        expect(targetReads()).toHaveLength(0);
        if (entry === 'pending system link') {
          opening = f.state.openPendingSystemNotification();
          await vi.waitFor(() => expect(finishOpening).toBeDefined());
          expect(f.state.systemNotifications.hasPending()).toBe(false);
          await f.state.recover();
          expect(targetReads()).toHaveLength(0);
        }
        finishOpening();
        await opening;
        window.dispatchEvent(new Event('focus'));
        await vi.waitFor(() => expect(targetReads()).toHaveLength(1));
        await vi.waitFor(() =>
          expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-2')).toBe(false)
        );
        expect(targetReads().map(([, init]) => JSON.parse(String(init?.body)).sessionId)).toEqual([
          'session-2'
        ]);
        expect(f.server.entries.find((item) => item.id === 'aside')?.read).toBe(true);
        expect(f.server.entries.find((item) => item.id === 'main')?.read).toBe(false);
        if (replaceCancelled) finishReplacement();
        else finishMain(true);
        await f.state.recover();
        expect(targetReads().map(([, init]) => JSON.parse(String(init?.body)).sessionId)).toEqual([
          'session-2',
          'session-1'
        ]);
        // The notification target was never activated by this navigation.
        expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-3')).toBe(true);
        expect(f.state.unreadCount.value).toBe(1);
      } finally {
        finishOpening?.();
        await opening;
        finishMain(true);
        finishReplacement();
        await f.state.recover();
        f.state.dispose();
      }
    }
  );

  it.each(['target switch', 'account replacement', 'disposal'] as const)(
    'clears obsolete deferred readiness after %s without waiting for the old Main',
    async (changed) => {
      const main = notification('main');
      const clicked = notification('clicked', 'session-3');
      let finishOpening!: () => void;
      const f = recoveryFixture(
        [main, clicked],
        () => new Promise<void>((resolve) => (finishOpening = resolve))
      );
      let finishMain!: (completed: boolean) => void;
      const ready = new Promise<boolean>((resolve) => (finishMain = resolve));
      let opening: Promise<void> | undefined;
      try {
        await f.state.load();
        opening = f.state.openNotification({ ...clicked, source: 'server' });
        await vi.waitFor(() => expect(finishOpening).toBeDefined());
        await f.state.recover({ target: main.target, ready });
        const current = notification(
          'current',
          changed === 'target switch' ? 'session-4' : 'session-1'
        );
        f.active.target = current.target;
        f.server.entries = [current];
        if (changed === 'target switch') finishMain(false);
        if (changed === 'account replacement') f.username.value = 'another-user';
        if (changed === 'disposal') f.state.dispose();
        finishOpening();
        await opening;
        await f.state.recover();
        expect(
          f
            .reads()
            .filter(([path]) => path === '/api/notifications/session/read')
            .map(([, init]) => JSON.parse(String(init?.body)).sessionId)
        ).toEqual([current.target.sessionId]);
        expect(f.server.entries[0]?.read).toBe(true);
        expect(f.state.unreadCount.value).toBe(0);
      } finally {
        finishOpening?.();
        await opening;
        finishMain(false);
        f.state.dispose();
      }
    }
  );

  it('releases notification navigation suppression after a failed navigation', async () => {
    const clicked = notification('clicked');
    const f = recoveryFixture([clicked, notification('remaining')], async () => {
      throw new Error('Navigation failed');
    });
    try {
      await f.state.load();
      await expect(f.state.openNotification({ ...clicked, source: 'server' })).rejects.toThrow(
        'Navigation failed'
      );
      expect(f.reads()).toHaveLength(0);
      expect(f.state.unreadCount.value).toBe(2);
      await f.state.recover();
      expect(f.state.unreadCount.value).toBe(0);
    } finally {
      f.state.dispose();
    }
  });

  it('recovers only the foreground target from authoritative snapshots without clearing other unread notifications', async () => {
    const f = recoveryFixture([notification('current'), notification('other', 'session-2')]);
    try {
      f.state.notify({
        id: 'local-update',
        kind: 'web-update',
        version: '0.9.5'
      });
      await f.state.load();
      expect(f.reads()).toHaveLength(0);
      expect(f.state.unreadCount.value).toBe(3);
      await f.state.recover();
      expect(f.reads()).toHaveLength(1);
      expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(false);
      expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-2')).toBe(true);
      expect(f.state.unreadCount.value).toBe(2);
      expect(f.onWorkspaceRunCompleted).not.toHaveBeenCalled();
    } finally {
      f.state.dispose();
    }
  });

  it('recovers a failed realtime auto-read even when its notification ID is already deduplicated', async () => {
    const current = notification('failed-current');
    const f = recoveryFixture([current]);
    try {
      f.server.readError = new Error('Temporary read failure');
      f.state.projectServerMessage({ type: 'notification.created', notification: current });
      await vi.waitFor(() => {
        expect(f.reads()).toHaveLength(2);
        expect(f.state.unreadCount.value).toBe(1);
      });
      f.server.readError = undefined;
      await f.state.recover();
      expect(f.reads()).toHaveLength(3);
      expect(f.state.unreadCount.value).toBe(0);
      expect(f.state.notificationRevision.value).toBe(0);
    } finally {
      f.state.dispose();
    }
  });

  it('coalesces concurrent recovery writes and waits for Server confirmation before clearing the badge', async () => {
    const f = recoveryFixture([notification('current')]);
    let release!: () => void;
    f.server.readGate = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    try {
      const first = f.state.recover();
      const second = f.state.recover();
      expect(second).toBe(first);
      await vi.waitFor(() => expect(f.reads()).toHaveLength(1));
      expect(f.state.unreadCount.value).toBe(1);
      release();
      await Promise.all([first, second]);
      expect(f.reads()).toHaveLength(1);
      expect(f.state.unreadCount.value).toBe(0);
    } finally {
      f.state.dispose();
    }
  });

  it('retains a new reconnect request when an older recovery snapshot fails in flight', async () => {
    const f = recoveryFixture([notification('current')]);
    let reject!: (error: Error) => void;
    f.request.mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        })
    );
    try {
      const first = f.state.recover();
      const second = f.state.recover();
      reject(new Error('Previous connection failed'));
      await expect(Promise.all([first, second])).resolves.toBeDefined();
      expect(f.reads()).toHaveLength(1);
      expect(f.state.unreadCount.value).toBe(0);
    } finally {
      f.state.dispose();
    }
  });

  it('bounds failed recovery retries and leaves unread state retryable on the next recovery', async () => {
    const f = recoveryFixture([notification('current')]);
    try {
      f.server.readError = new Error('Read unavailable');
      await f.state.recover();
      expect(f.reads()).toHaveLength(2);
      expect(f.state.unreadCount.value).toBe(1);
      f.server.readError = undefined;
      await f.state.recover();
      expect(f.reads()).toHaveLength(3);
      expect(f.state.unreadCount.value).toBe(0);
    } finally {
      f.state.dispose();
    }
  });

  it('uses the target captured by the latest queued reconnect rather than reading the old target', async () => {
    const f = recoveryFixture([notification('current'), notification('other', 'session-2')]);
    let release!: (value: unknown) => void;
    f.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    try {
      const first = f.state.recover();
      f.active.target = notification('other', 'session-2').target as SessionTarget;
      const second = f.state.recover();
      release({ notifications: f.server.entries });
      await Promise.all([first, second]);
      expect(f.reads()).toHaveLength(1);
      expect(JSON.parse(String(f.reads()[0]?.[1]?.body))).toEqual({
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        sessionId: 'session-2'
      });
      expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(true);
      expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-2')).toBe(false);
    } finally {
      f.state.dispose();
    }
  });

  it.each([
    new ApiError('UNAUTHENTICATED', 'Not signed in'),
    Object.assign(new Error('Context changed'), { name: 'AbortError' })
  ])(
    'does not retry recovery writes after authentication or cancellation failure %s',
    async (failure) => {
      const f = recoveryFixture([notification('current')]);
      f.server.readError = failure;
      try {
        await f.state.recover();
        expect(f.reads()).toHaveLength(1);
        expect(f.state.unreadCount.value).toBe(1);
      } finally {
        f.state.dispose();
      }
    }
  );

  it.each([
    'target-switch',
    'inactive-view',
    'hidden-page',
    'unfocused-page',
    'account-switch',
    'logout'
  ] as const)(
    'does not issue recovery writes after %s while the snapshot is pending',
    async (change) => {
      const f = recoveryFixture([notification('current'), notification('other', 'session-2')]);
      let release!: (value: unknown) => void;
      f.request.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          })
      );
      try {
        const recovering = f.state.recover();
        if (change === 'target-switch')
          f.active.target = notification('other', 'session-2').target as SessionTarget;
        else if (change === 'inactive-view') f.active.target = undefined;
        else if (change === 'hidden-page') vi.stubGlobal('document', { visibilityState: 'hidden' });
        else if (change === 'unfocused-page')
          vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => false });
        else if (change === 'account-switch') f.username.value = 'another-account';
        else f.state.dispose();
        release({ notifications: f.server.entries });
        await recovering;
        expect(f.reads()).toHaveLength(0);
        expect(f.state.unreadCount.value).toBe(change === 'logout' ? 0 : 2);
      } finally {
        f.state.dispose();
      }
    }
  );

  it('does not retry a recovery write when its target changes during the failed write', async () => {
    const f = recoveryFixture([notification('current'), notification('other', 'session-2')]);
    f.server.readGate = async () => {
      f.active.target = notification('other', 'session-2').target as SessionTarget;
      throw new Error('Target changed');
    };
    try {
      await f.state.recover();
      expect(f.reads()).toHaveLength(1);
      expect(f.state.unreadCount.value).toBe(2);
    } finally {
      f.state.dispose();
    }
  });

  it('recovers the active Conversation without reading Workspace notifications', async () => {
    const current = conversationNotification('hosted');
    const f = recoveryFixture([current, notification('workspace')]);
    f.active.target = current.target as SessionTarget;
    try {
      await f.state.recover();
      expect(f.reads()[0]?.[0]).toBe('/api/notifications/conversation/read');
      expect(f.state.hasUnreadConversation('node-1', 'conversation-1')).toBe(false);
      expect(f.state.hasUnreadSession('node-1', 'workspace-1', 'session-1')).toBe(true);
      expect(f.state.unreadCount.value).toBe(1);
    } finally {
      f.state.dispose();
    }
  });

  it('does not post recovery reads when the active target has no unexpired unread notifications', async () => {
    const f = recoveryFixture([
      { ...notification('expired'), expiresAt: Date.now() - 1 },
      notification('other', 'session-2')
    ]);
    try {
      await f.state.recover();
      expect(f.reads()).toHaveLength(0);
      expect(f.state.unreadCount.value).toBe(1);
    } finally {
      f.state.dispose();
    }
  });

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

import {
  type SessionTarget,
  notification,
  conversationNotification,
  recoveryFixture
} from './support/workbench-notification-state-fixture.js';
import type { ServerNotification } from '@myagentroam/protocol';
import { describe, expect, it, vi } from 'vitest';
import { i18n } from '../../src/service/locale-preference-service';
import {
  createWorkbenchNotificationService,
  sweepExpiredNotificationIds,
  type WorkbenchNotification
} from '../../src/service/workbench-notification-service';
import { unreadLabelKey } from '../../src/util/notification-unread';
import { ApiError } from '../../src/util/api-error';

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
});

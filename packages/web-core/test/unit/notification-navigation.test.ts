import { ref } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceTarget } from '../../src/model/workbench.js';
import {
  createWorkbenchTargetNavigation,
  navigateWorkbenchNotification
} from '../../src/service/workbench-notification-navigation-service.js';
import type { WorkbenchNotification } from '../../src/service/workbench-notification-service.js';
import type { WorkbenchView } from '../../src/util/workbench-route.js';

function fixture() {
  const workspaceTarget = ref<WorkspaceTarget>();
  const activateWorkspace = vi.fn(async (target: WorkspaceTarget) => {
    workspaceTarget.value = { ...target };
    return true;
  });
  const synchronizeSessions = vi.fn<() => Promise<void>>(async () => {});
  const openSession = vi.fn(async () => undefined);
  const options = {
    workspaceTarget: () => workspaceTarget.value,
    activateWorkspace,
    hasSession: vi.fn(() => false),
    showNodes: vi.fn(),
    showConversations: vi.fn(),
    synchronizeSessions,
    openSession,
    openHostedConversation: vi.fn(async () => undefined)
  };
  return { workspaceTarget, activateWorkspace, synchronizeSessions, openSession, options };
}
const notification = {
  targetType: 'WORKSPACE_SESSION' as const,
  nodeId: 'node-2',
  workspaceId: 'workspace-2',
  sessionId: 'session-2'
};

describe('Workspace notification navigation', () => {
  it.each([
    'leave',
    'leave before a failed lookup',
    'leave and return',
    'open another target',
    'select from the session list'
  ])('discards a pending session lookup after users %s', async (action) => {
    const workspaceTarget = ref<WorkspaceTarget>({
      nodeId: 'node-2',
      workspaceId: 'workspace-2'
    });
    const view = ref<WorkbenchView>('automations');
    const selectSession = vi.fn<(sessionId: string) => Promise<void>>(async () => undefined);
    const notice = vi.fn();
    let paneRevision = 0;
    const syncStarted = Promise.withResolvers<void>();
    const syncFinished = Promise.withResolvers<void>();
    const navigation = createWorkbenchTargetNavigation({
      workspaceTarget,
      view,
      sessions: ref([]),
      selectView: (target) => {
        view.value = target;
      },
      applyWebUpdate: vi.fn(),
      closeMobileSidebar: vi.fn(),
      selectWorkspace: vi.fn(),
      syncWorkspaceSessions: vi.fn().mockImplementationOnce(() => {
        syncStarted.resolve();
        return syncFinished.promise;
      }),
      openHostedConversationTarget: vi.fn(),
      openLinkedSchedule: vi.fn(),
      discovery: { groupSelectionRevision: () => 0, selectGroup: vi.fn() },
      selection: () => ({
        currentNavigationRevision: () => paneRevision,
        hasAsideSession: () => false,
        openNavigatedSession: vi.fn(),
        selectSession
      }),
      onAsideRevealed: vi.fn(),
      notice
    });
    const pending = navigation.openSessionGroupTarget(notification);
    await syncStarted.promise;
    expect(view.value).toBe('nodes');
    if (action === 'open another target') {
      await navigation.openSessionGroupTarget({ ...notification, sessionId: 'new-session' });
    } else if (action === 'select from the session list') {
      paneRevision += 1;
      await selectSession('new-session');
    } else {
      view.value = 'automations';
      if (action === 'leave and return') view.value = 'nodes';
    }
    if (action === 'leave before a failed lookup') syncFinished.reject(new Error('Late lookup'));
    else syncFinished.resolve();
    await pending;
    expect(notice).not.toHaveBeenCalled();
    expect(selectSession.mock.calls.map(([sessionId]) => sessionId)).toEqual(
      action === 'open another target' || action === 'select from the session list'
        ? ['new-session']
        : []
    );
  });

  it('reveals the conversation for notifications and recent runs, but keeps task links in scheduling', async () => {
    const target = { nodeId: 'node-2', workspaceId: 'workspace-2' };
    const workspaceTarget = ref<WorkspaceTarget>(target);
    const openLinkedSchedule = vi.fn();
    const openNavigatedSession = vi.fn(async () => undefined);
    const selectSession = vi.fn(async () => undefined);
    const selectView = vi.fn();
    const navigation = createWorkbenchTargetNavigation({
      workspaceTarget,
      view: ref<WorkbenchView>('nodes'),
      sessions: ref([]),
      selectView,
      applyWebUpdate: vi.fn(),
      closeMobileSidebar: vi.fn(),
      selectWorkspace: vi.fn(),
      syncWorkspaceSessions: vi.fn(async () => undefined),
      openHostedConversationTarget: vi.fn(),
      openLinkedSchedule,
      discovery: { groupSelectionRevision: () => 0, selectGroup: vi.fn() },
      selection: () => ({
        currentNavigationRevision: () => 0,
        hasAsideSession: () => false,
        openNavigatedSession,
        selectSession
      }),
      onAsideRevealed: vi.fn(),
      notice: vi.fn()
    });
    const entry = {
      id: 'notification-1',
      source: 'server',
      kind: 'run',
      title: 'Run finished',
      message: 'Open conversation',
      createdAt: 1,
      updatedAt: 1,
      expiresAt: 100,
      read: false,
      target: notification
    } satisfies WorkbenchNotification;

    await navigation.openWorkbenchNotification(entry);
    await navigation.openWorkbenchNotification(entry);
    expect(selectView.mock.calls).toEqual([['nodes'], ['nodes']]);
    expect(selectView.mock.invocationCallOrder[0]).toBeLessThan(
      openNavigatedSession.mock.invocationCallOrder[0]!
    );
    expect(openNavigatedSession).toHaveBeenCalledTimes(2);

    await navigation.openRecentRun({
      ...target,
      workspaceName: 'Workspace',
      sessionId: notification.sessionId,
      sessionTitle: 'Build checks',
      userMessage: 'Run checks',
      runId: 'run-1',
      runner: 'codex',
      status: 'RUNNING',
      createdAt: 1,
      startedAt: 1,
      sortAt: 1,
      completedAt: null,
      updatedAt: 1,
      version: 1
    });
    expect(selectView).toHaveBeenNthCalledWith(3, 'nodes');
    expect(selectView.mock.invocationCallOrder[2]).toBeLessThan(
      selectSession.mock.invocationCallOrder[0]!
    );
    expect(selectSession).toHaveBeenCalledWith(notification.sessionId, expect.any(Function));
    expect(openNavigatedSession).toHaveBeenCalledTimes(2);
    expect(openLinkedSchedule).not.toHaveBeenCalled();

    const reference = { kind: 'occurrence', id: 'occurrence-1' } as const;
    await navigation.openWorkbenchNotification({
      ...entry,
      target: {
        ...target,
        targetType: 'SCHEDULED_TASK',
        taskId: 'task-1',
        taskName: 'Build checks',
        reference
      }
    });
    expect(openLinkedSchedule).toHaveBeenCalledExactlyOnceWith({
      ...target,
      id: 'task-1',
      reference
    });
    expect(selectView).toHaveBeenCalledTimes(3);
  });

  it('activates the target Workspace before synchronizing and opening its session', async () => {
    const f = fixture();
    const calls: string[] = [];
    f.activateWorkspace.mockImplementation(async (value) => {
      calls.push('workspace');
      f.workspaceTarget.value = { ...value };
      return true;
    });
    f.synchronizeSessions.mockImplementation(async () => {
      calls.push('sessions');
    });
    f.openSession.mockImplementation(async () => {
      calls.push('open');
    });
    await navigateWorkbenchNotification(notification, f.options);
    expect(calls).toEqual(['workspace', 'sessions', 'open']);
    expect(f.activateWorkspace).toHaveBeenCalledWith({
      nodeId: 'node-2',
      workspaceId: 'workspace-2'
    });
  });
  it('opens an already cached session without synchronizing', async () => {
    const f = fixture();
    f.options.hasSession.mockReturnValue(true);
    await navigateWorkbenchNotification(notification, f.options);
    expect(f.synchronizeSessions).not.toHaveBeenCalled();
    expect(f.openSession).toHaveBeenCalledWith('session-2');
  });
  it('does not read sessions when activation fails', async () => {
    const f = fixture();
    f.activateWorkspace.mockResolvedValue(false);
    await expect(navigateWorkbenchNotification(notification, f.options)).rejects.toThrow(
      'NOTIFICATION_TARGET_NOT_SELECTED'
    );
    expect(f.synchronizeSessions).not.toHaveBeenCalled();
  });
  it('does not open an old notification session after A to B to A', async () => {
    const f = fixture();
    let finish!: () => void;
    f.synchronizeSessions.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    const navigation = navigateWorkbenchNotification(notification, f.options);
    await Promise.resolve();
    f.workspaceTarget.value = { nodeId: 'node-1', workspaceId: 'workspace-1' };
    f.workspaceTarget.value = { nodeId: 'node-2', workspaceId: 'workspace-2' };
    finish();
    await navigation;
    expect(f.openSession).not.toHaveBeenCalled();
  });
  it('never creates a host-only foreground selection for incomplete targets', async () => {
    const f = fixture();
    await navigateWorkbenchNotification(
      { targetType: 'WORKSPACE_SESSION', nodeId: 'node-2' } as never,
      f.options
    );
    expect(f.workspaceTarget.value).toBeUndefined();
    expect(f.activateWorkspace).not.toHaveBeenCalled();
  });
  it('keeps hosted-conversation navigation independent', async () => {
    const f = fixture();
    await navigateWorkbenchNotification(
      {
        targetType: 'HOSTED_CONVERSATION',
        nodeId: 'node-2',
        conversationId: 'conversation-2',
        conversationName: 'Research'
      },
      f.options
    );
    expect(f.options.showConversations).toHaveBeenCalledOnce();
    expect(f.options.openHostedConversation).toHaveBeenCalledWith('node-2', 'conversation-2');
    expect(f.activateWorkspace).not.toHaveBeenCalled();
  });
});

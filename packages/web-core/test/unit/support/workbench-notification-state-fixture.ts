import type { ServerNotification } from '@myagentroam/protocol';
import { afterEach, vi } from 'vitest';
import {
  createWorkbenchNotificationService,
  type NotificationTarget,
  type RecentRun,
  type WorkbenchNotification
} from '../../../src/service/workbench-notification-service';

export type SessionTarget = Exclude<NotificationTarget, { targetType: 'SCHEDULED_TASK' }>;
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

export function notification(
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

export function conversationNotification(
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

export function recoveryFixture(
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

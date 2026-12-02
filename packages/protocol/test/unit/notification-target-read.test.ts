import { describe, expect, it } from 'vitest';
import {
  NOTIFICATION_TARGET_READ_ID_LIMIT,
  notificationTargetReadSchema,
  serverNotificationSchema
} from '../../src/workbench-notification.js';

describe.each([
  {
    type: 'notification.session-read',
    nodeId: 'node',
    workspaceId: 'workspace',
    sessionId: 'session'
  },
  { type: 'notification.conversation-read', nodeId: 'node', conversationId: 'conversation' }
])('target read contract: $type', (target) => {
  it('requires explicit notification IDs instead of timestamp-based coverage', () => {
    expect(notificationTargetReadSchema.safeParse({ ...target, readAt: 200 }).success).toBe(false);
    expect(
      notificationTargetReadSchema.safeParse({
        ...target,
        readAt: 200,
        notificationIds: ['covered']
      }).success
    ).toBe(true);
  });

  it('bounds the confirmation payload', () => {
    const notificationIds = Array.from(
      { length: NOTIFICATION_TARGET_READ_ID_LIMIT },
      (_, i) => `id-${i}`
    );
    expect(
      notificationTargetReadSchema.safeParse({ ...target, readAt: 200, notificationIds }).success
    ).toBe(true);
    notificationIds.push('overflow');
    expect(
      notificationTargetReadSchema.safeParse({ ...target, readAt: 200, notificationIds }).success
    ).toBe(false);
  });
});

describe('workbench Agent notification labels', () => {
  const notification = {
    id: 'notification-1',
    kind: 'agent',
    title: 'MyAgentRoam',
    message: 'Done',
    createdAt: 1,
    updatedAt: 1,
    expiresAt: 10,
    read: false,
    target: {
      targetType: 'WORKSPACE_SESSION',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: 'session-1'
    }
  } as const;

  it('accepts either supported label and keeps unlabeled history valid', () => {
    expect(serverNotificationSchema.parse(notification)).toEqual(notification);
    for (const label of ['review_requested', 'urgent'])
      expect(serverNotificationSchema.parse({ ...notification, label })).toMatchObject({ label });
  });

  it('rejects unsupported labels and labels on other notification kinds', () => {
    expect(serverNotificationSchema.safeParse({ ...notification, label: 'other' }).success).toBe(
      false
    );
    expect(
      serverNotificationSchema.safeParse({ ...notification, kind: 'run', label: 'urgent' }).success
    ).toBe(false);
  });
});

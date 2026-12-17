import { it, expect, vi } from 'vitest';
import { workWakeSchema, type ServerNotification } from '@myagentroam/protocol';
import {
  assertNotificationAction,
  dispatchPersonalNotification
} from '../../src/personal-agent-notification.js';
const target = { nodeId: 'pa', conversationId: 'chat', autoRevision: 2, revision: 1 };
const work = { nodeId: 'work', workspaceId: 'w', sessionId: 's' };
const note: ServerNotification = {
  target: { ...work, targetType: 'WORKSPACE_SESSION', sessionGroup: 'MAIN' },
  id: 'notification',
  kind: 'approval',
  createdAt: 2,
  updatedAt: 2,
  expiresAt: Date.now() + 60000,
  title: 'title',
  message: 'Do not copy this',
  read: false
};
const context = {
  sessionGroup: 'MAIN' as const,
  runId: 'run',
  attention: {
    kind: 'approval' as const,
    userId: 3,
    workspaceId: 'w',
    sessionId: 's',
    id: 'a',
    runId: 'run'
  }
};
it('only authorizes handling for this original request, not a similarly named operation', async () => {
  const deliver = vi.fn().mockResolvedValue(true);
  expect(await dispatchPersonalNotification(3, note, context, async () => target, deliver)).toBe(
    true
  );
  const event = deliver.mock.calls[0]![0];
  expect(event.prompt).not.toContain(note.message);
  const wake = workWakeSchema.parse({ ...event.wake, unknown: true });
  expect(wake).not.toHaveProperty('unknown');
  expect(workWakeSchema.safeParse({ ...event.wake, autoRevision: 'bad' }).success).toBe(false);
  if (wake.kind !== 'notification') throw Error('missing provenance');
  expect(() =>
    assertNotificationAction(wake, {
      action: 'terminal',
      target: { nodeId: 'work', rows: 24, cols: 80, command: 'pwd' }
    })
  ).toThrow('RESOURCE_ACCESS_DENIED');
  const approve = {
    action: 'approval.decide' as const,
    ...work,
    runId: 'run',
    approvalId: 'a',
    decision: 'approve' as const
  };
  expect(() => assertNotificationAction(wake, approve)).not.toThrow();
  for (const extra of [
    { approvalId: 'b' },
    { sessionId: 'other' },
    { runId: 'new' },
    { nodeId: 'other' }
  ])
    expect(() => assertNotificationAction(wake, { ...approve, ...extra })).toThrow(
      'RESOURCE_ACCESS_DENIED'
    );
  expect(() => assertNotificationAction(wake, { action: 'stop', ...work, runId: 'run' })).toThrow();
});
it('never wakes on missing targets, own events, subagents or unlabelled text', async () => {
  const deliver = vi.fn().mockResolvedValue(true);
  const handle = (n: ServerNotification) =>
    dispatchPersonalNotification(3, n, context, async () => target, deliver);
  await handle({
    ...note,
    target: { ...work, targetType: 'WORKSPACE_SESSION', sessionGroup: 'CHILD' }
  });
  await handle({ ...note, kind: 'agent', message: 'urgent' });
  await handle({
    ...note,
    kind: 'agent',
    label: 'urgent',
    target: { ...target, conversationName: 'Me', targetType: 'CONVERSATION' }
  });
  await dispatchPersonalNotification(3, note, context, async () => undefined, deliver);
  await dispatchPersonalNotification(3, note, { runId: 'run' }, async () => target, deliver);
  await dispatchPersonalNotification(
    3,
    { ...note, kind: 'agent', label: 'urgent' },
    { runId: 'run' },
    async () => target,
    deliver
  );
  expect(deliver).not.toHaveBeenCalled();
  for (const label of ['urgent', 'review_requested'] as const)
    await handle({ ...note, kind: 'agent', label });
  expect(deliver).toHaveBeenCalledTimes(2);
  expect(deliver.mock.calls[0]![0].wake.attention).toBeUndefined();
});

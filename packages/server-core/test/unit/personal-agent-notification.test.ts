import { NodeRequestError } from '../../src/node-request-error.js';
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

it.each([
  'ready',
  'resolved',
  'disabled',
  'timeout',
  'busy',
  'urgent',
  'stopped',
  'short'
] as const)('limits busy retries to the original live notification: %s', async (mode) => {
  vi.useFakeTimers();
  try {
    const binding = vi
      .fn()
      .mockResolvedValueOnce(target)
      .mockResolvedValue(mode === 'disabled' ? { ...target, autoRevision: 4 } : target);
    const busy = new NodeRequestError(
      { error: 'CONVERSATION_RUN_ACTIVE', message: 'Busy' },
      'id',
      mode === 'timeout' ? 'transport' : 'node'
    );
    const deliver = vi.fn().mockRejectedValueOnce(busy);
    if (mode === 'busy') deliver.mockRejectedValue(busy);
    else deliver.mockResolvedValue(true);
    const current = vi.fn(async () => mode !== 'resolved');
    const stop = new AbortController();
    const deadline = Date.now() + 15000;
    const pending = dispatchPersonalNotification(
      3,
      mode === 'urgent' ? { ...note, kind: 'agent', label: 'urgent' } : note,
      {
        ...(mode === 'urgent' ? { sessionGroup: 'MAIN' as const, runId: 'run' } : context),
        ...(mode === 'short' || mode === 'urgent' ? {} : { previewDeadline: Date.now() + 15000 }),
        canRetry: current,
        signal: stop.signal
      },
      binding,
      deliver
    ).catch(() => false);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledOnce();
    if (mode === 'stopped') stop.abort();
    await vi.advanceTimersByTimeAsync(15000);
    const accepted = mode === 'ready' || mode === 'urgent';
    expect(await pending).toBe(accepted);
    if (accepted || mode === 'busy') {
      expect(deliver.mock.calls.length).toBeGreaterThan(1);
      expect(deliver.mock.calls[1]![0].wake).toEqual(deliver.mock.calls[0]![0].wake);
      for (const [message] of deliver.mock.calls) expect(message.expiresAt).toBe(deadline);
    } else expect(deliver).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['read', 'expired', 'stopped'] as const)(
  'skips stale initial admission: %s',
  async (mode) => {
    vi.useFakeTimers();
    try {
      const stop = new AbortController();
      const deliver = vi.fn().mockResolvedValue(true);
      const event = dispatchPersonalNotification(
        3,
        { ...note, read: mode === 'read' },
        { ...context, signal: stop.signal, previewDeadline: Date.now() + 15000 },
        async () => {
          if (mode === 'expired') vi.setSystemTime(Date.now() + 15001);
          if (mode === 'stopped') stop.abort();
          return target;
        },
        deliver
      );
      expect(await event).toBe(false);
      expect(deliver).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  }
);

it('caps immediate approval admission at the original expiry without deferring reminders', async () => {
  const deliver = vi.fn().mockResolvedValue(true);
  const expiry = Date.now() + 5000;
  await dispatchPersonalNotification(
    3,
    note,
    { ...context, attentionExpiresAt: expiry },
    async () => target,
    deliver
  );
  expect(deliver.mock.calls[0]![0].expiresAt).toBe(expiry);
  await dispatchPersonalNotification(
    3,
    note,
    { ...context, attentionExpiresAt: Date.now() - 1 },
    async () => target,
    deliver
  );
  expect(deliver).toHaveBeenCalledOnce();
});

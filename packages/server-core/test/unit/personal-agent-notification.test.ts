import { InboundChannel } from '../../src/inbound-channel.js';
import { NodeRequestError } from '../../src/node-request-error.js';
import { afterEach, it, expect, vi } from 'vitest';
import type { ServerNotification } from '@myagentroam/protocol';
import { workEvent } from '../../src/personal-agent-notification.js';
import { PersonalAgentWake } from '../../src/personal-agent-wake.js';
import { prepareConversationMessageContext } from '../../src/conversation-context.js';
vi.mock('../../src/conversation-context.js', () => ({
  prepareConversationMessageContext: vi.fn()
}));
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
afterEach(() => vi.useRealTimers());
const busy = new NodeRequestError(
  { error: 'CONVERSATION_RUN_ACTIVE', message: 'Busy' },
  'req',
  'node'
);
const flush = () => vi.advanceTimersByTimeAsync(0);
function fixture() {
  vi.useFakeTimers();
  vi.mocked(prepareConversationMessageContext).mockImplementation(
    async () =>
      ({
        available: true,
        templateId: 't',
        preparedExecution: { dispatchHints: { personalAgentRevision: 1 } }
      }) as never
  );
  const send = vi.fn().mockResolvedValue({ run: { id: 'r' } });
  const access = {
    binding: vi.fn().mockResolvedValue(target),
    pending: vi.fn().mockResolvedValue(true),
    authorized: vi.fn().mockResolvedValue(true),
    report: vi.fn()
  };
  const wake = new PersonalAgentWake(
    {} as never,
    new InboundChannel({
      conversations: { nodeControl: { requestConversationNode: send } } as never
    }),
    undefined,
    vi.fn(),
    access
  );
  const notify = (id: string, kind: 'approval' | 'user-input' = 'approval') =>
    wake.notify(
      workEvent(
        3,
        {
          ...note,
          kind,
          read: true,
          target: { ...work, targetType: 'WORKSPACE_SESSION', sessionGroup: 'MAIN', nodeId: id }
        },
        { ...context, attention: { ...context.attention, id, kind }, previewDeadline: 1 }
      )!,
      target
    );
  const idle = () => wake.idle(3, 'pa', 'chat');
  return { wake, notify, idle, send, access };
}
it('drains three sources serially across idle transitions, ignoring read state and inbox deadlines', async () => {
  const { notify, idle, send, wake } = fixture();
  send
    .mockResolvedValueOnce({ run: { id: 'a' } })
    .mockRejectedValueOnce(busy)
    .mockRejectedValueOnce(busy);
  notify('a');
  notify('b', 'user-input');
  notify('b', 'user-input');
  notify('c');
  await flush();
  expect(send).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(120000);
  wake.idle(3, 'pa', 'other');
  await flush();
  expect(send).toHaveBeenCalledTimes(3);
  idle();
  await flush();
  expect(send).toHaveBeenCalledTimes(4);
  idle();
  await flush();
  idle();
  await flush();
  expect(send).toHaveBeenCalledTimes(5);
  const messages = send.mock.calls.map((c) => c[2]);
  expect(messages[3]).toEqual(messages[1]);
  expect(messages[4]).toEqual(messages[2]);
  expect(messages[0].prompt).not.toContain(note.message);
  expect(send.mock.calls[0]![3].preparedExecution.dispatchHints).toEqual({
    personalAgentRevision: 1,
    queueSource: { kind: 'approval', nodeId: 'a' }
  });
});
it('latches idle during admission and never retries ambiguous writes', async () => {
  const { notify, idle, send } = fixture();
  const gate = Promise.withResolvers<never>();
  send
    .mockReturnValueOnce(gate.promise)
    .mockRejectedValueOnce(
      new NodeRequestError({ error: 'CONVERSATION_RUN_ACTIVE', message: 'Busy' }, 'lost')
    );
  notify('a');
  await flush();
  idle();
  gate.reject(busy);
  await flush();
  idle();
  await flush();
  expect(send).toHaveBeenCalledTimes(2);
});
it('skips resolved requests without blocking later work', async () => {
  const { notify, idle, send, access } = fixture();
  send.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
  notify('b');
  notify('c');
  await flush();
  access.pending.mockResolvedValueOnce(false);
  idle();
  await flush();
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[2]![2].prompt).toContain('"nodeId":"c"');
});
it.each(['disabled', 'rebound', 'revoked', 'expired', 'unknown', 'closed', 'reenabled'])(
  'drops backlog: %s',
  async (mode) => {
    const { wake, idle, send, access } = fixture();
    send.mockRejectedValueOnce(busy);
    wake.notify(workEvent(3, note, { ...context, attentionExpiresAt: Date.now() + 500 })!, target);
    await flush();
    if (mode === 'disabled') access.binding.mockResolvedValue(undefined);
    if (mode === 'reenabled') access.binding.mockResolvedValue({ ...target, autoRevision: 4 });
    if (mode === 'rebound') access.binding.mockResolvedValue({ ...target, revision: 5 });
    if (mode === 'revoked') access.authorized.mockResolvedValue(false);
    if (mode === 'unknown') access.pending.mockResolvedValue(undefined);
    if (mode === 'expired') await vi.advanceTimersByTimeAsync(501);
    if (mode === 'closed') wake.close();
    idle();
    await flush();
    expect(send).toHaveBeenCalledOnce();
  }
);
it.each(['urgent', 'review_requested'] as const)(
  'limits %s retries to a short window and cancels on close',
  async (label) => {
    const { wake, send } = fixture();
    send.mockRejectedValue(busy);
    const event = workEvent(3, { ...note, kind: 'agent', label }, context)!;
    wake.notify(event, target);
    await vi.advanceTimersByTimeAsync(15000);
    expect(send).toHaveBeenCalledTimes(5);
    expect(vi.getTimerCount()).toBe(0);
    wake.notify({ ...event, expiresAt: Date.now() + 15000 }, target);
    await flush();
    wake.close();
    expect(vi.getTimerCount()).toBe(0);
  }
);
it('excludes unclassified or child sessions, ordinary notices, mismatches and self events', async () => {
  const { wake, send } = fixture();
  const urgent = { ...note, kind: 'agent' as const, label: 'urgent' as const };
  expect(workEvent(3, urgent, { runId: 'run' })).toBeUndefined();
  expect(workEvent(3, urgent, { ...context, sessionGroup: 'CHILD' })).toBeUndefined();
  expect(workEvent(3, { ...note, kind: 'agent' }, context)).toBeUndefined();
  expect(workEvent(4, note, context)).toBeUndefined();
  wake.notify(
    workEvent(
      3,
      {
        ...urgent,
        target: {
          targetType: 'CONVERSATION',
          nodeId: 'pa',
          conversationId: 'chat',
          conversationName: 'Chat'
        }
      },
      context
    )!,
    target
  );
  await flush();
  expect(send).not.toHaveBeenCalled();
});
it('does not revive a revoked source after a later grant', async () => {
  const { notify, send, wake, idle, access } = fixture();
  send.mockRejectedValue(busy);
  notify('work');
  await flush();
  access.authorized.mockResolvedValueOnce(false);
  await wake.revalidate({ nodeId: 'work', workspaceId: 'w' });
  idle();
  await flush();
  expect(send).toHaveBeenCalledOnce();
});
it('does not treat a preparation failure as a busy admission', async () => {
  const { notify, send, idle } = fixture();
  vi.mocked(prepareConversationMessageContext).mockRejectedValueOnce(busy);
  notify('work');
  await flush();
  idle();
  await flush();
  expect(send).not.toHaveBeenCalled();
});
it('bounds pending references per user', async () => {
  const { notify, send, wake } = fixture();
  send.mockRejectedValue(busy);
  for (let i = 0; i < 40; i++) notify(String(i));
  await flush();
  expect(send).toHaveBeenCalledTimes(32);
  wake.close();
});

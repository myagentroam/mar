import type {
  NotificationAttentionRequest,
  PushDeliveryResult,
  ServerNotification
} from '@myagentroam/protocol';
import { describe, expect, it, vi } from 'vitest';
import { NotificationDeliveryService } from '../../src/notification-delivery-service.js';

const agent: ServerNotification = {
  id: 'notice',
  kind: 'agent',
  title: 'Ready',
  message: 'Done',
  read: false,
  createdAt: 1,
  updatedAt: 1,
  expiresAt: 2,
  target: {
    targetType: 'WORKSPACE_SESSION',
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    sessionId: 'session-1',
    sessionName: 'Session'
  }
};
const runId = 'run-1';
const userId = 7;
function fixture() {
  const state = {
    online: false,
    email: false,
    push: false,
    eligible: true,
    pending: true,
    authorized: true
  };
  const preferences = { read: vi.fn(async () => ({ email: state.email, push: state.push })) };
  const pending = vi.fn(
    async (_node: string, _request: NotificationAttentionRequest) => state.pending
  );
  const push = {
    enqueue: vi.fn(
      (
        _userId: number,
        _id: string,
        _authorize: () => Promise<boolean>,
        _settle: (result: PushDeliveryResult) => void
      ) => 'queued' as const
    )
  };
  const mail = {
    send: vi.fn(
      async (
        _userId: number,
        _runId: string,
        _notification: ServerNotification,
        _authorize: () => Promise<boolean>
      ) => true
    )
  };
  const report = vi.fn();
  const audit = vi.fn();
  const service = new NotificationDeliveryService({
    online: () => state.online,
    preferences,
    pending,
    mail,
    push,
    report,
    audit: { audit },
    notifications: {
      resolveExternalDelivery: vi.fn(async () =>
        state.eligible
          ? { notification: agent, account: 'alice', locale: 'en-US' as const }
          : undefined
      )
    }
  });
  const announce = (notice = agent, attention?: NotificationAttentionRequest) =>
    service.created(userId, notice, async () => state.authorized, {
      runId,
      ...(attention && { attention })
    });
  return { state, preferences, pending, push, mail, report, audit, service, announce };
}

describe('account delivery policy', () => {
  it('defaults to in-app, ignores out-of-scope events, and never queues on transition to offline', async () => {
    const f = fixture();
    f.announce();
    await Promise.resolve();
    expect(f.preferences.read).toHaveBeenCalledOnce();
    f.state.email = true;
    f.state.online = true;
    f.announce();
    f.state.online = false;
    f.announce({ ...agent, kind: 'approval' });
    await f.service.close();
    expect(f.preferences.read).toHaveBeenCalledOnce();
    expect(f.mail.send).not.toHaveBeenCalled();
    expect(f.push.enqueue).not.toHaveBeenCalled();
  });

  it('preserves configured Push for existing non-interactive kinds without expanding email', async () => {
    const f = fixture();
    f.state.email = true;
    f.announce({ ...agent, kind: 'run' });
    await f.preferences.read.mock.results[0]!.value;
    expect(f.push.enqueue).not.toHaveBeenCalled();
    expect(f.mail.send).not.toHaveBeenCalled();
    f.state.email = false;
    f.state.push = true;
    f.announce({ ...agent, kind: 'run' });
    await vi.waitFor(() => expect(f.push.enqueue).toHaveBeenCalledOnce());
    expect(f.mail.send).not.toHaveBeenCalled();
    await f.service.close();
  });

  it.each(['approval', 'user-input'] as const)(
    'validates the live %s, current preference, and online state before outbox delivery',
    async (kind) => {
      const f = fixture();
      const attention = {
        kind,
        id: 'request-1',
        runId,
        userId,
        workspaceId: 'workspace-1',
        sessionId: 'session-1'
      };
      for (const channel of ['email', 'push'] as const) {
        f.state[channel] = true;
        f.announce({ ...agent, kind }, attention);
        await vi.waitFor(() =>
          expect(channel === 'email' ? f.mail.send : f.push.enqueue).toHaveBeenCalledOnce()
        );
        const guard =
          channel === 'email' ? f.mail.send.mock.calls[0]![3] : f.push.enqueue.mock.calls[0]![2];
        expect(await guard()).toBe(true);
        expect(f.pending).toHaveBeenCalledWith('node-1', attention);
        f.state.pending = false;
        expect(await guard()).toBe(false);
        f.state.pending = true;
        if (channel === 'email') {
          f.state.eligible = false;
          expect(await guard()).toBe(false);
          f.state.eligible = true;
        }
        f.state.online = true;
        expect(await guard()).toBe(false);
        f.state.online = false;
        f.state.authorized = false;
        expect(await guard()).toBe(false);
        f.state.authorized = true;
        f.state[channel] = false;
        expect(await guard()).toBe(false);
      }
      await f.service.close();
    }
  );

  it.each(['email', 'push'] as const)(
    'suppresses queued %s when the channel changes during the pending approval check',
    async (channel) => {
      const f = fixture();
      f.state[channel] = true;
      f.announce(
        { ...agent, kind: 'approval' },
        {
          kind: 'approval',
          id: 'request-1',
          runId,
          userId,
          workspaceId: 'workspace-1',
          sessionId: 'session-1'
        }
      );
      await vi.waitFor(() =>
        expect(channel === 'email' ? f.mail.send : f.push.enqueue).toHaveBeenCalledOnce()
      );
      const guard =
        channel === 'email' ? f.mail.send.mock.calls[0]![3] : f.push.enqueue.mock.calls[0]![2];
      const checking = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<boolean>();
      f.pending.mockImplementationOnce(() => {
        checking.resolve();
        return pending.promise;
      });
      const decision = guard();
      await checking.promise;
      f.state[channel] = false;
      f.state[channel === 'email' ? 'push' : 'email'] = true;
      pending.resolve(true);
      expect(await decision).toBe(false);
      expect(channel === 'email' ? f.push.enqueue : f.mail.send).not.toHaveBeenCalled();
      await f.service.close();
    }
  );

  it('bounds email backlog, leaves Push independent, and drains in-flight email before close', async () => {
    const f = fixture();
    f.state.email = true;
    const gate = Promise.withResolvers<boolean>();
    f.mail.send.mockReturnValue(gate.promise);
    for (let i = 0; i < 128; i++) f.announce({ ...agent, id: `notice-${i}` });
    await vi.waitFor(() => expect(f.mail.send).toHaveBeenCalledOnce());
    f.announce({ ...agent, id: 'overflow' });
    await vi.waitFor(() =>
      expect(f.report).toHaveBeenCalledWith('email', 'NOTIFICATION_DELIVERY_QUEUE_FULL')
    );
    expect(f.push.enqueue).not.toHaveBeenCalled();
    f.state.email = false;
    f.state.push = true;
    f.announce({ ...agent, id: 'after-channel-switch' });
    await vi.waitFor(() => expect(f.push.enqueue).toHaveBeenCalledOnce());
    const closed = vi.fn();
    const closing = f.service.close().then(closed);
    await Promise.resolve();
    expect(closed).not.toHaveBeenCalled();
    gate.resolve(true);
    await closing;
    expect(f.mail.send).toHaveBeenCalledOnce();
  });

  it('audits only safe channel outcomes, independently of notification submission', async () => {
    const f = fixture();
    f.state.email = true;
    f.mail.send.mockRejectedValueOnce(new Error('MAIL_DELIVERY_UNCERTAIN'));
    f.announce();
    await vi.waitFor(() => expect(f.audit).toHaveBeenCalledOnce());
    expect(f.audit).toHaveBeenCalledWith({
      eventType: 'notification.delivery.completed',
      actorUserId: userId,
      authenticationMethod: 'SYSTEM',
      targetType: 'NOTIFICATION',
      targetId: agent.id,
      result: 'FAILED',
      errorCode: 'MAIL_DELIVERY_UNCERTAIN',
      metadata: JSON.stringify({ notificationChannel: 'email', notificationOutcome: 'uncertain' })
    });
    f.state.email = false;
    f.state.push = true;
    f.announce();
    await vi.waitFor(() => expect(f.push.enqueue).toHaveBeenCalledOnce());
    f.push.enqueue.mock.calls[0]![3]({
      status: 'accepted',
      eligible: 1,
      attempted: 1,
      accepted: 1,
      skipped: 0,
      failed: 0,
      uncertain: 0
    });
    expect(f.audit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        result: 'SUCCESS',
        metadata: JSON.stringify({ notificationChannel: 'push', notificationOutcome: 'accepted' })
      })
    );
    await f.service.close();
  });
});

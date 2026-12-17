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
const attention = (kind: 'approval' | 'user-input'): NotificationAttentionRequest => ({
  kind,
  id: 'request-1',
  runId,
  userId,
  workspaceId: 'workspace-1',
  sessionId: 'session-1'
});
const attentionNotification = (
  kind: 'approval' | 'user-input',
  sessionGroup: 'MAIN' | 'CHILD' = 'MAIN'
): ServerNotification => ({
  id: agent.id,
  kind,
  title: agent.title,
  message: agent.message,
  read: agent.read,
  createdAt: agent.createdAt,
  updatedAt: agent.updatedAt,
  expiresAt: agent.expiresAt,
  target: {
    targetType: 'WORKSPACE_SESSION',
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    sessionId: 'session-1',
    sessionName: 'Session',
    sessionGroup
  }
});
function fixture() {
  const state = {
    online: false,
    email: false,
    push: false,
    eligible: true,
    current: attentionNotification('user-input'),
    pending: true as boolean | undefined,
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
  const preview = vi.fn();
  const status = { record: vi.fn(), gauge: vi.fn() };
  const service = new NotificationDeliveryService({
    online: () => state.online,
    preferences,
    pending,
    preview,
    mail,
    push,
    report,
    status,
    audit: { audit },
    notifications: {
      resolveExternalDelivery: vi.fn(async () =>
        state.eligible
          ? { notification: state.current, account: 'alice', locale: 'en-US' as const }
          : undefined
      )
    }
  });
  const announce = (
    notice = agent,
    attentionRequest?: NotificationAttentionRequest,
    defer = false
  ) =>
    service.created(userId, notice, async () => state.authorized, {
      runId,
      ...(attentionRequest && { attention: attentionRequest }),
      ...(defer && { sessionGroup: 'MAIN' as const, previewDeadline: Date.now() + 15_000 })
    });
  return {
    state,
    preferences,
    pending,
    push,
    mail,
    report,
    status,
    audit,
    preview,
    service,
    announce
  };
}

describe('account delivery policy', () => {
  it('records each Push transport settlement once', async () => {
    const f = fixture();
    f.state.push = true;
    f.state.current = attentionNotification('approval');
    f.announce(attentionNotification('approval'), attention('approval'));
    await vi.waitFor(() => expect(f.push.enqueue).toHaveBeenCalledOnce());
    const settle = f.push.enqueue.mock.calls[0]![3];
    settle({
      status: 'partial',
      eligible: 2,
      attempted: 2,
      accepted: 1,
      skipped: 0,
      failed: 1,
      uncertain: 0
    });
    expect(f.status.record).toHaveBeenCalledOnce();
    expect(f.status.record).toHaveBeenCalledWith(
      'push',
      'partial',
      'NOTIFICATION_PUSH_PARTIAL',
      expect.any(Number)
    );
    await f.service.close();
  });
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

  it('does not replay an uncertain push enqueue or show the preview twice', async () => {
    const f = fixture();
    f.state.push = true;
    vi.useFakeTimers();
    f.push.enqueue.mockImplementationOnce(() => {
      throw new Error('lost response');
    });
    f.announce(attentionNotification('approval'), attention('approval'), true);
    await vi.advanceTimersByTimeAsync(15000);
    await vi.waitFor(() =>
      expect(f.report).toHaveBeenCalledWith('policy', 'NOTIFICATION_DELIVERY_FAILED')
    );
    await f.service.close();
    expect(f.push.enqueue).toHaveBeenCalledOnce();
    expect(f.preview).toHaveBeenCalledOnce();
  });
  it.each(['waiting', 'probe', 'release'])(
    'cancels deferred timers during shutdown: %s',
    async (phase) => {
      vi.useFakeTimers();
      const f = fixture();
      const stalled = new Promise<boolean>(() => undefined);
      if (phase === 'probe') f.pending.mockReturnValueOnce(stalled);
      f.announce(attentionNotification('approval'), attention('approval'), true);
      await vi.advanceTimersByTimeAsync(phase === 'probe' || phase === 'release' ? 14100 : 100);
      const closed = vi.fn();
      const done = f.service.close().then(closed);
      await vi.advanceTimersByTimeAsync(0);
      expect(closed).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      expect(f.preview).not.toHaveBeenCalled();
      await done;
    }
  );
  it('uses an independent 15-second reminder window and suppresses a resolved request', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const f = fixture();
    f.state.email = true;
    f.pending.mockResolvedValueOnce(true);
    f.announce(attentionNotification('approval'), attention('approval'), true);

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(12_000);
    await vi.advanceTimersByTimeAsync(1999);
    expect(f.pending).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.pending).toHaveBeenCalledOnce();
    expect(f.preview).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(999);
    expect(f.preview).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.preview).toHaveBeenCalledWith(userId, {
      type: 'notification.preview',
      notificationId: 'notice',
      disposition: 'show'
    });
    expect(f.mail.send).toHaveBeenCalledOnce();
    await f.service.close();

    const resolved = fixture();
    resolved.state.email = true;
    resolved.pending.mockResolvedValueOnce(false);
    resolved.announce(attentionNotification('approval'), attention('approval'), true);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(resolved.preview).toHaveBeenCalledWith(userId, {
      type: 'notification.preview',
      notificationId: 'notice',
      disposition: 'suppress'
    });
    expect(resolved.pending).toHaveBeenCalledOnce();
    expect(resolved.mail.send).not.toHaveBeenCalled();
    await resolved.service.close();
  });

  it('shows previews on unknown status without authorizing external delivery', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.state.pending = undefined;
    f.state.email = true;
    f.announce(attentionNotification('user-input'), attention('user-input'), true);
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.preview).toHaveBeenCalledWith(
      userId,
      expect.objectContaining({ disposition: 'show' })
    );
    expect(await f.mail.send.mock.calls[0]![3]()).toBe(false);
    await f.service.close();
  });
  it('releases a reminder on deadline when the pending probe stalls', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const f = fixture();
    f.state.email = true;
    f.pending.mockReturnValueOnce(new Promise<boolean>(() => undefined));
    f.announce(attentionNotification('user-input'), attention('user-input'), true);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.preview).toHaveBeenCalledWith(userId, {
      type: 'notification.preview',
      notificationId: 'notice',
      disposition: 'show'
    });
    expect(f.mail.send).toHaveBeenCalledOnce();
    await f.service.close();
  });

  it.each(['urgent', 'review_requested'] as const)(
    'shows %s without waiting and never waits for child sessions',
    async (label) => {
      const f = fixture();
      f.state.email = true;
      f.service.created(
        userId,
        { ...agent, label, target: attentionNotification('approval').target },
        async () => true,
        { runId, sessionGroup: 'MAIN' }
      );
      await Promise.resolve();
      await vi.waitFor(() => expect(f.mail.send).toHaveBeenCalledOnce());

      const child = fixture();
      child.state.email = true;
      child.announce(attentionNotification('approval', 'CHILD'), attention('approval'));
      await vi.waitFor(() => expect(child.mail.send).toHaveBeenCalledOnce());
      expect(child.pending).not.toHaveBeenCalled();
      expect(child.preview).not.toHaveBeenCalled();
      await f.service.close();
      await child.service.close();
    }
  );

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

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
  const autoHandle = vi.fn<
    import('../../src/notification-delivery-service.js').AutoHandleNotification
  >(async () => false);
  const preview = vi.fn();
  const service = new NotificationDeliveryService({
    online: () => state.online,
    preferences,
    pending,
    autoHandle,
    preview,
    mail,
    push,
    report,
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
    audit,
    autoHandle,
    preview,
    service,
    announce
  };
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

  it('rechecks unread state, permission and pending status before retrying busy admission', async () => {
    const f = fixture();
    f.state.online = true;
    f.announce(attentionNotification('user-input'), attention('user-input'), true);
    await vi.waitFor(() => expect(f.autoHandle).toHaveBeenCalledOnce());
    const { canRetry, signal } = f.autoHandle.mock.calls[0]![2];
    expect(await canRetry!()).toBe(true);
    f.state.pending = false;
    expect(await canRetry!()).toBe(false);
    f.state.pending = true;
    f.state.eligible = false;
    expect(await canRetry!()).toBe(false);
    f.state.eligible = true;
    f.state.authorized = false;
    expect(await canRetry!()).toBe(false);
    await f.service.close();
    expect(signal?.aborted).toBe(true);
  });
  it('stops a busy retry if the session has become a child', async () => {
    const f = fixture();
    f.state.online = true;
    f.announce(f.state.current, attention('user-input'), true);
    await vi.waitFor(() => expect(f.autoHandle).toHaveBeenCalledOnce());
    f.state.current = attentionNotification('user-input', 'CHILD');
    expect(await f.autoHandle.mock.calls[0]![2].canRetry!()).toBe(false);
    expect(f.pending).not.toHaveBeenCalled();
    await f.service.close();
  });
  it('suppresses a resolved request discovered during busy backoff', async () => {
    const f = fixture();
    f.state.pending = false;
    f.state.email = true;
    f.autoHandle.mockImplementationOnce(async (_user, _notice, context) => {
      expect(await context.canRetry!()).toBe(false);
      return false;
    });
    f.announce(attentionNotification('user-input'), attention('user-input'), true);
    await vi.waitFor(() => expect(f.preview).toHaveBeenCalledOnce());
    expect(f.preview).toHaveBeenCalledWith(
      userId,
      expect.objectContaining({ disposition: 'suppress' })
    );
    expect(f.mail.send).not.toHaveBeenCalled();
    await f.service.close();
  });
  it('does not replay an uncertain push enqueue or show the preview twice', async () => {
    const f = fixture();
    f.state.push = true;
    f.push.enqueue.mockImplementationOnce(() => {
      throw new Error('lost response');
    });
    f.announce(attentionNotification('approval'), attention('approval'), true);
    await vi.waitFor(() =>
      expect(f.report).toHaveBeenCalledWith('policy', 'NOTIFICATION_DELIVERY_FAILED')
    );
    await f.service.close();
    expect(f.push.enqueue).toHaveBeenCalledOnce();
    expect(f.preview).toHaveBeenCalledOnce();
  });
  it('releases the original delivery immediately when auto-handle declines or fails', async () => {
    const declined = fixture();
    declined.state.email = true;
    declined.autoHandle.mockResolvedValueOnce(false);
    declined.announce(attentionNotification('approval'), attention('approval'), true);
    await vi.waitFor(() =>
      expect(declined.preview).toHaveBeenCalledWith(userId, {
        type: 'notification.preview',
        notificationId: 'notice',
        disposition: 'show'
      })
    );
    await vi.waitFor(() => expect(declined.mail.send).toHaveBeenCalledOnce());
    await declined.service.close();

    const failed = fixture();
    failed.state.email = true;
    failed.autoHandle.mockRejectedValueOnce(new Error('private callback detail'));
    failed.announce(attentionNotification('user-input'), attention('user-input'), true);
    await vi.waitFor(() =>
      expect(failed.preview).toHaveBeenCalledWith(userId, {
        type: 'notification.preview',
        notificationId: 'notice',
        disposition: 'show'
      })
    );
    await vi.waitFor(() => expect(failed.mail.send).toHaveBeenCalledOnce());
    expect(failed.report).toHaveBeenCalledWith('policy', 'PERSONAL_AGENT_AUTO_HANDLE_FAILED');
    await failed.service.close();
  });

  it('does not start queued automatic handling after stop', async () => {
    const f = fixture();
    f.state.online = true;
    f.announce(attentionNotification('approval'), attention('approval'), true);
    f.service.created(
      userId,
      { ...agent, label: 'urgent', target: attentionNotification('approval').target },
      async () => true,
      { runId, sessionGroup: 'MAIN' }
    );
    await f.service.close();
    expect(f.autoHandle).not.toHaveBeenCalled();
  });
  it.each(['admission', 'waiting', 'probe', 'release'])(
    'cancels deferred timers during shutdown: %s',
    async (phase) => {
      vi.useFakeTimers();
      const f = fixture();
      const stalled = new Promise<boolean>(() => undefined);
      f.autoHandle.mockReturnValueOnce(phase === 'admission' ? stalled : Promise.resolve(true));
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
  it('includes auto-handle acceptance time in the 15-second delay and suppresses a resolved request', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const f = fixture();
    f.state.email = true;
    f.pending.mockResolvedValueOnce(true);
    const acceptance = Promise.withResolvers<boolean>();
    f.autoHandle.mockReturnValueOnce(acceptance.promise);
    f.announce(attentionNotification('approval'), attention('approval'), true);

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(12_000);
    acceptance.resolve(true);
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
    resolved.autoHandle.mockResolvedValueOnce(true);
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
    f.autoHandle.mockResolvedValueOnce(true);
    f.announce(attentionNotification('user-input'), attention('user-input'), true);
    await vi.advanceTimersByTimeAsync(15000);
    expect(f.preview).toHaveBeenCalledWith(
      userId,
      expect.objectContaining({ disposition: 'show' })
    );
    expect(await f.mail.send.mock.calls[0]![3]()).toBe(false);
    await f.service.close();
  });
  it('does not dispatch urgent events from child or unclassified sessions', async () => {
    const f = fixture();
    f.announce({ ...agent, label: 'urgent' });
    f.announce(
      {
        ...agent,
        label: 'urgent',
        target: { ...attentionNotification('approval', 'CHILD').target }
      },
      undefined,
      true
    );
    await f.service.close();
    expect(f.autoHandle).not.toHaveBeenCalled();
  });
  it('falls back to the original notification path when auto-handle reaches its deadline', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const f = fixture();
    f.state.email = true;
    f.autoHandle.mockReturnValueOnce(new Promise<boolean>(() => undefined));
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
    'runs %s auto-handle without waiting and never waits for child sessions',
    async (label) => {
      const f = fixture();
      f.state.email = true;
      const unresolved = Promise.withResolvers<boolean>();
      f.autoHandle.mockReturnValue(unresolved.promise);
      f.service.created(
        userId,
        { ...agent, label, target: attentionNotification('approval').target },
        async () => true,
        { runId, sessionGroup: 'MAIN' }
      );
      await Promise.resolve();
      expect(f.autoHandle).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(f.mail.send).toHaveBeenCalledOnce());

      const child = fixture();
      child.state.email = true;
      child.announce(attentionNotification('approval', 'CHILD'), attention('approval'));
      await vi.waitFor(() => expect(child.mail.send).toHaveBeenCalledOnce());
      expect(child.autoHandle).not.toHaveBeenCalled();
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

import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  notificationInputSchema,
  notificationChannelsResultSchema,
  notificationChannelsApiVersion
} from '@myagentroam/protocol';
import {
  NotificationChannelService,
  resolveNotificationChannels
} from '../../src/notification-channel-service.js';

function fixture() {
  const receipts = new Map<string, { payload_hash: string; notification_result: unknown }>();
  const state = { enabled: 1, total: 0, writeFailure: false, current: true };
  const execute = vi.fn(async (sql: string, args: unknown[] = []) => {
    if (sql.startsWith('SELECT enabled')) return [[{ enabled: state.enabled }], []];
    if (sql.startsWith('SELECT payload_hash'))
      return [[...receipts.entries()].filter(([key]) => key === args[0]).map(([, row]) => row), []];
    if (sql.startsWith('SELECT COUNT')) return [[{ total: state.total }], []];
    if (sql.startsWith('DELETE FROM mail_deliveries')) return [{ affectedRows: 0 }, []];
    if (sql.startsWith('INSERT INTO mail_deliveries')) {
      receipts.set(String(args[0]), {
        payload_hash: String(args[1]),
        notification_result: JSON.parse(String(args[7]))
      });
      return [{ affectedRows: 1 }, []];
    }
    if (sql.startsWith('UPDATE mail_deliveries')) {
      if (state.writeFailure) throw new Error('Database temporarily unavailable');
      receipts.get(String(args[1]))!.notification_result = JSON.parse(String(args[0]));
      return [{ affectedRows: 1 }, []];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  });
  const connection = {
    execute,
    beginTransaction: vi.fn(),
    commit: vi.fn(),
    rollback: vi.fn(),
    release: vi.fn()
  };
  const database = {
    raw: { execute, getConnection: async () => connection },
    userCanRequestNode: vi.fn(async () => true)
  };
  const notifications = {
    consume: vi.fn(async () => true),
    hasCommittedAgentNotification: vi.fn(async () => true)
  };
  const service = new NotificationChannelService({
    database: database as never,
    authorize: database.userCanRequestNode,
    notifications: notifications as never,
    now: () => 1000
  });
  const request = {
    apiVersion: notificationChannelsApiVersion,
    eventType: 'notification',
    kind: 'AGENT_MESSAGE',
    occurredAt: 900,
    executionId: 'run-1',
    sessionId: 'session-1',
    workspaceId: 'workspace-1',
    sessionTitle: 'Example',
    userId: 1,
    source: 'MANUAL',
    callId: randomUUID(),
    message: 'Task complete.'
  };
  return {
    state,
    receipts,
    notifications,
    service,
    request,
    database,
    send: (input: unknown = request) => service.send('node-1', input, () => state.current)
  };
}

describe('notification submission', () => {
  it('persists the agent notification before acknowledging, and does not publish again on replay', async () => {
    const f = fixture();
    const result = { callId: f.request.callId, submitted: true };
    expect(await f.send()).toEqual(result);
    expect(f.notifications.consume).toHaveBeenCalledWith(
      'node-1',
      expect.objectContaining({
        kind: 'AGENT_MESSAGE',
        message: f.request.message,
        targetType: 'WORKSPACE_SESSION',
        sessionId: f.request.sessionId,
        userId: f.request.userId
      })
    );
    expect(await f.send({ ...f.request, occurredAt: 999, sessionTitle: 'Renamed' })).toEqual(
      result
    );
    expect(f.notifications.consume).toHaveBeenCalledOnce();
    await expect(f.send({ ...f.request, message: 'Changed' })).rejects.toThrow(
      'NOTIFICATION_CALL_CONFLICT'
    );
  });

  it('persists explicit labels and binds them to the stable call ID without changing old hashes', async () => {
    const f = fixture();
    await f.send({ ...f.request, label: 'review_requested' });
    expect(f.notifications.consume).toHaveBeenCalledWith(
      'node-1',
      expect.objectContaining({ label: 'review_requested' })
    );
    await expect(f.send({ ...f.request, label: 'urgent' })).rejects.toThrow(
      'NOTIFICATION_CALL_CONFLICT'
    );

    const legacy = fixture();
    await legacy.send();
    const oldHash = createHash('sha256')
      .update(
        JSON.stringify([
          legacy.request.userId,
          legacy.request.workspaceId,
          legacy.request.sessionId,
          legacy.request.source,
          '',
          legacy.request.message
        ])
      )
      .digest('hex');
    expect([...legacy.receipts.values()][0]?.payload_hash).toBe(oldHash);
  });

  it('does not confirm a failed persistence or uncertain receipt, or replay the side effect', async () => {
    const failed = fixture();
    failed.notifications.consume.mockResolvedValue(false);
    await expect(failed.send()).rejects.toThrow('NOTIFICATION_ACCESS_DENIED');
    const notCommitted = fixture();
    notCommitted.notifications.hasCommittedAgentNotification.mockResolvedValue(false);
    await expect(notCommitted.send()).rejects.toThrow('NOTIFICATION_SUBMISSION_UNCERTAIN');
    const uncertain = fixture();
    uncertain.state.writeFailure = true;
    await expect(uncertain.send()).rejects.toThrow('Database temporarily unavailable');
    uncertain.state.writeFailure = false;
    await expect(uncertain.send()).rejects.toThrow('NOTIFICATION_SUBMISSION_UNCERTAIN');
    expect(uncertain.notifications.consume).toHaveBeenCalledOnce();
  });

  it('rejects legacy channel selection, invalid content, revoked authorization and excess calls', async () => {
    const f = fixture();
    for (const fields of [
      { channels: ['email'] },
      { recipientEmail: 'other@example.test' },
      { templateId: '' },
      { message: '' },
      { title: 'Invalid\nTitle' },
      { apiVersion: 2 }
    ]) {
      await expect(f.send({ ...f.request, ...fields })).rejects.toThrow(
        'NOTIFICATION_INPUT_INVALID'
      );
    }
    expect(notificationInputSchema.safeParse({ title: 'Ready', message: 'Done' }).success).toBe(
      true
    );
    f.database.userCanRequestNode.mockResolvedValueOnce(false);
    await expect(f.send()).rejects.toThrow('NOTIFICATION_ACCESS_DENIED');
    f.state.current = false;
    await expect(f.send()).rejects.toThrow('NOTIFICATION_ACCESS_DENIED');
    f.state.current = true;
    f.state.total = 50;
    await expect(f.send()).rejects.toThrow('NOTIFICATION_RATE_LIMITED');
    expect(f.notifications.consume).not.toHaveBeenCalled();
  });

  it('returns a bounded public error instead of exposing an internal failure', async () => {
    const f = fixture();
    f.notifications.consume.mockRejectedValueOnce(new Error('private driver details'));
    const respond = vi.fn();
    await resolveNotificationChannels({
      nodeId: 'node-1',
      envelope: { payload: f.request } as never,
      isCurrentConnection: () => true,
      service: f.service,
      respond
    });
    expect(respond).toHaveBeenCalledWith({
      error: { code: 'NOTIFICATION_SUBMISSION_UNCERTAIN', message: expect.any(String) }
    });
    expect(JSON.stringify(respond.mock.calls)).not.toContain('private driver');
    expect(
      notificationChannelsResultSchema.safeParse({ ...f.request, submitted: true }).success
    ).toBe(false);
  });
});

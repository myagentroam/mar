import { DatabaseSync } from 'node:sqlite';
import { it, vi, expect } from 'vitest';
import { NODE_SCHEMA_V32 } from '../../src/migrations/v032.js';
import { WorkSignals } from '../../src/service/work-signals.js';

it('keeps Workspace approval notifications independent from a one-shot completion', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(NODE_SCHEMA_V32);
  const send = vi.fn().mockResolvedValue(true),
    signals = new WorkSignals(() => db, send);
  const target = { workspaceId: 'target', sessionId: 's', clientMessageId: 'm' },
    expiresAt = Date.now() + 60000;
  try {
    signals.delegate(
      target,
      {
        origin: {
          sourceNode: 'host',
          sourceWorkspace: 'source',
          conversationId: 'parent',
          revision: 1,
          messageId: 'm',
          userId: 7
        },
        binding: { notifyId: 'watch', expiresAt }
      },
      'task'
    );
    expect(
      signals.observe(target, { approvalId: 'approval', runId: 'run', expiresAt }, 'task')
    ).toBe(false);
    expect(signals.observe(target, 'terminal', 'task')).toBe(false);
    await signals.flush();
    expect(send).toHaveBeenCalledExactlyOnceWith('work.signal', { notifyId: 'watch' });
  } finally {
    signals.close();
    db.close();
  }
});
it('isolates sessions, persists early settlement and retries only the opaque ID on reconnect', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(NODE_SCHEMA_V32);
  const send = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(true);
  const signals = new WorkSignals(() => db, send);
  const target = { workspaceId: 'w', sessionId: 's', clientMessageId: 'm' };
  const expiry = Date.now() + 60000;
  signals.bind(target, { notifyId: 'one', expiresAt: expiry });
  signals.bind({ ...target, sessionId: 'other' }, { notifyId: 'two', expiresAt: expiry });
  expect(signals.observe(target, 'terminal')).toBe(false);
  await signals.flush();
  expect(send).toHaveBeenCalledWith('work.signal', { notifyId: 'one' });
  signals.close();
  const restarted = new WorkSignals(() => db, send);
  await restarted.flush();
  await restarted.flush();
  expect(send).toHaveBeenCalledTimes(2);
  restarted.close();
  db.close();
});

it('keeps unrelated results deliverable after a failed approval registration and rejects edited intent', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(NODE_SCHEMA_V32);
  const send = vi
    .fn()
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce({ notifyId: 'approval' })
    .mockResolvedValue(true);
  const failed = vi.fn();
  const signals = new WorkSignals(() => db, send, failed);
  const expiresAt = Date.now() + 60000;
  const target = { workspaceId: 'w', sessionId: 's', clientMessageId: 'first' };
  try {
    signals.delegate(
      target,
      {
        origin: {
          userId: 7,
          sourceNode: 'host',
          conversationId: 'chat',
          revision: 1,
          messageId: 'user'
        }
      },
      'original'
    );
    const approval = { approvalId: 'item', runId: 'run', expiresAt };
    expect(signals.observe(target, approval, 'edited')).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(signals.observe(target, approval, 'original')).toBe(true);
    const other = { ...target, clientMessageId: 'second' };
    signals.bind(other, { notifyId: 'done', expiresAt });
    signals.observe(other, 'terminal');
    await signals.flush();
    expect(failed).toHaveBeenCalledExactlyOnceWith(
      'run',
      'item',
      expect.stringContaining('work-routing:')
    );
    expect(send).toHaveBeenLastCalledWith('work.signal', { notifyId: 'done' });
    await signals.flush();
    expect(send).toHaveBeenLastCalledWith('work.signal', { notifyId: 'approval' });
    expect(signals.observe(target, 'terminal', 'edited')).toBe(true);
    expect(signals.edited(target)).toBe(true);
    expect(signals.edited(other)).toBe(false);
    expect(signals.observe(target, 'terminal')).toBe(false);
    await signals.flush();
  } finally {
    signals.close();
    db.close();
  }
});

it('delivers a settlement arriving during an empty flush without waiting for the retry timer', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(NODE_SCHEMA_V32);
  const send = vi.fn().mockResolvedValue(true);
  const signals = new WorkSignals(() => db, send);
  try {
    const target = { workspaceId: 'w', sessionId: 's', clientMessageId: 'm' };
    signals.bind(target, { notifyId: 'fast', expiresAt: Date.now() + 5000 });
    const empty = signals.flush();
    signals.observe(target, 'terminal');
    await empty;
    expect(send).toHaveBeenCalledExactlyOnceWith('work.signal', { notifyId: 'fast' });
  } finally {
    signals.close();
    db.close();
  }
});

it('does not skip an older input settling while a newer signal is in flight', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(NODE_SCHEMA_V32);
  const send = vi.fn().mockResolvedValue(true);
  const signals = new WorkSignals(() => db, send);
  try {
    const first = { workspaceId: 'w', sessionId: 's', clientMessageId: 'a' },
      last = { ...first, clientMessageId: 'b' };
    const expiresAt = Date.now() + 5000;
    signals.bind(first, { notifyId: 'a', expiresAt });
    signals.bind(last, { notifyId: 'b', expiresAt });
    send.mockImplementationOnce(async () => {
      signals.observe(first, 'terminal');
      return true;
    });
    signals.observe(last, 'terminal');
    await signals.flush();
    expect(send.mock.calls.map((call) => call[1].notifyId)).toEqual(['b', 'a']);
  } finally {
    signals.close();
    db.close();
  }
});

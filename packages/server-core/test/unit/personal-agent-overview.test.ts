import { it, expect, vi } from 'vitest';
import type { RecentRun, ServerNotification } from '@myagentroam/protocol';
import { readPersonalOverview } from '../../src/personal-agent-overview.js';
const run: Extract<RecentRun, { workspaceId: string }> = {
  nodeId: 'n',
  workspaceId: 'w',
  sessionId: 's',
  sessionTitle: 'Test',
  runId: 'r',
  runner: 'mar-agent',
  status: 'RUNNING',
  startedAt: 1,
  createdAt: 1,
  completedAt: null,
  updatedAt: 2,
  sortAt: 1,
  version: 1,
  userMessage: 'private',
  pendingAttention: 'BOTH'
};
const note: ServerNotification = {
  id: '1',
  kind: 'agent',
  label: 'urgent',
  title: 'Outage',
  message: 'detail',
  read: false,
  createdAt: 3,
  updatedAt: 3,
  expiresAt: 9999,
  target: { targetType: 'WORKSPACE_SESSION', nodeId: 'n', workspaceId: 'w', sessionId: 's' }
};
function fixture() {
  return {
    runs: vi.fn(async (): Promise<readonly RecentRun[]> => [
      { ...run, sessionGroup: 'CHILD' },
      run
    ]),
    notifications: vi.fn(async (): Promise<readonly ServerNotification[]> => [
      {
        ...note,
        id: 'hidden',
        target: {
          ...note.target,
          targetType: 'WORKSPACE_SESSION',
          workspaceId: 'w',
          sessionId: 'child',
          sessionGroup: 'CHILD'
        }
      },
      note
    ])
  };
}
it('counts authorized visible targets before limiting, keeps raw input and notification bodies out', async () => {
  const reads = fixture();
  const result = await readPersonalOverview(reads, 5, { action: 'overview' });
  expect(result).toMatchObject({
    active: 1,
    pendingInput: 1,
    pendingApproval: 1,
    unread: 1,
    runs: [{ runId: 'r' }],
    notifications: [{ id: '1', label: 'urgent' }]
  });
  expect(JSON.stringify(result)).not.toMatch(/private|detail|hidden/);
  for (const read of [reads.runs, reads.notifications])
    expect(read).toHaveBeenCalledExactlyOnceWith(5);
});
it('projects a timeline with tied timestamps and skips only the passed cursor range', async () => {
  const reads = fixture();
  reads.runs.mockResolvedValue(
    Array.from({ length: 22 }, (_, i) => ({ ...run, sessionId: String(i), runId: String(i) }))
  );
  const first = await readPersonalOverview(reads, 5, {
    action: 'runs',
    attention: true,
    limit: 20
  });
  if (!('nextCursor' in first) || !first.nextCursor || !('runs' in first))
    throw Error('missing cursor');
  const next = await readPersonalOverview(reads, 5, {
    action: 'runs',
    attention: true,
    cursor: first.nextCursor
  });
  expect(next).toMatchObject({ nextCursor: null });
  if (!('runs' in next)) throw Error('missing page');
  expect(new Set([...first.runs!, ...next.runs!].map((r) => r.runId)).size).toBe(22);
  await expect(
    readPersonalOverview(reads, 5, { action: 'runs', failed: true, cursor: first.nextCursor })
  ).rejects.toThrow();
  expect(reads.notifications).not.toHaveBeenCalled();
});
it('uses completion time for long jobs and exposes partial sources instead of zero counts', async () => {
  const reads = fixture();
  reads.runs.mockResolvedValue([
    { ...run, status: 'FAILED', pendingAttention: undefined, completedAt: 12000 }
  ]);
  reads.notifications.mockRejectedValue(Error('private'));
  expect(
    await readPersonalOverview(reads, 5, {
      action: 'runs',
      since: '1970-01-01T00:00:11Z',
      failed: true
    })
  ).toMatchObject({ runs: [{ status: 'FAILED' }] });
  const summary = await readPersonalOverview(reads, 5, { action: 'overview' });
  expect(summary).toMatchObject({ failed: 1, unavailable: ['notifications'] });
  expect(summary).not.toHaveProperty('unread');
  reads.runs.mockRejectedValue(Error('private'));
  await expect(readPersonalOverview(reads, 5, { action: 'overview' })).rejects.toThrow();
});
it('applies child filtering even to exact detail requests and never touches the run service', async () => {
  const reads = fixture();
  expect(await readPersonalOverview(reads, 5, { action: 'notifications', id: '1' })).toMatchObject({
    notification: { message: 'detail' }
  });
  for (const id of ['hidden', 'unknown'])
    await expect(readPersonalOverview(reads, 5, { action: 'notifications', id })).rejects.toThrow(
      'NOTIFICATION_NOT_FOUND'
    );
  expect(reads.runs).not.toHaveBeenCalled();
});

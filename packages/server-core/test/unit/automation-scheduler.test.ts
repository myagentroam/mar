import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutomationScheduler, AutomationSessionPins } from '../../src/automation-scheduler.js';
import type { AutomationClaim, AutomationTask } from '../../src/automation-store.js';

const dueAt = Date.parse('2026-12-11T00:00:00Z');
const task: AutomationTask = {
  id: 'task',
  nodeId: 'node',
  workspaceId: 'workspace',
  ownerUserId: 1,
  sessionId: 'session',
  newSession: null,
  runner: 'mar-agent',
  name: 'Task',
  objective: 'Check the workspace.',
  timezone: 'UTC',
  triggers: [],
  graceMinutes: 2,
  notifyOnTerminal: false,
  enabled: true,
  webhookEnabled: false,
  webhookGeneration: 1,
  revision: 1,
  nextRunAt: dueAt,
  createdAt: dueAt - 600_000,
  updatedAt: dueAt - 600_000
};
const timed: AutomationClaim = { id: 'timed', task, dueAt, expiresAt: null, matchedTriggers: [0] };
const delivery = {
  taskId: task.id,
  workspaceId: task.workspaceId,
  generation: 1,
  channel: 'github',
  deliveryId: 'delivery'
} as const;
const verified = {
  nodeId: task.nodeId,
  workspaceId: task.workspaceId,
  ownerUserId: task.ownerUserId,
  taskId: task.id,
  generation: delivery.generation
};
const webhook: AutomationClaim = { ...timed, id: 'webhook', matchedTriggers: [], delivery };

it('retries an unacknowledged Session pin only until its confirmed delivery', async () => {
  vi.useFakeTimers({ now: dueAt });
  const pin = { nodeId: 'node', workspaceId: 'workspace', sessionId: 'session', receiptId: 'pin' };
  let retryAt: number | undefined = dueAt;
  const store = {
    dueSessionPins: vi.fn(async (now: number) =>
      retryAt !== undefined && retryAt <= now ? [pin] : []
    ),
    settleSessionPin: vi.fn(async (_pin, retry?: number) => {
      retryAt = retry;
    }),
    nextSessionPinAt: vi.fn(async () => retryAt ?? null)
  };
  const deliver = vi.fn(async () => {}).mockRejectedValueOnce(new Error('NODE_OFFLINE'));
  const scheduled = new AutomationSessionPins({ store, deliver, now: Date.now, onError: vi.fn() });
  try {
    scheduled.changed();
    await vi.advanceTimersByTimeAsync(1);
    expect(store.settleSessionPin).toHaveBeenCalledWith(pin, dueAt + 30_000);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(store.settleSessionPin).toHaveBeenLastCalledWith(pin, undefined);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(deliver).toHaveBeenCalledTimes(2);
  } finally {
    scheduled.stop();
    await scheduled.drain();
    vi.useRealTimers();
  }
});

function setup() {
  const store = {
    recoverInterrupted: vi.fn(async () => {}),
    due: vi.fn(async (): Promise<AutomationTask[]> => []),
    waiting: vi.fn(async (): Promise<AutomationClaim[]> => []),
    nextWake: vi.fn(async (): Promise<number | null> => null),
    claimTimed: vi.fn(async (_task: AutomationTask): Promise<AutomationClaim | undefined> => timed),
    claimWebhook: vi.fn(async (): Promise<AutomationClaim | 'pending'> => webhook),
    beginSubmission: vi.fn(async () => true),
    accepted: vi.fn(async () => {}),
    releaseWebhook: vi.fn(async () => {}),
    defer: vi.fn(async () => {}),
    closeUnaccepted: vi.fn(async () => {})
  };
  const dispatch = vi.fn<ConstructorParameters<typeof AutomationScheduler>[0]['dispatch']>();
  const scheduler = new AutomationScheduler({ store, dispatch, onError: vi.fn() });
  return { store, dispatch, scheduler };
}

describe('Server automation scheduler', () => {
  beforeEach(() => vi.useFakeTimers({ now: dueAt }));
  afterEach(() => vi.useRealTimers());

  it('skips a recurring occurrence when the Node is unavailable', async () => {
    const { store, dispatch, scheduler } = setup();
    store.due.mockResolvedValueOnce([task]);
    dispatch.mockRejectedValueOnce(new Error('NODE_OFFLINE'));
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.closeUnaccepted).toHaveBeenCalledWith(timed, 'SKIPPED', 'NODE_OFFLINE');
    expect(store.defer).not.toHaveBeenCalled();
    scheduler.stop();
    await scheduler.drain();
  });

  it('only retries a known unsubmitted one-time claim within the grace window', async () => {
    const { store, dispatch, scheduler } = setup();
    const finite = { ...timed, expiresAt: dueAt + 120_000 };
    store.due.mockResolvedValueOnce([task]);
    store.claimTimed.mockResolvedValueOnce(finite);
    store.nextWake.mockResolvedValueOnce(finite.expiresAt);
    dispatch.mockRejectedValueOnce(new Error('SCHEDULE_SESSION_BUSY'));
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.defer).toHaveBeenCalledWith(finite, 'SCHEDULE_SESSION_BUSY');
    store.waiting.mockResolvedValueOnce([finite]);
    dispatch.mockImplementationOnce(async ({ begin }) => {
      await begin();
      return { queueItemId: 'item' };
    });
    scheduler.changed();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.accepted).toHaveBeenCalledWith(finite, { queueItemId: 'item' });
    scheduler.stop();
    await scheduler.drain();
  });

  it('does not dispatch expired finite claims or recurring backlog on startup', async () => {
    const { store, dispatch, scheduler } = setup();
    const old = { ...timed, dueAt: dueAt - 120_000 };
    const expired = { ...old, id: 'expired', expiresAt: dueAt };
    store.waiting.mockResolvedValueOnce([expired]);
    store.due.mockResolvedValueOnce([task]);
    store.claimTimed.mockResolvedValueOnce(old);
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatch).not.toHaveBeenCalled();
    expect(store.closeUnaccepted).toHaveBeenCalledWith(expired, 'SKIPPED', 'SCHEDULE_EXPIRED');
    expect(store.closeUnaccepted).toHaveBeenCalledWith(old, 'SKIPPED', 'SCHEDULE_SERVER_RESTARTED');
    scheduler.stop();
    await scheduler.drain();
  });

  it('orders waiting and newly due tasks for the same minute by task ID', async () => {
    const { store, dispatch, scheduler } = setup();
    const first = { ...timed, task: { ...task, id: 'a' } };
    const waiting = { ...timed, task: { ...task, id: 'b' }, expiresAt: dueAt + 60_000 };
    store.waiting.mockResolvedValueOnce([waiting]);
    store.due.mockResolvedValueOnce([first.task]);
    store.claimTimed.mockResolvedValueOnce(first);
    dispatch.mockImplementation(async ({ begin }) => {
      await begin();
      return { runId: 'run' };
    });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatch.mock.calls.map(([input]) => input.claim.task.id)).toEqual(['a', 'b']);
    scheduler.stop();
    await scheduler.drain();
  });

  it('does not let a waiting task jump ahead of due tasks beyond the first batch', async () => {
    const { store, dispatch, scheduler } = setup();
    const tasks = Array.from({ length: 33 }, (_, i) => ({
      ...task,
      id: `due-${String(i).padStart(2, '0')}`
    }));
    const waiting = { ...timed, task: { ...task, id: 'waiting' }, expiresAt: dueAt + 60_000 };
    store.waiting.mockResolvedValueOnce([waiting]).mockResolvedValueOnce([waiting]);
    store.due.mockResolvedValueOnce(tasks.slice(0, 32)).mockResolvedValueOnce(tasks.slice(32));
    store.claimTimed.mockImplementation(async (target: AutomationTask) => ({
      ...timed,
      task: target
    }));
    dispatch.mockImplementation(async ({ begin }) => {
      await begin();
      return { runId: 'run' };
    });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatch.mock.calls.map(([input]) => input.claim.task.id)).toEqual([
      ...tasks.map(({ id }) => id),
      'waiting'
    ]);
    scheduler.stop();
    await scheduler.drain();
  });

  it('does not acknowledge or release a delivery when the result is unknown after the gate', async () => {
    const { store, dispatch, scheduler } = setup();
    const disconnected = new Error('NODE_CONNECTION_REPLACED');
    dispatch.mockImplementationOnce(async ({ begin }) => {
      await begin();
      throw disconnected;
    });
    await scheduler.start();
    await expect(scheduler.webhook(verified, delivery)).rejects.toBe(disconnected);
    expect(store.closeUnaccepted).toHaveBeenCalledWith(
      webhook,
      'FAILED',
      'SCHEDULE_SUBMISSION_OUTCOME_UNKNOWN'
    );
    expect(store.releaseWebhook).not.toHaveBeenCalled();
    expect(store.accepted).not.toHaveBeenCalled();
    store.claimWebhook.mockResolvedValueOnce('pending');
    await expect(scheduler.webhook(verified, delivery)).rejects.toThrow(
      'AUTOMATION_WEBHOOK_UNAVAILABLE'
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    scheduler.stop();
    await scheduler.drain();
  });

  it('drains an in-flight Webhook and prevents its delayed admission on shutdown', async () => {
    const { store, dispatch, scheduler } = setup();
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    dispatch.mockImplementationOnce(async ({ begin, signal }) => {
      entered.resolve();
      await proceed.promise;
      expect(signal.aborted).toBe(true);
      await begin();
      return { runId: 'run' };
    });
    await scheduler.start();
    const request = scheduler.webhook(verified, delivery);
    const result = expect(request).rejects.toThrow('SCHEDULE_SERVER_STOPPED');
    await entered.promise;
    scheduler.stop();
    const drained = vi.fn();
    const shutdown = scheduler.drain().then(drained);
    await Promise.resolve();
    expect(drained).not.toHaveBeenCalled();
    proceed.resolve();
    await result;
    await shutdown;
    expect(store.beginSubmission).not.toHaveBeenCalled();
    expect(store.releaseWebhook).toHaveBeenCalledWith(webhook);
    expect(drained).toHaveBeenCalledOnce();
  });
});

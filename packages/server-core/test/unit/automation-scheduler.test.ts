import { InboundChannel } from '../../src/inbound-channel.js';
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
    due: vi.fn(
      async (
        _at: number,
        _limit: number,
        _busyNodes?: readonly string[]
      ): Promise<AutomationTask[]> => []
    ),
    waiting: vi.fn(async (): Promise<AutomationClaim[]> => []),
    nextWake: vi.fn(async (_busyNodes?: readonly string[]): Promise<number | null> => null),
    claimTimed: vi.fn(async (_task: AutomationTask): Promise<AutomationClaim | undefined> => timed),
    claimWebhook: vi.fn(async (): Promise<AutomationClaim | 'pending'> => webhook),
    beginSubmission: vi.fn(async () => true),
    accepted: vi.fn(async () => {}),
    releaseWebhook: vi.fn(async () => {}),
    defer: vi.fn(async () => {}),
    closeUnaccepted: vi.fn(async () => {})
  };
  const dispatch = vi.fn<ConstructorParameters<typeof AutomationScheduler>[0]['dispatch']>();
  const onError = vi.fn();
  const observe = vi.fn();
  const status = { record: vi.fn(), gauge: vi.fn() };
  const channels = new InboundChannel({ dispatch, observe });
  const scheduler = new AutomationScheduler({ store, dispatch, onError, channels, status });
  return { store, dispatch, scheduler, onError, observe, status };
}

describe('Server automation scheduler', () => {
  beforeEach(() => vi.useFakeTimers({ now: dueAt }));
  afterEach(() => vi.useRealTimers());

  it('keeps storage errors out of the dispatch denominator and leaves unobserved delay absent', async () => {
    const { store, scheduler, status } = setup();
    store.waiting.mockRejectedValueOnce(new Error('scan failed'));
    try {
      await scheduler.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(status.record).not.toHaveBeenCalled();
      expect(status.gauge).toHaveBeenCalledWith('automation', { storeFailures: 1 });
      expect(status.gauge).toHaveBeenCalledWith('automation', { running: 1 });
      expect(status.gauge).toHaveBeenCalledWith('automation', { retrying: 1 });
      await vi.advanceTimersByTimeAsync(5000);
      expect(status.gauge).toHaveBeenCalledWith('automation', { retrying: 0 });
      expect(status.gauge).not.toHaveBeenCalledWith(
        'automation',
        expect.objectContaining({ claimDelayMs: expect.any(Number) })
      );
    } finally {
      scheduler.stop();
      await scheduler.drain();
    }
  });
  it('observes a queued chat webhook without letting the observer change acceptance', async () => {
    const { store, dispatch, scheduler, observe, status } = setup();
    store.claimWebhook.mockResolvedValue({
      ...webhook,
      task: { ...task, conversation: { id: 'chat', templateId: 'template' } }
    });
    observe.mockImplementation(() => {
      throw new Error('observer unavailable');
    });
    dispatch.mockImplementation(async ({ begin }) => {
      await begin();
      return { queueItemId: 'queue', sessionId: 'chat' };
    });
    await scheduler.start();
    await expect(scheduler.webhook(verified, delivery)).resolves.toEqual({ accepted: true });
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ channel: 'github', conversationId: 'chat' }),
      'queued'
    );
    expect(store.accepted).toHaveBeenCalledWith(expect.anything(), {
      queueItemId: 'queue',
      sessionId: 'chat'
    });
    expect(status.record).toHaveBeenCalledWith('webhook', 'success', undefined, 0);
    expect(status.record.mock.calls.map(([key]) => key)).toEqual(['webhook']);
    scheduler.stop();
    await scheduler.drain();
  });
  it('skips a recurring occurrence when the Node is unavailable', async () => {
    const { store, dispatch, scheduler, status } = setup();
    store.due.mockResolvedValueOnce([task]);
    dispatch.mockRejectedValueOnce(new Error('NODE_OFFLINE'));
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.closeUnaccepted).toHaveBeenCalledWith(timed, 'SKIPPED', 'NODE_OFFLINE');
    expect(store.defer).not.toHaveBeenCalled();
    expect(status.gauge).toHaveBeenCalledWith('automation', { claimDelayMs: 0 });
    expect(status.gauge).toHaveBeenCalledWith('automation', { inFlight: 1 });
    expect(status.gauge).toHaveBeenCalledWith('automation', { inFlight: 0 });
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
    store.waiting.mockImplementation(async () =>
      store.accepted.mock.calls.length ? [] : [finite]
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(dispatch).toHaveBeenCalledOnce();
    dispatch.mockImplementationOnce(async ({ begin }) => {
      await begin();
      return { queueItemId: 'item' };
    });
    scheduler.changed(task.nodeId);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.accepted).toHaveBeenCalledWith(finite, { queueItemId: 'item' });
    scheduler.stop();
    await scheduler.drain();
  });

  it('rechecks a pre-admission timeout without a Node availability event', async () => {
    const { store, dispatch, scheduler } = setup();
    const finite = { ...timed, expiresAt: dueAt + 120_000 };
    store.due.mockResolvedValueOnce([task]);
    store.claimTimed.mockResolvedValueOnce(finite);
    store.waiting.mockImplementation(async () =>
      store.defer.mock.calls.length && !store.accepted.mock.calls.length ? [finite] : []
    );
    store.nextWake.mockResolvedValue(finite.expiresAt);
    dispatch.mockRejectedValueOnce(
      Object.assign(new Error('Timed out'), { code: 'NODE_REQUEST_TIMEOUT' })
    );
    dispatch.mockImplementationOnce(async ({ begin }) => {
      await begin();
      return { runId: 'run' };
    });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.defer).toHaveBeenCalledWith(finite, 'NODE_REQUEST_TIMEOUT');
    await vi.advanceTimersByTimeAsync(4_999);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(store.accepted).toHaveBeenCalledWith(finite, { runId: 'run' });
    scheduler.stop();
    await scheduler.drain();
  });

  it('uses only the affected Node’s availability to interrupt timeout backoff', async () => {
    const { store, dispatch, scheduler } = setup();
    const finite = { ...timed, expiresAt: dueAt + 120_000 };
    const timeout = Promise.withResolvers<never>();
    store.due.mockResolvedValueOnce([task]);
    store.claimTimed.mockResolvedValueOnce(finite);
    store.waiting.mockImplementation(async () =>
      store.defer.mock.calls.length && !store.accepted.mock.calls.length ? [finite] : []
    );
    store.nextWake.mockResolvedValue(finite.expiresAt);
    dispatch.mockImplementationOnce(() => timeout.promise);
    dispatch.mockImplementationOnce(async ({ begin }) => {
      await begin();
      return { runId: 'run' };
    });
    await scheduler.start();
    try {
      await vi.advanceTimersByTimeAsync(1);
      scheduler.changed('other-node');
      timeout.reject(new Error('NODE_REQUEST_TIMEOUT'));
      await vi.advanceTimersByTimeAsync(10);
      expect(store.defer).toHaveBeenCalledWith(finite, 'NODE_REQUEST_TIMEOUT');
      expect(dispatch).toHaveBeenCalledOnce();
      scheduler.changed('other-node');
      await vi.advanceTimersByTimeAsync(10);
      expect(dispatch).toHaveBeenCalledOnce();
      scheduler.changed(task.nodeId);
      await vi.advanceTimersByTimeAsync(10);
      expect(store.accepted).toHaveBeenCalledExactlyOnceWith(finite, { runId: 'run' });
    } finally {
      scheduler.stop();
      await scheduler.drain();
    }
  });

  it('preserves a one-time claim when shutdown cancels its Node request before admission', async () => {
    const { store, dispatch, scheduler } = setup();
    const finite = { ...timed, expiresAt: dueAt + 120_000 };
    store.due.mockResolvedValueOnce([task]);
    store.claimTimed.mockResolvedValueOnce(finite);
    dispatch.mockImplementationOnce(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('NODE_REQUEST_CANCELLED')), {
            once: true
          });
        })
    );
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatch).toHaveBeenCalledOnce();
    scheduler.stop();
    await scheduler.drain();
    expect(store.defer).toHaveBeenCalledExactlyOnceWith(finite, 'SCHEDULE_SERVER_STOPPED');
    expect(store.closeUnaccepted).not.toHaveBeenCalled();
    expect(store.beginSubmission).not.toHaveBeenCalled();
  });

  it.each([
    { grace: null, began: false, delay: 0, status: 'SKIPPED', reason: 'NODE_REQUEST_TIMEOUT' },
    {
      grace: 60_000,
      began: false,
      delay: 60_000,
      status: 'SKIPPED',
      reason: 'NODE_REQUEST_TIMEOUT'
    },
    {
      grace: 60_000,
      began: true,
      delay: 0,
      status: 'FAILED',
      reason: 'SCHEDULE_SUBMISSION_OUTCOME_UNKNOWN'
    }
  ])(
    'does not retry a timed-out occurrence with grace=$grace, began=$began and delay=$delay',
    async ({ grace, began, delay, status, reason }) => {
      const { store, dispatch, scheduler } = setup();
      const claim = { ...timed, expiresAt: grace === null ? null : dueAt + grace };
      store.due.mockResolvedValueOnce([task]);
      store.claimTimed.mockResolvedValueOnce(claim);
      dispatch.mockImplementationOnce(async ({ begin }) => {
        if (began) await begin();
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        throw new Error('NODE_REQUEST_TIMEOUT');
      });
      await scheduler.start();
      await vi.advanceTimersByTimeAsync(delay);
      expect(store.closeUnaccepted).toHaveBeenCalledWith(claim, status, reason);
      expect(store.defer).not.toHaveBeenCalled();
      expect(dispatch).toHaveBeenCalledOnce();
      scheduler.stop();
      await scheduler.drain();
    }
  );

  it('reaches healthy Nodes behind a full batch of slow-Node tasks without reordering the slow Node', async () => {
    const { store, dispatch, scheduler } = setup();
    const tasks = [
      ...Array.from({ length: 32 }, (_, index) => ({
        ...task,
        id: `a-${String(index).padStart(2, '0')}`
      })),
      { ...task, id: 'b', nodeId: 'slow-2' },
      { ...task, id: 'c', nodeId: 'healthy' }
    ];
    const claimed = new Set<string>();
    store.due.mockImplementation(async (_at, limit, busyNodes = []) =>
      tasks
        .filter((entry) => !claimed.has(entry.id) && !busyNodes.includes(entry.nodeId))
        .slice(0, limit)
    );
    store.claimTimed.mockImplementation(async (entry) => {
      claimed.add(entry.id);
      return { ...timed, id: entry.id, task: entry };
    });
    dispatch.mockImplementation(async ({ claim, begin }) => {
      if (claim.task.id === 'a-00' || claim.task.id === 'b') {
        await new Promise((resolve) => setTimeout(resolve, 40_000));
        throw new Error('NODE_REQUEST_TIMEOUT');
      }
      await begin();
      return { runId: claim.id };
    });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(store.accepted).toHaveBeenCalledWith(expect.objectContaining({ id: 'c' }), {
      runId: 'c'
    });
    expect([...claimed]).toEqual(['a-00', 'b', 'c']);
    // The full batch did not claim a second task on the first Node.
    expect(store.closeUnaccepted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(40_100);
    expect([...claimed].filter((id) => id.startsWith('a-'))).toEqual(
      tasks.slice(0, 32).map(({ id }) => id)
    );
    scheduler.stop();
    await scheduler.drain();
  });

  it('bounds parallel timed dispatch, refills one freed slot, and drains active lanes on shutdown', async () => {
    const { store, dispatch, scheduler } = setup();
    const tasks = Array.from({ length: 10 }, (_, index) => ({
      ...task,
      id: `task-${index}`,
      nodeId: `node-${index}`
    }));
    const remaining = new Set(tasks);
    const gates = tasks.map(() => Promise.withResolvers<void>());
    store.due.mockImplementation(async (_at, limit, busy = []) =>
      [...remaining].filter((entry) => !busy.includes(entry.nodeId)).slice(0, limit)
    );
    store.claimTimed.mockImplementation(async (entry) => {
      remaining.delete(entry);
      return { ...timed, id: entry.id, task: entry };
    });
    dispatch.mockImplementation(async ({ claim, begin }) => {
      await gates[tasks.indexOf(claim.task)]!.promise;
      await begin();
      return { runId: claim.id };
    });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatch).toHaveBeenCalledTimes(8);
    gates[0]!.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(dispatch).toHaveBeenCalledTimes(9);
    expect(store.accepted).toHaveBeenCalledOnce();
    scheduler.stop();
    const drained = vi.fn();
    const shutdown = scheduler.drain().then(drained);
    await vi.advanceTimersByTimeAsync(1);
    expect(drained).not.toHaveBeenCalled();
    for (const gate of gates) gate.resolve();
    await shutdown;
    expect(drained).toHaveBeenCalledOnce();
    expect(store.beginSubmission).toHaveBeenCalledOnce();
    expect(store.closeUnaccepted).toHaveBeenCalledTimes(8);
    expect(remaining).toEqual(new Set([tasks[9]]));
  });

  it('keeps the next timer armed for another Node while a timed dispatch is still in flight', async () => {
    const { store, dispatch, scheduler } = setup();
    const later = { ...task, id: 'later', nodeId: 'other', nextRunAt: dueAt + 1_000 };
    const tasks = new Set([task, later]);
    const slow = Promise.withResolvers<void>();
    store.due.mockImplementation(async (now, limit, busy = []) =>
      [...tasks]
        .filter((entry) => entry.nextRunAt! <= now && !busy.includes(entry.nodeId))
        .slice(0, limit)
    );
    store.nextWake.mockImplementation(
      async (busy = []) =>
        [...tasks].find((entry) => !busy.includes(entry.nodeId))?.nextRunAt ?? null
    );
    store.claimTimed.mockImplementation(async (entry) => {
      tasks.delete(entry);
      return { ...timed, id: entry.id, task: entry, dueAt: entry.nextRunAt! };
    });
    dispatch.mockImplementation(async ({ claim, begin }) => {
      if (claim.task === task) await slow.promise;
      await begin();
      return { runId: claim.id };
    });
    await scheduler.start();
    try {
      await vi.advanceTimersByTimeAsync(999);
      expect(dispatch).toHaveBeenCalledOnce();
      expect(store.accepted).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(store.accepted).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ task: later }),
        { runId: later.id }
      );
    } finally {
      scheduler.stop();
      slow.resolve();
      await scheduler.drain();
    }
  });

  it('does not dispatch expired finite claims or recurring backlog on startup', async () => {
    const { store, dispatch, scheduler } = setup();
    const old = { ...timed, dueAt: dueAt - 120_000 };
    const expired = { ...old, id: 'expired', task: { ...task, nodeId: 'other' }, expiresAt: dueAt };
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
    store.waiting.mockImplementation(async () =>
      store.accepted.mock.calls.length < 2 ? [waiting] : []
    );
    store.due.mockResolvedValueOnce([first.task]);
    store.claimTimed.mockResolvedValueOnce(first);
    dispatch.mockImplementation(async ({ begin }) => {
      await begin();
      return { runId: 'run' };
    });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(2);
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
    const candidates = tasks.slice();
    store.waiting.mockImplementation(async () =>
      store.accepted.mock.calls.length <= tasks.length ? [waiting] : []
    );
    store.due.mockImplementation(async (_at, limit, busy = []) =>
      busy.includes(task.nodeId) ? [] : candidates.slice(0, limit)
    );
    store.claimTimed.mockImplementation(async (target) => {
      expect(candidates.shift()).toBe(target);
      return { ...timed, task: target };
    });
    dispatch.mockImplementation(async ({ begin }) => {
      await begin();
      return { runId: 'run' };
    });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(34);
    expect(dispatch.mock.calls.map(([input]) => input.claim.task.id)).toEqual([
      ...tasks.map(({ id }) => id),
      'waiting'
    ]);
    scheduler.stop();
    await scheduler.drain();
  });

  it('does not acknowledge or release a delivery when the result is unknown after the gate', async () => {
    const { store, dispatch, scheduler, observe } = setup();
    const disconnected = new Error('NODE_CONNECTION_REPLACED');
    dispatch.mockImplementationOnce(async ({ begin }) => {
      await begin();
      throw disconnected;
    });
    await scheduler.start();
    await expect(scheduler.webhook(verified, delivery)).rejects.toBe(disconnected);
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        channel: 'github',
        messageId: 'webhook',
        workspaceId: task.workspaceId
      }),
      'failed'
    );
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

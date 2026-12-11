import { hourlyTriggers } from './scheduled-task-fixtures.js';
import { describe, expect, it, vi } from 'vitest';
import { NodeDatabase } from '../../src/database.js';
import { ScheduledSessionCoordinator } from '../support/legacy-scheduled-session-coordinator.js';
import { ScheduledSessionStore } from '../support/legacy-scheduled-session-store.js';
import type { ScheduledSessionTask } from '../support/legacy-scheduled-session-store.js';
import type {
  BeginScheduledSubmission,
  ScheduledRunContext
} from '../support/legacy-scheduled-session-coordinator.js';

function fixture(now: () => number, notifyOnTerminal = false) {
  const database = new NodeDatabase(':memory:', 'node-a', now);
  const workspace = database.saveWorkspace({
    path: '/schedule-coordinator-test',
    kind: 'DIRECTORY',
    gitSummary: null
  });
  database.saveNativeSessionMetadata({
    runner: 'codex',
    externalSessionId: 'thread-1',
    workspaceId: workspace.id,
    pinned: true
  });
  const store = new ScheduledSessionStore(database.raw, now);
  const task = store.create({
    sessionId: 'thread-1',
    workspaceId: workspace.id,
    runner: 'codex',
    ownerUserId: 1,
    notifyOnTerminal,
    objective: 'Check status',
    name: 'Schedule',
    triggers: hourlyTriggers,
    timezone: 'UTC'
  });
  return { database, store, task };
}

describe('scheduled session coordinator', () => {
  it('withdraws timed-out Webhook admission before handoff but keeps committed work', async () => {
    const { database, store, task } = fixture(Date.now);
    const active = store.update(task.id, task.revision, { webhookEnabled: true });
    const context = { secretEnvironment: {}, executionContext: { runner: 'codex' as const } };
    const firstAuthorization = Promise.withResolvers<ScheduledRunContext>();
    const handoff = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<object>();
    const authorize = vi
      .fn(async (): Promise<ScheduledRunContext> => context)
      .mockImplementationOnce(() => firstAuthorization.promise);
    const submit = vi.fn(
      async (
        _task: ScheduledSessionTask,
        _id: string,
        _context: ScheduledRunContext,
        begin: BeginScheduledSubmission
      ) => {
        begin();
        handoff.resolve();
        return receipt.promise;
      }
    );
    const coordinator = new ScheduledSessionCoordinator({
      store: () => store,
      busy: () => true,
      authorize,
      submit,
      emitNotification: vi.fn(),
      sessionTitle: (id) => id
    });
    const deliver = (id: string, signal?: AbortSignal) =>
      coordinator.deliverWebhook(
        {
          taskId: task.id,
          workspaceId: task.workspaceId,
          generation: active.webhookGeneration!,
          channel: 'github',
          deliveryId: id
        },
        signal
      );
    try {
      coordinator.start();
      const authorizing = new AbortController();
      const waiting = new AbortController();
      const first = expect(deliver('first', authorizing.signal)).rejects.toThrow(
        'AUTOMATION_WEBHOOK_UNAVAILABLE'
      );
      const second = expect(deliver('second', waiting.signal)).rejects.toThrow(
        'AUTOMATION_WEBHOOK_UNAVAILABLE'
      );
      authorizing.abort();
      waiting.abort();
      firstAuthorization.resolve(context);
      await Promise.all([first, second]);
      expect(authorize).toHaveBeenCalledTimes(1);
      expect(submit).not.toHaveBeenCalled();
      expect(store.recentPage(task.id).occurrences).toHaveLength(0);

      const handedOff = new AbortController();
      const retried = deliver('first', handedOff.signal);
      await handoff.promise;
      handedOff.abort();
      receipt.resolve({});
      await expect(retried).resolves.toEqual({ accepted: true });
      await expect(deliver('first')).resolves.toEqual({ accepted: true });
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(store.recentPage(task.id).occurrences).toHaveLength(1);
    } finally {
      firstAuthorization.resolve(context);
      receipt.resolve({});
      await coordinator.stop();
      database.close();
    }
  });

  it('admits two webhook tasks targeting the same session in arrival order even if authorization waits', async () => {
    const { database, store, task } = fixture(Date.now);
    const enableWebhook = (task: ScheduledSessionTask) =>
      store.update(task.id, task.revision, { enabled: true, webhookEnabled: true });
    const first = enableWebhook(task);
    const second = enableWebhook(
      store.create({
        sessionId: task.sessionId,
        workspaceId: task.workspaceId,
        runner: task.runner,
        ownerUserId: task.ownerUserId,
        objective: 'Check status again',
        name: 'Second automation',
        triggers: [],
        timezone: 'UTC',
        enabled: false
      })
    );
    const authorization = Promise.withResolvers<ScheduledRunContext>();
    const context = { secretEnvironment: {}, executionContext: { runner: 'codex' as const } };
    const authorize = vi.fn((task: ScheduledSessionTask) =>
      task.id === first.id ? authorization.promise : Promise.resolve(context)
    );
    const submitted: string[] = [];
    const coordinator = new ScheduledSessionCoordinator({
      store: () => store,
      busy: () => true,
      authorize,
      submit: async (task, _id, _context, begin) => {
        begin();
        submitted.push(task.id);
        return {};
      },
      emitNotification: vi.fn(),
      sessionTitle: (id) => id
    });
    const deliver = (task: ScheduledSessionTask) =>
      coordinator.deliverWebhook({
        taskId: task.id,
        workspaceId: task.workspaceId,
        generation: task.webhookGeneration!,
        channel: 'github',
        deliveryId: 'fixture-delivery'
      });
    try {
      coordinator.start();
      const one = deliver(first);
      const two = deliver(second);
      expect(deliver(first)).toBe(one);
      expect(authorize.mock.calls.map(([task]) => task.id)).toEqual([first.id]);
      authorization.resolve(context);
      await expect(Promise.all([one, two])).resolves.toEqual([
        { accepted: true },
        { accepted: true }
      ]);
      expect(submitted).toEqual([first.id, second.id]);
    } finally {
      authorization.resolve(context);
      await coordinator.stop();
      database.close();
    }
  });

  it.each(['resume', 'expire', 'zero grace'] as const)(
    'keeps a finite occurrence separate from a periodic one on availability change (%s)',
    async (mode) => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse('2025-01-01T00:00:00Z'));
      const { database, store, task: periodic } = fixture(Date.now);
      const finite = store.create({
        sessionId: periodic.sessionId,
        workspaceId: periodic.workspaceId,
        runner: periodic.runner,
        ownerUserId: 1,
        name: 'Finite',
        objective: 'Run once',
        timezone: 'UTC',
        graceMinutes: mode === 'zero grace' ? 0 : 60,
        triggers: [
          {
            kind: 'once',
            date: '2025-01-01',
            time: '01:00'
          }
        ]
      });
      let online = false;
      const authorize = vi.fn(async () => ({
        secretEnvironment: {},
        executionContext: { runner: 'codex' as const }
      }));
      const submit = vi.fn(
        async (
          _task: ScheduledSessionTask,
          _id: string,
          _context: ScheduledRunContext,
          begin: BeginScheduledSubmission
        ) => {
          begin();
          return { runId: 'resumed-run' };
        }
      );
      const coordinator = new ScheduledSessionCoordinator({
        store: () => store,
        busy: () => false,
        available: () => online,
        authorize,
        submit,
        emitNotification: vi.fn(),
        sessionTitle: (id) => id
      });
      try {
        coordinator.start();
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(store.recent(periodic.id)[0]).toMatchObject({
          status: 'SKIPPED',
          code: 'SCHEDULE_CONTROL_UNAVAILABLE'
        });
        const occurrence = store.recent(finite.id)[0]!;
        expect(occurrence.status).toBe(mode === 'zero grace' ? 'SKIPPED' : 'WAITING');
        expect(store.getById(finite.id)?.nextRunAt).toBeNull();
        expect(authorize).not.toHaveBeenCalled();
        if (mode === 'expire') {
          await vi.advanceTimersByTimeAsync(60 * 60_000);
          expect(store.historyDetail(finite.workspaceId, String(occurrence.id))).toMatchObject({
            state: 'EXPIRED',
            startedAt: null,
            endedAt: null,
            run: null
          });
          expect(authorize).not.toHaveBeenCalled();
        } else {
          online = true;
          coordinator.connected();
          await vi.advanceTimersByTimeAsync(1);
          if (mode === 'resume') {
            expect(authorize).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ id: finite.id }),
              occurrence.id
            );
            expect(store.recent(finite.id)).toMatchObject([
              { id: occurrence.id, status: 'SUBMITTED', run_id: 'resumed-run' }
            ]);
          } else expect(submit).not.toHaveBeenCalled();
        }
      } finally {
        await coordinator.stop();
        database.close();
        vi.useRealTimers();
      }
    }
  );

  it.each(['authorization', 'submission'] as const)(
    'drains in-flight %s before its store can be closed',
    async (stage) => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse('2025-01-01T00:00:00Z'));
      const { database, store, task } = fixture(Date.now);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const authorize = vi.fn(async () => {
        if (stage === 'authorization') await pending;
        return { secretEnvironment: {}, executionContext: { runner: 'codex' as const } };
      });
      const submit = vi.fn(
        async (
          _task: ScheduledSessionTask,
          _id: string,
          _context: ScheduledRunContext,
          begin: BeginScheduledSubmission
        ) => {
          begin();
          if (stage === 'submission') await pending;
          return { runId: 'run-1' };
        }
      );
      const coordinator = new ScheduledSessionCoordinator({
        store: () => store,
        busy: () => false,
        authorize,
        submit,
        emitNotification: vi.fn(),
        sessionTitle: (id) => id
      });
      try {
        coordinator.start();
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(stage === 'authorization' ? authorize : submit).toHaveBeenCalledOnce();
        let stopped = false;
        const stopping = Promise.resolve(coordinator.stop()).then(() => {
          stopped = true;
        });
        await Promise.resolve();
        expect(stopped).toBe(false);
        release();
        await stopping;
        expect(store.recent(task.id)[0]).toMatchObject(
          stage === 'authorization'
            ? { status: 'SKIPPED', code: 'SCHEDULE_NODE_STOPPED' }
            : { status: 'SUBMITTED', run_id: 'run-1' }
        );
        if (stage === 'authorization') expect(submit).not.toHaveBeenCalled();
      } finally {
        release();
        await coordinator.stop();
        await vi.waitFor(() => expect(store.recent(task.id)[0]?.status).not.toBe('CLAIMED'));
        database.close();
        vi.useRealTimers();
      }
    }
  );

  it('retains a failed scheduling drain from freeze until disposal', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2025-01-01T00:00:00Z'));
    const { database, store, task } = fixture(Date.now);
    const authorization = Promise.withResolvers<ScheduledRunContext>();
    const authorize = vi.fn(() => authorization.promise);
    const submit = vi.fn();
    const failure = new Error('SCHEDULE_STORE_WRITE_FAILED');
    const coordinator = new ScheduledSessionCoordinator({
      store: () => store,
      busy: () => false,
      authorize,
      submit,
      emitNotification: vi.fn(),
      sessionTitle: (id) => id
    });
    const finishAuthorization = () =>
      authorization.resolve({ secretEnvironment: {}, executionContext: { runner: 'codex' } });
    try {
      coordinator.start();
      await vi.advanceTimersByTimeAsync(task.nextRunAt! - Date.now());
      expect(authorize).toHaveBeenCalledOnce();
      vi.spyOn(store, 'finish').mockImplementationOnce(() => {
        throw failure;
      });
      const frozenDrain = coordinator.stop();
      finishAuthorization();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.finish).toHaveBeenCalledOnce();

      const disposalDrain = coordinator.stop();
      expect(disposalDrain).toBe(frozenDrain);
      await expect(disposalDrain).rejects.toBe(failure);
      expect(submit).not.toHaveBeenCalled();
    } finally {
      finishAuthorization();
      await coordinator.stop()?.catch(() => undefined);
      database.close();
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    'settles a submitted Run after scheduling stops (terminal notifications: %s)',
    (notifyOnTerminal) => {
      const { database, store, task } = fixture(() => Date.parse('2025-01-01T00:00:00Z'));
      const current = store.update(task.id, task.revision, { notifyOnTerminal });
      const occurrenceId = store.claim(task.id, current.nextRunAt!, current.revision)!;
      store.finish(occurrenceId, 'SUBMITTED', undefined, 'run-1');
      const emit = vi.fn();
      const coordinator = new ScheduledSessionCoordinator({
        store: () => store,
        busy: () => false,
        authorize: async () => ({
          secretEnvironment: {},
          executionContext: { runner: 'codex' as const }
        }),
        submit: async () => ({ runId: 'run-1' }),
        emitNotification: emit,
        sessionTitle: () => 'Current title'
      });
      try {
        coordinator.stop();
        store.update(task.id, current.revision, { name: 'Renamed' });
        coordinator.executionTerminated(
          { id: 'run-1', clientMessageId: occurrenceId, source: 'SCHEDULED' },
          'FAILED'
        );
        expect(store.recent(task.id)[0]).toMatchObject({ status: 'FAILED', run_id: 'run-1' });
        if (notifyOnTerminal) {
          expect(emit).toHaveBeenCalledOnce();
          expect(emit).toHaveBeenCalledWith(
            expect.objectContaining({
              event: expect.objectContaining({
                eventType: 'notification',
                payload: expect.objectContaining({
                  userId: 1,
                  sessionTitle: 'Current title',
                  notificationId: `schedule-terminal:${task.id}:${occurrenceId}`,
                  kind: 'SCHEDULE_TERMINAL'
                })
              })
            })
          );
        } else expect(emit).not.toHaveBeenCalled();
        store.finish(occurrenceId, 'SUBMITTED', undefined, 'late-submit-result');
        expect(store.recent(task.id)[0]).toMatchObject({ status: 'FAILED', run_id: 'run-1' });
        emit.mockClear();
        coordinator.executionTerminated(
          { id: 'ordinary', clientMessageId: 'ordinary' },
          'SUCCEEDED'
        );
        expect(emit).not.toHaveBeenCalled();
      } finally {
        database.close();
      }
    }
  );

  it('returns whether finish matched an active occurrence', () => {
    const { database, store, task } = fixture(() => Date.parse('2025-01-01T00:00:00Z'));
    try {
      const occurrenceId = store.claim(task.id, task.nextRunAt!, task.revision)!;
      expect(store.finish('missing-occurrence', 'FAILED', 'SCHEDULE_EXECUTION_FAILED')).toBe(false);
      expect(store.finish(occurrenceId, 'SUBMITTED', undefined, 'run-1')).toBe(true);
      expect(store.finish(occurrenceId, 'FAILED', 'SCHEDULE_RUN_FAILED', 'run-1')).toBe(true);
      expect(store.finish(occurrenceId, 'SUCCEEDED', undefined, 'run-1')).toBe(false);
    } finally {
      database.close();
    }
  });

  it.each([false, true])(
    'notifies an evicted terminal occurrence only if it can link to a Session (registered: %s)',
    (registeredSession) => {
      let now = Date.parse('2025-01-01T00:00:00Z');
      const { database, store, task } = fixture(() => now, true);
      const emit = vi.fn();
      const occurrenceChanged = vi.fn();
      const coordinator = new ScheduledSessionCoordinator({
        store: () => store,
        busy: () => false,
        authorize: vi.fn(),
        submit: vi.fn(),
        emitNotification: emit,
        occurrenceChanged,
        registeredSession: () => registeredSession,
        sessionTitle: (id) => id
      });
      try {
        const run = {
          id: 'older-run',
          clientMessageId: store.claim(task.id, task.nextRunAt!, task.revision)!,
          source: 'SCHEDULED' as const
        };
        expect(store.finish(run.clientMessageId, 'SUBMITTED', undefined, run.id)).toBe(true);
        for (let i = 0; i < 100; i++) {
          now = store.getById(task.id)!.nextRunAt!;
          expect(store.finish(store.claim(task.id, now, task.revision)!, 'SKIPPED')).toBe(true);
        }
        expect(store.occurrence(run.clientMessageId)?.status).toBe('SUBMITTED');

        coordinator.executionTerminated(run, 'SUCCEEDED');

        expect(store.occurrence(run.clientMessageId)).toBeUndefined();
        expect(occurrenceChanged).toHaveBeenCalledExactlyOnceWith(task.workspaceId);
        if (registeredSession) {
          expect(emit.mock.calls[0]?.[0]).toMatchObject({
            event: {
              payload: { targetType: 'WORKSPACE_SESSION', sessionId: task.sessionId, runId: run.id }
            }
          });
        } else expect(emit).not.toHaveBeenCalled();
      } finally {
        database.close();
      }
    }
  );

  it('does not notify after the task and occurrence are removed', () => {
    const { database, store, task } = fixture(() => Date.parse('2025-01-01T00:00:00Z'), true);
    const occurrenceId = store.claim(task.id, task.nextRunAt!, task.revision)!;
    const emit = vi.fn();
    const coordinator = new ScheduledSessionCoordinator({
      store: () => store,
      busy: () => false,
      authorize: async () => ({
        secretEnvironment: {},
        executionContext: { runner: 'codex' as const }
      }),
      submit: async () => ({ runId: 'run-1' }),
      emitNotification: emit,
      sessionTitle: (id) => id
    });
    try {
      expect(() => store.remove(task.id, task.revision)).toThrow('SCHEDULE_IN_PROGRESS');
      store.finish(occurrenceId, 'SKIPPED');
      store.remove(task.id, task.revision);
      coordinator.executionTerminated(
        { id: 'run-1', clientMessageId: occurrenceId, source: 'SCHEDULED' },
        'FAILED'
      );
      expect(store.recent(task.id)).toEqual([]);
      expect(emit).not.toHaveBeenCalled();
    } finally {
      database.close();
    }
  });

  it.each([
    'terminal-before-submit-result',
    'terminal-before-submit-rejection',
    'submit-rejection-before-terminal'
  ] as const)(
    'publishes only the winning terminal notification when %s occurs',
    async (ordering) => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse('2025-01-01T00:00:00Z'));
      const { database, store, task } = fixture(Date.now, true);
      const emit = vi.fn();
      const coordinator: ScheduledSessionCoordinator = new ScheduledSessionCoordinator({
        store: () => store,
        busy: () => false,
        authorize: async () => ({
          secretEnvironment: {},
          executionContext: { runner: 'codex' as const }
        }),
        submit: async (_task, occurrenceId, _context, begin) => {
          begin();
          if (ordering !== 'submit-rejection-before-terminal')
            coordinator.executionTerminated(
              { id: 'run-1', clientMessageId: occurrenceId, source: 'SCHEDULED' },
              'FAILED'
            );
          if (ordering !== 'terminal-before-submit-result')
            throw new Error('SCHEDULE_EXECUTION_FAILED');
          return { runId: 'run-1' };
        },
        emitNotification: emit,
        sessionTitle: (id) => id
      });
      try {
        coordinator.start();
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);

        const terminalWon = ordering !== 'submit-rejection-before-terminal';
        expect(store.recent(task.id)[0]).toMatchObject({
          status: 'FAILED',
          code: terminalWon ? 'SCHEDULE_RUN_FAILED' : 'SCHEDULE_SUBMISSION_OUTCOME_UNKNOWN',
          run_id: terminalWon ? 'run-1' : null
        });
        expect(emit).toHaveBeenCalledOnce();
        expect(
          (emit.mock.calls[0]![0] as { event: { payload: Record<string, unknown> } }).event.payload
        ).toMatchObject({
          kind: terminalWon ? 'SCHEDULE_TERMINAL' : 'SCHEDULE_FAILED',
          notificationId: `${terminalWon ? 'schedule-terminal' : 'schedule'}:${task.id}:${store.recent(task.id)[0]!.id}`
        });

        coordinator.executionTerminated(
          {
            id: 'run-1',
            clientMessageId: store.recent(task.id)[0]!.id as string,
            source: 'SCHEDULED'
          },
          'FAILED'
        );
        expect(emit).toHaveBeenCalledOnce();
        expect(store.recent(task.id)[0]).toMatchObject({
          status: 'FAILED',
          code: terminalWon ? 'SCHEDULE_RUN_FAILED' : 'SCHEDULE_SUBMISSION_OUTCOME_UNKNOWN',
          run_id: terminalWon ? 'run-1' : null
        });
      } finally {
        await coordinator.stop();
        database.close();
        vi.useRealTimers();
      }
    }
  );

  it('notifies task change proposals even when task outcome notifications are disabled', () => {
    const { database, store, task } = fixture(Date.now);
    try {
      const notify = vi.fn();
      const coordinator = new ScheduledSessionCoordinator({
        store: () => store,
        busy: () => false,
        authorize: async () => ({
          secretEnvironment: {},
          executionContext: { runner: 'codex' as const }
        }),
        submit: async () => ({ runId: 'unused' }),
        sessionTitle: () => 'Session',
        emitNotification: notify
      });
      expect(task.notifyOnTerminal).toBe(false);
      coordinator.proposalCreated(task.id, 'proposal-1');
      expect(notify).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          event: expect.objectContaining({
            payload: expect.objectContaining({
              kind: 'SCHEDULE_PROPOSAL',
              userId: task.ownerUserId
            })
          })
        })
      );
    } finally {
      database.close();
    }
  });

  it('does not replay an overdue occurrence after restart', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse('2025-01-01T00:00:00Z'));
      const { database, store, task } = fixture(Date.now, true);
      vi.setSystemTime(Date.parse('2025-01-01T03:20:00Z'));
      const submit = vi.fn(async () => ({ runId: 'run-1' }));
      const notify = vi.fn();
      const coordinator = new ScheduledSessionCoordinator({
        store: () => store,
        busy: () => false,
        authorize: async () => ({
          secretEnvironment: {},
          executionContext: { runner: 'codex' as const }
        }),
        submit,
        emitNotification: notify,
        sessionTitle: (id) => id
      });
      coordinator.start();
      await vi.waitFor(() => expect(store.recent(task.id)).toHaveLength(1));
      expect(store.recent(task.id)[0]).toMatchObject({
        status: 'SKIPPED',
        code: 'SCHEDULE_NODE_RESTARTED'
      });
      expect(submit).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledOnce();
      expect(store.getById(task.id)?.nextRunAt).toBe(Date.parse('2025-01-01T04:00:00Z'));
      coordinator.stop();
      database.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    'skips a busy session without credentials (notifications: %s)',
    async (enabled) => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse('2025-01-01T00:00:00Z'));
        const { database, store, task } = fixture(Date.now, enabled);
        const authorize = vi.fn(async () => ({
          secretEnvironment: {},
          executionContext: { runner: 'codex' as const }
        }));
        const notify = vi.fn();
        const coordinator = new ScheduledSessionCoordinator({
          store: () => store,
          busy: () => true,
          authorize,
          submit: async () => ({ runId: 'run-1' }),
          emitNotification: notify,
          sessionTitle: (id) => id
        });
        coordinator.start();
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(store.recent(task.id)[0]).toMatchObject({
          status: 'SKIPPED',
          code: 'SCHEDULE_SESSION_BUSY'
        });
        expect(authorize).not.toHaveBeenCalled();
        expect(notify).toHaveBeenCalledTimes(enabled ? 1 : 0);
        coordinator.stop();
        database.close();
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it.each([false, true])(
    'records an unknown submission without a Run (notifications: %s)',
    async (enabled) => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse('2025-01-01T00:00:00Z'));
      const { database, store, task } = fixture(Date.now, enabled);
      const notify = vi.fn();
      const coordinator = new ScheduledSessionCoordinator({
        store: () => store,
        busy: () => false,
        authorize: async () => ({
          secretEnvironment: {},
          executionContext: { runner: 'codex' as const }
        }),
        submit: async (_task, _id, _context, begin) => {
          begin();
          throw new Error('SCHEDULE_EXECUTION_FAILED');
        },
        emitNotification: notify,
        sessionTitle: (id) => id
      });
      try {
        coordinator.start();
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(store.recent(task.id)[0]).toMatchObject({
          status: 'FAILED',
          code: 'SCHEDULE_SUBMISSION_OUTCOME_UNKNOWN'
        });
        expect(notify).toHaveBeenCalledTimes(enabled ? 1 : 0);
      } finally {
        await coordinator.stop();
        database.close();
        vi.useRealTimers();
      }
    }
  );

  it('leaves a persisted Run in charge of the result if its receipt fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2025-01-01T00:00:00Z'));
    const { database, store, task } = fixture(Date.now, true);
    const emit = vi.fn();
    const coordinator: ScheduledSessionCoordinator = new ScheduledSessionCoordinator({
      store: () => store,
      busy: () => false,
      authorize: async () => ({ secretEnvironment: {}, executionContext: { runner: 'codex' } }),
      submit: async (_task, id, _context, begin) => {
        begin();
        coordinator.executionStarted(
          { id: 'run-1', clientMessageId: id, source: 'SCHEDULED', workspaceId: task.workspaceId },
          Date.now(),
          task.sessionId
        );
        throw new Error('SCHEDULE_EXECUTION_FAILED');
      },
      emitNotification: emit,
      sessionTitle: (id) => id
    });
    try {
      coordinator.start();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      const [occurrence] = store.recent(task.id);
      expect(occurrence).toMatchObject({ status: 'SUBMITTED', run_id: 'run-1', code: null });
      expect(emit).not.toHaveBeenCalled();
      coordinator.executionTerminated(
        { id: 'run-1', clientMessageId: String(occurrence!.id), source: 'SCHEDULED' },
        'SUCCEEDED'
      );
      expect(store.recent(task.id)[0]).toMatchObject({ status: 'SUCCEEDED', run_id: 'run-1' });
      expect(emit).toHaveBeenCalledOnce();
    } finally {
      await coordinator.stop();
      database.close();
      vi.useRealTimers();
    }
  });

  it('uses the latest notification setting after authorization changes the task', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2025-01-01T00:00:00Z'));
    const { database, store, task } = fixture(Date.now, true);
    const notify = vi.fn();
    const submit = vi.fn(async () => ({ runId: 'run-1' }));
    const coordinator = new ScheduledSessionCoordinator({
      store: () => store,
      busy: () => false,
      authorize: async () => {
        store.update(task.id, task.revision, { notifyOnTerminal: false });
        return { secretEnvironment: {}, executionContext: { runner: 'codex' as const } };
      },
      submit,
      emitNotification: notify,
      sessionTitle: (id) => id
    });
    try {
      coordinator.start();
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      expect(store.recent(task.id)[0]).toMatchObject({
        status: 'SKIPPED',
        code: 'SCHEDULE_TASK_CHANGED'
      });
      expect(submit).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      coordinator.proposalCreated(task.id, 'proposal-1');
      expect(notify).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          event: expect.objectContaining({
            payload: expect.objectContaining({ kind: 'SCHEDULE_PROPOSAL' })
          })
        })
      );
    } finally {
      await coordinator.stop();
      database.close();
      vi.useRealTimers();
    }
  });

  it('does not admit the saved input when the owner pauses during submission preparation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2025-01-01T00:00:00Z'));
    const { database, store, task } = fixture(Date.now);
    const release = vi.fn();
    const accept = vi.fn();
    const coordinator = new ScheduledSessionCoordinator({
      store: () => store,
      busy: () => false,
      authorize: async () => ({
        release,
        secretEnvironment: {},
        executionContext: { runner: 'codex' }
      }),
      submit: async (_task, _id, _context, begin) => {
        expect(store.recent(task.id)[0]?.status).toBe('CLAIMED');
        await Promise.resolve();
        store.update(task.id, task.revision, { enabled: false });
        begin();
        accept();
        return { runId: 'not-accepted' };
      },
      emitNotification: vi.fn(),
      sessionTitle: (id) => id
    });
    try {
      coordinator.start();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(accept).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
      expect(store.recent(task.id)[0]).toMatchObject({
        status: 'SKIPPED',
        code: 'SCHEDULE_TASK_CHANGED',
        run_id: null
      });
    } finally {
      await coordinator.stop();
      database.close();
      vi.useRealTimers();
    }
  });
});

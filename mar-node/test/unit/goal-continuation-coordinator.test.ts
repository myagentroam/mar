import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeRuntimeState } from '../../src/runtime-state.js';
import { CommandStateStore } from '../../src/runner-command-engine.js';
import { GoalRuntime } from '../../src/service/goal-runtime.js';
import { RunnerRegistry } from '../../src/runner/runner-registry.js';
import { MarAgentRunner } from '../../src/runner/mar-agent-runner.js';
import { GoalContinuationCoordinator } from '../../src/service/goal-continuation-coordinator.js';
import type { PreparedExecutionInput } from '../../src/service/continuous-run-coordinator.js';

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const runtime = new NodeRuntimeState(
    () => 'node',
    (id) => ({
      id,
      path: '/workspace',
      kind: 'DIRECTORY',
      gitSummary: null,
      createdAt: 1,
      updatedAt: 1
    })
  );
  const session = runtime.createAgentSession({
    workspaceId: 'workspace',
    cwd: '/workspace',
    runner: 'mar-agent'
  });
  const goals = new GoalRuntime(() => undefined);
  const runners = new RunnerRegistry([new MarAgentRunner()]);
  goals.start(session.id, 'Finish the task');
  const commands = new CommandStateStore();
  const emitSession = vi.fn();
  const submit = vi.fn(async (_input: unknown): Promise<unknown> => ({}));
  let input: PreparedExecutionInput<unknown>;
  const queue = {
    pending: (executionId: string) => (executionId === input.runId ? input : undefined),
    hasExecutionStarted: () => true,
    removeGoalQueue: vi.fn(),
    removePendingQueue: vi.fn(),
    deleteQueueItem: vi.fn(),
    rejectStaleGoal: vi.fn()
  };
  const coordinator = new GoalContinuationCoordinator({
    goals,
    runners: () => runners,
    runtime,
    commands,
    queue: () => queue,
    submit,
    emitRun: vi.fn(),
    present: (value) => value,
    emitSession,
    database: () => undefined
  });
  input = {
    sessionId: session.id,
    runId: 'execution',
    goal: coordinator.reference(session.id),
    secretEnvironment: {},
    executionContext: { runner: 'mar-agent' }
  } as PreparedExecutionInput<unknown>;
  return { coordinator, goals, runtime, session, input, commands, emitSession, submit, queue };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Goal transient orchestration', () => {
  it('keeps the original user when a pre-start failure retry enters the Goal queue', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.queue.hasExecutionStarted = () => false;
    f.runtime.createMessageRun({
      runId: f.input.runId,
      sessionId: f.session.id,
      clientMessageId: 'original-goal',
      content: 'Continue the goal',
      initiatedByUserId: 41
    });
    let queuedOwner: number | undefined;
    f.submit.mockImplementation(async (value) => {
      const input = value as { content: string; initiatedByUserId?: number };
      const { item } = f.runtime.createQueueItem({
        sessionId: f.session.id,
        clientMessageId: 'retried-goal',
        content: input.content,
        goalInput: true,
        ...(input.initiatedByUserId === undefined
          ? {}
          : { initiatedByUserId: input.initiatedByUserId })
      });
      queuedOwner = item.initiatedByUserId;
      return {};
    });
    try {
      f.coordinator.executionTerminating(f.input.runId, 'FAILED');
      expect(f.coordinator.restartExecution(f.session.id)).toMatchObject({ initiatedByUserId: 41 });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.submit).toHaveBeenCalledWith(expect.objectContaining({ initiatedByUserId: 41 }));
      expect(queuedOwner).toBe(41);
      expect(f.coordinator.restartExecution(f.session.id)).toBeUndefined();
    } finally {
      f.coordinator.dispose();
    }
  });

  it('discards a waiting Goal retry when the current unbound Execution is unexpectedly interrupted before handoff', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.queue.hasExecutionStarted = () => false;
    f.coordinator.publishGoalState(f.session, f.goals.get(f.session.id)!);
    try {
      f.coordinator.executionTerminating(f.input.runId, 'FAILED');
      expect(f.coordinator.keepRunActive(f.session.id)).toBe(true);
      f.coordinator.freeze();
      f.coordinator.executionTerminating('unbound-execution', 'INTERRUPTED', {
        kind: 'unexpected-interruption',
        sessionId: f.session.id
      });

      expect(f.goals.get(f.session.id)).toBeUndefined();
      expect(f.commands.get(f.session.id, 'goal')).toBeUndefined();
      expect(f.coordinator.restartExecution(f.session.id)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.submit).not.toHaveBeenCalled();
    } finally {
      f.coordinator.dispose();
    }
  });

  it('rejects an unauthorized child model before changing its Goal or queue', async () => {
    const f = fixture();
    const child = f.runtime.createAgentSession({
      workspaceId: f.session.workspaceId,
      cwd: f.session.cwd,
      runner: 'mar-agent',
      parentSessionId: f.session.id,
      modelId: 'not-authorized',
      access: 'full-access'
    });
    const previous = f.goals.start(child.id, 'Keep the existing goal');
    try {
      await expect(
        f.coordinator.start({
          session: child,
          objective: 'Must not replace the goal',
          secretEnvironment: {},
          executionContext: { runner: 'mar-agent' }
        })
      ).rejects.toThrow('MAR_AGENT_SUBAGENT_MODEL_UNAVAILABLE');
      expect(f.goals.get(child.id)).toEqual(previous);
      expect(f.runtime.getAgentSession(child.id)?.access).toBe('full-access');
      expect(f.queue.removeGoalQueue).not.toHaveBeenCalled();
      expect(f.submit).not.toHaveBeenCalled();
      expect(f.emitSession).not.toHaveBeenCalled();
    } finally {
      f.coordinator.dispose();
    }
  });

  it('queues an updated Goal behind the active Run without replacing its execution', async () => {
    const f = fixture();
    const run = f.runtime.createMessageRun({
      sessionId: f.session.id,
      clientMessageId: 'active',
      content: 'work in progress'
    }).run;
    await f.coordinator.start({
      session: f.session,
      objective: 'Updated objective',
      secretEnvironment: {},
      executionContext: { runner: 'mar-agent' },
      preserveActiveRun: true
    });
    expect(f.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        deliveryIntent: 'QUEUE',
        objective: 'Updated objective'
      })
    );
    expect(f.runtime.activeSessionRun(f.session.id)?.id).toBe(run.id);
    expect(f.goals.get(f.session.id)?.objective).toBe('Updated objective');
    f.coordinator.dispose();
  });

  it('starts a Goal normally when no Run is active', async () => {
    const f = fixture();
    await f.coordinator.start({
      session: f.session,
      objective: 'Updated objective',
      secretEnvironment: {},
      executionContext: { runner: 'mar-agent' },
      preserveActiveRun: true
    });
    expect(f.submit).toHaveBeenCalledWith(expect.objectContaining({ deliveryIntent: 'SEND' }));
    f.coordinator.dispose();
  });

  it('submits the initial body once with the new Goal reference', async () => {
    const f = fixture();
    await f.coordinator.start({
      session: f.session,
      objective: 'New objective',
      messageContent: 'Once only',
      clientMessageId: 'network-body',
      secretEnvironment: {},
      executionContext: { runner: 'mar-agent' },
      preserveActiveRun: true
    });
    const goal = f.goals.get(f.session.id)!;
    expect(f.submit).toHaveBeenCalledOnce();
    expect(f.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'start',
        messageContent: 'Once only',
        clientMessageId: 'network-body',
        deliveryIntent: 'SEND',
        goal: expect.objectContaining({ id: goal.id, revision: goal.revision })
      })
    );
    f.coordinator.dispose();
  });

  it('does not implicitly replace an active Run when the Goal includes a body', async () => {
    const f = fixture();
    const run = f.runtime.createMessageRun({
      sessionId: f.session.id,
      clientMessageId: 'active',
      content: 'in progress'
    }).run;
    await f.coordinator.start({
      session: f.session,
      objective: 'New objective',
      messageContent: 'Queued body',
      secretEnvironment: {},
      executionContext: { runner: 'mar-agent' },
      preserveActiveRun: true
    });
    expect(f.submit).toHaveBeenCalledOnce();
    expect(f.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        deliveryIntent: 'QUEUE',
        messageContent: 'Queued body'
      })
    );
    expect(f.runtime.activeSessionRun(f.session.id)?.id).toBe(run.id);
    f.coordinator.dispose();
  });

  it('passes the accepted Runner context unchanged into the next Goal execution', async () => {
    const f = fixture();
    await f.coordinator.maintainGoalContinuation(f.input, true);
    expect(f.submit).toHaveBeenCalledOnce();
    expect((f.submit.mock.calls[0]![0] as { executionContext: unknown }).executionContext).toBe(
      f.input.executionContext
    );
    f.coordinator.dispose();
  });

  it('does not republish a retired Goal when an admitted continuation settles late', async () => {
    const f = fixture();
    const pending = gate<unknown>();
    f.submit.mockImplementation(() => pending.promise);
    const starting = f.coordinator.maintainGoalContinuation(f.input, true);
    expect(f.goals.get(f.session.id)?.turns).toBe(1);
    f.coordinator.clear(f.session);
    f.emitSession.mockClear();
    pending.resolve({});
    await starting;
    expect(f.goals.get(f.session.id)).toBeUndefined();
    expect(f.commands.get(f.session.id, 'goal')).toBeUndefined();
    expect(f.emitSession).not.toHaveBeenCalled();
    expect(f.coordinator.keepRunActive(f.session.id)).toBe(false);
    f.coordinator.dispose();
  });

  it('settles a stale continuation Run through the deliberate Goal invalidation path', async () => {
    const f = fixture();
    const receipt = gate<unknown>();
    f.submit.mockReturnValueOnce(receipt.promise);
    const starting = f.coordinator.maintainGoalContinuation(f.input, false);
    const { run } = f.runtime.createMessageRun({
      sessionId: f.session.id,
      clientMessageId: 'stale-goal',
      content: 'Continue the old goal'
    });
    try {
      const latest = f.goals.start(f.session.id, 'Work on the new objective');
      receipt.resolve({ run });
      await starting;

      expect(f.queue.rejectStaleGoal).toHaveBeenCalledExactlyOnceWith(run.id);
      expect(f.goals.get(f.session.id)).toEqual(latest);
    } finally {
      f.coordinator.dispose();
    }
  });

  it('disposes pending orchestration without publishing late results or scheduling retries', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const pending = gate<unknown>();
    f.submit.mockImplementation(() => pending.promise);
    const starting = f.coordinator.maintainGoalContinuation(f.input, true);
    f.coordinator.dispose();
    pending.resolve({});
    await starting;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.emitSession).not.toHaveBeenCalled();
    expect(f.submit).toHaveBeenCalledOnce();
    expect(f.coordinator.keepRunActive(f.session.id)).toBe(false);
    expect(f.coordinator.goalGenerationCurrent(f.session.id, f.input.goal!)).toBe(false);
  });

  it('freezes autonomous retries while preserving references for admitted restore inputs', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.submit.mockRejectedValue(new Error('TEMPORARY_FAILURE'));
    await f.coordinator.maintainGoalContinuation(f.input, false);
    expect(f.coordinator.keepRunActive(f.session.id)).toBe(true);
    f.coordinator.freeze();
    expect(f.coordinator.prepareInsertion(f.session.id, 'restore-input', f.input.goal!)).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.submit).toHaveBeenCalledOnce();
    expect(f.goals.get(f.session.id)?.status).toBe('active');
    f.coordinator.dispose();
  });

  it('does not let an older same-generation success cancel a newer submission retry', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const older = gate<unknown>();
    f.submit.mockImplementationOnce(() => older.promise);
    f.submit.mockRejectedValueOnce(new Error('PREPARATION_FAILED'));
    const first = f.coordinator.maintainGoalContinuation(f.input, false);
    await f.coordinator.maintainGoalContinuation(f.input, false);
    older.resolve({});
    await first;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.submit).toHaveBeenCalledTimes(3);
    f.coordinator.dispose();
  });

  it('invalidates an old execution reference after clear and restoration of the same Goal identity', () => {
    const f = fixture();
    const snapshot = f.goals.restartState(f.session.id)!;
    f.coordinator.clear(f.session);
    f.goals.restoreRestartState(snapshot);
    const restored = f.coordinator.reference(f.session.id);
    expect(restored).toMatchObject({ id: f.input.goal!.id, revision: f.input.goal!.revision });
    expect(restored.epoch).not.toBe(f.input.goal!.epoch);
    expect(f.coordinator.goalGenerationCurrent(f.session.id, f.input.goal!)).toBe(false);
    expect(f.coordinator.goalGenerationCurrent(f.session.id, restored)).toBe(true);
    f.coordinator.dispose();
  });
});

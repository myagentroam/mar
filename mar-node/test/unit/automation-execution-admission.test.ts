import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutomationDispatch, AutomationPrepare } from '@myagentroam/protocol';
import { AutomationExecutionAdmission } from '../../src/application/automation-execution-admission.js';
import type { ScheduledExecutionService } from '../../src/application/scheduled-execution-service.js';
import { NodeDatabase } from '../../src/database.js';
import type { NodeAgentSession } from '../../src/session/contracts.js';
import type { NodeAgentRun } from '../../src/runtime-model.js';

function fixture(database: NodeDatabase) {
  const dispatch: AutomationDispatch = {
    executionId: randomUUID(),
    taskId: randomUUID(),
    workspaceId: 'workspace',
    revision: 1,
    ownerUserId: 2,
    objective: 'Check the workspace.',
    source: 'webhook',
    target: { kind: 'existing', sessionId: 'session', runner: 'mar-agent' }
  };
  const runId = randomUUID();
  const session = {
    workspaceId: 'workspace',
    runner: 'mar-agent',
    modelId: 'model'
  } as NodeAgentSession;
  const release = vi.fn();
  const prepare = vi.fn(async (_request: AutomationPrepare) => ({ secretEnvironment: {} }));
  const permit = vi.fn(async () => {});
  const authorize = vi.fn<ScheduledExecutionService['prepare']>(async (_task, resolve) => {
    await resolve({ runner: 'mar-agent', sessionId: 'session', modelId: 'model' });
    return {
      sessionId: 'session',
      release,
      secretEnvironment: {},
      executionContext: { runner: 'mar-agent' }
    };
  });
  const submit = vi.fn<ScheduledExecutionService['submit']>(
    async (_task, _id, _context, begin, _webhook, admission) => {
      await admission!.permit();
      admission!.check(session);
      begin();
      admission!.accepted({ runId });
      return { runId };
    }
  );
  const options = {
    database: () => database.raw,
    execution: { prepare: authorize, submit },
    prepare,
    permit,
    checkAvailability: vi.fn()
  };
  return { dispatch, runId, session, release, permit, authorize, submit, options };
}

describe('Node automation execution admission', () => {
  let database: NodeDatabase;
  beforeEach(() => {
    database = new NodeDatabase(':memory:', 'automation-admission');
  });
  afterEach(() => database?.close());
  it('lets a fence win while the hosted runtime is still opening the session', async () => {
    const f = fixture(database);
    const admission = new AutomationExecutionAdmission(f.options);
    const id = f.dispatch.executionId;
    const reserve = await admission.beginConversation(id, new AbortController().signal);
    expect(admission.fence(id).state).toBe('FENCED');
    expect(reserve).toThrow('SCHEDULE_TASK_CHANGED');
    expect(admission.fence(id).state).toBe('FENCED');
  });

  it('leaves a rejected hosted queue admission fenceable if its receipt cannot be persisted', async () => {
    const f = fixture(database);
    const admission = new AutomationExecutionAdmission(f.options);
    const id = f.dispatch.executionId;
    const reserve = await admission.beginConversation(id, new AbortController().signal);
    database.raw
      .exec(`CREATE TEMP TRIGGER fail_queue_insert BEFORE INSERT ON automation_execution_receipts WHEN json_extract(NEW.receipt,'$.state')='QUEUED' BEGIN SELECT RAISE(ABORT,'queue write failed'); END;
 CREATE TEMP TRIGGER fail_queue_update BEFORE UPDATE ON automation_execution_receipts WHEN json_extract(NEW.receipt,'$.state')='QUEUED' BEGIN SELECT RAISE(ABORT,'queue write failed'); END;`);
    expect(() => reserve({ sessionId: 'chat', queueItemId: randomUUID() })).toThrow(
      'queue write failed'
    );
    expect(admission.fence(id)).toEqual({ executionId: id, state: 'FENCED' });
  });
  it('fences a queued hosted delivery with its actual receipt before the Run starts', async () => {
    const f = fixture(database),
      publishFact = vi.fn();
    const admission = new AutomationExecutionAdmission({ ...f.options, publishFact });
    const executionId = f.dispatch.executionId,
      queueItemId = randomUUID();
    const reserve = await admission.beginConversation(executionId, new AbortController().signal);
    reserve({ sessionId: 'chat', queueItemId });
    expect(admission.fence(executionId)).toEqual({
      executionId,
      state: 'QUEUED',
      sessionId: 'chat',
      queueItemId
    });
    admission.removeConversationQueueItem(executionId, 2, queueItemId);
    expect(publishFact).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'queueRemoved',
        executionId,
        queueItemId,
        workspaceId: '@conversation:2'
      })
    );
  });
  it('shares the reservation fence with hosted launches and publishes only execution facts', async () => {
    const f = fixture(database);
    const publishFact = vi.fn(),
      notifyTerminal = vi.fn();
    const admission = new AutomationExecutionAdmission({
      ...f.options,
      publishFact,
      notifyTerminal
    });
    const id = f.dispatch.executionId,
      signal = new AbortController().signal;
    const reserve = await admission.beginConversation(id, signal);
    reserve();
    expect(admission.fence(id).state).toBe('UNKNOWN');
    expect(await admission.beginConversation(id, signal)).toThrow('SCHEDULE_TASK_CHANGED');
    admission.observeConversation(id, 2, 'chat', f.runId, 1);
    expect(admission.fence(id)).toMatchObject({
      state: 'SUBMITTED',
      runId: f.runId,
      sessionId: 'chat'
    });
    admission.observeConversation(id, 2, 'chat', f.runId, 2, 'SUCCEEDED');
    expect(publishFact.mock.calls.map(([fact]) => fact.kind)).toEqual(['started', 'finished']);
    expect(notifyTerminal).not.toHaveBeenCalled();
  });

  it('coalesces concurrent submissions and replays only the persisted receipt', async () => {
    const f = fixture(database);
    const admission = new AutomationExecutionAdmission(f.options);
    const signal = new AbortController().signal;
    const expected = {
      executionId: f.dispatch.executionId,
      state: 'SUBMITTED',
      sessionId: 'session',
      runId: f.runId
    };
    expect(
      await Promise.all([
        admission.execute(f.dispatch, signal),
        admission.execute(f.dispatch, signal)
      ])
    ).toEqual([expected, expected]);
    expect(await new AutomationExecutionAdmission(f.options).execute(f.dispatch, signal)).toEqual(
      expected
    );
    expect(f.authorize).toHaveBeenCalledTimes(1);
    expect(f.submit).toHaveBeenCalledTimes(1);
    expect(admission.fence(f.dispatch.executionId)).toEqual(expected);
    expect(f.release).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'admits existing-session Webhooks in arrival order even when the first prepare stalls (fails: %s)',
    async (fails) => {
      const f = fixture(database);
      const first = f.dispatch;
      const second = { ...first, executionId: randomUUID(), taskId: randomUUID() };
      const cancelled = { ...first, executionId: randomUUID() };
      const independent: AutomationDispatch = {
        ...first,
        executionId: randomUUID(),
        target: { kind: 'existing', sessionId: 'independent', runner: 'mar-agent' }
      };
      const prepared: string[] = [];
      const accepted: string[] = [];
      const preparing = Promise.withResolvers<void>();
      const firstPreparation = Promise.withResolvers<void>();
      const firstAfterAdmission = Promise.withResolvers<void>();
      f.options.prepare.mockImplementation(async ({ executionId }) => {
        prepared.push(executionId);
        if (executionId === first.executionId) {
          preparing.resolve();
          await firstPreparation.promise;
          if (fails) throw new Error('PREPARATION_FAILED');
        }
        return { secretEnvironment: {} };
      });
      f.submit.mockImplementation(async (_task, id, _context, begin, _webhook, check) => {
        await check!.permit();
        check!.check(f.session);
        begin();
        accepted.push(id);
        const receipt = { queueItemId: randomUUID() };
        check!.accepted(receipt);
        if (id === first.executionId) await firstAfterAdmission.promise;
        return receipt;
      });
      const admission = new AutomationExecutionAdmission(f.options);
      const signal = new AbortController().signal;
      const controller = new AbortController();
      const firstResult = admission.execute(first, signal);
      await preparing.promise;
      const cancelledWhileWaiting = vi.fn();
      const cancelledResult = expect(admission.execute(cancelled, controller.signal))
        .rejects.toThrow('CANCELLED')
        .then(cancelledWhileWaiting);
      controller.abort(new Error('CANCELLED'));
      const secondResult = cancelledResult.then(() => admission.execute(second, signal));
      try {
        await expect(admission.execute(independent, signal)).resolves.toMatchObject({
          state: 'QUEUED'
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(cancelledWhileWaiting).toHaveBeenCalledOnce();
        expect(prepared).toEqual([first.executionId, independent.executionId]);
        expect(accepted).toEqual([independent.executionId]);
        const firstFailure = fails
          ? expect(firstResult).rejects.toThrow('PREPARATION_FAILED')
          : undefined;
        firstPreparation.resolve();
        await firstFailure;
        await cancelledResult;
        await expect(secondResult).resolves.toMatchObject({ state: 'QUEUED' });
        expect(accepted).toEqual([
          independent.executionId,
          ...(fails ? [] : [first.executionId]),
          second.executionId
        ]);
      } finally {
        firstPreparation.resolve();
        firstAfterAdmission.resolve();
        await Promise.allSettled([firstResult, cancelledResult, secondResult]);
      }
    }
  );

  it.each([false, true])(
    're-enters admission after cancellation and honors fencing (%s)',
    async (fenced) => {
      const f = fixture(database);
      const dispatch = { ...f.dispatch, source: 'timed' } as const;
      const admission = new AutomationExecutionAdmission(f.options);
      const old = new AbortController();
      const entered = Promise.withResolvers<void>();
      const cleanup = Promise.withResolvers<void>();
      f.submit.mockImplementationOnce(async () => {
        entered.resolve();
        await cleanup.promise;
        old.signal.throwIfAborted();
        throw new Error('UNEXPECTED_SUBMISSION');
      });
      const first = expect(admission.execute(dispatch, old.signal)).rejects.toThrow('Cancelled');
      await entered.promise;
      old.abort(new Error('Cancelled'));
      const signal = new AbortController().signal;
      const retries = Promise.all([
        admission.execute(dispatch, signal),
        admission.execute(dispatch, signal)
      ]);
      void retries.catch(() => undefined);
      expect(f.authorize).toHaveBeenCalledOnce();
      if (fenced) expect(admission.fence(dispatch.executionId).state).toBe('FENCED');
      cleanup.resolve();
      await first;
      expect(f.release).toHaveBeenCalledOnce();
      if (fenced) {
        await expect(retries).rejects.toThrow('SCHEDULE_TASK_CHANGED');
        expect(f.authorize).toHaveBeenCalledOnce();
        expect(f.permit).not.toHaveBeenCalled();
        return;
      }
      const receipts = await retries;
      expect(receipts[0]).toMatchObject({
        executionId: f.dispatch.executionId,
        state: 'SUBMITTED',
        runId: f.runId
      });
      expect(receipts[1]).toEqual(receipts[0]);
      expect(f.authorize).toHaveBeenCalledTimes(2);
      expect(f.permit).toHaveBeenCalledOnce();
    }
  );

  it('fences an in-flight permit before the Session can accept it', async () => {
    const f = fixture(database);
    const admission = new AutomationExecutionAdmission(f.options);
    const entered = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    f.permit.mockImplementationOnce(() => {
      entered.resolve();
      return reply.promise;
    });
    const signal = new AbortController().signal;
    const attempt = expect(admission.execute(f.dispatch, signal)).rejects.toThrow(
      'SCHEDULE_TASK_CHANGED'
    );
    await entered.promise;
    expect(admission.fence(f.dispatch.executionId)).toEqual({
      executionId: f.dispatch.executionId,
      state: 'FENCED'
    });
    reply.resolve();
    await attempt;
    await expect(
      new AutomationExecutionAdmission(f.options).execute(f.dispatch, signal)
    ).rejects.toThrow('SCHEDULE_TASK_CHANGED');
    expect(f.release).toHaveBeenCalledOnce();
  });

  it('reports a committed chat start even when the receipt update fails without allowing replay', async () => {
    const f = fixture(database),
      publishFact = vi.fn();
    const admission = new AutomationExecutionAdmission({ ...f.options, publishFact });
    const id = f.dispatch.executionId;
    const reserve = await admission.beginConversation(id, new AbortController().signal);
    reserve();
    database.raw.exec(
      "CREATE TEMP TRIGGER fail_update BEFORE UPDATE ON automation_execution_receipts BEGIN SELECT RAISE(ABORT,'failed'); END"
    );
    admission.observeConversation(id, 2, 'chat', f.runId, 1);
    expect(publishFact).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'started', executionId: id, runId: f.runId })
    );
    expect(admission.fence(id).state).toBe('UNKNOWN');
    expect(reserve).toThrow('SCHEDULE_TASK_CHANGED');
  });
  it('keeps Workspace terminal handling independent of both transport failures', async () => {
    const f = fixture(database),
      notifyTerminal = vi.fn(() => {
        throw new Error('notify offline');
      });
    const admission = new AutomationExecutionAdmission({
      ...f.options,
      notifyTerminal,
      publishFact: () => {
        throw new Error('offline');
      }
    });
    const run = {
      id: f.runId,
      source: 'SCHEDULED',
      clientMessageId: f.dispatch.executionId,
      workspaceId: f.dispatch.workspaceId
    } as NodeAgentRun;
    await admission.execute(f.dispatch, new AbortController().signal);
    expect(admission.observe(run, 1, 'session')).toBe(true);
    expect(admission.observe(run, 2, 'session', 'SUCCEEDED')).toBe(true);
    expect(notifyTerminal).toHaveBeenCalledOnce();
  });
  it('publishes a distinct terminal notification only for the admitted automation Run', async () => {
    const f = fixture(database);
    const publishFact = vi.fn();
    const notifyTerminal = vi.fn();
    const admission = new AutomationExecutionAdmission({
      ...f.options,
      publishFact,
      notifyTerminal
    });
    const run = {
      id: f.runId,
      source: 'SCHEDULED',
      clientMessageId: f.dispatch.executionId,
      workspaceId: f.dispatch.workspaceId
    } as NodeAgentRun;
    expect(admission.observe(run, 1, 'session', 'FAILED')).toBe(false);
    await admission.execute(f.dispatch, new AbortController().signal);
    expect(admission.observe(run, 2, 'session')).toBe(true);
    expect(notifyTerminal).not.toHaveBeenCalled();
    const session = { id: 'session', title: 'Test session', group: 'MAIN' } as const;
    expect(admission.observe(run, 3, 'session', 'SUCCEEDED', undefined, session)).toBe(true);
    expect(publishFact).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'finished', at: 3 })
    );
    expect(notifyTerminal).toHaveBeenCalledExactlyOnceWith({
      executionId: f.dispatch.executionId,
      workspaceId: f.dispatch.workspaceId,
      runId: f.runId,
      outcome: 'SUCCEEDED',
      session
    });
  });

  it('does not mark a cancelled attempt or retry an attempt with an unknown outcome', async () => {
    const f = fixture(database);
    const admission = new AutomationExecutionAdmission(f.options);
    const controller = new AbortController();
    f.permit.mockImplementationOnce(async () =>
      controller.abort(new Error('SCHEDULE_TASK_CHANGED'))
    );
    await expect(admission.execute(f.dispatch, controller.signal)).rejects.toThrow(
      'SCHEDULE_TASK_CHANGED'
    );
    expect(database.raw.prepare('SELECT id FROM automation_execution_receipts').all()).toEqual([]);
    f.submit.mockImplementationOnce(async (_task, _id, _context, begin, _webhook, check) => {
      await check!.permit();
      check!.check(f.session);
      begin();
      throw new Error('NODE_STOPPED');
    });
    const signal = new AbortController().signal;
    await expect(admission.execute(f.dispatch, signal)).rejects.toThrow('NODE_STOPPED');
    expect(admission.fence(f.dispatch.executionId)).toEqual({
      executionId: f.dispatch.executionId,
      state: 'UNKNOWN'
    });
    await expect(
      new AutomationExecutionAdmission(f.options).execute(f.dispatch, signal)
    ).rejects.toThrow('SCHEDULE_SUBMISSION_OUTCOME_UNKNOWN');
    expect(f.submit).toHaveBeenCalledTimes(2);
    expect(f.release).toHaveBeenCalledTimes(2);
  });
});

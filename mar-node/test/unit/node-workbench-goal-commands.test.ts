import { operation, workspacePath } from './support/node-workbench-goal-commands-fixture.js';
import type { GoalContinuationCoordinator } from '../../src/service/goal-continuation-coordinator.js';
import { describe, expect, it, vi } from 'vitest';
import { parseComposerTags, serializeComposerTag } from '@myagentroam/protocol';
import { conversationSegments } from '../../src/service/conversation-segment-service.js';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase } from '../../src/database.js';
import { FakeRunner } from '../../src/fake-runner.js';
import type { NodeRuntimeState } from '../../src/runtime-state.js';
import type { RunnerRegistry } from '../../src/runner/runner-registry.js';
import type { RunnerSteerResult } from '../../src/runner/contracts.js';
import type { ContinuousRunCoordinator } from '../../src/service/continuous-run-coordinator.js';
import type { SessionMessageService } from '../../src/session/session-message-service.js';
import type { RunAttachmentService } from '../../src/service/run-attachment-service.js';
async function nativeGoalFixture() {
  const database = new NodeDatabase(':memory:', 'node-native-steer-goal');
  const workspace = database.saveWorkspace({
    path: await workspacePath('native-steer-goal'),
    kind: 'DIRECTORY',
    gitSummary: null
  });
  const interrupt = vi.fn(async () => undefined);
  const connector = new NodeConnector({
    reconnect: false,
    database,
    capabilities: {
      platform: 'linux',
      architecture: 'x64',
      nodeVersion: process.version,
      codex: { available: false },
      claudeCode: { available: true, version: '2.1.0' }
    },
    claudeClient: {
      start() {
        return {
          completed: new Promise<void>(() => undefined),
          interrupt,
          cancel: () => undefined,
          getContextUsage: async () => null
        };
      }
    } as never
  });
  const internals = connector as unknown as {
    runtime: NodeRuntimeState;
    runners: RunnerRegistry;
    continuousRunCoordinator: ContinuousRunCoordinator<unknown>;
    sessionMessageService: SessionMessageService;
    runAttachmentService: RunAttachmentService;
    goalRuntime: {
      get(id: string): { id: string; revision: number; status: string; turns: number } | undefined;
    };
    emitRunEvent(
      id: string,
      type: string,
      payload: unknown,
      status?: 'SUCCEEDED' | 'INTERRUPTED'
    ): void;
  };
  const runner = internals.runners.require('claude-code');
  // Exercise the optional Runner capability without starting a model or external SDK.
  vi.spyOn(runner, 'supportsNativeSteer').mockReturnValue(true);
  const steer = vi.spyOn(runner, 'steerManagedRun').mockResolvedValue({ status: 'handled' });
  const session = internals.runtime.createAgentSession({
    workspaceId: workspace.id,
    runner: 'claude-code',
    cwd: workspace.path,
    nativeControl: 'MAR_MANAGED'
  });
  await operation(connector, 'session.command.execute', {
    sessionId: session.id,
    commandId: 'goal',
    input: '/goal Complete and verify the feature'
  });
  await vi.waitFor(() => expect(internals.goalRuntime.get(session.id)?.turns).toBe(1));
  await vi.waitFor(() => {
    const ids = internals.runtime.sessionQueue(session.id).itemIds;
    expect(ids).toHaveLength(1);
    expect(internals.continuousRunCoordinator.pending(ids[0]!)?.goal).toBeDefined();
  });
  return { connector, internals, session, steer, interrupt };
}

describe('Node Workbench Manifest and command control', () => {
  it('preserves ordinary paused queue items when entering and leaving pending Goal mode', async () => {
    const database = new NodeDatabase(':memory:', 'node-goal-preserve-paused-queue');
    const workspace = database.saveWorkspace({
      path: await workspacePath('goal-preserve-paused-queue'),
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({ reconnect: false, database });
    const { runtime } = connector as unknown as { runtime: NodeRuntimeState };
    const session = runtime.createAgentSession({
      workspaceId: workspace.id,
      cwd: workspace.path,
      runner: 'mar-agent',
      nativeControl: 'MAR_MANAGED'
    });
    const items = ['first', 'second'].map(
      (id) =>
        runtime.createQueueItem({
          sessionId: session.id,
          clientMessageId: id,
          content: `Pending ${id}`,
          initiatedByUserId: 42
        }).item
    );
    runtime.pauseSessionQueue(session.id);
    const queue = runtime.sessionQueue(session.id);
    try {
      for (const input of ['/goal', '/goal', '/goal --clear', '/goal']) {
        await operation(connector, 'session.command.execute', {
          sessionId: session.id,
          commandId: 'goal',
          input
        });
        expect(runtime.sessionQueue(session.id)).toEqual(queue);
        expect(items.map((item) => runtime.getQueueItem(item.id))).toEqual(items);
      }
    } finally {
      await connector.stop();
    }
  });
  it('starts a new Session and its Goal-owned initial message in one submission', async () => {
    const database = new NodeDatabase(':memory:', 'node-agent-goal-start');
    const workspace = database.saveWorkspace({
      path: await workspacePath('agent-goal-start'),
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const script = vi.fn((_input: unknown) => [{ type: 'long-running' } as const]);
    const connector = new NodeConnector({
      reconnect: false,
      database,
      fakeRunner: new FakeRunner(),
      fakeScript: script,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: true, version: 'codex-cli 0.147.0' },
        claudeCode: { available: false }
      }
    });
    const internals = connector as unknown as {
      sessionLifecycleService: {
        startAgentWithGoal(
          input: Record<string, unknown>,
          callback: (session: { id: string }, context: { runner: 'codex' }) => Promise<unknown>
        ): Promise<unknown>;
      };
      goalCoordinator: {
        start(input: Record<string, unknown>): Promise<unknown>;
      };
      goalRuntime: { get(id: string): { id: string; objective: string } | undefined };
      sessionMessageService: { submitGoal(input: Record<string, unknown>): Promise<unknown> };
    };
    const submit = vi.spyOn(internals.sessionMessageService, 'submitGoal');
    try {
      const result = (await internals.sessionLifecycleService.startAgentWithGoal(
        {
          workspaceId: workspace.id,
          runner: 'codex',
          cwd: workspace.path,
          modelId: 'gpt-5.3-codex',
          clientMessageId: 'goal-start-once',
          content: 'Implement this exactly once'
        },
        (session, executionContext) =>
          internals.goalCoordinator.start({
            session,
            executionContext,
            objective: 'Finish the feature',
            clientMessageId: 'goal-start-once',
            messageContent: 'Implement this exactly once',
            secretEnvironment: {},
            preserveActiveRun: true
          })
      )) as { session: { id: string }; run: { id: string } };
      await vi.waitFor(() => expect(script).toHaveBeenCalledOnce());
      const first = submit.mock.calls.filter(([input]) => input.kind === 'start');
      expect(first).toHaveLength(1);
      expect(first[0]![0]).toMatchObject({
        sessionId: result.session.id,
        messageContent: 'Implement this exactly once',
        goal: {
          id: internals.goalRuntime.get(result.session.id)?.id
        }
      });
      expect(internals.goalRuntime.get(result.session.id)?.objective).toBe('Finish the feature');
      expect(script.mock.calls[0]![0]).toContain('Implement this exactly once');
      expect(
        (script.mock.calls[0]![0] as string).split('Implement this exactly once')
      ).toHaveLength(2);
    } finally {
      await connector.stop();
    }
  });
  it('delivers a Goal and initial message as one Goal-owned submission through the Node owner', async () => {
    const database = new NodeDatabase(':memory:', 'node-network-goal-message');
    const workspace = database.saveWorkspace({
      path: await workspacePath('network-goal-message'),
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const prompts: string[] = [];
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: false },
        claudeCode: { available: true, version: '2.1.0' }
      },
      claudeClient: {
        start(input: { prompt: string }) {
          prompts.push(input.prompt);
          return {
            completed: new Promise<void>(() => undefined),
            interrupt: async () => undefined,
            cancel: () => undefined,
            getContextUsage: async () => null
          };
        }
      } as never
    });
    const internals = connector as unknown as {
      runtime: NodeRuntimeState;
      goalCoordinator: GoalContinuationCoordinator;
      sessionMessageService: { submitGoal(input: unknown): Promise<unknown> };
      goalRuntime: {
        get(id: string): { id: string; revision: number; objective: string } | undefined;
      };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path,
      nativeControl: 'MAR_MANAGED'
    });
    const submit = vi.spyOn(internals.sessionMessageService, 'submitGoal');
    try {
      await internals.goalCoordinator.start({
        session,
        objective: 'Verify the feature',
        messageContent: 'Deliver this body once',
        clientMessageId: 'network-body',
        preserveActiveRun: true,
        secretEnvironment: {},
        executionContext: { runner: 'claude-code' }
      });
      await vi.waitFor(() => expect(prompts).toHaveLength(1));
      expect(prompts[0]!.match(/Deliver this body once/g)).toHaveLength(1);
      // Goal continuation may be queued as soon as the first execution starts;
      // only one initial submission may carry the caller's body.
      const starts = submit.mock.calls
        .map(([input]) => input as { kind: string })
        .filter((input) => input.kind === 'start');
      expect(starts).toHaveLength(1);
      const goal = internals.goalRuntime.get(session.id)!;
      expect(goal.objective).toBe('Verify the feature');
      expect(submit).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'start',
          messageContent: 'Deliver this body once',
          clientMessageId: 'network-body',
          goal: expect.objectContaining({ id: goal.id, revision: goal.revision })
        })
      );
      const submission = internals.runtime.findMessageSubmission(session.id, 'network-body');
      expect(submission).toBeDefined();
      expect(internals.runtime.activeSessionRun(session.id)?.id).toBe(submission?.run?.id);
    } finally {
      await connector.stop();
    }
  });
  it.each(['command', 'message'] as const)(
    'keeps a Goal submitted during compaction out of every public queue snapshot (%s)',
    async (entry) => {
      const database = new NodeDatabase(':memory:', 'node-compacting-goal');
      const workspace = database.saveWorkspace({
        path: await workspacePath('compacting-goal'),
        kind: 'DIRECTORY',
        gitSummary: null
      });
      let notify: ((event: { method: string; params: unknown }) => void) | undefined;
      const createClient = () => ({
        onNotification(listener: typeof notify) {
          notify = listener;
          return () => undefined;
        },
        start: async () => undefined,
        resumeThread: async () => ({ thread: { id: 'compacting-goal' } }),
        request: vi.fn(async () => ({})),
        configureEnvironment: () => undefined,
        clearEnvironment: () => undefined,
        stop: () => undefined
      });
      const connector = new NodeConnector({
        reconnect: false,
        database,
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: process.version,
          codex: { available: true, version: 'codex-cli 0.147.0' },
          claudeCode: { available: false }
        },
        codexClient: createClient() as never,
        codexRunClientFactory: () => createClient() as never
      });
      const internals = connector as unknown as {
        runtime: NodeRuntimeState;
        goalRuntime: { get(id: string): { objective: string } | undefined };
        runEventBridge: { emitQueue(workspaceId: string, sessionId: string): void };
        workspaceQueueWorkbenchService: {
          snapshot(id: string): { items: { queueItemId: string }[] };
          queuedCount(id: string): number;
        };
      };
      const session = internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'codex',
        cwd: workspace.path,
        externalSessionId: 'compacting-goal',
        nativeControl: 'MAR_MANAGED'
      });
      try {
        await operation(connector, 'session.command.execute', {
          sessionId: session.id,
          commandId: 'compact',
          input: '/compact'
        });
        const snapshots: unknown[] = [];
        vi.spyOn(internals.runEventBridge, 'emitQueue').mockImplementation((_workspaceId, id) => {
          snapshots.push(internals.workspaceQueueWorkbenchService.snapshot(id));
        });
        let result: { queueItemId?: string };
        if (entry === 'command') {
          result = (await operation(connector, 'session.command.execute', {
            sessionId: session.id,
            commandId: 'goal',
            input: '/goal Finish the feature'
          })) as typeof result;
        } else {
          await operation(connector, 'session.command.execute', {
            sessionId: session.id,
            commandId: 'goal',
            input: '/goal'
          });
          result = (await operation(connector, 'session.message', {
            sessionId: session.id,
            clientMessageId: 'goal-objective',
            content: 'Finish the feature',
            deliveryIntent: 'SEND'
          })) as typeof result;
          await expect(
            operation(connector, 'session.message', {
              sessionId: session.id,
              clientMessageId: 'goal-objective',
              content: 'Finish the feature',
              deliveryIntent: 'SEND'
            })
          ).resolves.toMatchObject({ queueItemId: result.queueItemId, idempotent: true });
        }
        expect(internals.goalRuntime.get(session.id)?.objective).toBe('Finish the feature');
        expect(internals.runtime.getQueueItem(result.queueItemId!)).toBeDefined();
        expect(snapshots.length).toBeGreaterThan(0);
        expect(
          snapshots.every((snapshot) => (snapshot as { items: unknown[] }).items.length === 0)
        ).toBe(true);
        expect(internals.workspaceQueueWorkbenchService.queuedCount(session.id)).toBe(0);
        await operation(connector, 'session.message', {
          sessionId: session.id,
          clientMessageId: 'goal:ordinary-message',
          content: 'After the Goal',
          deliveryIntent: 'QUEUE'
        });
        const queue = internals.workspaceQueueWorkbenchService.snapshot(session.id);
        expect(queue.items).toHaveLength(1);
        expect(internals.workspaceQueueWorkbenchService.queuedCount(session.id)).toBe(1);
        expect(internals.runtime.getQueueItem(queue.items[0]!.queueItemId)?.content).toBe(
          'After the Goal'
        );
        expect(
          internals.runtime
            .conversationTail(session.id)
            .flatMap((turn) => turn.items)
            .some((item) => item.kind === 'user_message')
        ).toBe(false);
        const revised = (await operation(connector, 'session.command.execute', {
          sessionId: session.id,
          commandId: 'goal',
          input: '/goal Finish the revised feature'
        })) as { queueItemId: string };
        expect(internals.goalRuntime.get(session.id)?.objective).toBe('Finish the revised feature');
        expect(internals.runtime.getQueueItem(result.queueItemId!)).toBeUndefined();
        expect(internals.runtime.getQueueItem(revised.queueItemId)).toBeDefined();
        expect(internals.workspaceQueueWorkbenchService.snapshot(session.id).items).toEqual(
          queue.items
        );
        expect(internals.workspaceQueueWorkbenchService.queuedCount(session.id)).toBe(1);
        await operation(connector, 'session.command.execute', {
          sessionId: session.id,
          commandId: 'goal',
          input: '/goal --clear'
        });
        expect(internals.goalRuntime.get(session.id)).toBeUndefined();
        expect(internals.runtime.getQueueItem(revised.queueItemId)).toBeUndefined();
        expect(internals.workspaceQueueWorkbenchService.snapshot(session.id).items).toEqual(
          queue.items
        );
      } finally {
        notify?.({
          method: 'turn/completed',
          params: { threadId: 'compacting-goal', turn: { id: 'compact', status: 'completed' } }
        });
        await connector.stop();
      }
    }
  );
  it.each(['accepted', 'handled'] as const)(
    'continues a Goal after repeated native steer without restarting or counting extra turns (%s)',
    async (status) => {
      const f = await nativeGoalFixture();
      f.steer.mockImplementation(async (input): Promise<RunnerSteerResult> =>
        status === 'handled'
          ? { status }
          : {
              status,
              item: {
                itemId: input.clientMessageId,
                kind: 'user_message',
                status: 'COMPLETED',
                payload: { text: input.prompt }
              }
            }
      );
      try {
        const goal = f.internals.goalRuntime.get(f.session.id)!;
        const run = f.internals.runtime.activeSessionRun(f.session.id)!;
        const executionId = f.internals.runtime.currentExecutionId(run.id)!;
        const turnId = f.internals.runtime.conversationTurnForRun(run.id)!.id;
        const queued = (await operation(f.connector, 'session.message', {
          sessionId: f.session.id,
          clientMessageId: 'ordinary',
          content: 'After the Goal',
          deliveryIntent: 'QUEUE'
        })) as { queueItemId: string };
        for (let i = 0; i < 2; i++) {
          await operation(f.connector, 'session.message', {
            sessionId: f.session.id,
            clientMessageId: 'native-guidance-' + i,
            content: 'Check the failing test',
            deliveryIntent: 'REPLACE_CURRENT',
            __marctlOrigin: { sessionId: 'coordinator', name: 'Coordinator#42' }
          });
          const queue = f.internals.runtime.sessionQueue(f.session.id).itemIds;
          expect(queue).toHaveLength(2);
          expect(queue).toContain(queued.queueItemId);
          const continuations = queue.filter(
            (id) => f.internals.continuousRunCoordinator.pending(id)?.goal !== undefined
          );
          expect(continuations).toHaveLength(1);
          expect(f.internals.continuousRunCoordinator.pending(executionId)?.goal).toEqual(
            f.internals.continuousRunCoordinator.pending(continuations[0]!)?.goal
          );
          expect(f.internals.goalRuntime.get(f.session.id)).toMatchObject({
            id: goal.id,
            revision: goal.revision,
            turns: 1,
            status: 'active'
          });
          expect(f.internals.runtime.currentExecutionId(run.id)).toBe(executionId);
          expect(f.internals.runtime.conversationTurnForRun(run.id)!.id).toBe(turnId);
          expect(f.interrupt).not.toHaveBeenCalled();
        }
        f.internals.emitRunEvent(executionId, 'run.completed', {}, 'SUCCEEDED');
        await vi.waitFor(() => expect(f.internals.goalRuntime.get(f.session.id)?.turns).toBe(2));
        expect(f.internals.runtime.activeSessionRun(f.session.id)!.id).toBe(run.id);
        expect(f.internals.runtime.currentExecutionId(run.id)).not.toBe(executionId);
        expect(f.internals.runtime.sessionQueue(f.session.id).itemIds).toContain(
          queued.queueItemId
        );
      } finally {
        await f.connector.stop();
      }
    }
  );
  it('preserves the latest Goal continuation when overlapping native steer receipts arrive out of order', async () => {
    const f = await nativeGoalFixture();
    const first = Promise.withResolvers<RunnerSteerResult>();
    const second = Promise.withResolvers<RunnerSteerResult>();
    f.steer
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const send = (clientMessageId: string) =>
      operation(f.connector, 'session.message', {
        sessionId: f.session.id,
        clientMessageId,
        content: clientMessageId,
        deliveryIntent: 'REPLACE_CURRENT'
      });
    try {
      const run = f.internals.runtime.activeSessionRun(f.session.id)!;
      const executionId = f.internals.runtime.currentExecutionId(run.id)!;
      const earlier = send('earlier-guidance');
      await vi.waitFor(() => expect(f.steer).toHaveBeenCalledTimes(1));
      const later = send('later-guidance');
      await vi.waitFor(() => expect(f.steer).toHaveBeenCalledTimes(2));
      second.resolve({ status: 'handled' });
      await later;
      const latestGoal = f.internals.continuousRunCoordinator.pending(executionId)!.goal;
      first.resolve({ status: 'handled' });
      await earlier;
      const queue = f.internals.runtime.sessionQueue(f.session.id).itemIds;
      expect(queue).toHaveLength(1);
      expect(latestGoal).toBeDefined();
      expect(f.internals.continuousRunCoordinator.pending(queue[0]!)?.goal).toEqual(latestGoal);
      expect(f.internals.continuousRunCoordinator.pending(executionId)?.goal).toEqual(latestGoal);
      expect(f.internals.goalRuntime.get(f.session.id)?.turns).toBe(1);
      expect(f.interrupt).not.toHaveBeenCalled();
    } finally {
      first.resolve({ status: 'handled' });
      second.resolve({ status: 'handled' });
      await f.connector.stop();
    }
  });
  it('clears the Goal and leaves ordinary messages paused after an unexpected Runner interruption', async () => {
    const f = await nativeGoalFixture();
    const { runtime, goalRuntime, continuousRunCoordinator } = f.internals;
    const sessionId = f.session.id;
    try {
      const run = runtime.activeSessionRun(sessionId)!;
      const executionId = runtime.currentExecutionId(run.id)!;
      const [continuation] = runtime.sessionQueue(sessionId).itemIds;
      const waiting = ['first', 'second'];
      for (const id of waiting) {
        await operation(f.connector, 'session.message', {
          sessionId,
          clientMessageId: id,
          content: `Pending ${id}`
        });
      }

      f.internals.emitRunEvent(executionId, 'run.completed', {}, 'INTERRUPTED');
      await continuousRunCoordinator.dispatch(sessionId);

      expect(runtime.activeSessionRun(sessionId)).toBeUndefined();
      expect(goalRuntime.get(sessionId)).toBeUndefined();
      const queue = runtime.sessionQueue(sessionId);
      expect(queue.paused).toBe(true);
      expect(queue.itemIds.map((id) => runtime.getQueueItem(id)?.clientMessageId)).toEqual(waiting);
      expect(runtime.getQueueItem(continuation!)).toBeUndefined();

      await operation(f.connector, 'workspace.queue.resume', {
        workspaceId: f.session.workspaceId,
        sessionId
      });
      expect(runtime.activeSessionRun(sessionId)?.clientMessageId).toBe('first');
      expect(runtime.sessionQueue(sessionId).itemIds).toEqual([queue.itemIds[1]]);
      expect(goalRuntime.get(sessionId)).toBeUndefined();
    } finally {
      await f.connector.stop();
    }
  });
  it('rejects a retired Goal continuation before it can admit a Run after interruption', async () => {
    const f = await nativeGoalFixture();
    const { runtime, continuousRunCoordinator, sessionMessageService } = f.internals;
    const sessionId = f.session.id;
    try {
      const executionId = runtime.currentExecutionId(runtime.activeSessionRun(sessionId)!.id)!;
      const input = continuousRunCoordinator.pending(executionId)!;
      f.internals.emitRunEvent(executionId, 'run.completed', {}, 'INTERRUPTED');
      const createRun = vi.spyOn(runtime, 'createMessageRun');

      await expect(
        sessionMessageService.submitGoal({
          sessionId,
          kind: 'continue',
          content: 'Stale continuation',
          deliveryIntent: 'SEND',
          goal: input.goal!,
          executionContext: input.executionContext
        })
      ).rejects.toThrow('GOAL_REVISION_STALE');

      expect(createRun).not.toHaveBeenCalled();
      expect(runtime.sessionQueue(sessionId)).toMatchObject({ paused: true, itemIds: [] });
    } finally {
      await f.connector.stop();
    }
  });
  it('retires an already-admitted Goal item even while its input is still being prepared', async () => {
    const f = await nativeGoalFixture();
    const { runtime, continuousRunCoordinator, sessionMessageService, runAttachmentService } =
      f.internals;
    const sessionId = f.session.id;
    const preparing = Promise.withResolvers<string[]>();
    const persist = vi
      .spyOn(runAttachmentService, 'persistFiles')
      .mockReturnValueOnce(preparing.promise);
    const executionId = runtime.currentExecutionId(runtime.activeSessionRun(sessionId)!.id)!;
    const input = continuousRunCoordinator.pending(executionId)!;
    const submission = sessionMessageService.submitGoal({
      sessionId,
      kind: 'continue',
      content: 'Continuation still preparing',
      clientMessageId: 'preparing-continuation',
      deliveryIntent: 'SEND',
      goal: input.goal!,
      executionContext: input.executionContext
    });
    try {
      await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
      const [preparedId, preparingId] = runtime.sessionQueue(sessionId).itemIds;
      expect(continuousRunCoordinator.pending(preparedId!)).toBeDefined();
      expect(continuousRunCoordinator.pending(preparingId!)).toBeUndefined();
      expect(runtime.getQueueItem(preparingId!)?.goalInput).toBe(true);

      f.internals.emitRunEvent(executionId, 'run.completed', {}, 'INTERRUPTED');
      expect(runtime.sessionQueue(sessionId)).toMatchObject({ paused: true, itemIds: [] });
      preparing.resolve([]);
      await expect(submission).rejects.toThrow('GOAL_REVISION_STALE');
      expect(runtime.activeSessionRun(sessionId)).toBeUndefined();
    } finally {
      preparing.resolve([]);
      await submission.catch(() => undefined);
      persist.mockRestore();
      await f.connector.stop();
    }
  });
  it.each(['prepared', 'failed', 'deleted'] as const)(
    'resumes the interrupted FIFO in order when the pending guidance is %s',
    async (preparation) => {
      const f = await nativeGoalFixture();
      const { runtime, continuousRunCoordinator, runAttachmentService } = f.internals;
      const sessionId = f.session.id;
      const preparing = Promise.withResolvers<string[]>();
      const persist = vi
        .spyOn(runAttachmentService, 'persistFiles')
        .mockReturnValueOnce(preparing.promise);
      const executionId = runtime.currentExecutionId(runtime.activeSessionRun(sessionId)!.id)!;
      const sending = operation(f.connector, 'session.message', {
        sessionId,
        clientMessageId: 'preparing-guidance',
        content: 'Check the test results',
        deliveryIntent: 'REPLACE_CURRENT'
      });
      try {
        await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
        await operation(f.connector, 'session.message', {
          sessionId,
          clientMessageId: 'following-message',
          content: 'Follow-up'
        });
        f.internals.emitRunEvent(executionId, 'run.completed', {}, 'INTERRUPTED');
        const waiting = runtime.sessionQueue(sessionId).itemIds;
        expect(waiting.map((id) => runtime.getQueueItem(id)?.clientMessageId)).toEqual([
          'preparing-guidance',
          'following-message'
        ]);
        await operation(f.connector, 'workspace.queue.resume', {
          workspaceId: f.session.workspaceId,
          sessionId
        });
        expect(runtime.sessionQueue(sessionId)).toMatchObject({ paused: false, itemIds: waiting });
        expect(runtime.activeSessionRun(sessionId)).toBeUndefined();

        if (preparation === 'prepared') {
          preparing.resolve([]);
          await sending;
        } else if (preparation === 'failed') {
          preparing.reject(new Error('ATTACHMENT_WRITE_FAILED'));
          await expect(sending).rejects.toThrow('ATTACHMENT_WRITE_FAILED');
        } else {
          await operation(f.connector, 'workspace.queue.message.delete', {
            workspaceId: f.session.workspaceId,
            queueItemId: waiting[0]
          });
        }
        const expected = preparation === 'prepared' ? 'preparing-guidance' : 'following-message';
        await vi.waitFor(() =>
          expect(runtime.activeSessionRun(sessionId)?.clientMessageId).toBe(expected)
        );
        const run = runtime.activeSessionRun(sessionId)!;
        expect(
          continuousRunCoordinator.pending(runtime.currentExecutionId(run.id) ?? run.id)?.goal
        ).toBeUndefined();
        expect(f.steer).not.toHaveBeenCalled();
      } finally {
        preparing.resolve([]);
        await sending.catch(() => undefined);
        persist.mockRestore();
        await f.connector.stop();
      }
    }
  );
  it.each([false, true])('resumes rejected guidance (Agent: %s)', async (crossSession) => {
    const origin = crossSession
      ? {
          sessionId: 'child',
          name: 'Reviewer',
          relation: 'child' as const,
          sendId: crypto.randomUUID()
        }
      : undefined;
    const f = await nativeGoalFixture();
    const { runtime, continuousRunCoordinator, goalRuntime } = f.internals;
    const sessionId = f.session.id;
    const receipt = Promise.withResolvers<RunnerSteerResult>();
    f.steer.mockReturnValueOnce(receipt.promise);
    try {
      const executionId = runtime.currentExecutionId(runtime.activeSessionRun(sessionId)!.id)!;
      const sending = operation(f.connector, 'session.message', {
        sessionId,
        __marctlOrigin: origin,
        clientMessageId: 'undelivered-guidance',
        content: 'Check the failing test',
        deliveryIntent: 'REPLACE_CURRENT'
      });
      await vi.waitFor(() => expect(f.steer).toHaveBeenCalledOnce());
      if (origin) {
        const request = f.steer.mock.calls[0]![0];
        for (const input of [request.prompt, request.modelText!]) {
          expect(parseComposerTags(input)).toContainEqual(
            expect.objectContaining({
              kind: 'mar_session_origin',
              payload: { ...origin, delivery: 'continue' }
            })
          );
        }
      }
      f.internals.emitRunEvent(executionId, 'run.completed', {}, 'INTERRUPTED');
      receipt.resolve({ status: 'notAccepted' });
      const queued = (await sending) as { queueItemId: string; delivery: string };

      expect(queued.delivery).toBe('QUEUED');
      expect(runtime.sessionQueue(sessionId)).toMatchObject({
        paused: true,
        itemIds: [queued.queueItemId]
      });
      expect(continuousRunCoordinator.pending(queued.queueItemId)?.goal).toBeUndefined();
      const prefix = origin ? `${serializeComposerTag('mar_session_origin', origin)}\n` : '';
      expect(continuousRunCoordinator.pending(queued.queueItemId)?.input).toBe(
        `${prefix}Check the failing test`
      );
      await operation(f.connector, 'workspace.queue.resume', {
        workspaceId: f.session.workspaceId,
        sessionId
      });
      expect(runtime.activeSessionRun(sessionId)?.clientMessageId).toBe('undelivered-guidance');
      const turn = runtime.conversationTurnForRun(runtime.activeSessionRun(sessionId)!.id)!;
      const opener = conversationSegments(turn)[0]!.items[0]!;
      expect(opener.processGroup).toBeUndefined();
      if (origin)
        expect(opener.payload).toMatchObject({
          text: `${serializeComposerTag('mar_session_origin', { ...origin, delivery: 'start' })}\nCheck the failing test`
        });
      expect(goalRuntime.get(sessionId)).toBeUndefined();
    } finally {
      receipt.resolve({ status: 'notAccepted' });
      await f.connector.stop();
    }
  });
  it('does not replay an in-flight native insertion when the queue is explicitly resumed after interruption', async () => {
    const f = await nativeGoalFixture();
    const { runtime, continuousRunCoordinator } = f.internals;
    const sessionId = f.session.id;
    const receipt = Promise.withResolvers<RunnerSteerResult>();
    f.steer.mockReturnValueOnce(receipt.promise);
    try {
      const run = runtime.activeSessionRun(sessionId)!;
      const executionId = runtime.currentExecutionId(run.id)!;
      const sending = operation(f.connector, 'session.message', {
        sessionId,
        clientMessageId: 'receiving-guidance',
        content: 'Check the failing test',
        deliveryIntent: 'REPLACE_CURRENT'
      });
      await vi.waitFor(() => expect(f.steer).toHaveBeenCalledOnce());
      f.internals.emitRunEvent(executionId, 'run.completed', {}, 'INTERRUPTED');
      await operation(f.connector, 'workspace.queue.resume', {
        workspaceId: f.session.workspaceId,
        sessionId
      });
      expect(runtime.activeSessionRun(sessionId)).toBeUndefined();
      expect(runtime.sessionQueue(sessionId)).toMatchObject({ paused: false });
      expect(runtime.sessionQueue(sessionId).itemIds).toHaveLength(1);

      receipt.resolve({ status: 'handled' });
      await expect(sending).resolves.toMatchObject({ delivery: 'ACCEPTED' });
      await continuousRunCoordinator.dispatch(sessionId);
      expect(runtime.activeSessionRun(sessionId)).toBeUndefined();
      expect(runtime.sessionQueue(sessionId).itemIds).toEqual([]);
    } finally {
      receipt.resolve({ status: 'notAccepted' });
      await f.connector.stop();
    }
  });
  it.each(['clear', 'edit'] as const)(
    'does not restore obsolete Goal continuation after late native steer acceptance (%s)',
    async (change) => {
      const f = await nativeGoalFixture();
      const gate = Promise.withResolvers<RunnerSteerResult>();
      f.steer.mockReturnValue(gate.promise);
      try {
        const sending = operation(f.connector, 'session.message', {
          sessionId: f.session.id,
          clientMessageId: 'late-guidance',
          content: 'Check the failing test',
          deliveryIntent: 'REPLACE_CURRENT'
        });
        await vi.waitFor(() => expect(f.steer).toHaveBeenCalledOnce());
        await operation(f.connector, 'session.command.execute', {
          sessionId: f.session.id,
          commandId: 'goal',
          input: change === 'clear' ? '/goal --clear' : '/goal Verify the revised feature'
        });
        const changedGoal = f.internals.goalRuntime.get(f.session.id);
        if (change === 'clear') expect(changedGoal).toBeUndefined();
        else expect(changedGoal).toMatchObject({ revision: 2, status: 'active', turns: 0 });
        const expectedQueue = f.internals.runtime
          .sessionQueue(f.session.id)
          .itemIds.filter(
            (id) => f.internals.runtime.getQueueItem(id)?.clientMessageId !== 'late-guidance'
          );
        expect(expectedQueue).toHaveLength(change === 'clear' ? 0 : 1);
        gate.resolve({ status: 'handled' });
        await sending;
        expect(f.internals.goalRuntime.get(f.session.id)).toEqual(changedGoal);
        expect(f.internals.runtime.sessionQueue(f.session.id).itemIds).toEqual(expectedQueue);
        if (change === 'clear') expect(f.interrupt).not.toHaveBeenCalled();
      } finally {
        gate.resolve({ status: 'handled' });
        await f.connector.stop();
      }
    }
  );
  it('queues ordinary Goal messages and only interrupts for explicit replacement without discarding FIFO messages', async () => {
    const database = new NodeDatabase(':memory:', 'node-goal-mode');
    const workspace = database.saveWorkspace({
      path: await workspacePath('goal-mode'),
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const prompts: string[] = [];
    const interrupts: Array<ReturnType<typeof vi.fn>> = [];
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: false },
        claudeCode: { available: true, version: '2.1.0' }
      },
      claudeClient: {
        start(input: { prompt: string }) {
          prompts.push(input.prompt);
          const interrupt = vi.fn(async () => undefined);
          interrupts.push(interrupt);
          return {
            completed: new Promise<void>(() => undefined),
            interrupt,
            cancel: () => undefined,
            getContextUsage: async () => ({
              model: 'claude-sonnet',
              usedTokens: 1,
              maxTokens: 2,
              rawMaxTokens: 2,
              percentage: 50
            })
          };
        }
      } as never
    });
    const internals = connector as unknown as {
      emitConversationTurn(turn: unknown): void;
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
        sessionQueue(sessionId: string): { itemIds: readonly string[] };
        getQueueItem(
          itemId: string
        ): { content: string; suppressNotifications?: boolean } | undefined;
        activeSessionRun(sessionId: string): { suppressNotifications?: boolean } | undefined;
      };
      goalRuntime: {
        get(sessionId: string):
          | {
              id: string;
              sessionId: string;
              objective: string;
              revision: number;
              status: 'active' | 'completed' | 'blocked';
              turns: number;
            }
          | undefined;
      };
      commandStates: {
        get(sessionId: string, commandId: string): { goal?: { turns?: number } } | undefined;
      };
      continuousRunCoordinator: {
        pending(submissionId: string): Record<string, unknown> | undefined;
      };
      goalCoordinator: {
        publishGoalState(session: { id: string }, goal: Record<string, unknown>): void;
      };
    };
    const publishedTurns = vi.spyOn(internals, 'emitConversationTurn');
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path,
      nativeControl: 'MAR_MANAGED'
    });

    const opened = (await operation(connector, 'session.command.execute', {
      sessionId: session.id,
      commandId: 'goal',
      input: '/goal'
    })) as { session: { commandStates: readonly { commandId: string; goal?: unknown }[] } };
    expect(opened.session.commandStates).toEqual(
      expect.arrayContaining([expect.objectContaining({ commandId: 'goal', active: true })])
    );
    expect(
      opened.session.commandStates.find((state) => state.commandId === 'goal')?.goal
    ).toBeUndefined();
    await expect(
      operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'goal',
        input: '/goal'
      })
    ).resolves.toMatchObject({ goalAlreadyActive: true });

    await expect(
      operation(connector, 'session.message', {
        sessionId: session.id,
        clientMessageId: 'goal-failed-objective',
        content: 'Start with a missing attachment',
        attachmentIds: ['missing-objective-upload']
      })
    ).rejects.toThrow();
    expect(internals.goalRuntime.get(session.id)).toBeUndefined();
    expect(internals.commandStates.get(session.id, 'goal')?.goal).toBeUndefined();

    const marAgentModel = { id: 'model-1', credential: { type: 'RUNTIME_TICKET' } };
    await expect(
      operation(connector, 'session.message', {
        sessionId: session.id,
        clientMessageId: 'goal-invalid-origin',
        content: 'Do not activate the pending Goal',
        __marctlOrigin: { sessionId: 'coordinator' }
      })
    ).rejects.toThrow();
    expect(internals.goalRuntime.get(session.id)).toBeUndefined();
    expect(internals.commandStates.get(session.id, 'goal')?.goal).toBeUndefined();
    const marAgentModels = [marAgentModel];
    const startedGoal = (await operation(connector, 'session.message', {
      sessionId: session.id,
      clientMessageId: 'goal-objective',
      __suppressNotifications: true,
      __marctlOrigin: { sessionId: 'coordinator', name: 'Coordinator#42' },
      content: 'Implement and verify the complete feature',
      marAgentRuntimeScopeId: 'scope-1',
      marAgentModel,
      marAgentModels,
      personalInstructions: {
        common: 'Follow personal rules',
        codex: '',
        claudeCode: '',
        openCode: ''
      }
    })) as {
      turn?: { items: readonly { kind: string; payload: { text?: string } }[] };
    };
    expect(startedGoal).not.toHaveProperty('turn');
    expect(publishedTurns).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: session.id,
        items: expect.arrayContaining([
          expect.objectContaining({
            kind: 'user_message',
            payload: expect.objectContaining({
              text: [
                serializeComposerTag('mar_goal_start', {
                  objective: 'Implement and verify the complete feature'
                }),
                serializeComposerTag('mar_session_origin', {
                  sessionId: 'coordinator',
                  name: 'Coordinator#42',
                  relation: 'other'
                })
              ].join('\n')
            })
          })
        ])
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(prompts[0]).toContain('A Goal has started or changed.');
    expect(prompts[0]).toContain('Implement and verify the complete feature');
    expect(prompts[0]).toContain(
      serializeComposerTag('mar_session_origin', {
        sessionId: 'coordinator',
        name: 'Coordinator#42',
        relation: 'other'
      })
    );
    const continuationBeforeRetry = [...internals.runtime.sessionQueue(session.id).itemIds];
    expect(continuationBeforeRetry).toHaveLength(1);
    expect(internals.runtime.getQueueItem(continuationBeforeRetry[0]!)?.content).toBe(
      serializeComposerTag('mar_goal_continue', {})
    );
    expect(internals.runtime.getQueueItem(continuationBeforeRetry[0]!)?.suppressNotifications).toBe(
      true
    );
    expect(internals.runtime.activeSessionRun(session.id)?.suppressNotifications).toBe(true);
    expect(internals.continuousRunCoordinator.pending(continuationBeforeRetry[0]!)).toMatchObject({
      executionContext: { runner: 'claude-code' }
    });
    expect(
      internals.continuousRunCoordinator.pending(continuationBeforeRetry[0]!)?.executionContext
    ).not.toHaveProperty('runnerInput');
    await vi.waitFor(() => {
      expect(internals.commandStates.get(session.id, 'goal')?.goal?.turns).toBe(1);
    });
    await operation(connector, 'session.message', {
      sessionId: session.id,
      clientMessageId: 'goal-objective',
      content: 'Implement and verify the complete feature'
    });
    expect(internals.runtime.sessionQueue(session.id).itemIds).toEqual(continuationBeforeRetry);
    await expect(
      operation(connector, 'session.message', {
        sessionId: session.id,
        clientMessageId: 'goal-failed-intervention',
        content: 'Use a missing attachment for intervention',
        attachmentIds: ['missing-upload']
      })
    ).rejects.toThrow();
    expect(internals.runtime.sessionQueue(session.id).itemIds).toEqual(continuationBeforeRetry);

    const goalBeforeIntervention = internals.goalRuntime.get(session.id)!;
    const ordinaryContents = ['Check the tests', 'Check the build', 'Check the result'];
    for (const [index, deliveryIntent] of [undefined, 'SEND', 'QUEUE'].entries()) {
      const queued = await operation(connector, 'session.message', {
        sessionId: session.id,
        clientMessageId: `goal-queued-${index}`,
        content: ordinaryContents[index],
        ...(deliveryIntent === undefined ? {} : { deliveryIntent })
      });
      expect(queued).toMatchObject({ delivery: 'QUEUED' });
      expect(interrupts[0]).not.toHaveBeenCalled();
    }
    expect(internals.runtime.sessionQueue(session.id).itemIds[0]).toBe(continuationBeforeRetry[0]);
    expect(internals.goalRuntime.get(session.id)).toMatchObject(goalBeforeIntervention);
    const ordinaryQueue = await operation(connector, 'workspace.queue.get', {
      workspaceId: workspace.id,
      sessionId: session.id
    });
    expect(ordinaryQueue).toMatchObject({
      queue: { items: ordinaryContents.map((content) => ({ content })) }
    });
    await operation(connector, 'session.message', {
      sessionId: session.id,
      clientMessageId: 'goal-queued-0',
      content: ordinaryContents[0],
      deliveryIntent: 'QUEUE'
    });
    expect(internals.runtime.sessionQueue(session.id).itemIds).toHaveLength(4);

    const intervention = (await operation(connector, 'session.message', {
      sessionId: session.id,
      clientMessageId: 'goal-intervention',
      content: 'Prioritize the failing test',
      deliveryIntent: 'REPLACE_CURRENT'
    })) as { delivery: string };
    expect(intervention.delivery).toBe('ACCEPTED');
    expect(interrupts[0]).toHaveBeenCalled();
    expect(internals.goalRuntime.get(session.id)).toMatchObject({
      id: goalBeforeIntervention.id,
      objective: goalBeforeIntervention.objective,
      revision: goalBeforeIntervention.revision
    });
    await vi.waitFor(async () => {
      const queue = (await operation(connector, 'workspace.queue.get', {
        workspaceId: workspace.id,
        sessionId: session.id
      })) as { queue: { items: readonly unknown[] } };
      expect(queue.queue.items).toEqual(
        ordinaryContents.map((content) => expect.objectContaining({ content }))
      );
    });

    const currentGoal = internals.goalRuntime.get(session.id)!;
    internals.goalCoordinator.publishGoalState(session, { ...currentGoal, status: 'completed' });
    expect(internals.commandStates.get(session.id, 'goal')).toBeUndefined();
    const clearResult = await operation(connector, 'session.command.execute', {
      sessionId: session.id,
      commandId: 'goal',
      input: '/goal --clear'
    });
    expect(clearResult).toMatchObject({
      cleared: true,
      goalExit: { status: 'removed', elapsedWallMs: expect.any(Number), turns: currentGoal.turns }
    });
    expect(internals.goalRuntime.get(session.id)).toBeUndefined();

    const directSession = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path,
      nativeControl: 'MAR_MANAGED'
    });
    await operation(connector, 'session.command.execute', {
      sessionId: directSession.id,
      commandId: 'goal',
      input: '/goal'
    });
    const directStarted = (await operation(connector, 'session.command.execute', {
      sessionId: directSession.id,
      commandId: 'goal',
      input: '/goal Update the objective through a command',
      __suppressNotifications: true
    })) as {
      turn?: { items: readonly { kind: string; payload: { text?: string } }[] };
    };
    expect(directStarted).not.toHaveProperty('turn');
    expect(internals.runtime.activeSessionRun(directSession.id)?.suppressNotifications).toBe(true);
    expect(publishedTurns).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: directSession.id,
        items: expect.arrayContaining([
          expect.objectContaining({
            kind: 'user_message',
            payload: expect.objectContaining({
              text: serializeComposerTag('mar_goal_start', {
                objective: 'Update the objective through a command'
              })
            })
          })
        ])
      })
    );
    connector.stop();
  });
  it.each(['completed', 'removed', 'automatic', 'blocked'] as const)(
    'drains ordinary FIFO only after the Goal exits (%s)',
    async (exit) => {
      const database = new NodeDatabase(':memory:', 'node-goal-message-fifo');
      const workspace = database.saveWorkspace({
        path: await workspacePath('goal-message-fifo'),
        kind: 'DIRECTORY',
        gitSummary: null
      });
      const prompts: string[] = [];
      const complete: Array<() => void> = [];
      const interrupt = vi.fn(async () => undefined);
      const connector = new NodeConnector({
        reconnect: false,
        database,
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: process.version,
          codex: { available: false },
          claudeCode: { available: true, version: '2.1.0' }
        },
        claudeClient: {
          start(input: { prompt: string; onMessage(message: unknown): void }) {
            prompts.push(input.prompt);
            return {
              completed: new Promise<void>((resolve) =>
                complete.push(() => {
                  input.onMessage({ type: 'result', subtype: 'success' });
                  resolve();
                })
              ),
              interrupt,
              cancel: () => undefined,
              getContextUsage: async () => null
            };
          }
        } as never
      });
      const internals = connector as unknown as {
        emitConversationItem(id: string, item: unknown): void;
        runtime: {
          activeSessionRun(id: string): { id: string };
          currentExecutionId(id: string): string;

          createAgentSession(input: Record<string, unknown>): { id: string };
        };
        goalRuntime: {
          get(sessionId: string): {
            id: string;
            objective: string;
            revision: number;
            status: string;
          };
          update(
            sessionId: string,
            goalId: string,
            revision: number,
            status: 'completed' | 'blocked'
          ): unknown;
        };
      };
      const session = internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'claude-code',
        cwd: workspace.path,
        nativeControl: 'MAR_MANAGED'
      });
      try {
        await operation(connector, 'session.command.execute', {
          sessionId: session.id,
          commandId: 'goal',
          input: '/goal Complete the feature'
        });
        await vi.waitFor(() => expect(prompts).toHaveLength(1));
        const goal = internals.goalRuntime.get(session.id);
        for (const [index, content] of ['Check tests first', 'Then check the build'].entries()) {
          await expect(
            operation(connector, 'session.message', {
              sessionId: session.id,
              clientMessageId: `ordinary-${index}`,
              content,
              deliveryIntent: 'QUEUE'
            })
          ).resolves.toMatchObject({ delivery: 'QUEUED' });
        }
        expect(interrupt).not.toHaveBeenCalled();
        expect(prompts).toHaveLength(1);
        const reportBlocked = () => {
          const run = internals.runtime.activeSessionRun(session.id);
          internals.emitConversationItem(internals.runtime.currentExecutionId(run.id), {
            itemId: 'block-' + prompts.length,
            kind: 'tool_call',
            status: 'COMPLETED',
            payload: { namespace: 'mar_goal', toolName: 'update_goal' }
          });
          expect(
            internals.goalRuntime.update(session.id, goal.id, goal.revision, 'blocked')
          ).toMatchObject({ status: 'active' });
        };
        if (exit === 'blocked') reportBlocked();
        complete[0]!();
        await vi.waitFor(() => expect(prompts).toHaveLength(2));
        expect(prompts[1]).toContain('<mar_goal_continue>');
        if (exit === 'blocked') reportBlocked();
        complete[1]!();
        await vi.waitFor(() => expect(prompts).toHaveLength(3));
        expect(prompts[2]).toContain('<mar_goal_continue>');
        expect(internals.goalRuntime.get(session.id)).toMatchObject({
          id: goal.id,
          objective: goal.objective,
          revision: goal.revision,
          status: 'active'
        });
        expect(
          await operation(connector, 'workspace.queue.get', {
            workspaceId: workspace.id,
            sessionId: session.id
          })
        ).toMatchObject({
          queue: { items: [{ content: 'Check tests first' }, { content: 'Then check the build' }] }
        });
        if (exit === 'completed')
          internals.goalRuntime.update(session.id, goal.id, goal.revision, 'completed');
        else if (exit === 'removed')
          await operation(connector, 'session.command.execute', {
            sessionId: session.id,
            commandId: 'goal',
            input: '/goal --clear'
          });
        else if (exit === 'blocked') {
          expect(prompts[0]).not.toContain('Retry the blocked work');
          expect(prompts[2]).toContain('Retry the blocked work');
          reportBlocked();
        }
        // Even a terminal Goal must wait for its current Execution's final response.
        expect(prompts).toHaveLength(3);
        complete[2]!();
        let offset = 3;
        if (exit === 'blocked') {
          await vi.waitFor(() => expect(prompts).toHaveLength(4));
          expect(prompts[3]).toContain('Retry the blocked work');
          expect(
            internals.goalRuntime.update(session.id, goal.id, goal.revision, 'blocked')
          ).toMatchObject({ status: 'blocked' });
          complete[3]!();
          offset++;
        }
        await vi.waitFor(() => expect(prompts).toHaveLength(offset + 1));
        expect(prompts[offset]).toBe('Check tests first');
        complete[offset]!();
        await vi.waitFor(() => expect(prompts).toHaveLength(offset + 2));
        expect(prompts[offset + 1]).toBe('Then check the build');
        expect(
          await operation(connector, 'workspace.queue.get', {
            workspaceId: workspace.id,
            sessionId: session.id
          })
        ).toMatchObject({ queue: { items: [] } });
      } finally {
        await connector.stop();
      }
    }
  );
  it.each([
    { namespace: 'mar_goal', toolName: 'get_goal', progressed: false },
    { namespace: 'repo', toolName: 'get_goal', progressed: true },
    { namespace: '', toolName: 'mcp__mar_goal__get_goal', progressed: false },
    { namespace: '', toolName: 'mcp__repo__get_goal', progressed: true },
    { namespace: '', toolName: 'mar_goal.get_goal', progressed: false },
    { namespace: '', toolName: 'repo.get_goal', progressed: true },
    { namespace: '', toolName: 'mar_goal_get_goal', progressed: false },
    { namespace: '', toolName: 'repo_get_goal', progressed: true }
  ])(
    'distinguishes Goal bookkeeping from tool progress for $namespace/$toolName and blocks after three idle turns',
    async ({ namespace, toolName, progressed }) => {
      const database = new NodeDatabase(':memory:', 'node-goal-no-progress');
      const workspace = database.saveWorkspace({
        path: await workspacePath('goal-no-progress'),
        kind: 'DIRECTORY',
        gitSummary: null
      });
      const prompts: string[] = [];
      const connector = new NodeConnector({
        reconnect: false,
        database,
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: process.version,
          codex: { available: false },
          claudeCode: { available: true, version: '2.1.0' }
        },
        claudeClient: {
          start(input: { prompt: string }) {
            prompts.push(input.prompt);
            return {
              completed: new Promise<void>(() => undefined),
              interrupt: async () => undefined,
              cancel: () => undefined,
              getContextUsage: async () => null
            };
          }
        } as never
      });
      const internals = connector as unknown as {
        runtime: {
          createAgentSession(input: Record<string, unknown>): { id: string };
          activeSessionRun(sessionId: string): { id: string } | undefined;
          currentExecutionId(runId: string): string | undefined;
          sessionQueue(sessionId: string): { itemIds: readonly string[] };
        };
        goalRuntime: {
          get(sessionId: string):
            | {
                status: string;
                turns: number;
                consecutiveNoProgressTurns: number;
              }
            | undefined;
        };
        commandStates: {
          get(sessionId: string, commandId: string): unknown;
        };
        emitRunEvent(
          runId: string,
          eventType: string,
          payload: unknown,
          status?: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED'
        ): void;
        emitConversationItem(runId: string, item: unknown): void;
      };
      const session = internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'claude-code',
        cwd: workspace.path,
        nativeControl: 'MAR_MANAGED'
      });

      try {
        await operation(connector, 'session.command.execute', {
          sessionId: session.id,
          commandId: 'goal',
          input: '/goal'
        });
        await operation(connector, 'session.message', {
          sessionId: session.id,
          clientMessageId: 'goal-no-progress-objective',
          content: 'Implement and verify the complete feature'
        });
        await vi.waitFor(() => expect(prompts).toHaveLength(1));

        const firstRun = internals.runtime.activeSessionRun(session.id)!;
        const firstExecutionId = internals.runtime.currentExecutionId(firstRun.id)!;
        internals.emitConversationItem(firstExecutionId, {
          itemId: 'goal-state-read',
          kind: 'tool_call',
          status: 'COMPLETED',
          payload: { namespace, toolName }
        });
        internals.emitRunEvent(firstExecutionId, 'run.completed', {}, 'SUCCEEDED');
        await vi.waitFor(() => expect(prompts).toHaveLength(2));
        expect(internals.goalRuntime.get(session.id)).toMatchObject({
          status: 'active',
          consecutiveNoProgressTurns: progressed ? 0 : 1
        });

        const secondRun = internals.runtime.activeSessionRun(session.id)!;
        const secondExecutionId = internals.runtime.currentExecutionId(secondRun.id)!;
        internals.emitRunEvent(secondExecutionId, 'run.completed', {}, 'SUCCEEDED');
        await vi.waitFor(() => expect(prompts).toHaveLength(3));
        expect(internals.goalRuntime.get(session.id)).toMatchObject({
          status: 'active',
          consecutiveNoProgressTurns: progressed ? 1 : 2
        });

        const thirdRun = internals.runtime.activeSessionRun(session.id)!;
        const thirdExecutionId = internals.runtime.currentExecutionId(thirdRun.id)!;
        internals.emitRunEvent(thirdExecutionId, 'run.completed', {}, 'SUCCEEDED');
        if (progressed) {
          await vi.waitFor(() => expect(prompts).toHaveLength(4));
          expect(internals.goalRuntime.get(session.id)).toMatchObject({
            status: 'active',
            consecutiveNoProgressTurns: 2
          });
          const fourthRun = internals.runtime.activeSessionRun(session.id)!;
          internals.emitRunEvent(
            internals.runtime.currentExecutionId(fourthRun.id)!,
            'run.completed',
            {},
            'SUCCEEDED'
          );
        }
        await vi.waitFor(() =>
          expect(internals.runtime.activeSessionRun(session.id)).toBeUndefined()
        );
        expect(internals.runtime.sessionQueue(session.id).itemIds).toEqual([]);
        expect(internals.goalRuntime.get(session.id)).toMatchObject({
          status: 'blocked',
          consecutiveNoProgressTurns: 3
        });
        expect(internals.commandStates.get(session.id, 'goal')).toBeUndefined();

        await operation(connector, 'session.message', {
          sessionId: session.id,
          clientMessageId: 'ordinary-after-no-progress',
          content: 'Start an ordinary task'
        });
        await vi.waitFor(() => expect(prompts).toHaveLength(progressed ? 5 : 4));
        expect(prompts.at(-1)).toBe('Start an ordinary task');
        expect(internals.goalRuntime.get(session.id)?.status).toBe('blocked');
        expect(internals.commandStates.get(session.id, 'goal')).toBeUndefined();
      } finally {
        await connector.stop();
      }
    }
  );
});

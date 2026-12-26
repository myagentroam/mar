import { fixture, prepared } from './support/continuous-run-runtime-fixture.js';
import { withNonImageAttachmentPrompt } from '../../src/session/attachments.js';
import { MarAgentRunner } from '../../src/runner/mar-agent-runner.js';
import { describe, expect, it, vi } from 'vitest';
import {
  ContinuousRunCoordinator,
  type PreparedExecutionInput
} from '../../src/service/continuous-run-coordinator.js';
import type { ResolvedMcpServer } from '../../src/mcp/model.js';
import { resolveMarCapability } from '../../src/service/mar-mcp-bridge.js';

describe('Node continuous Run lifecycle', () => {
  it('retains independent Runner input snapshots while queued inputs wait for FIFO dispatch', async () => {
    const { runtime, session } = fixture('mar-agent');
    const control = vi.fn();
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      control,
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => []
    });
    const runner = new MarAgentRunner();
    const wire = {
      marAgentModel: { id: 'model-before' },
      marAgentModels: [{ id: 'subagent-before' }],
      marAgentCompact: { id: 'compact-before' },
      marAgentRuntimeScopeId: 'scope-before'
    };
    runtime.pauseSessionQueue(session.id);
    const first = runtime.createQueueItem({
      sessionId: session.id,
      clientMessageId: 'first-snapshot',
      content: 'first'
    }).item;
    const firstContext = runner.prepareExecutionContext(wire);
    coordinator.prepare(first.id, {
      ...prepared(first.id, session.id),
      executionContext: firstContext
    });
    wire.marAgentModel.id = 'model-after';
    wire.marAgentModels[0]!.id = 'subagent-after';
    wire.marAgentCompact.id = 'compact-after';
    wire.marAgentRuntimeScopeId = 'scope-after';
    const second = runtime.createQueueItem({
      sessionId: session.id,
      clientMessageId: 'second-snapshot',
      content: 'second'
    }).item;
    const secondContext = runner.prepareExecutionContext(wire);
    coordinator.prepare(second.id, {
      ...prepared(second.id, session.id),
      executionContext: secondContext
    });
    try {
      expect(coordinator.pending(first.id)?.executionContext).toBe(firstContext);
      await coordinator.resume(session.id);
      await vi.waitFor(() => expect(control).toHaveBeenCalledOnce());
      expect(control.mock.calls[0]).toMatchObject([
        'run.start',
        {
          runner: 'mar-agent',
          runnerInput: {
            model: { id: 'model-before' },
            models: [{ id: 'subagent-before' }],
            compact: { id: 'compact-before' },
            runtimeScopeId: 'scope-before'
          }
        }
      ]);
      const active = runtime.activeSessionRun(session.id)!;
      const execution = runtime.currentExecutionId(active.id)!;
      runtime.appendRunEvent({
        runId: execution,
        sequence: 1,
        eventType: 'run.completed',
        payload: {},
        status: 'SUCCEEDED'
      });
      coordinator.remove(execution);
      await coordinator.resume(session.id);
      await vi.waitFor(() => expect(control).toHaveBeenCalledTimes(2));
      expect(control.mock.calls[1]?.[1]).toMatchObject({
        runnerInput: {
          model: { id: 'model-after' },
          models: [{ id: 'subagent-after' }],
          compact: { id: 'compact-after' },
          runtimeScopeId: 'scope-after'
        }
      });
      expect(control.mock.calls[0]?.[1]).not.toHaveProperty('marAgentModel');
    } finally {
      coordinator.clear();
    }
  });
  it.each(['preparation', 'control'] as const)(
    'revokes prepared MCP capabilities when %s fails',
    async (phase) => {
      const { runtime, session } = fixture();
      const revokeExecutionMcps = vi.fn();
      const goalMcp = vi.fn(async (): Promise<ResolvedMcpServer> => ({
        name: 'mar_goal',
        origin: 'BUILTIN',
        lifecycle: 'EXECUTION',
        transport: 'STDIO',
        command: process.execPath,
        environment: { MAR_GOAL_MCP_TOKEN: 'execution-only' }
      }));
      const coordinator = new ContinuousRunCoordinator({
        executionTerminating: () => undefined,
        keepRunActive: () => false,
        runtime,
        emitQueue: vi.fn(),
        emitConversation: vi.fn(),
        clearImages: vi.fn(),
        cleanupAttachments: vi.fn(),
        migrateAssets: vi.fn(),
        emitRun: vi.fn(),
        stopped: () => false,
        markInterrupted: vi.fn(),
        mcps: () => [],
        goalMcp,
        revokeExecutionMcps,
        scheduleMcp: async () => {
          if (phase === 'preparation') throw new Error('FIXTURE_PREPARATION_FAILED');
          return undefined;
        },
        control: () => {
          throw new Error('FIXTURE_CONTROL_FAILED');
        }
      });
      const accepted = coordinator.accept({
        runId: 'failed-preparation',
        sessionId: session.id,
        clientMessageId: 'failed-preparation',
        content: 'objective'
      });
      coordinator.prepare(accepted.run.id, {
        ...prepared(accepted.run.id, session.id),
        goal: { id: 'goal', revision: 1, epoch: 1 }
      });
      try {
        await coordinator.dispatch(session.id);
        expect(goalMcp).toHaveBeenCalledOnce();
        expect(revokeExecutionMcps).toHaveBeenCalledExactlyOnceWith(
          runtime.currentExecutionId(accepted.run.id)
        );
        expect(JSON.stringify(runtime.getAgentSession(session.id))).not.toContain('execution-only');
      } finally {
        coordinator.clear();
      }
    }
  );
  it('revokes capabilities prepared after their Execution was removed', async () => {
    const { runtime, session } = fixture();
    const revokeExecutionMcps = vi.fn();
    const control = vi.fn();
    let release!: () => void;
    let entered = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      control,
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => [],
      revokeExecutionMcps,
      marMcp: async () => {
        entered = true;
        await gate;
        return {
          name: 'mar',
          origin: 'BUILTIN',
          lifecycle: 'EXECUTION',
          transport: 'STDIO',
          command: process.execPath
        };
      }
    });
    const accepted = coordinator.accept({
      runId: 'cancelled-preparation',
      sessionId: session.id,
      clientMessageId: 'cancelled-preparation',
      content: 'notify'
    });
    coordinator.prepare(accepted.run.id, prepared(accepted.run.id, session.id));
    const dispatch = coordinator.dispatch(session.id);
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      const executionId = runtime.currentExecutionId(accepted.run.id)!;
      coordinator.remove(executionId);
      release();
      await dispatch;
      expect(control).not.toHaveBeenCalled();
      expect(revokeExecutionMcps).toHaveBeenCalledExactlyOnceWith(executionId);
    } finally {
      release();
      await dispatch;
      coordinator.clear();
    }
  });
  it('binds every built-in MCP to the dispatched Execution on initial and queued turns', async () => {
    const { runtime, session } = fixture();
    const starts: Record<string, unknown>[] = [];
    const bindings: Array<{ name: string; executionId: string; userId: number | undefined }> = [];
    const executionMcp = (name: string): ResolvedMcpServer => ({
      name,
      origin: 'BUILTIN',
      lifecycle: 'EXECUTION',
      transport: 'STDIO',
      command: process.execPath,
      args: []
    });
    const bind = async (name: string, input: PreparedExecutionInput) => {
      const run = runtime.getRun(input.runId);
      bindings.push({ name, executionId: input.runId, userId: run?.initiatedByUserId });
      return executionMcp(name);
    };
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      control: (_operation, payload) => starts.push(payload),
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => [],
      goalMcp: (input) => bind('mar_goal', input),
      scheduleMcp: (input) => bind('mar_schedule', input),
      marMcp: (input) => bind('mar', input)
    });
    const prepare = (id: string) =>
      coordinator.prepare(id, {
        ...prepared(id, session.id),
        secretEnvironment: {
          MAR_CTL_NODE_ID: 'forged',
          MAR_CTL_WORKSPACE_ID: 'forged',
          MAR_CTL_SESSION_ID: 'forged',
          MAR_CTL_RUN_ID: 'forged',
          MAR_CTL_RUNNER: 'forged'
        },
        goal: { id: 'goal-1', revision: 1, epoch: 1 }
      });
    try {
      const first = coordinator.accept({
        runId: 'continuous-mcp-run',
        sessionId: session.id,
        clientMessageId: 'first-mcp-message',
        content: 'first',
        initiatedByUserId: 7
      });
      prepare(first.run.id);
      await coordinator.dispatch(session.id);
      const firstExecutionId = runtime.currentExecutionId(first.run.id)!;
      const queued = coordinator.accept({
        runId: 'queued-mcp-message',
        sessionId: session.id,
        clientMessageId: 'second-mcp-message',
        content: 'create schedule',
        initiatedByUserId: 7
      });
      prepare(queued.queueItem!.id);
      runtime.appendRunEvent({
        runId: firstExecutionId,
        sequence: 1,
        eventType: 'run.completed',
        payload: {},
        status: 'SUCCEEDED'
      });
      coordinator.remove(firstExecutionId);
      await coordinator.dispatch(session.id);
      const secondExecutionId = runtime.currentExecutionId(first.run.id)!;
      expect(firstExecutionId).not.toBe(first.run.id);
      expect(secondExecutionId).not.toBe(firstExecutionId);
      expect(secondExecutionId).not.toBe(queued.queueItem!.id);
      expect(bindings).toEqual(
        [firstExecutionId, secondExecutionId].flatMap((executionId) =>
          ['mar_goal', 'mar_schedule', 'mar'].map((name) => ({
            name,
            executionId,
            userId: 7
          }))
        )
      );
      expect(starts.map((start) => start.runId)).toEqual([firstExecutionId, secondExecutionId]);
      expect(starts.map((start) => start.secretEnvironment)).toEqual(
        Array.from({ length: 2 }, () => ({
          MAR_CTL_NODE_ID: 'node-1',
          MAR_CTL_WORKSPACE_ID: 'workspace-1',
          MAR_CTL_SESSION_ID: session.id,
          MAR_CTL_RUN_ID: first.run.id,
          MAR_CTL_RUNNER: 'codex'
        }))
      );
      expect(
        starts.map((start) =>
          (start.executionMcpServers as ResolvedMcpServer[]).map((mcp) => mcp.name)
        )
      ).toEqual(Array.from({ length: 2 }, () => ['mar_goal', 'mar_schedule', 'mar']));
    } finally {
      coordinator.clear();
    }
  });
  it('binds the notification MCP to the dispatched Execution rather than its continuous Run', async () => {
    const { runtime, session } = fixture();
    let installedExecutionId: string | undefined;
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      control: vi.fn(),
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => [],
      marMcp: async (input) => {
        installedExecutionId = input.runId;
        return undefined;
      }
    });
    const accepted = coordinator.accept({
      runId: 'continuous-run',
      sessionId: session.id,
      clientMessageId: 'message-1',
      content: 'notify',
      initiatedByUserId: 7
    });
    coordinator.prepare(accepted.run.id, prepared(accepted.run.id, session.id));
    await coordinator.dispatch(session.id);

    const executionId = runtime.currentExecutionId(accepted.run.id);
    expect(executionId).toBeDefined();
    expect(executionId).not.toBe(accepted.run.id);
    expect(installedExecutionId).toBe(executionId);
    expect(
      resolveMarCapability(runtime, {
        executionId: installedExecutionId!,
        sessionId: session.id,
        workspaceId: session.workspaceId,
        userId: 7,
        source: 'MANUAL'
      })
    ).toBeDefined();
  });
  it('retains personal Git context at admission before deferred preparation and releases it on failure', () => {
    const { runtime, session } = fixture();
    const release = vi.fn();
    const retainEnvironment = vi.fn(() => release);
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: vi.fn(),
      emitConversation: vi.fn(),
      clearImages: vi.fn(),
      cleanupAttachments: vi.fn(),
      migrateAssets: vi.fn(),
      emitRun: vi.fn(),
      control: vi.fn(),
      stopped: () => false,
      markInterrupted: vi.fn(),
      mcps: () => [],
      retainEnvironment
    });
    const environment = { MAR_GIT_TOKEN: 'test-capability' };
    const accepted = coordinator.accept(
      {
        runId: 'deferred-git',
        sessionId: session.id,
        clientMessageId: 'deferred-git',
        content: 'work'
      },
      environment
    );
    expect(retainEnvironment).toHaveBeenCalledWith(environment);
    expect(release).not.toHaveBeenCalled();
    coordinator.failPreparation(accepted.run.id, 'MESSAGE_PREPARATION_FAILED');
    expect(release).toHaveBeenCalledOnce();
    coordinator.clear();
    expect(release).toHaveBeenCalledOnce();
  });
  it('reschedules a Goal continuation queued after the previous Execution ended', async () => {
    const { runtime, session } = fixture();
    const starts: string[] = [];
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: () => undefined,
      control: (_operation, payload) => starts.push(String(payload.runId)),
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => []
    });
    const accepted = coordinator.accept({
      runId: 'goal-run-late-continuation',
      sessionId: session.id,
      clientMessageId: 'goal-start',
      content: 'goal'
    });
    coordinator.prepare(accepted.run.id, prepared(accepted.run.id, session.id));
    await coordinator.dispatch(session.id);
    const executionId = starts[0]!;
    runtime.appendRunEvent({
      runId: executionId,
      sequence: 1,
      eventType: 'run.completed',
      payload: {},
      status: 'SUCCEEDED'
    });
    coordinator.remove(executionId);

    const continuation = coordinator.accept({
      runId: 'goal-late-continuation',
      sessionId: session.id,
      clientMessageId: 'goal-continuation',
      content: 'Goal Continue'
    });
    coordinator.prepare(
      continuation.queueItem!.id,
      prepared(continuation.queueItem!.id, session.id)
    );
    expect(
      coordinator.settle({
        submissionId: continuation.queueItem!.id,
        intent: 'QUEUE',
        queueBefore: { paused: false, itemIds: [] }
      })
    ).toBe('STARTED');
    await coordinator.dispatch(session.id);

    expect(starts).toHaveLength(2);
    expect(runtime.listRunsForSession(session.id)).toHaveLength(1);
  });
  it('reuses the continuous Run after inserting a new target during the Goal retry wait', async () => {
    const { runtime, session } = fixture();
    const starts: string[] = [];
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: () => undefined,
      control: (_operation, payload) => starts.push(String(payload.runId)),
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => []
    });
    const accepted = coordinator.accept({
      runId: 'goal-run-retry-gap',
      sessionId: session.id,
      clientMessageId: 'goal-start',
      content: 'goal'
    });
    coordinator.prepare(accepted.run.id, prepared(accepted.run.id, session.id));
    await coordinator.dispatch(session.id);
    const executionId = starts[0]!;
    runtime.appendRunEvent({
      runId: executionId,
      sequence: 1,
      eventType: 'run.completed',
      payload: {},
      status: 'SUCCEEDED'
    });
    coordinator.remove(executionId);

    const replacement = coordinator.accept({
      runId: 'goal-replacement',
      sessionId: session.id,
      clientMessageId: 'goal-edit',
      content: 'edited goal'
    });
    coordinator.prepare(replacement.queueItem!.id, prepared(replacement.queueItem!.id, session.id));
    expect(
      coordinator.settle({
        submissionId: replacement.queueItem!.id,
        intent: 'REPLACE_CURRENT',
        queueBefore: { paused: false, itemIds: [] },
        activeRunId: accepted.run.id
      })
    ).toBe('ACCEPTED');
    await coordinator.dispatch(session.id);

    expect(starts).toHaveLength(2);
    expect(runtime.listRunsForSession(session.id)).toHaveLength(1);
    expect(runtime.conversationTurnForRun(accepted.run.id)?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'user_message',
          payload: expect.objectContaining({ text: 'edited goal' })
        })
      ])
    );
  });
  it('adds a Goal continuation only after the Runner confirms Execution startup', async () => {
    const { runtime, session } = fixture();
    const afterExecutionStarted = vi.fn(async () => undefined);
    const starts: string[] = [];
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: () => undefined,
      control: (_operation, payload) => starts.push(String(payload.runId)),
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => [],
      afterExecutionStarted
    });
    const accepted = coordinator.accept({
      runId: 'goal-run',
      sessionId: session.id,
      clientMessageId: 'goal-message',
      content: 'goal'
    });
    coordinator.prepare(accepted.run.id, {
      ...prepared(accepted.run.id, session.id),
      goal: { id: 'goal-1', revision: 1, epoch: 0 }
    });

    await coordinator.dispatch(session.id);
    expect(afterExecutionStarted).not.toHaveBeenCalled();
    coordinator.executionStarted(starts[0]!);
    coordinator.executionStarted(starts[0]!);
    expect(afterExecutionStarted).toHaveBeenCalledOnce();
  });
  it('does not create an unhandled Promise rejection when Goal continuation callback fails', async () => {
    const { runtime, session } = fixture();
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: () => undefined,
      control: () => undefined,
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => [],
      afterExecutionStarted: async () => {
        throw new Error('continuation failed');
      }
    });
    const accepted = coordinator.accept({
      runId: 'goal-run',
      sessionId: session.id,
      clientMessageId: 'goal-message',
      content: 'goal'
    });
    coordinator.prepare(accepted.run.id, {
      ...prepared(accepted.run.id, session.id),
      goal: { id: 'goal-1', revision: 1, epoch: 0 }
    });

    coordinator.executionStarted(accepted.run.id);
    await Promise.resolve();

    expect(coordinator.hasExecutionStarted(accepted.run.id)).toBe(true);
  });
  it('passes isolated capabilities to MCP resolution for multiple Goal sessions', async () => {
    const { runtime, session } = fixture();
    const secondSession = runtime.createAgentSession({
      workspaceId: 'workspace-1',
      runner: 'codex',
      cwd: '/workspace'
    });
    const controls: Array<{ operation: string; payload: Record<string, unknown> }> = [];
    let capability = 0;
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: () => undefined,
      control: (operation, payload) => controls.push({ operation, payload }),
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => [],
      goalMcp: async () => {
        capability += 1;
        return {
          name: 'mar_goal',
          origin: 'BUILTIN',
          lifecycle: 'EXECUTION',
          transport: 'STDIO',
          command: process.execPath,
          args: [],
          environment: { MAR_GOAL_MCP_TOKEN: `token-${capability}` }
        };
      }
    });
    for (const [index, target] of [session, secondSession].entries()) {
      const accepted = coordinator.accept({
        runId: `goal-run-${index}`,
        sessionId: target.id,
        clientMessageId: `goal-message-${index}`,
        content: `goal-${index}`
      });
      coordinator.prepare(accepted.run.id, {
        ...prepared(accepted.run.id, target.id),
        secretEnvironment: { USER_API_KEY: 'shared-user-secret' },
        goal: { id: `goal-${index}`, revision: 1, epoch: 0 }
      });
      await coordinator.dispatch(target.id);
    }

    const starts = controls.filter(({ operation }) => operation === 'run.start');
    expect(starts).toHaveLength(2);
    expect(starts.map(({ payload }) => payload.secretEnvironment)).toEqual([
      {
        USER_API_KEY: 'shared-user-secret',
        MAR_CTL_NODE_ID: 'node-1',
        MAR_CTL_WORKSPACE_ID: 'workspace-1',
        MAR_CTL_SESSION_ID: session.id,
        MAR_CTL_RUN_ID: 'goal-run-0',
        MAR_CTL_RUNNER: session.runner
      },
      {
        USER_API_KEY: 'shared-user-secret',
        MAR_CTL_NODE_ID: 'node-1',
        MAR_CTL_WORKSPACE_ID: 'workspace-1',
        MAR_CTL_SESSION_ID: secondSession.id,
        MAR_CTL_RUN_ID: 'goal-run-1',
        MAR_CTL_RUNNER: secondSession.runner
      }
    ]);
    expect(
      starts.map(
        ({ payload }) => (payload.executionMcpServers as ResolvedMcpServer[])[0]?.environment
      )
    ).toEqual([{ MAR_GOAL_MCP_TOKEN: 'token-1' }, { MAR_GOAL_MCP_TOKEN: 'token-2' }]);
    for (const { payload } of starts) {
      expect(payload).not.toHaveProperty('mcpSecretEnvironment');
      expect(payload.mcpInstallations).toEqual([]);
    }
    expect(JSON.stringify(runtime.getAgentSession(session.id))).not.toContain('token-');
  });
  it('drops a stale Goal queue item before it can be claimed', async () => {
    const { runtime, session } = fixture();
    const controls: unknown[] = [];
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: () => undefined,
      control: (_operation, payload) => controls.push(payload),
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => [],
      goalCurrent: () => false
    });
    runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'active-message',
      content: 'active'
    });
    const queued = coordinator.accept({
      runId: 'stale-goal-item',
      sessionId: session.id,
      clientMessageId: 'stale-goal-message',
      content: 'Goal Continue'
    });
    coordinator.prepare(queued.queueItem!.id, {
      ...prepared(queued.queueItem!.id, session.id),
      goal: { id: 'goal-1', revision: 1, epoch: 1 }
    });

    await coordinator.dispatch(session.id);

    expect(runtime.sessionQueue(session.id).itemIds).toEqual([]);
    expect(controls).toEqual([]);
  });
  it('drops a stale Goal queue item instead of starting an idle Run', async () => {
    const { runtime, session } = fixture();
    const controls: unknown[] = [];
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: () => undefined,
      control: (_operation, payload) => controls.push(payload),
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => [],
      goalCurrent: () => false
    });
    const active = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'active-before-stale-idle-goal',
      content: 'active'
    }).run;
    const queued = coordinator.accept({
      runId: 'stale-idle-goal-item',
      sessionId: session.id,
      clientMessageId: 'stale-idle-goal-message',
      content: 'Goal Continue'
    });
    coordinator.prepare(queued.queueItem!.id, {
      ...prepared(queued.queueItem!.id, session.id),
      goal: { id: 'goal-1', revision: 1, epoch: 1 }
    });
    runtime.finishRun(active.id, 'SUCCEEDED');

    await expect(coordinator.resume(session.id)).resolves.toBeUndefined();

    expect(runtime.activeSessionRun(session.id)).toBeUndefined();
    expect(runtime.sessionQueue(session.id).itemIds).toEqual([]);
    expect(controls).toEqual([]);
  });
  it('rechecks Goal validity after asynchronous MCP resolution', async () => {
    const { runtime, session } = fixture();
    const controls: unknown[] = [];
    const terminal: Array<{ runId: string; status?: string }> = [];
    let current = true;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: (runId, _eventType, _payload, status) =>
        terminal.push({ runId, ...(status === undefined ? {} : { status }) }),
      control: (_operation, payload) => controls.push(payload),
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => [],
      goalCurrent: () => current,
      goalMcp: async () => {
        await gate;
        return {
          name: 'mar_goal',
          origin: 'BUILTIN',
          lifecycle: 'EXECUTION',
          transport: 'STDIO',
          command: process.execPath,
          args: []
        };
      }
    });
    const accepted = coordinator.accept({
      runId: 'goal-run',
      sessionId: session.id,
      clientMessageId: 'goal-message',
      content: 'Goal Start'
    });
    coordinator.prepare(accepted.run.id, {
      ...prepared(accepted.run.id, session.id),
      goal: { id: 'goal-1', revision: 1, epoch: 1 }
    });

    const dispatch = coordinator.dispatch(session.id);
    current = false;
    release();
    await dispatch;

    expect(controls).toEqual([]);
    expect(terminal).toEqual([expect.objectContaining({ status: 'INTERRUPTED' })]);
  });
  it('prepends the original input to a replacement input when a message arrives before Runner startup', async () => {
    const { runtime, session } = fixture();
    const controls: Array<{ operation: string; payload: Record<string, unknown> }> = [];
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: () => undefined,
      control: (operation, payload) => controls.push({ operation, payload }),
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => []
    });
    const first = coordinator.accept({
      runId: 'run-before-runner-start',
      sessionId: session.id,
      clientMessageId: 'message-first',
      content: 'first intent'
    });
    coordinator.prepare(first.run.id, {
      ...prepared(first.run.id, session.id),
      input: 'first intent',
      clientMessageId: 'message-first'
    });
    await coordinator.dispatch(session.id);
    expect(controls[0]?.payload.clientMessageId).toBe('message-first');
    const firstExecutionId = String(controls[0]?.payload.runId);
    const inserted = coordinator.accept({
      runId: 'insert-before-runner-start',
      sessionId: session.id,
      clientMessageId: 'message-inserted',
      content: 'inserted intent'
    });
    const attachmentPath = '.mar/temp-files/insert-before-runner-start/notes.pdf';
    const insertedInput = withNonImageAttachmentPrompt('inserted intent', [attachmentPath]);
    coordinator.prepare(inserted.queueItem!.id, {
      ...prepared(inserted.queueItem!.id, session.id),
      input: insertedInput,
      attachmentPaths: [attachmentPath]
    });

    expect(() =>
      coordinator.settle({
        submissionId: inserted.queueItem!.id,
        intent: 'REPLACE_CURRENT',
        queueBefore: { paused: false, itemIds: [] },
        activeRunId: first.run.id
      })
    ).not.toThrow();
    expect(coordinator.pending(inserted.queueItem!.id)?.input).toBe(
      `first intent\n\n${insertedInput}`
    );
    expect(runtime.getQueueItem(inserted.queueItem!.id)?.content).toBe('inserted intent');
    expect(controls).toContainEqual({
      operation: 'run.interrupt',
      payload: { runId: firstExecutionId }
    });
    runtime.appendRunEvent({
      runId: firstExecutionId,
      sequence: 1,
      eventType: 'run.completed',
      payload: {},
      status: 'INTERRUPTED'
    });
    coordinator.remove(firstExecutionId);
    await coordinator.dispatch(session.id);
    expect(runtime.listConversationTurns({ sessionId: session.id }).turns).toMatchObject([
      {
        items: [
          expect.objectContaining({
            kind: 'user_message',
            payload: expect.objectContaining({ text: 'first intent' })
          })
        ]
      },
      {
        items: [
          expect.objectContaining({
            kind: 'user_message',
            payload: expect.objectContaining({ text: insertedInput })
          })
        ]
      }
    ]);
  });
  it('does not duplicate the accepted original input when a message arrives after Runner startup', async () => {
    const { runtime, session } = fixture();
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue: () => undefined,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: () => undefined,
      control: () => undefined,
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => []
    });
    const first = coordinator.accept({
      runId: 'run-after-runner-start',
      sessionId: session.id,
      clientMessageId: 'message-first-started',
      content: 'first intent'
    });
    coordinator.prepare(first.run.id, {
      ...prepared(first.run.id, session.id),
      input: 'first intent'
    });
    await coordinator.dispatch(session.id);
    const executionId = runtime.currentExecutionId(first.run.id)!;
    coordinator.executionStarted(executionId);
    const inserted = coordinator.accept({
      runId: 'insert-after-runner-start',
      sessionId: session.id,
      clientMessageId: 'message-inserted-started',
      content: 'inserted intent'
    });
    coordinator.prepare(inserted.queueItem!.id, {
      ...prepared(inserted.queueItem!.id, session.id),
      input: 'inserted intent'
    });

    coordinator.settle({
      submissionId: inserted.queueItem!.id,
      intent: 'REPLACE_CURRENT',
      queueBefore: { paused: false, itemIds: [] },
      activeRunId: first.run.id
    });

    expect(coordinator.pending(inserted.queueItem!.id)?.input).toBe('inserted intent');
  });
  it('publishes a queue snapshot immediately when a new QueueItem is created during an active Run', () => {
    const { runtime, session } = fixture();
    const emitQueue = vi.fn();
    const coordinator = new ContinuousRunCoordinator({
      executionTerminating: () => undefined,
      keepRunActive: () => false,
      runtime,
      emitQueue,
      emitConversation: () => undefined,
      clearImages: () => undefined,
      cleanupAttachments: () => undefined,
      migrateAssets: () => undefined,
      emitRun: () => undefined,
      control: () => undefined,
      stopped: () => false,
      markInterrupted: () => undefined,
      mcps: () => []
    });

    coordinator.accept({
      runId: 'run-1',
      sessionId: session.id,
      clientMessageId: 'message-1',
      content: 'currently running'
    });
    expect(emitQueue).not.toHaveBeenCalled();

    const queued = coordinator.accept({
      runId: 'queue-1',
      sessionId: session.id,
      clientMessageId: 'message-2',
      content: 'waiting to run'
    });
    expect(queued).toMatchObject({ queueItem: { id: 'queue-1' }, created: true });
    expect(emitQueue).toHaveBeenCalledOnce();
    expect(emitQueue).toHaveBeenCalledWith('workspace-1', session.id);

    coordinator.prepare(queued.queueItem!.id, prepared(queued.queueItem!.id, session.id));
    expect(
      coordinator.settle({
        submissionId: queued.queueItem!.id,
        intent: 'QUEUE',
        queueBefore: { paused: false, itemIds: [] }
      })
    ).toBe('QUEUED');
    expect(emitQueue).toHaveBeenCalledOnce();

    coordinator.accept({
      runId: 'queue-retry',
      sessionId: session.id,
      clientMessageId: 'message-2',
      content: 'waiting to run'
    });
    expect(emitQueue).toHaveBeenCalledOnce();

    coordinator.removePendingQueue(session.id);
    expect(runtime.sessionQueue(session.id).itemIds).toEqual([]);
    expect(coordinator.pending(queued.queueItem!.id)).toBeUndefined();
    expect(emitQueue).toHaveBeenCalledTimes(2);
  });
});

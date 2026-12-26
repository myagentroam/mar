import { operation, workspacePath } from './support/node-workbench-goal-commands-fixture.js';
import { MarAgentRunner } from '../../src/runner/mar-agent-runner.js';
import type { GoalContinuationCoordinator } from '../../src/service/goal-continuation-coordinator.js';
import { describe, expect, it, vi } from 'vitest';
import { serializeComposerTag } from '@myagentroam/protocol';
import { conversationSegments } from '../../src/service/conversation-segment-service.js';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase } from '../../src/database.js';
import type { NodeRuntimeState } from '../../src/runtime-state.js';

describe('Node Workbench Manifest and command control', () => {
  it('removes a continuation submission that finishes after no-progress completion invalidates it', async () => {
    const database = new NodeDatabase(':memory:', 'node-goal-paused-inflight-continuation');
    const workspace = database.saveWorkspace({
      path: await workspacePath('goal-paused-inflight-continuation'),
      kind: 'DIRECTORY',
      gitSummary: null
    });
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
        get(sessionId: string): { status: string; consecutiveNoProgressTurns: number } | undefined;
      };
      sessionMessageService: {
        submitGoal(input: Record<string, unknown>): Promise<unknown>;
      };
      emitRunEvent(
        runId: string,
        eventType: string,
        payload: unknown,
        status?: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED'
      ): void;
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path,
      nativeControl: 'MAR_MANAGED'
    });
    const submitGoal = internals.sessionMessageService.submitGoal.bind(
      internals.sessionMessageService
    );
    let releaseThirdContinuation!: () => void;
    const thirdContinuationGate = new Promise<void>((resolve) => {
      releaseThirdContinuation = resolve;
    });
    let continuationCount = 0;
    internals.sessionMessageService.submitGoal = async (input) => {
      if (input.kind === 'continue' && ++continuationCount === 3) await thirdContinuationGate;
      return submitGoal(input);
    };

    try {
      await operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'goal',
        input: '/goal Complete the task'
      });
      await vi.waitFor(() => expect(continuationCount).toBe(1));
      const run = internals.runtime.activeSessionRun(session.id)!;
      const firstExecutionId = internals.runtime.currentExecutionId(run.id)!;
      internals.emitRunEvent(firstExecutionId, 'run.completed', {}, 'SUCCEEDED');
      await vi.waitFor(() => expect(continuationCount).toBe(2));

      const secondExecutionId = internals.runtime.currentExecutionId(run.id)!;
      internals.emitRunEvent(secondExecutionId, 'run.completed', {}, 'SUCCEEDED');
      await vi.waitFor(() => expect(continuationCount).toBe(3));

      const thirdExecutionId = internals.runtime.currentExecutionId(run.id)!;
      internals.emitRunEvent(thirdExecutionId, 'run.completed', {}, 'SUCCEEDED');
      expect(internals.goalRuntime.get(session.id)).toMatchObject({
        status: 'completed',
        consecutiveNoProgressTurns: 3
      });

      releaseThirdContinuation();
      await vi.waitFor(() => {
        expect(internals.runtime.sessionQueue(session.id).itemIds).toEqual([]);
        expect(internals.runtime.activeSessionRun(session.id)).toBeUndefined();
      });
    } finally {
      await connector.stop();
    }
  });
  it.each([false, true])('rejects stale Goal callbacks (Agent: %s)', async (crossSession) => {
    const database = new NodeDatabase(':memory:', 'node-goal-intervention-inflight-continuation');
    const workspace = database.saveWorkspace({
      path: await workspacePath('goal-intervention-inflight-continuation'),
      kind: 'DIRECTORY',
      gitSummary: null
    });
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
            interrupt: async () => undefined,
            cancel: () => undefined,
            getContextUsage: async () => null
          };
        }
      } as never
    });
    const internals = connector as unknown as {
      runtime: NodeRuntimeState;
      goalRuntime: {
        get(sessionId: string): { id: string; revision: number; status: string } | undefined;
        recordExecutionResult(
          sessionId: string,
          input: { failed: boolean; progressed: boolean }
        ): string;
      };
      continuousRunCoordinator: {
        pending(id: string): { goal?: { id: string; revision: number; epoch: number } } | undefined;
      };
      sessionMessageService: {
        submitGoal(input: Record<string, unknown>): Promise<unknown>;
      };
      emitRunEvent(runId: string, eventType: string, payload: unknown, status?: 'SUCCEEDED'): void;
      goalCoordinator: {
        handleGoalPreparationFailed(
          session: { id: string },
          goal: { id: string; revision: number; epoch: number },
          activated: boolean
        ): void;
      };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path,
      nativeControl: 'MAR_MANAGED'
    });
    const submitGoal = internals.sessionMessageService.submitGoal.bind(
      internals.sessionMessageService
    );
    let releaseOldContinuation!: () => void;
    const oldContinuationGate = new Promise<void>((resolve) => {
      releaseOldContinuation = resolve;
    });
    let continuationCount = 0;
    internals.sessionMessageService.submitGoal = async (input) => {
      if (input.kind === 'continue' && continuationCount++ === 0) await oldContinuationGate;
      return submitGoal(input);
    };

    try {
      await operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'goal',
        input: '/goal Complete the task'
      });
      await vi.waitFor(() => expect(continuationCount).toBe(1));
      const goal = internals.goalRuntime.get(session.id)!;
      const originalRun = internals.runtime.activeSessionRun(session.id)!;
      const originalExecutionId = internals.runtime.currentExecutionId(originalRun.id)!;
      const originalGeneration =
        internals.continuousRunCoordinator.pending(originalExecutionId)!.goal!;
      const recordExecutionResult = vi.spyOn(internals.goalRuntime, 'recordExecutionResult');

      await operation(connector, 'session.message', {
        sessionId: session.id,
        clientMessageId: 'goal-intervention-during-continuation',
        __marctlOrigin: crossSession
          ? { sessionId: 'peer', name: 'Peer', sendId: crypto.randomUUID() }
          : undefined,
        content: 'Prioritize the failing test',
        deliveryIntent: 'REPLACE_CURRENT'
      });
      await vi.waitFor(() => expect(continuationCount).toBe(2));

      const continuation = internals.runtime.conversationTurnForRun(originalRun.id)!;
      const first = conversationSegments(continuation)[0]!.items[0]!;
      expect(first.id).toBe(continuation.userItemId);
      if (crossSession) expect(first.processGroup).toMatchObject({ isStart: true });
      else expect(first.processGroup).toBeUndefined();

      recordExecutionResult.mockClear();
      internals.emitRunEvent(originalExecutionId, 'run.completed', {}, 'SUCCEEDED');
      expect(recordExecutionResult).not.toHaveBeenCalled();

      internals.goalCoordinator.handleGoalPreparationFailed(
        internals.runtime.getAgentSession(session.id)!,
        originalGeneration,
        true
      );
      expect(internals.goalRuntime.get(session.id)).toMatchObject({
        id: goal.id,
        revision: goal.revision,
        status: 'active'
      });

      releaseOldContinuation();

      await vi.waitFor(() => {
        const itemIds = internals.runtime.sessionQueue(session.id).itemIds;
        expect(itemIds).toHaveLength(1);
        expect(itemIds.map((id) => internals.continuousRunCoordinator.pending(id)?.goal)).toEqual([
          expect.objectContaining({ id: goal.id, revision: goal.revision })
        ]);
      });
    } finally {
      await connector.stop();
    }
  });
  it('discards an old Goal start that finishes after a newer edit', async () => {
    const database = new NodeDatabase(':memory:', 'node-goal-stale-start-after-edit');
    const workspace = database.saveWorkspace({
      path: await workspacePath('goal-stale-start-after-edit'),
      kind: 'DIRECTORY',
      gitSummary: null
    });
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
        sessionQueue(sessionId: string): { itemIds: readonly string[] };
      };
      goalRuntime: {
        get(sessionId: string): { revision: number; objective: string; status: string } | undefined;
      };
      sessionMessageService: {
        submitGoal(input: Record<string, unknown>): Promise<unknown>;
      };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path,
      nativeControl: 'MAR_MANAGED'
    });
    const submitGoal = internals.sessionMessageService.submitGoal.bind(
      internals.sessionMessageService
    );
    let releaseOldStart!: () => void;
    const oldStartGate = new Promise<void>((resolve) => {
      releaseOldStart = resolve;
    });
    let startCount = 0;
    internals.sessionMessageService.submitGoal = async (input) => {
      if (input.kind === 'start' && startCount++ === 0) await oldStartGate;
      return submitGoal(input);
    };

    try {
      const oldStart = operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'goal',
        input: '/goal Complete the old objective'
      });
      await vi.waitFor(() => expect(startCount).toBe(1));
      await operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'goal',
        input: '/goal Complete the new objective'
      });
      releaseOldStart();
      await expect(oldStart).rejects.toThrow('GOAL_REVISION_STALE');
      expect(internals.goalRuntime.get(session.id)).toMatchObject({
        revision: 2,
        objective: 'Complete the new objective',
        status: 'active'
      });
      expect(internals.runtime.activeSessionRun(session.id)).toBeDefined();
      await vi.waitFor(() =>
        expect(internals.runtime.sessionQueue(session.id).itemIds).toHaveLength(1)
      );
    } finally {
      await connector.stop();
    }
  });
  it('MAR Agent preserves model and dynamic credential context when Goal starts through a command', async () => {
    const database = new NodeDatabase(':memory:', 'node-mar-agent-goal-model-context');
    const workspace = database.saveWorkspace({
      path: await workspacePath('mar-agent-goal-model-context'),
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: false },
        claudeCode: { available: false },
        marAgent: { available: true, version: '0.9.32' }
      }
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
      };
      sessionMessageService: {
        submitGoal(input: Record<string, unknown>): Promise<unknown>;
      };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'mar-agent',
      cwd: workspace.path,
      nativeControl: 'MAR_MANAGED',
      modelId: 'model-1'
    });
    const marAgentModel = { id: 'model-1', credential: { type: 'RUNTIME_TICKET' } };
    const marAgentModels = [marAgentModel];
    const submitGoal = vi.fn(async () => ({ run: { id: 'goal-run' } }));
    internals.sessionMessageService.submitGoal = submitGoal;

    try {
      await operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'goal',
        input: '/goal Complete and verify the long-running task',
        marAgentRuntimeScopeId: 'scope-1',
        marAgentModel,
        marAgentModels
      });

      expect(submitGoal).toHaveBeenCalledWith(
        expect.objectContaining({
          executionContext: new MarAgentRunner().prepareExecutionContext({
            marAgentRuntimeScopeId: 'scope-1',
            marAgentModel,
            marAgentModels
          })
        })
      );
    } finally {
      await connector.stop();
    }
  });
  it('preserves the Run owner when editing a Goal through a command', async () => {
    const database = new NodeDatabase(':memory:', 'node-goal-edit-owner');
    const workspace = database.saveWorkspace({
      path: await workspacePath('goal-edit-owner'),
      kind: 'DIRECTORY',
      gitSummary: null
    });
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
        activeSessionRun(sessionId: string): { id: string; initiatedByUserId?: number } | undefined;
        currentExecutionId(runId: string): string | undefined;
      };
      goalRuntime: {
        get(
          sessionId: string
        ):
          | { id: string; revision: number; objective: string; status: string; turns: number }
          | undefined;
        recordExecutionResult(
          sessionId: string,
          input: { failed: boolean; progressed: boolean }
        ): string;
      };
      emitRunEvent(runId: string, eventType: string, payload: unknown, status?: 'FAILED'): void;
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
        input: '/goal',
        __requestUserId: 7
      });
      await operation(connector, 'session.message', {
        sessionId: session.id,
        clientMessageId: 'owned-goal-objective',
        content: 'Complete the original objective',
        __requestUserId: 7
      });
      await vi.waitFor(() =>
        expect(internals.runtime.activeSessionRun(session.id)?.initiatedByUserId).toBe(7)
      );
      await vi.waitFor(() =>
        expect(
          internals.runtime.currentExecutionId(internals.runtime.activeSessionRun(session.id)!.id)
        ).toBeTypeOf('string')
      );
      const original = internals.goalRuntime.get(session.id)!;
      const originalRun = internals.runtime.activeSessionRun(session.id)!;
      const originalExecutionId = internals.runtime.currentExecutionId(originalRun.id)!;
      const recordExecutionResult = vi.spyOn(internals.goalRuntime, 'recordExecutionResult');

      await expect(
        operation(connector, 'session.command.execute', {
          sessionId: session.id,
          commandId: 'goal',
          input: '/goal Complete the edited objective',
          __requestUserId: 7
        })
      ).resolves.toMatchObject({
        delivery: expect.stringMatching(/^(QUEUED|ACCEPTED)$/)
      });

      expect(internals.goalRuntime.get(session.id)).toMatchObject({
        id: original.id,
        revision: original.revision + 1,
        objective: 'Complete the edited objective',
        status: 'active'
      });
      expect(internals.runtime.activeSessionRun(session.id)?.initiatedByUserId).toBe(7);

      recordExecutionResult.mockClear();
      internals.emitRunEvent(
        originalExecutionId,
        'run.failed',
        { code: 'OLD_REVISION_FAILED' },
        'FAILED'
      );
      expect(recordExecutionResult).not.toHaveBeenCalled();
    } finally {
      await connector.stop();
    }
  });
  it('MAR Agent preserves execution configuration and user attribution when Goal startup retries', async () => {
    vi.useFakeTimers();
    const database = new NodeDatabase(':memory:', 'node-mar-agent-goal-run-retry-context');
    const workspace = database.saveWorkspace({
      path: await workspacePath('mar-agent-goal-run-retry-context'),
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: false },
        claudeCode: { available: false },
        marAgent: { available: true, version: '0.9.32' }
      }
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
      };
      goalRuntime: {
        start(
          sessionId: string,
          objective: string
        ): { id: string; revision: number; objective: string };
      };
      continuousRunCoordinator: {
        accept(input: Record<string, unknown>): {
          run: { id: string };
          queueItem?: { id: string };
        };
        prepare(submissionId: string, input: Record<string, unknown>): void;
        dispatch(sessionId: string): Promise<void>;
      };
      sessionMessageService: {
        submitGoal(input: Record<string, unknown>): Promise<unknown>;
      };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'mar-agent',
      cwd: workspace.path,
      nativeControl: 'MAR_MANAGED',
      modelId: 'model-1',
      effort: 'high',
      access: 'full-access'
    });
    internals.goalRuntime.start(session.id, 'Complete and verify the long-running task');
    const accepted = internals.continuousRunCoordinator.accept({
      runId: 'goal-run-retry-context',
      sessionId: session.id,
      clientMessageId: 'goal-run-retry-context',
      content: 'Goal Start',
      initiatedByUserId: 7
    });
    const marAgentModel = { id: 'model-1', credential: { type: 'RUNTIME_TICKET' } };
    const marAgentModels = [marAgentModel];
    internals.continuousRunCoordinator.prepare(accepted.run.id, {
      runId: accepted.run.id,
      sessionId: session.id,
      workspaceId: workspace.id,
      executionContext: new MarAgentRunner().prepareExecutionContext({
        marAgentModel,
        marAgentModels,
        marAgentRuntimeScopeId: 'scope-1',
        __browserUseEnabled: true
      }),
      input: 'Goal Start',
      clientMessageId: 'goal-run-retry-context',
      attachments: [],
      attachmentPaths: [],
      cwd: workspace.path,
      externalSessionId: null,
      modelId: 'model-1',
      effort: 'high',
      access: 'full-access',
      collaborationMode: 'default',
      secretEnvironment: {},
      goal: (
        connector as unknown as { goalCoordinator: GoalContinuationCoordinator }
      ).goalCoordinator.reference(session.id)
    });
    const submitGoal = vi.fn(async () => ({ run: accepted.run }));
    internals.sessionMessageService.submitGoal = submitGoal;

    try {
      await internals.continuousRunCoordinator.dispatch(session.id);
      await vi.advanceTimersByTimeAsync(15_000);

      expect(submitGoal).toHaveBeenCalledWith(
        expect.objectContaining({
          initiatedByUserId: 7,
          executionContext: new MarAgentRunner().prepareExecutionContext({
            marAgentRuntimeScopeId: 'scope-1',
            marAgentModel,
            marAgentModels,
            __browserUseEnabled: true
          })
        })
      );
    } finally {
      await connector.stop();
      vi.useRealTimers();
    }
  });
  it('continues an active Goal when its first Execution promotes the Session ID during continuation submission', async () => {
    const database = new NodeDatabase(':memory:', 'node-goal-session-promotion-continuation');
    const workspace = database.saveWorkspace({
      path: await workspacePath('goal-session-promotion-continuation'),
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
        getAgentSession(sessionId: string): { id: string } | undefined;
        sessionQueue(sessionId: string): { itemIds: readonly string[] };
        currentExecutionId(runId: string): string | undefined;
      };
      goalRuntime: {
        start(sessionId: string, objective: string): { id: string; revision: number };
        get(sessionId: string): { status: string; turns: number } | undefined;
      };
      continuousRunCoordinator: {
        accept(input: Record<string, unknown>): { run: { id: string } };
        prepare(submissionId: string, input: Record<string, unknown>): void;
        dispatch(sessionId: string): Promise<void>;
      };
      sessionIdentityService: { promote(sessionId: string, nativeSessionId: string): void };
      managedRunnerSessions: { remember(nativeSessionId: string, sessionId: string): void };
      sessionMessageService: {
        submitGoal(input: Record<string, unknown>): Promise<unknown>;
      };
      emitRunEvent(
        runId: string,
        eventType: string,
        payload: unknown,
        status?: 'STARTING' | 'RUNNING' | 'SUCCEEDED'
      ): void;
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path,
      nativeControl: 'MAR_MANAGED'
    });
    internals.goalRuntime.start(session.id, 'Keep executing after Session promotion');
    const accepted = internals.continuousRunCoordinator.accept({
      runId: 'goal-promotion-run',
      sessionId: session.id,
      clientMessageId: 'goal-promotion-start',
      content: 'Goal Start'
    });
    internals.continuousRunCoordinator.prepare(accepted.run.id, {
      runId: accepted.run.id,
      sessionId: session.id,
      workspaceId: workspace.id,
      executionContext: { runner: 'claude-code' },
      input: serializeComposerTag('mar_goal_start', {
        objective: 'Keep executing after Session promotion',
        instruction: 'A Goal has started or changed.'
      }),
      clientMessageId: 'goal-promotion-start',
      attachments: [],
      attachmentPaths: [],
      cwd: workspace.path,
      externalSessionId: null,
      modelId: null,
      effort: null,
      access: 'bypass',
      collaborationMode: 'default',
      secretEnvironment: {},
      goal: (
        connector as unknown as { goalCoordinator: GoalContinuationCoordinator }
      ).goalCoordinator.reference(session.id)
    });
    const submitGoal = internals.sessionMessageService.submitGoal.bind(
      internals.sessionMessageService
    );
    let releaseContinuation!: () => void;
    const continuationGate = new Promise<void>((resolve) => {
      releaseContinuation = resolve;
    });
    const submitted = vi.fn(async (input: Record<string, unknown>) => {
      await continuationGate;
      return submitGoal(input);
    });
    internals.sessionMessageService.submitGoal = submitted;

    try {
      await internals.continuousRunCoordinator.dispatch(session.id);
      await vi.waitFor(() => expect(submitted).toHaveBeenCalledOnce());

      const nativeSessionId = 'native-goal-promotion-session';
      internals.managedRunnerSessions.remember(nativeSessionId, session.id);
      internals.sessionIdentityService.promote(session.id, nativeSessionId);
      releaseContinuation();

      await vi.waitFor(() =>
        expect(internals.runtime.sessionQueue(nativeSessionId).itemIds).toHaveLength(1)
      );
      expect(internals.goalRuntime.get(nativeSessionId)).toMatchObject({
        status: 'active',
        turns: 1
      });

      const firstExecutionId = internals.runtime.currentExecutionId(accepted.run.id);
      expect(firstExecutionId).toBeDefined();
      internals.emitRunEvent(firstExecutionId!, 'run.completed', {}, 'SUCCEEDED');
      await vi.waitFor(() => expect(prompts).toHaveLength(2));

      expect(internals.runtime.getAgentSession(session.id)?.id).toBe(nativeSessionId);
      expect(internals.runtime.currentExecutionId(accepted.run.id)).toBeDefined();
      expect(internals.goalRuntime.get(nativeSessionId)).toMatchObject({ status: 'active' });
    } finally {
      await connector.stop();
    }
  });
  it('drops an old continuation after a Goal is inserted during an ordinary Run and edited', async () => {
    const database = new NodeDatabase(':memory:', 'node-goal-stale-continuation-after-edit');
    const workspace = database.saveWorkspace({
      path: await workspacePath('goal-stale-continuation-after-edit'),
      kind: 'DIRECTORY',
      gitSummary: null
    });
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
        sessionQueue(sessionId: string): { itemIds: readonly string[] };
        getQueueItem(itemId: string): { content: string } | undefined;
        currentExecutionId(runId: string): string | undefined;
      };
      goalRuntime: {
        get(
          sessionId: string
        ):
          | { id: string; revision: number; objective: string; status: string; turns: number }
          | undefined;
      };
      continuousRunCoordinator: {
        pending(
          submissionId: string
        ): { goal?: { id: string; revision: number }; input: string } | undefined;
      };
      sessionMessageService: {
        submitGoal(input: Record<string, unknown>): Promise<unknown>;
      };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path,
      nativeControl: 'MAR_MANAGED'
    });
    const submitGoal = internals.sessionMessageService.submitGoal.bind(
      internals.sessionMessageService
    );
    let releaseOldContinuation!: () => void;
    let markOldContinuationSubmitted!: () => void;
    let markOldContinuationFinished!: () => void;
    const oldContinuationGate = new Promise<void>((resolve) => {
      releaseOldContinuation = resolve;
    });
    const oldContinuationSubmitted = new Promise<void>((resolve) => {
      markOldContinuationSubmitted = resolve;
    });
    const oldContinuationFinished = new Promise<void>((resolve) => {
      markOldContinuationFinished = resolve;
    });
    let continuationCount = 0;
    internals.sessionMessageService.submitGoal = async (input) => {
      if (input.kind === 'continue' && continuationCount++ === 0) {
        markOldContinuationSubmitted();
        await oldContinuationGate;
        try {
          return await submitGoal(input);
        } finally {
          markOldContinuationFinished();
        }
      }
      return submitGoal(input);
    };

    try {
      const ordinaryRun = (await operation(connector, 'session.message', {
        sessionId: session.id,
        clientMessageId: 'ordinary-run-before-goal',
        content: 'Finish the ordinary task before starting the Goal'
      })) as { run: { id: string } };
      await vi.waitFor(() =>
        expect(internals.runtime.currentExecutionId(ordinaryRun.run.id)).toBeDefined()
      );
      await operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'goal',
        input: '/goal Complete the original objective'
      });
      await vi.waitFor(() => expect(continuationCount).toBe(1));
      await oldContinuationSubmitted;
      const oldGoal = internals.goalRuntime.get(session.id)!;

      await operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'goal',
        input: '/goal Complete the edited objective instead'
      });
      const editedGoal = internals.goalRuntime.get(session.id)!;
      expect(editedGoal).toMatchObject({
        id: oldGoal.id,
        revision: oldGoal.revision + 1,
        objective: 'Complete the edited objective instead',
        status: 'active'
      });

      releaseOldContinuation();
      await oldContinuationFinished;
      await vi.waitFor(() => {
        const queueItemIds = internals.runtime.sessionQueue(session.id).itemIds;
        expect(queueItemIds).toHaveLength(1);
        expect(
          queueItemIds.map((itemId) => internals.continuousRunCoordinator.pending(itemId)?.goal)
        ).toEqual([expect.objectContaining({ id: editedGoal.id, revision: editedGoal.revision })]);
      });

      const queueItemIds = internals.runtime.sessionQueue(session.id).itemIds;
      expect(
        queueItemIds.map((itemId) => internals.continuousRunCoordinator.pending(itemId)?.input)
      ).toEqual(
        expect.arrayContaining([expect.stringContaining('Complete the edited objective instead')])
      );
      expect(internals.goalRuntime.get(session.id)).toMatchObject({
        id: editedGoal.id,
        revision: editedGoal.revision,
        objective: 'Complete the edited objective instead',
        status: 'active'
      });
    } finally {
      await connector.stop();
    }
  });
  it('queues Goal insertion while an ordinary Run is still preparing', async () => {
    vi.useFakeTimers();
    const database = new NodeDatabase(':memory:', 'node-goal-insertion-during-run-preparation');
    const workspace = database.saveWorkspace({
      path: await workspacePath('goal-insertion-during-run-preparation'),
      kind: 'DIRECTORY',
      gitSummary: null
    });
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
        sessionQueue(sessionId: string): { itemIds: readonly string[] };
      };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path,
      nativeControl: 'MAR_MANAGED'
    });

    try {
      await operation(connector, 'session.message', {
        sessionId: session.id,
        clientMessageId: 'ordinary-run-preparing',
        content: 'Start an ordinary task'
      });
      await expect(
        operation(connector, 'session.command.execute', {
          sessionId: session.id,
          commandId: 'goal',
          input: '/goal Insert the Goal while the Run is preparing'
        })
      ).resolves.toMatchObject({ delivery: 'QUEUED' });
      expect(internals.runtime.sessionQueue(session.id).itemIds).toHaveLength(1);
    } finally {
      await connector.stop();
      vi.useRealTimers();
    }
  });
  it('queues Goal continuation even when the updated Goal projection fails', async () => {
    const database = new NodeDatabase(':memory:', 'node-goal-continuation-projection-failure');
    const workspace = database.saveWorkspace({
      path: await workspacePath('goal-continuation-projection-failure'),
      kind: 'DIRECTORY',
      gitSummary: null
    });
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
        sessionQueue(sessionId: string): { itemIds: readonly string[] };
        getQueueItem(itemId: string): { content: string; initiatedByUserId?: number } | undefined;
      };
      goalCoordinator: { publishGoalState(session: { id: string }, goal: { turns: number }): void };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path,
      nativeControl: 'MAR_MANAGED'
    });
    const publishGoalState = internals.goalCoordinator.publishGoalState.bind(
      internals.goalCoordinator
    );
    internals.goalCoordinator.publishGoalState = (target, goal) => {
      if (goal.turns === 1) throw new Error('goal projection failed');
      publishGoalState(target, goal);
    };

    try {
      await operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'goal',
        input: '/goal'
      });
      await operation(connector, 'session.message', {
        sessionId: session.id,
        clientMessageId: 'owned-goal-objective',
        content: 'Complete the goal despite a projection failure',
        __requestUserId: 42
      });
      await new Promise((resolve) => setTimeout(resolve, 10));

      const queueItemIds = internals.runtime.sessionQueue(session.id).itemIds;
      expect(queueItemIds).toHaveLength(1);
      expect(internals.runtime.getQueueItem(queueItemIds[0]!)?.content).toBe(
        serializeComposerTag('mar_goal_continue', {})
      );
      expect(internals.runtime.getQueueItem(queueItemIds[0]!)?.initiatedByUserId).toBe(42);
    } finally {
      await connector.stop();
    }
  });
  it('retries a failed goal continuation submission every fifteen seconds without losing the active goal', async () => {
    vi.useFakeTimers();
    const database = new NodeDatabase(':memory:', 'node-goal-continuation-retry');
    const workspace = database.saveWorkspace({
      path: await workspacePath('goal-continuation-retry'),
      kind: 'DIRECTORY',
      gitSummary: null
    });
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
        sessionQueue(sessionId: string): { itemIds: readonly string[] };
      };
      sessionMessageService: {
        submitGoal(input: Record<string, unknown>): Promise<unknown>;
      };
      goalRuntime: {
        get(
          sessionId: string
        ):
          | { id: string; revision: number; objective: string; status: string; turns: number }
          | undefined;
        start(
          sessionId: string,
          objective: string
        ): {
          id: string;
          revision: number;
          objective: string;
        };
      };
      goalCoordinator: {
        enqueueGoalContinuation(input: {
          sessionId: string;
          goal: { id: string; revision: number };
          secretEnvironment: Readonly<Record<string, string>>;
        }): Promise<void>;
      };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path,
      nativeControl: 'MAR_MANAGED'
    });
    const submitGoal = internals.sessionMessageService.submitGoal.bind(
      internals.sessionMessageService
    );
    let attempts = 0;
    let firstFailureAt = 0;
    internals.sessionMessageService.submitGoal = async (input) => {
      if (input.kind !== 'continue') return submitGoal(input);
      attempts += 1;
      if (attempts === 1) {
        firstFailureAt = Date.now();
        throw new Error('temporary continuation failure');
      }
      return submitGoal(input);
    };

    try {
      await operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'goal',
        input: '/goal'
      });
      await operation(connector, 'session.message', {
        sessionId: session.id,
        clientMessageId: 'goal-retry-objective',
        content: 'Complete and verify the long-running task'
      });
      await vi.waitFor(() => expect(internals.goalRuntime.get(session.id)?.turns).toBe(1));
      await vi.waitFor(() => expect(attempts).toBe(1));
      await vi.advanceTimersByTimeAsync(14_999 - (Date.now() - firstFailureAt));
      expect(internals.runtime.sessionQueue(session.id).itemIds).toEqual([]);
      expect(internals.goalRuntime.get(session.id)).toMatchObject({
        status: 'active',
        turns: 1
      });

      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toBe(2);
      expect(internals.runtime.sessionQueue(session.id).itemIds).toHaveLength(1);

      let rejectStale!: (error: Error) => void;
      let staleAttempts = 0;
      internals.sessionMessageService.submitGoal = async () => {
        staleAttempts += 1;
        return new Promise((_, reject) => {
          rejectStale = reject;
        });
      };
      const staleGoal = internals.goalRuntime.get(session.id)!;
      const staleSubmission = internals.goalCoordinator.enqueueGoalContinuation({
        sessionId: session.id,
        goal: { id: staleGoal.id, revision: staleGoal.revision },
        secretEnvironment: {}
      });
      const revisedGoal = internals.goalRuntime.start(session.id, 'Updated long-running task');
      rejectStale(new Error('stale continuation failure'));
      await staleSubmission;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(staleAttempts).toBe(1);
      expect(internals.goalRuntime.get(session.id)).toMatchObject({
        id: revisedGoal.id,
        revision: revisedGoal.revision,
        objective: 'Updated long-running task',
        status: 'active'
      });

      let failedAttempts = 0;
      internals.sessionMessageService.submitGoal = async () => {
        failedAttempts += 1;
        throw new Error('persistent continuation failure');
      };
      void internals.goalCoordinator.enqueueGoalContinuation({
        sessionId: session.id,
        goal: { id: revisedGoal.id, revision: revisedGoal.revision },
        secretEnvironment: {}
      });
      await vi.advanceTimersByTimeAsync(45_000);
      expect(failedAttempts).toBe(4);
      expect(internals.goalRuntime.get(session.id)?.status).toBe('blocked');
      await vi.waitFor(() =>
        expect(internals.runtime.sessionQueue(session.id).itemIds).toEqual([])
      );
    } finally {
      await connector.stop();
      vi.useRealTimers();
    }
  });
});

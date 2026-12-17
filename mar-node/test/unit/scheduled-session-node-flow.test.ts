// @test-covers mar-node/src/application/scheduled-execution-service.ts
import { describe, expect, it, vi } from 'vitest';
import { ScheduledExecutionService } from '../../src/application/scheduled-execution-service.js';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase } from '../../src/database.js';
import type { NodeRuntimeState } from '../../src/runtime-state.js';
import type { NodeRunEventBridge } from '../../src/service/node-run-event-bridge.js';
import type { RunnerRegistry } from '../../src/runner/runner-registry.js';
import type { RunnerInteractionService } from '../../src/service/runner-interaction-service.js';
import { SessionMessageService } from '../../src/session/session-message-service.js';
import type { ConnectorVersionReference } from '../../src/connectors/store.js';

describe('Node automation execution flow', () => {
  it.each(['RUN', 'PLAN', 'missing', 'child-RUN', 'child-PLAN'] as const)(
    'pins the actual scene after the scheduled permit, before reservation (%s)',
    async (outcome) => {
      const child = outcome.startsWith('child-');
      const plan = outcome.endsWith('PLAN');
      const session = {
        ...(child ? { parentSessionId: 'root' } : {}),
        id: 'session',
        workspaceId: 'workspace',
        runner: 'mar-agent',
        modelId: 'model'
      } as const;
      const task = {
        id: 'task',
        revision: 1,
        workspaceId: session.workspaceId,
        ownerUserId: 7,
        sessionId: session.id,
        newSession: null,
        objective: 'Run',
        runner: session.runner
      };
      const image = {
        packageId: 'imagegen',
        version: '1.2.0',
        configVersion: 1,
        instanceId: 'i',
        bindingRevision: 1,
        config: {},
        scenes: ['RUN', 'PLAN']
      };
      const candidates = [
        image,
        ...['voice-asr', 'voice-tts'].map((packageId) => ({
          ...image,
          packageId,
          instanceId: packageId,
          scenes: ['RUN']
        }))
      ];
      const selected = child ? [] : plan ? [image] : candidates;
      let permitted = false;
      const begin = vi.fn();
      const release = vi.fn(async () => {});
      const pins = selected.map(
        ({ packageId, version }) =>
          ({ package: { id: packageId, version }, release }) as unknown as ConnectorVersionReference
      );
      const acquireConnectors = vi.fn(async () => (outcome === 'missing' ? pins.slice(1) : pins));
      const accept = vi.fn(() => {
        throw new Error('ADMISSION_ROLLBACK');
      });
      const runtime = {
        getAgentSession: () => session,
        messagePreparationFailure: () => undefined,
        findMessageSubmission: () => undefined,
        activeSessionRun: () => undefined,
        sessionQueue: () =>
          plan ? { paused: true, itemIds: ['stopped-backlog'] } : { paused: false, itemIds: [] },
        sessionQueuePauseVersion: () => 0
      };
      const messages = new SessionMessageService({
        runtime,
        acquireConnectors,
        runners: { require: () => ({ assertChildModel: vi.fn() }) },
        resolve: async () => ({ session }),
        attachments: { protectSession: () => () => {} },
        coordinator: { accept },
        commands: { list: () => (permitted && plan ? [{ commandId: 'plan' }] : []) }
      } as never);
      const service = new ScheduledExecutionService({
        runtime: runtime as never,
        projection: { ensureResumedConfiguration: () => session } as never,
        runners: {
          require: () => ({
            prepareExecutionContext: (data: Record<string, unknown>) => ({
              runner: 'mar-agent',
              runnerInput: { connectors: data.marAgentConnectors }
            })
          })
        } as never,
        git: { execute: async (_op, data, next) => next(data) },
        messages,
        lifecycle: {} as never
      });
      const context = await service.prepare(
        task,
        async () => ({ connectors: candidates, secretEnvironment: {} }) as never
      );
      expect(acquireConnectors).not.toHaveBeenCalled();
      await expect(
        service.submit(task, 'occurrence', context, begin, false, {
          permit: async () => {
            permitted = true;
          },
          check: vi.fn(),
          accepted: vi.fn()
        })
      ).rejects.toThrow(
        outcome === 'missing' ? 'CONNECTOR_VERSION_UNAVAILABLE' : 'ADMISSION_ROLLBACK'
      );
      if (child) expect(acquireConnectors).not.toHaveBeenCalled();
      else
        expect(acquireConnectors).toHaveBeenCalledExactlyOnceWith(selected, plan ? 'PLAN' : 'RUN');
      expect(begin).toHaveBeenCalledTimes(outcome === 'missing' ? 0 : 1);
      if (outcome !== 'missing')
        expect(accept).toHaveBeenCalledWith(expect.anything(), {}, pins, expect.any(Function));
      expect(release).toHaveBeenCalledTimes(outcome === 'missing' ? 2 : selected.length);
    }
  );

  it.each(['identity-timeout', 'receipt-failed'] as const)(
    'leaves the admitted bootstrap lifecycle to its owner (%s)',
    async (outcome) => {
      const begin = vi.fn();
      const submitScheduled = vi.fn(
        async (input: Parameters<SessionMessageService['submitScheduled']>[0]) => {
          expect(begin).not.toHaveBeenCalled();
          input.begin();
          if (outcome === 'receipt-failed') throw new Error('RECEIPT_FAILED');
          return { run: { id: 'accepted-run' } };
        }
      );
      const execute = vi.fn(
        async (_operation: string, data: unknown, next: (data: unknown) => Promise<unknown>) =>
          next(data)
      );
      const service = new ScheduledExecutionService({
        runtime: {} as never,
        projection: {} as never,
        runners: {} as never,
        git: { execute },
        messages: { submitScheduled },
        lifecycle: {} as never
      });
      const release = vi.fn();
      const awaitIdentity = vi.fn(async () => {
        expect(begin).toHaveBeenCalledOnce();
        throw new Error('SESSION_NATIVE_ID_TIMEOUT');
      });
      const receipt = service.submit(
        {
          id: 'task-1',
          sessionId: null,
          newSession: { model: { kind: 'default' }, runner: 'codex' },
          workspaceId: 'workspace-1',
          runner: 'codex',
          ownerUserId: 7,
          objective: 'Send once',
          revision: 1
        },
        'occurrence-1',
        {
          sessionId: 'bootstrap',
          release,
          awaitIdentity,
          secretEnvironment: {},
          executionContext: { runner: 'codex' }
        },
        begin
      );
      if (outcome === 'identity-timeout') {
        const result = await receipt;
        const { sessionIdentity } = result;
        expect(result).toMatchObject({ runId: 'accepted-run' });
        await expect(sessionIdentity).resolves.toBeUndefined();
      } else await expect(receipt).rejects.toThrow('RECEIPT_FAILED');
      expect(awaitIdentity).toHaveBeenCalledOnce();
      expect(submitScheduled).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sessionId: 'bootstrap',
          occurrenceId: 'occurrence-1',
          objective: 'Send once'
        })
      );
      expect(release).not.toHaveBeenCalled();
    }
  );

  it.each([false, true])(
    'keeps approval ownership in Runner interactions (scheduled: %s)',
    async (scheduled) => {
      const database = new NodeDatabase(':memory:', 'approval-owner');
      const workspace = database.saveWorkspace({
        path: '/approval-owner',
        kind: 'DIRECTORY',
        gitSummary: null
      });
      const connector = new NodeConnector({ reconnect: false, database });
      const target = connector as unknown as {
        runtime: NodeRuntimeState;
        runEventBridge: NodeRunEventBridge;
        runners: RunnerRegistry;
        runnerInteractionService: RunnerInteractionService;
      };
      const session = target.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'codex',
        cwd: workspace.path
      });
      const { run } = target.runtime.createMessageRun({
        sessionId: session.id,
        clientMessageId: 'approval',
        content: 'work',
        ...(scheduled ? { source: 'SCHEDULED' as const } : {})
      });
      const input = {
        runId: run.id,
        approvalId: 'approval',
        payload: { toolName: 'command' },
        expiresAt: Date.now() + 60_000
      };
      target.runtime.createApproval(input);
      const forward = vi
        .spyOn(target.runEventBridge, 'publishApproval')
        .mockImplementation(() => {});
      const decide = vi.spyOn(target.runners, 'decideApproval').mockReturnValue(true);
      try {
        target.runnerInteractionService.publishApproval(input);
        await Promise.resolve();
        expect(target.runtime.getApproval(input.approvalId)?.status).toBe(
          scheduled ? 'APPROVED' : 'PENDING'
        );
        if (scheduled) {
          expect(decide).toHaveBeenCalledExactlyOnceWith({
            runId: run.id,
            approvalId: input.approvalId,
            decision: 'APPROVED'
          });
          expect(forward).not.toHaveBeenCalled();
        } else {
          expect(forward).toHaveBeenCalledExactlyOnceWith(input);
          expect(decide).not.toHaveBeenCalled();
        }
      } finally {
        await connector.stop();
      }
    }
  );

  it.each(['schedule.task.create', 'schedule.index.list', 'automation.webhook.deliver'])(
    'leaves retired Node operation %s unregistered',
    async (operation) => {
      const database = new NodeDatabase(':memory:', 'node-automation-operations');
      const connector = new NodeConnector({ reconnect: false, database });
      const node = connector as unknown as {
        executeNodeOperation(operation: string, data: unknown): Promise<unknown>;
      };
      try {
        await expect(node.executeNodeOperation(operation, {})).rejects.toThrow(
          'OPERATION_UNSUPPORTED'
        );
      } finally {
        await connector.stop();
      }
    }
  );
});

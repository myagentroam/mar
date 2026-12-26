import { runtimeModelDefaults } from './support/runtime-model-defaults.js';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEnvelope, type MarAgentRuntimeModelConfiguration } from '@myagentroam/protocol';
import { expect, it, vi } from 'vitest';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase } from '../../src/database.js';
import type { NodeRuntimeState } from '../../src/runtime-state.js';
import { NodeRequestService } from '../../src/service/node-request-service.js';

const model: MarAgentRuntimeModelConfiguration = {
  ...runtimeModelDefaults,
  id: 'fixture',
  name: 'Fixture',
  protocol: 'ANTHROPIC_MESSAGES',
  baseUrl: 'https://fixture.invalid',
  credential: { type: 'INLINE_API_KEY', value: 'fixture-only' },
  modelId: 'fixture',
  contextWindowTokens: 200_000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: [],
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true
};

// @test-covers mar-node/src/service/goal-continuation-coordinator.ts
// @test-covers mar-node/src/runner/mar-agent/managed-run-controller.ts
// @test-covers mar-node/src/service/node-request-service.ts
it.each([
  { operation: 'session.message', enabled: true },
  { operation: 'session.message', enabled: false },
  { operation: 'session.command.execute', enabled: true },
  { operation: 'session.command.execute', enabled: false }
])(
  'uses only the trusted Browser Use hint from $operation across Goal rounds ($enabled)',
  async ({ operation, enabled }) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), 'mar-browser-use-goal-')));
    const database = new NodeDatabase(':memory:', 'node-browser-use-goal');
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
    const userId = 7;
    const node = connector as unknown as {
      runtime: NodeRuntimeState;
      executeNodeOperation(operation: string, data: unknown): Promise<unknown>;
      emitRunEvent(
        runId: string,
        type: string,
        data: unknown,
        status: 'RUNNING' | 'SUCCEEDED' | 'INTERRUPTED'
      ): void;
      marAgentRunController: {
        run(input: { runId: string; input: string; browserUseEnabled: boolean }): Promise<void>;
      };
    };
    const run = vi
      .spyOn(node.marAgentRunController, 'run')
      .mockImplementation(async ({ runId }) => {
        node.emitRunEvent(runId, 'run.started', {}, 'RUNNING');
      });
    try {
      const workspace = database.saveWorkspace({ path: cwd, kind: 'DIRECTORY', gitSummary: null });
      const session = node.runtime.createAgentSession({
        workspaceId: workspace.id,
        cwd,
        runner: 'mar-agent',
        nativeControl: 'MAR_MANAGED',
        modelId: model.id,
        access: 'full-access'
      });
      if (operation === 'session.message')
        await node.executeNodeOperation('session.command.execute', {
          sessionId: session.id,
          commandId: 'goal',
          input: '/goal'
        });
      const send = vi.fn();
      const requests = new NodeRequestService({
        nodeId: () => 'node-browser-use-goal',
        databaseAvailable: () => true,
        execute: node.executeNodeOperation.bind(node),
        send
      });
      async function submit(requestId: string, objective: string, browserUseEnabled: boolean) {
        const issuedAt = Date.now();
        await requests.handle(
          createEnvelope(
            'node.request',
            {
              operation,
              data: {
                sessionId: session.id,
                ...(operation === 'session.message'
                  ? { clientMessageId: requestId, content: objective }
                  : { commandId: 'goal', input: `/goal ${objective}` }),
                __browserUseEnabled: !browserUseEnabled
              },
              userAuthorization: {
                userId,
                sessionHash: 'a'.repeat(43),
                nodeId: 'node-browser-use-goal',
                operation,
                requestId,
                issuedAt,
                expiresAt: issuedAt + 15_000,
                preparedExecution: {
                  model: { selected: model },
                  dispatchHints: { browserUseEnabled }
                }
              }
            },
            { id: requestId }
          )
        );
        expect(send).toHaveBeenCalledWith(
          'node.response',
          { result: expect.anything() },
          requestId
        );
      }
      const objective = 'Complete the objective';
      await submit('goal-start', objective, enabled);
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
      const first = run.mock.calls[0]![0];
      expect(first).toMatchObject({
        input: expect.stringContaining('A Goal has started'),
        browserUseEnabled: enabled
      });

      node.emitRunEvent(first.runId, 'run.completed', {}, 'SUCCEEDED');
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      const next = run.mock.calls[1]![0];
      expect(next.runId).not.toBe(first.runId);
      expect(next).toMatchObject({
        input: expect.stringContaining(objective),
        browserUseEnabled: enabled
      });
      // Shared browser checks use the active Run's user and Workspace, not the hint.
      expect(node.runtime.getRun(next.runId)).toMatchObject({
        initiatedByUserId: userId,
        workspaceId: workspace.id
      });

      if (operation === 'session.command.execute') {
        const editedObjective = 'Finish the revised objective';
        await submit('goal-edit', editedObjective, !enabled);
        // The mocked Runner does not acknowledge the replacement interrupt itself.
        node.emitRunEvent(next.runId, 'run.completed', {}, 'INTERRUPTED');
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
        const edited = run.mock.calls[2]![0];
        expect(edited).toMatchObject({
          input: expect.stringContaining(editedObjective),
          browserUseEnabled: !enabled
        });

        node.emitRunEvent(edited.runId, 'run.completed', {}, 'SUCCEEDED');
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(4));
        expect(run.mock.calls[3]![0]).toMatchObject({
          input: expect.stringContaining(editedObjective),
          browserUseEnabled: !enabled
        });
      }
    } finally {
      await connector.stop();
      await rm(cwd, { recursive: true, force: true });
    }
  }
);

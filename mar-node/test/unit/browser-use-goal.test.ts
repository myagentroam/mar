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
it.each([true, false])(
  'uses only the trusted Browser Use hint across Goal rounds (%s)',
  async (enabled) => {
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
        status: 'RUNNING' | 'SUCCEEDED'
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
      const issuedAt = Date.now();
      const operation = 'session.message';
      const requestId = 'goal-message';
      await requests.handle(
        createEnvelope(
          'node.request',
          {
            operation,
            data: {
              sessionId: session.id,
              clientMessageId: 'goal-start',
              content: 'Complete the objective',
              marAgentModel: model,
              __browserUseEnabled: !enabled
            },
            userAuthorization: {
              userId,
              sessionHash: 'a'.repeat(43),
              nodeId: 'node-browser-use-goal',
              operation,
              requestId,
              issuedAt,
              expiresAt: issuedAt + 15_000,
              browserUseEnabled: enabled
            }
          },
          { id: requestId }
        )
      );
      expect(send).toHaveBeenCalledWith('node.response', { result: expect.anything() }, requestId);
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
        input: expect.stringContaining('Complete the objective'),
        browserUseEnabled: enabled
      });
      // Shared browser checks use the active Run's user and Workspace, not the hint.
      expect(node.runtime.getRun(next.runId)).toMatchObject({
        initiatedByUserId: userId,
        workspaceId: workspace.id
      });
    } finally {
      await connector.stop();
      await rm(cwd, { recursive: true, force: true });
    }
  }
);

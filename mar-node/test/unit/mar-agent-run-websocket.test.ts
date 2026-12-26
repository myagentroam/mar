import { runtimeModelDefaults } from './support/runtime-model-defaults.js';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { expect, it, vi } from 'vitest';
import type { MarAgentRuntimeModelConfiguration } from '@myagentroam/protocol';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase } from '../../src/database.js';
import type { NodeRuntimeState } from '../../src/runtime-state.js';
import type { GoalContinuationCoordinator } from '../../src/service/goal-continuation-coordinator.js';
import type { ContinuousRunCoordinator } from '../../src/service/continuous-run-coordinator.js';

it.each(['completion', 'idle stop', 'active stop'] as const)(
  'retains the SDK WebSocket for Goal and Queue continuations and closes it on Run %s',
  async (end) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'mar-node-run-ws-')));
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    let connections = 0;
    let closed = 0;
    const requests: Record<string, unknown>[] = [];
    server.on('connection', (socket) => {
      connections++;
      socket.once('close', () => closed++);
      socket.on('message', (data) => {
        requests.push(JSON.parse(data.toString()));
        const id = `response-${requests.length}`;
        socket.send(JSON.stringify({ type: 'response.created', response: { id } }));
        if (end === 'active stop' && requests.length === 3) return;
        const item = {
          type: 'message',
          id: `message-${id}`,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: `Answer ${requests.length}`, annotations: [] }]
        };
        for (const event of [
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { id, output: [item] } }
        ])
          socket.send(JSON.stringify(event));
      });
    });
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    const database = new NodeDatabase(':memory:', 'node-run-ws');
    const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
    const node = new NodeConnector({ database, reconnect: false });
    const { runtime, goalCoordinator, continuousRunCoordinator, marAgentRunController } =
      node as unknown as {
        runtime: NodeRuntimeState;
        goalCoordinator: GoalContinuationCoordinator;
        continuousRunCoordinator: ContinuousRunCoordinator<never>;
        marAgentRunController: { run(input: Record<string, unknown>): Promise<void> };
      };
    const execute = (operation: string, input: Record<string, unknown>) =>
      (
        node as unknown as {
          executeNodeOperation(operation: string, input: unknown): Promise<unknown>;
        }
      ).executeNodeOperation(operation, input);

    try {
      if (!server.address())
        await new Promise<void>((resolve) => server.once('listening', resolve));
      const model: MarAgentRuntimeModelConfiguration = {
        ...runtimeModelDefaults,
        id: 'fixture',
        name: 'Fixture',
        protocol: 'OPENAI_RESPONSES',
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        credential: { type: 'INLINE_API_KEY', value: 'fixture-only' },
        modelId: 'fixture',
        contextWindowTokens: 200_000,
        maxOutputTokens: 4_096,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        responsesTransport: { transport: 'WEBSOCKET' },
        responsesPreviousResponseId: true,
        reasoningEfforts: [],
        hostedWebSearch: false,
        titleGeneration: false,
        codeMode: false,
        enabled: true
      };
      // Use real Node terminal handling, with the test controlling when each follow-up is dispatched.
      continuousRunCoordinator.suspend();
      let goalPending = true;
      using keepRunActive = vi
        .spyOn(goalCoordinator, 'keepRunActive')
        .mockImplementation(() => goalPending);
      const session = runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        cwd: root,
        customTitle: 'WebSocket Run fixture'
      });
      let sessionId = session.id;
      const newRun = (content: string) =>
        runtime.createMessageRun({
          sessionId,
          clientMessageId: content,
          content
        }).run;
      const followUp = (content: string, goalInput = false) =>
        runtime.createQueueItem({
          sessionId,
          clientMessageId: content,
          content,
          ...(goalInput ? { goalInput: true } : {})
        });
      const start = async (runId: string, input: string, interrupt?: () => Promise<void>) => {
        const execution = runtime.createExecution(runId);
        const pending = marAgentRunController.run({
          runId: execution.id,
          sessionId,
          externalSessionId: runtime.getAgentSession(sessionId)?.externalSessionId ?? undefined,
          cwd: root,
          clientMessageId: input,
          input,
          model,
          models: [model],
          mode: 'run',
          mcpServers: [],
          images: []
        });
        if (interrupt !== undefined) await interrupt();
        await pending;
        expect(runtime.executionSnapshot(execution.id)?.status).toBe(
          interrupt === undefined ? 'SUCCEEDED' : 'INTERRUPTED'
        );
        sessionId = runtime.executionSnapshot(execution.id)!.sessionId;
      };

      const run = newRun('Initial');
      await start(run.id, 'Initial');
      expect(keepRunActive).toHaveBeenCalled();
      expect(runtime.activeSessionRun(sessionId)?.id).toBe(run.id);
      expect(closed).toBe(0);

      followUp('Goal continuation', true);
      expect(runtime.claimNextQueueItem(sessionId)?.item.goalInput).toBe(true);
      followUp('Queued continuation');
      goalPending = false;
      await start(run.id, 'Goal continuation');
      expect(runtime.activeSessionRun(sessionId)?.id).toBe(run.id);
      expect(closed).toBe(0);

      expect(runtime.claimNextQueueItem(sessionId)?.item.content).toBe('Queued continuation');
      goalPending = end !== 'completion';
      const stop = async () => {
        expect(runtime.activeSessionRun(sessionId)?.id).toBe(run.id);
        expect(closed).toBe(0);
        await execute('run.interrupt', { runId: run.id, workspaceId: workspace.id });
      };
      await start(
        run.id,
        'Queued continuation',
        end === 'active stop'
          ? async () => {
              await expect.poll(() => requests.length).toBe(3);
              await stop();
            }
          : undefined
      );
      expect(connections).toBe(1);
      expect(requests[1]).toHaveProperty('previous_response_id', 'response-1');
      expect(requests[2]).toHaveProperty('previous_response_id', 'response-2');

      if (end === 'idle stop') await stop();
      expect(runtime.getWorkspaceRun(run.id, workspace.id)?.status).toBe(
        end === 'completion' ? 'SUCCEEDED' : 'INTERRUPTED'
      );
      await expect.poll(() => closed).toBe(1);

      goalPending = false;
      const next = newRun('Independent');
      await start(next.id, 'Independent');
      expect(connections).toBe(2);
      expect(requests[3]).not.toHaveProperty('previous_response_id');
      expect(JSON.stringify(requests[3]?.input)).toContain('Queued continuation');
      await expect.poll(() => closed).toBe(2);
    } finally {
      await node.stop();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }
);

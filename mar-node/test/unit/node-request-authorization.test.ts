import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  automationReceiptSchema,
  createEnvelope,
  type AutomationDispatch,
  type NodeEnvelope
} from '@myagentroam/protocol';
import { WebSocketServer, type WebSocket } from 'ws';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase } from '../../src/database.js';
import { FakeRunner } from '../../src/fake-runner.js';

describe('Node request authorization', () => {
  it('accepts only Server-authored automation, and never starts a Runner without the final permit', async () => {
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), 'mar-node-automation-dispatch-'))
    );
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const database = new NodeDatabase(':memory:', 'automation-node');
    let connector: NodeConnector | undefined;
    try {
      await once(server, 'listening');
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('ADDRESS_INVALID');
      const workspace = database.saveWorkspace({
        path: directory,
        kind: 'DIRECTORY',
        gitSummary: null
      });
      const script = vi.fn(() => [{ type: 'success' as const }]);
      connector = new NodeConnector({
        database,
        reconnect: false,
        config: {
          serverUrl: `http://127.0.0.1:${address.port}`,
          allowedRoots: [directory],
          dataDirectory: directory,
          nodeId: 'automation-node',
          credential: 'fixture-only'
        },
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: process.version,
          codex: { available: true },
          claudeCode: { available: false }
        },
        fakeRunner: new FakeRunner(),
        fakeScript: script
      });
      const connection = once(server, 'connection') as Promise<[WebSocket]>;
      (connector as unknown as { controlChannel: { connect(): void } }).controlChannel.connect();
      const [socket] = await connection;
      const sent: NodeEnvelope[] = [];
      const blocked = new Set<string>();
      const paused = new Map<string, NodeEnvelope | undefined>();
      const send = (type: string, payload: unknown, replyTo?: string) =>
        socket.send(
          JSON.stringify(createEnvelope(type, payload, replyTo === undefined ? {} : { replyTo }))
        );
      socket.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as NodeEnvelope;
        sent.push(frame);
        if (frame.type === 'automation.execution.prepare')
          send(`${frame.type}.response`, { context: { secretEnvironment: {} } }, frame.id);
        if (frame.type === 'automation.execution.begin') {
          const { executionId } = frame.payload as { executionId: string };
          if (paused.has(executionId)) {
            paused.set(executionId, frame);
            return;
          }
          send(
            `${frame.type}.response`,
            blocked.has(executionId)
              ? { error: { code: 'SCHEDULE_TASK_CHANGED', message: 'The automation changed.' } }
              : { context: { secretEnvironment: {} } },
            frame.id
          );
        }
      });
      send('authenticated', { nodeId: 'automation-node' });
      await vi.waitFor(() =>
        expect(sent).toContainEqual(
          expect.objectContaining({
            type: 'capabilities',
            payload: expect.objectContaining({
              automationExecution: expect.objectContaining({ apiVersion: 1 })
            })
          })
        )
      );
      const dispatch: AutomationDispatch = {
        executionId: randomUUID(),
        taskId: randomUUID(),
        revision: 1,
        workspaceId: workspace.id,
        ownerUserId: 1,
        objective: 'Check the workspace.',
        source: 'timed',
        target: {
          kind: 'newSession',
          runner: 'codex',
          model: { kind: 'fixed', modelId: 'test-model' }
        }
      };
      const submit = async (
        data: AutomationDispatch | { executionId: string },
        userId = 0,
        id = randomUUID(),
        operation = 'automation.execution.dispatch'
      ) => {
        const issuedAt = Date.now();
        socket.send(
          JSON.stringify(
            createEnvelope(
              'node.request',
              {
                operation,
                data,
                userAuthorization: {
                  userId,
                  sessionHash: userId === 0 ? 'automation-execution' : 'a'.repeat(43),
                  nodeId: 'automation-node',
                  operation,
                  requestId: id,
                  issuedAt,
                  expiresAt: issuedAt + 15_000
                }
              },
              { id }
            )
          )
        );
        return vi.waitFor(() => {
          const response = sent.find(
            (frame) => frame.type === 'node.response' && frame.replyTo === id
          );
          expect(response).toBeDefined();
          return response!.payload as { result?: unknown; error?: string };
        });
      };

      expect(await submit(dispatch, 1)).toMatchObject({ error: 'USER_AUTHORIZATION_REQUIRED' });
      const denied = { ...dispatch, executionId: randomUUID() };
      blocked.add(denied.executionId);
      expect(await submit(denied)).toMatchObject({ error: 'SCHEDULE_TASK_CHANGED' });
      expect(script).not.toHaveBeenCalled();

      const cancelled = { ...dispatch, executionId: randomUUID() };
      const requestId = randomUUID();
      paused.set(cancelled.executionId, undefined);
      const cancelledResult = submit(cancelled, 0, requestId);
      await vi.waitFor(() => expect(paused.get(cancelled.executionId)).toBeDefined());
      send('node.request.cancel', { requestId });
      send(
        'automation.execution.begin.response',
        { context: { secretEnvironment: {} } },
        paused.get(cancelled.executionId)!.id
      );
      expect(await cancelledResult).toHaveProperty('error');
      expect(script).not.toHaveBeenCalled();
      paused.delete(cancelled.executionId);
      // Cancellation before local admission does not persist a receipt for this ID.
      blocked.add(cancelled.executionId);
      expect(await submit(cancelled)).toMatchObject({ error: 'SCHEDULE_TASK_CHANGED' });

      const fenced = { ...dispatch, executionId: randomUUID() };
      const fence = () =>
        submit({ executionId: fenced.executionId }, 0, randomUUID(), 'automation.execution.fence');
      paused.set(fenced.executionId, undefined);
      const fencedResult = submit(fenced);
      await vi.waitFor(() => expect(paused.get(fenced.executionId)).toBeDefined());
      expect(await fence()).toEqual({
        result: { executionId: fenced.executionId, state: 'FENCED' }
      });
      send(
        'automation.execution.begin.response',
        { context: { secretEnvironment: {} } },
        paused.get(fenced.executionId)!.id
      );
      expect(await fencedResult).toMatchObject({ error: 'SCHEDULE_TASK_CHANGED' });
      expect(script).not.toHaveBeenCalled();

      const first = automationReceiptSchema.parse((await submit(dispatch)).result);
      expect(first).toMatchObject({ executionId: dispatch.executionId, state: 'SUBMITTED' });
      expect((await submit(dispatch)).result).toEqual(first);
      await vi.waitFor(() => expect(script).toHaveBeenCalledTimes(1));
    } finally {
      try {
        if (connector === undefined) database.close();
        else await connector.stop();
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve()))
        );
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('Node rejects requests without Admin authorization and operations outside the fixed allowlist', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('ADDRESS_INVALID');
    const database = new NodeDatabase(':memory:', 'node-a');
    const connector = new NodeConnector({
      database,
      reconnect: false,
      config: {
        serverUrl: `http://127.0.0.1:${address.port}`,
        allowedRoots: [],
        nodeId: 'node-a',
        credential: 'test'
      }
    });
    const sent: { type: string; payload: unknown; replyTo?: string }[] = [];
    const connection = once(server, 'connection') as Promise<[WebSocket]>;
    (connector as unknown as { controlChannel: { connect(): void } }).controlChannel.connect();
    const [socket] = await connection;
    socket.on('message', (raw) => {
      sent.push(JSON.parse(raw.toString()) as { type: string; payload: unknown; replyTo?: string });
    });
    try {
      socket.send(JSON.stringify(createEnvelope('authenticated', { nodeId: 'node-a' })));
      await vi.waitFor(() =>
        expect(sent).toContainEqual(expect.objectContaining({ type: 'capabilities' }))
      );
      const unauthorized = createEnvelope('node.request', {
        operation: 'workspace.list',
        data: {}
      });
      socket.send(JSON.stringify(unauthorized));
      await vi.waitFor(() =>
        expect(sent).toContainEqual(
          expect.objectContaining({
            type: 'node.response',
            replyTo: unauthorized.id,
            payload: {
              error: 'USER_AUTHORIZATION_REQUIRED',
              message: 'User authorization is required.'
            }
          })
        )
      );
      sent.length = 0;
      const legacyRequestId = 'legacy-authorized-request';
      const now = Date.now();
      socket.send(
        JSON.stringify(
          createEnvelope(
            'node.request',
            {
              operation: 'workspace.list',
              data: {},
              ownerAuthorization: {
                userId: 1,
                sessionHash: 'a'.repeat(43),
                nodeId: 'node-a',
                operation: 'workspace.list',
                requestId: legacyRequestId,
                issuedAt: now,
                expiresAt: now + 15_000
              }
            },
            { id: legacyRequestId }
          )
        )
      );
      await vi.waitFor(() =>
        expect(sent).toContainEqual(
          expect.objectContaining({
            type: 'node.response',
            replyTo: legacyRequestId,
            payload: {
              error: 'USER_AUTHORIZATION_REQUIRED',
              message: 'User authorization is required.'
            }
          })
        )
      );
      sent.length = 0;
      const requestId = 'authorized-request';
      socket.send(
        JSON.stringify(
          createEnvelope(
            'node.request',
            {
              operation: 'shell.exec',
              data: {},
              userAuthorization: {
                userId: 1,
                sessionHash: 'a'.repeat(43),
                nodeId: 'node-a',
                operation: 'shell.exec',
                requestId,
                issuedAt: now + 1_000,
                expiresAt: now + 16_000
              }
            },
            { id: requestId }
          )
        )
      );
      await vi.waitFor(() =>
        expect(sent).toContainEqual(
          expect.objectContaining({
            type: 'node.response',
            replyTo: requestId,
            payload: {
              error: 'OPERATION_UNSUPPORTED',
              message: 'Operation is unsupported.'
            }
          })
        )
      );
    } finally {
      await connector.stop();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });
});

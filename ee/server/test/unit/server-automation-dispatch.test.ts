import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { automationExecutionApiVersion, createEnvelope } from '@myagentroam/protocol';
import { NodeRequestError } from '@myagentroam/server-core/node-request-error';
import { AutomationDispatchBridge } from '@myagentroam/server-core/automation-dispatch-bridge';
import type { AutomationClaim } from '@myagentroam/server-core/automation-store';
import { createNodeControl } from '../../src/composition/node-control-factory.js';
import type { NodeControl, NodeControlStore } from '../../src/node-control.js';
import { NodeConnector } from '../../../../mar-node/src/connector.js';
import { NodeDatabase } from '../../../../mar-node/src/database.js';
import { FakeRunner } from '../../../../mar-node/src/fake-runner.js';
import nodePackage from '../../../../mar-node/package.json' with { type: 'json' };

test('Server automation dispatch requires fresh Node capability and a live admission permit', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mar-automation-dispatch-')));
  const sockets = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const database = new NodeDatabase(':memory:', 'node');
  const nodeId = 'node';
  const credential = randomUUID();
  let node: NodeConnector | undefined;
  let control: NodeControl | undefined;
  const started: unknown[] = [];
  const toolCalls: unknown[] = [];
  const registry: NodeControlStore = {
    registerNode: () => undefined,
    authenticateNode: (id, token) =>
      id === nodeId && token === credential
        ? {
            id,
            ownerUserId: 1,
            displayName: null,
            registeredAddress: '',
            metadata: '{}',
            disabled: false,
            lastHeartbeatAt: null
          }
        : undefined,
    updateNodeHeartbeat: () => undefined,
    listNodes: () => [],
    listNodesForUser: () => [],
    getNode: () => undefined,
    revokeNode: () => false,
    deleteNode: () => false,
    audit: () => undefined
  };
  try {
    await once(sockets, 'listening');
    const address = sockets.address();
    if (address === null || typeof address === 'string') throw new Error('ADDRESS_INVALID');
    const baseURL = `http://127.0.0.1:${address.port}`;
    const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
    const bridge = new AutomationDispatchBridge({
      connection: (id) => control!.automationConnection(id),
      send: (id, connection, payload, signal) =>
        control!.dispatchAutomation(id, connection, payload, signal),
      authorize: async () => ({ secretEnvironment: {} })
    });
    control = createNodeControl(
      registry,
      () => false,
      {
        automationDispatch: bridge,
        personalAgentTool: async (_id, input) => {
          if (input.command.action === 'nodes') throw new Error('private diagnostic');
          throw new NodeRequestError(
            {
              error: 'APPROVAL_EXPIRED',
              message: 'The original approval expired.',
              details: 'No decision was made.',
              parameters: { count: 1 }
            },
            'relay-1',
            'node'
          );
        },
        automationTool: async (id, request) => {
          toolCalls.push({ nodeId: id, ...request });
          return { items: [] };
        },
        authorizeConversation: async () => false,
        notification: async () => false,
        readConversationItem: async () => null,
        conversationChange: async () => undefined,
        conversationActivity: async () => false,
        recentRuns: async () => true,
        recentRunDisconnected: async () => undefined,
        sessionGroupChanged: async () => undefined,
        marctlExecutionCredential: async () => {
          throw new Error('Marctl was not expected');
        },
        runtimeCredentials: {
          activateNodeConnection: () => undefined,
          deactivateNodeConnection: () => undefined,
          resolve: async () => {
            throw new Error('A credential was not expected');
          }
        },
        modelUsage: {
          consume: async () => {
            throw new Error('Model usage was not expected');
          }
        },
        notificationChannels: {
          send: async () => {
            throw new Error('A notification was not expected');
          }
        }
      },
      {
        usageGrants: {
          issue: () => {
            throw new Error('A usage grant was not expected');
          }
        },
        gitForwarding: {
          prepare: async () => {
            throw new Error('Git forwarding was not expected');
          }
        },
        browserSettings: async () => {
          throw new Error('A browser was not expected');
        }
      }
    );
    sockets.on('connection', (socket) => control!.attach(socket));
    const capabilities = {
      platform: 'linux' as const,
      architecture: 'x64',
      nodeAppVersion: nodePackage.version,
      nodeVersion: process.version,
      codex: { available: true },
      claudeCode: { available: false }
    };
    const old = new WebSocket(`ws://127.0.0.1:${address.port}`);
    await once(old, 'open');
    old.send(JSON.stringify(createEnvelope('authenticate', { nodeId, credential })));
    await expect.poll(() => control!.isNodeConnected(nodeId)).toBe(true);
    old.send(
      JSON.stringify(
        createEnvelope('capabilities', {
          ...capabilities,
          scheduledTasks: { apiVersion: 2, webhooks: true }
        })
      )
    );
    await expect.poll(() => control!.nodeCapabilities(nodeId)).toBeDefined();
    expect(control.automationConnection(nodeId)).toBeUndefined();
    old.send(
      JSON.stringify(
        createEnvelope('capabilities', {
          ...capabilities,
          automationExecution: { apiVersion: automationExecutionApiVersion }
        })
      )
    );
    await expect.poll(() => control!.automationConnection(nodeId)).toBeDefined();
    const callTool = async (payload: unknown, type = 'automation.tool.call') => {
      const call = createEnvelope(type, payload);
      const response = new Promise<Record<string, unknown>>((resolve) => {
        const onMessage = (message: Buffer) => {
          const envelope = JSON.parse(message.toString());
          if (envelope.replyTo !== call.id) return;
          old.off('message', onMessage);
          resolve(envelope.payload);
        };
        old.on('message', onMessage);
      });
      old.send(JSON.stringify(call));
      return response;
    };
    const source = { source: 'MANUAL', userId: 1, conversationId: 'chat', revision: 1 };
    await expect(
      callTool(
        {
          ...source,
          command: {
            action: 'approval.show',
            nodeId,
            workspaceId: workspace.id,
            sessionId: 's',
            runId: 'r',
            approvalId: 'a'
          }
        },
        'personal-agent.call'
      )
    ).resolves.toEqual({
      error: {
        code: 'APPROVAL_EXPIRED',
        message: 'The original approval expired.',
        details: 'No decision was made.',
        parameters: { count: 1 },
        upstreamRequestId: 'relay-1'
      }
    });
    await expect(
      callTool({ ...source, command: { action: 'nodes' } }, 'personal-agent.call')
    ).resolves.toEqual({
      error: { code: 'INTERNAL_ERROR', message: expect.not.stringContaining('private diagnostic') }
    });
    const tool = {
      workspaceId: workspace.id,
      sessionId: 'session-1',
      runner: 'codex',
      userId: 1,
      command: { action: 'list' }
    };
    await expect(
      callTool({ ...tool, command: { action: 'list', sessionId: 'foreign' } })
    ).resolves.toMatchObject({
      error: { code: 'SCHEDULE_TOOL_INVALID' }
    });
    await expect(callTool(tool)).resolves.toEqual({ result: { items: [] } });
    expect(toolCalls).toEqual([{ nodeId, ...tool }]);
    const closed = once(old, 'close');
    old.close();
    await closed;

    node = new NodeConnector({
      database,
      configPath: join(root, 'node.json'),
      config: { serverUrl: baseURL, allowedRoots: [root], dataDirectory: root, nodeId, credential },
      capabilities,
      capabilityDetector: () => capabilities,
      reconnect: false,
      fakeRunner: new FakeRunner(),
      fakeScript(input) {
        started.push(input);
        return [{ type: 'success' }];
      }
    });
    (node as unknown as { controlChannel: { connect(): void } }).controlChannel.connect();
    await expect.poll(() => control!.automationConnection(nodeId) !== undefined).toBe(true);

    const task: AutomationClaim['task'] = {
      id: randomUUID(),
      nodeId,
      workspaceId: workspace.id,
      ownerUserId: 1,
      sessionId: null,
      newSession: { runner: 'codex', model: { kind: 'fixed', modelId: 'test-model' } },
      runner: 'codex',
      name: 'Task',
      objective: 'Check the workspace.',
      timezone: 'UTC',
      triggers: [],
      graceMinutes: 0,
      notifyOnTerminal: false,
      enabled: true,
      webhookEnabled: false,
      webhookGeneration: 1,
      revision: 1,
      nextRunAt: null,
      createdAt: 0,
      updatedAt: 0
    };
    const dispatch = (begin: () => Promise<void>) =>
      bridge.dispatch({
        claim: { id: randomUUID(), dueAt: 0, expiresAt: null, matchedTriggers: [], task },
        signal: new AbortController().signal,
        begin
      });
    await expect(
      dispatch(async () => {
        throw new Error('SCHEDULE_TASK_CHANGED');
      })
    ).rejects.toThrow('SCHEDULE_TASK_CHANGED');
    expect(started).toEqual([]);
    await expect(dispatch(async () => undefined)).resolves.toMatchObject({
      runId: expect.any(String)
    });
    await expect.poll(() => started.length).toBe(1);
  } finally {
    try {
      if (node === undefined) database.close();
      else await node.stop();
    } finally {
      control?.close();
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }
});

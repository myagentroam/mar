import Fastify from 'fastify';
import { MarctlUserCredentials } from '@myagentroam/server-core/marctl-user-credentials';
import { openCliTerminal, registerMarctlRoutes } from '@myagentroam/server-core/marctl-routes';
import { acquireSandboxMarctl } from '../../../../mar-node/src/service/sandbox-marctl.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { ModelUsageGrants } from '@myagentroam/server-core/model-usage-grant';
import { ConversationCollaborationService } from '@myagentroam/server-core/conversation-collaboration-service';
import { SessionInputService } from '@myagentroam/server-core/session-input-service';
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

test(
  'Server dispatch checks automation admission and routes delegated inputs through the live Node',
  { timeout: 30000 },
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'mar-automation-dispatch-')));
    const sockets = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const app = Fastify();
    let lease: Awaited<ReturnType<typeof acquireSandboxMarctl>> | undefined;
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
      const sourcePath = join(root, 'source');
      await mkdir(sourcePath);
      const sourceWorkspace = database.saveWorkspace({
        path: sourcePath,
        kind: 'DIRECTORY',
        gitSummary: null
      });
      const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
      const bridge = new AutomationDispatchBridge({
        connection: (id) => control!.automationConnection(id),
        send: (id, connection, payload, signal) =>
          control!.dispatchAutomation(id, connection, payload, signal),
        authorize: async () => ({ secretEnvironment: {} })
      });
      const signals: string[] = [];
      const approvals: import('@myagentroam/protocol').WorkApprovalRegistration[] = [];
      let steps: import('../../../../mar-node/src/fake-runner.js').FakeRunnerStep[] = [
        { type: 'success' }
      ];
      let paAllowed = false;
      control = createNodeControl(
        registry,
        (actor, target) => paAllowed && actor === 1 && target === nodeId,
        {
          workApproval: async (_node, approval) => {
            approvals.push(approval);
            return { notifyId: 'approval' };
          },
          workSignal: async (_node, id) => {
            signals.push(id);
          },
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
          clearConversationActivity: () => undefined,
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
            issue: (id, userId, source) => {
              if (paAllowed || source === 'conversation')
                return new ModelUsageGrants(new Uint8Array(32)).issue(id, userId, source);
              throw new Error('A usage grant was not expected');
            }
          },
          gitForwarding: {
            prepare: async (_id, _op, data) => {
              if (paAllowed || _op === 'conversation.runtime.message') return data;
              throw new Error('Git forwarding was not expected');
            }
          },
          browserUseEnabled: async () => false,
          authorizeConversationTransport: async () => false,
          authorizeConversationBrowser: async () => {
            throw new Error('Unexpected conversation browser access');
          },
          browserSettings: async () => {
            throw new Error('A browser was not expected');
          }
        }
      );
      sockets.on('connection', (socket, req) => {
        if (req.url === '/api/node/relay') return control!.attachNodeRelay(socket);
        if (
          req.url === '/api/relay/' + nodeId &&
          req.headers.authorization?.startsWith('PersonalTerminal ')
        )
          return control!.attachPersonalTerminal(
            socket,
            nodeId,
            req.headers.authorization.slice('PersonalTerminal '.length)
          );
        control!.attach(socket);
      });
      const capabilities = {
        platform: 'linux' as const,
        architecture: 'x64',
        nodeAppVersion: nodePackage.version,
        nodeVersion: process.version,
        codex: { available: true },
        claudeCode: { available: false }
      };
      expect(
        await control.notificationAttentionPending(nodeId, {
          userId: 1,
          workspaceId: 'w',
          sessionId: 's',
          runId: 'r',
          kind: 'approval',
          id: 'a'
        })
      ).toBeUndefined();
      const old = new WebSocket(`ws://127.0.0.1:${address.port}`);
      await once(old, 'open');
      old.send(JSON.stringify(createEnvelope('authenticate', { nodeId, credential })));
      await expect.poll(() => control!.isNodeConnected(nodeId)).toBe(true);
      old.send(
        JSON.stringify(
          createEnvelope('capabilities', {
            ...capabilities,
            miniAppAdmission: 1,
            scheduledTasks: { apiVersion: 2, webhooks: true }
          })
        )
      );
      await expect.poll(() => control!.nodeCapabilities(nodeId)).toBeDefined();
      expect(control.automationConnection(nodeId)).toBeUndefined();
      expect(control.supportsMiniApps(nodeId)).toBe(false);
      const message = { conversationId: 'chat', prompt: 'Build a form', attachmentIds: [] };
      const miniAppPalette = { 'ui-color-accent': '#ff0' };
      const forwardMessage = async (clientMessageId: string) => {
        const frame = new Promise<unknown>((resolve) => {
          const receive = (raw: Buffer) => {
            const { type, id, payload } = JSON.parse(raw.toString());
            if (type !== 'node.request' || payload.operation !== 'conversation.runtime.message')
              return;
            old.off('message', receive);
            old.send(
              JSON.stringify(createEnvelope('node.response', { result: {} }, { replyTo: id }))
            );
            resolve(payload.data);
          };
          old.on('message', receive);
        });
        await control!.requestConversationNode(
          nodeId,
          'conversation.runtime.message',
          { ...message, clientMessageId, miniAppPalette },
          { userId: 1, sessionHash: 'session' }
        );
        return frame;
      };
      expect(await forwardMessage('legacy')).toStrictEqual({
        ...message,
        clientMessageId: 'legacy'
      });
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
      old.send(
        JSON.stringify(
          createEnvelope('capabilities', {
            ...capabilities,
            automationExecution: { apiVersion: automationExecutionApiVersion },
            miniApps: { apiVersion: 2 }
          })
        )
      );
      await expect.poll(() => control!.automationConnection(nodeId)).toBeDefined();
      expect(control.supportsMiniApps(nodeId)).toBe(true);
      expect(await forwardMessage('current')).toStrictEqual({
        ...message,
        clientMessageId: 'current',
        miniAppPalette
      });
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
        error: {
          code: 'INTERNAL_ERROR',
          message: expect.not.stringContaining('private diagnostic')
        }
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
        config: {
          serverUrl: baseURL,
          allowedRoots: [root],
          dataDirectory: root,
          nodeId,
          credential
        },
        capabilities,
        capabilityDetector: () => capabilities,
        reconnect: false,
        fakeRunner: new FakeRunner(),
        fakeScript(input) {
          started.push(input);
          const script = steps;
          steps = [{ type: 'success' }];
          return script;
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
      paAllowed = true;
      let notifyId = randomUUID();
      const clientMessageId = randomUUID();
      const inputs = new SessionInputService({
        nodeControl: control,
        secrets: { resolve: async () => ({}) },
        publicOrigin: undefined
      });
      const canUseWorkspace = async (user: number, node: string, id: string) =>
        paAllowed &&
        user === 1 &&
        node === nodeId &&
        [workspace.id, sourceWorkspace.id].includes(id);
      const pool = { execute: async () => [[{ template_id: 'template' }]] } as never;
      const { session: relaySession } = registerMarctlRoutes({
        app,
        userCredentials: new MarctlUserCredentials(pool, new Uint8Array(32)),
        publicOrigin: undefined,
        listNodes: async () => [],
        canUseNode: async () => false,
        canUseWorkspace,
        nodeControl: {
          requestNode: control.requestNode.bind(control),
          createTerminalTicket: control.createTerminalTicket.bind(control),
          closeTerminal: control.closeTerminal.bind(control),
          attachWorkbench: control.attachBrowserWorkbench.bind(control)
        },
        secrets: { resolve: async () => ({}) }
      });
      const pa = new ConversationCollaborationService(pool, {
        authorizeConversation: async () => true,
        session: relaySession,
        canUseWorkspace,
        inputs,
        nodes: async () => [{ id: nodeId, name: 'Target', connected: true, canUseNode: true }],
        openTerminal: async (user, target) => {
          const terminalId = await openCliTerminal(
            {
              nodeControl: control!,
              secrets: { resolve: () => ({ TARGET_NAME: 'fixture' }) },
              userCredentials: { environment: async () => ({}) },
              publicOrigin: undefined
            },
            user,
            target
          );
          return control!.createTerminalTicket({
            nodeId,
            terminalId,
            user,
            cli: true,
            delegated: true
          });
        },
        workspaces: async () => [{ id: workspace.id }],
        requestNode: control.requestNode.bind(control),
        wake: () =>
          ({
            register: async () => ({ notifyId, created: true, expiresAt: Date.now() + 60000 }),
            bind: async ({ notifyId, expiresAt }: { notifyId: string; expiresAt: number }) => ({
              subscriptionId: notifyId,
              expiresAt,
              bound: true
            }),
            subscriptions: {
              cancel: async () => true,
              stillBound: async (id: string) => id === notifyId
            }
          }) as never
      });
      const from = { ...source, source: 'MANUAL' as const, messageId: randomUUID() };
      const target = { nodeId, workspaceId: workspace.id };
      const created = (await pa.invoke('host', {
        ...from,
        command: {
          action: 'start',
          runner: 'codex',
          content: 'Delegate work',
          clientMessageId,
          wake: true,
          ...target
        }
      })) as { sessionId: string };
      expect(created).toMatchObject({
        delivery: 'STARTED',
        bound: true,
        expiresAt: expect.any(Number),
        clientMessageId,
        subscriptionId: notifyId
      });
      await expect.poll(() => signals).toEqual([notifyId]);
      // A fresh subscription cannot be retrofitted onto a cached start receipt.
      notifyId = randomUUID();
      await expect(
        pa.invoke('host', {
          ...from,
          command: {
            action: 'start',
            runner: 'codex',
            content: 'Delegate work',
            clientMessageId,
            wake: true,
            ...target
          }
        })
      ).rejects.toThrow('RUN_STATE_CONFLICT');
      const session = { ...target, sessionId: created.sessionId };
      await expect(
        pa.invoke('host', { ...from, command: { action: 'history', ...session, clientMessageId } })
      ).resolves.toMatchObject({ status: 'SUCCEEDED', clientMessageId });
      await expect(
        pa.invoke('host', {
          ...from,
          command: {
            action: 'send',
            ...session,
            content: 'Follow up',
            clientMessageId: randomUUID(),
            deliveryIntent: 'QUEUE'
          }
        })
      ).resolves.toMatchObject({ sessionId: session.sessionId });
      const cli = await acquireSandboxMarctl(
        root,
        (command) => pa.invoke('host', { ...from, command }),
        baseURL
      );
      lease = cli;
      const runRemote = async (...args: string[]) =>
        promisify(execFile)(process.execPath, [cli.profile.command.source, ...args], {
          cwd: root,
          env: { ...process.env, MARCTL_SOCKET: join(cli.profile.mount.source, 'relay.sock') },
          timeout: 7000
        });
      const reply = await runRemote(
        'ssh',
        'Target',
        process.platform === 'win32' ? 'echo %TARGET_NAME%' : 'echo "$TARGET_NAME"'
      );
      expect(reply.stdout.trim()).toBe('fixture');
      const bytes = Buffer.from([0, 1, 255]);
      await writeFile(join(root, 'source.dat'), bytes);
      const remote = nodeId + ':' + join(root, 'result.dat');
      await runRemote('scp', 'source.dat', remote);
      expect(await readFile(join(root, 'result.dat'))).toEqual(bytes);
      await runRemote('scp', remote, 'download.dat');
      expect(await readFile(join(root, 'download.dat'))).toEqual(bytes);
      const waitIdle = async () =>
        expect
          .poll(
            async () =>
              (
                (await pa.invoke('host', { ...from, command: { action: 'view', ...session } })) as {
                  session: { runId: string | null; queuedCount: number };
                }
              ).session,
            { timeout: 20000, interval: 200 }
          )
          .toMatchObject({ runId: null, queuedCount: 0 });
      await waitIdle();
      const targetArgs = ['--node', nodeId, '--workspace', workspace.id, '--json'];
      const viewTarget = async () =>
        JSON.parse((await runRemote('agents', 'view', session.sessionId, ...targetArgs)).stdout);
      expect(await viewTarget()).toMatchObject({ activeTurnId: null });
      await expect(
        pa.invoke('host', { ...from, command: { action: 'recent' } })
      ).resolves.toMatchObject({
        incompleteSources: 0,
        sessions: expect.arrayContaining([expect.objectContaining(session)])
      });
      const approvalId = randomUUID();
      steps = [
        { type: 'approval', id: approvalId, payload: { command: 'pwd' }, timeoutMs: 15000 },
        { type: 'success' }
      ];
      const watchedMessageId = randomUUID();
      const second = (await pa.invoke('host', {
        ...from,
        command: {
          action: 'send',
          ...session,
          content: 'Review',
          clientMessageId: watchedMessageId,
          deliveryIntent: 'REPLACE_CURRENT'
        }
      })) as { runId: string };
      await expect.poll(() => signals).toContain('approval');
      await expect(
        pa.invoke('host', {
          ...from,
          command: { action: 'active', nodeId, workspaceId: workspace.id }
        })
      ).resolves.toMatchObject({
        scope: 'active',
        currentAgentId: null,
        sessions: expect.arrayContaining([expect.objectContaining({ id: session.sessionId })])
      });
      await expect(
        pa.invoke('host', { ...from, command: { action: 'wait', ...session, timeoutMs: 0 } })
      ).resolves.toMatchObject({
        waitOutcome: 'snapshot',
        agents: [{ agentId: session.sessionId }]
      });
      expect(approvals[0]).toMatchObject({
        approvalId,
        sessionId: session.sessionId,
        origin: { messageId: from.messageId }
      });
      notifyId = randomUUID();
      const watch = notifyId;
      const current = await viewTarget();
      expect(current.activeTurnId).toBeTruthy();
      expect(current.session).not.toHaveProperty('runId');
      await expect(
        pa.invoke('host', { ...from, command: { action: 'view', ...session } })
      ).resolves.toMatchObject({ activeTurnId: current.activeTurnId });
      const subscribe = async (turnId: string) =>
        JSON.parse(
          (
            await runRemote(
              'subscribe',
              '--session',
              session.sessionId,
              '--turn',
              turnId,
              ...targetArgs
            )
          ).stdout
        );
      await expect(subscribe(current.activeTurnId)).resolves.toMatchObject({
        bound: true,
        subscriptionId: watch
      });
      const queued = randomUUID(),
        last = randomUUID();
      notifyId = randomUUID();
      for (const id of [queued, last])
        await expect(
          pa.invoke('host', {
            ...from,
            command: {
              action: 'send',
              ...session,
              clientMessageId: id,
              content: id,
              deliveryIntent: 'QUEUE',
              ...(id === queued ? { wake: true as const } : {})
            }
          })
        ).resolves.toMatchObject({ delivery: 'QUEUED' });
      steps = [{ type: 'failure' }];
      const pending = () =>
        control!.notificationAttentionPending(nodeId, {
          kind: 'approval',
          userId: 1,
          workspaceId: workspace.id,
          sessionId: session.sessionId,
          runId: second.runId,
          id: approvalId
        });
      expect(await pending()).toBe(true);
      await expect(
        pa.invoke('host', { ...from, command: { action: 'questions', ...session } })
      ).resolves.toMatchObject({ runId: second.runId, requests: [] });
      const item = { ...session, runId: second.runId, approvalId };
      const event = {
        ...from,
        source: 'APPROVAL' as const,
        wake: { kind: 'approval' as const, ...item, messageId: from.messageId }
      };
      await expect(
        pa.invoke('host', { ...event, command: { action: 'approval.show', ...item } })
      ).resolves.toMatchObject({ details: { command: 'pwd' } });
      await expect(
        pa.invoke('host', {
          ...event,
          command: { action: 'approval.decide', ...item, decision: 'approve' }
        })
      ).resolves.toMatchObject({ decision: 'APPROVED' });
      expect(await pending()).toBe(false);
      // Failure delays the next FIFO item by 15s; the failed input must settle immediately.
      await expect.poll(() => signals.filter((id) => id === notifyId)).toEqual([notifyId]);
      expect(signals).toContain(watch);
      await expect(
        pa.invoke('host', {
          ...from,
          command: { action: 'history', ...session, clientMessageId: last }
        })
      ).resolves.toMatchObject({ status: 'QUEUED' });
      await waitIdle();
      expect(await viewTarget()).toMatchObject({ activeTurnId: null });
      expect(signals.filter((id) => id === notifyId)).toHaveLength(1);
      for (const id of [queued, last])
        await expect(
          pa.invoke('host', {
            ...from,
            command: { action: 'history', ...session, clientMessageId: id }
          })
        ).resolves.toMatchObject({ status: id === queued ? 'FAILED' : 'SUCCEEDED' });
      steps = [{ type: 'long-running' }];
      await expect(
        pa.invoke('host', {
          ...from,
          command: { action: 'goal.set', ...session, content: 'Keep reviewing' }
        })
      ).resolves.toMatchObject({ sessionId: session.sessionId });
      await expect(
        pa.invoke('host', { ...from, command: { action: 'goal.get', ...session } })
      ).resolves.toMatchObject({ goal: { objective: 'Keep reviewing' } });
      await expect(
        pa.invoke('host', { ...from, command: { action: 'goal.clear', ...session } })
      ).resolves.toMatchObject({ cleared: true });
      const active = (await pa.invoke('host', {
        ...from,
        command: { action: 'view', ...session }
      })) as { session: { runId: string | null } };
      if (active.session.runId)
        await pa.invoke('host', {
          ...from,
          command: { action: 'stop', ...session, runId: active.session.runId }
        });
      await waitIdle();
      steps = [{ type: 'long-running' }];
      const long = (await pa.invoke('host', {
        ...from,
        command: {
          action: 'send',
          ...session,
          content: 'Wait',
          clientMessageId: randomUUID(),
          deliveryIntent: 'QUEUE'
        }
      })) as { runId: string };
      // A delayed watch must not follow the Session to its next turn.
      const next = await viewTarget();
      expect(next.activeTurnId).toBeTruthy();
      expect(next.activeTurnId).not.toBe(current.activeTurnId);
      const previous = await subscribe(current.activeTurnId);
      expect(previous).toMatchObject({
        turnId: current.activeTurnId,
        clientMessageId: watchedMessageId,
        status: 'SUCCEEDED'
      });
      expect(previous).not.toHaveProperty('subscriptionId');
      await expect(
        pa.invoke('host', { ...from, command: { action: 'stop', ...session, runId: long.runId } })
      ).resolves.toMatchObject({ runId: long.runId });
      await waitIdle();
      await expect(
        pa.invoke('host', { ...from, command: { action: 'stop', ...session } })
      ).resolves.toMatchObject({ cancel: { status: 'idle' } });
      // Exercise both sides of a Workspace receipt on a live Node. The SQL test owns lease races.
      steps = [{ type: 'long-running' }];
      const sourceTarget = { nodeId, workspaceId: sourceWorkspace.id };
      const sourceStart = (await pa.invoke('host', {
        ...from,
        command: {
          action: 'start',
          ...sourceTarget,
          runner: 'codex',
          content: 'origin',
          clientMessageId: randomUUID()
        }
      })) as { sessionId: string; runId: string };
      const workSource = { ...sourceTarget, sessionId: sourceStart.sessionId, userId: 1 };
      const requestId = randomUUID();
      notifyId = randomUUID();
      const origin = {
        sourceNode: nodeId,
        sourceWorkspace: workSource.workspaceId,
        conversationId: workSource.sessionId,
        userId: 1,
        revision: 1,
        messageId: requestId
      };
      await expect(
        pa.invokeWorkspace(workSource, {
          action: 'send',
          ...session,
          clientMessageId: requestId,
          content: 'remote task',
          deliveryIntent: 'QUEUE',
          wake: true
        })
      ).resolves.toMatchObject({ bound: true, subscriptionId: notifyId });
      await expect.poll(() => signals.filter((id) => id === notifyId)).toEqual([notifyId]);
      const receipt = await pa.readWorkspaceReceipt(origin, {
        action: 'history',
        ...session,
        clientMessageId: requestId
      });
      expect(receipt).toMatchObject({ status: 'SUCCEEDED' });
      await expect(
        pa.deliverWorkspaceReceipt(origin, notifyId, JSON.stringify(receipt))
      ).rejects.toThrow('CONVERSATION_RUN_ACTIVE');
      await pa.invoke('host', {
        ...from,
        command: {
          action: 'stop',
          ...sourceTarget,
          sessionId: workSource.sessionId,
          runId: sourceStart.runId
        }
      });
      steps = [{ type: 'success' }];
      await expect
        .poll(
          async () =>
            (
              (await pa.invokeWorkspace(workSource, {
                action: 'view',
                ...sourceTarget,
                sessionId: workSource.sessionId
              })) as { session: { runId: string | null } }
            ).session.runId
        )
        .toBeNull();
      const count = started.length;
      await expect(pa.deliverWorkspaceReceipt(origin, randomUUID(), 'retired')).rejects.toThrow(
        'RESOURCE_ACCESS_DENIED'
      );
      expect(started).toHaveLength(count);
      await pa.deliverWorkspaceReceipt(origin, notifyId, JSON.stringify(receipt));
      await expect.poll(() => started.length).toBe(count + 1);
      await expect
        .poll(
          async () =>
            (
              (await pa.invokeWorkspace(workSource, {
                action: 'history',
                ...sourceTarget,
                sessionId: workSource.sessionId,
                clientMessageId: notifyId
              })) as { status: string }
            ).status
        )
        .toBe('SUCCEEDED');
      await pa.deliverWorkspaceReceipt(origin, notifyId, JSON.stringify(receipt));
      expect(started).toHaveLength(count + 1);
      paAllowed = false;
      await expect(pa.deliverWorkspaceReceipt(origin, notifyId, 'stale')).rejects.toThrow(
        'RESOURCE_ACCESS_DENIED'
      );
      await expect(
        pa.invoke('host', {
          ...from,
          command: {
            action: 'terminal',
            target: {
              nodeId,
              rows: 24,
              cols: 80,
              copy: { mode: 'read', path: join(root, 'result.dat') }
            }
          }
        })
      ).rejects.toThrow('NODE_ACCESS_DENIED');
      await expect(
        pa.invoke('host', {
          ...from,
          command: {
            action: 'terminal',
            target: { nodeId, rows: 24, cols: 80, command: 'echo blocked' }
          }
        })
      ).rejects.toThrow('NODE_ACCESS_DENIED');
    } finally {
      try {
        if (node === undefined) database.close();
        else await node.stop();
      } finally {
        await lease?.close();
        await app.close();
        await control?.close();
        for (const socket of sockets.clients) socket.terminate();
        await new Promise<void>((resolve) => sockets.close(() => resolve()));
        await rm(root, { recursive: true, force: true });
      }
    }
  }
);

import { executeWorkspaceSession } from '../../packages/server-core/src/workspace-session-commands.js';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Pool } from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import { acquireSandboxMarctl } from '../../mar-node/src/service/sandbox-marctl.js';
import { projectPreparedExecution } from '../../mar-node/src/service/node-prepared-execution.js';
import { NodeConnector } from '../../mar-node/src/connector.js';
import { NodeDatabase } from '../../mar-node/src/database.js';
import type { NodeRuntimeState } from '../../mar-node/src/runtime-state.js';
import type { CodexAppServerClient } from '../../mar-node/src/runner/codex/codex-app-server.js';
import {
  capabilities,
  codexProfileClientFactory
} from '../../mar-node/test/unit/support/codex-connector.js';
import { registerMarctlSessionRoutes } from '../../packages/server-core/src/marctl-session-routes.js';
import { MarctlUserCredentials } from '../../packages/server-core/src/marctl-user-credentials.js';

// Each package resolves its own transport dependency; no shared dev services are used.
const Fastify = createRequire(join(__dirname, '../../packages/server-core/package.json'))(
  'fastify'
) as typeof import('../../packages/server-core/node_modules/fastify/fastify.js').default;
const { WebSocketServer } = createRequire(join(__dirname, '../../packages/marctl/package.json'))(
  'ws'
) as typeof import('../../mar-node/node_modules/@types/ws/index.js');
const cliPath = join(__dirname, '../../packages/marctl/bin/marctl.mjs');

async function fixture(title?: string) {
  const directory = await mkdtemp(join(tmpdir(), 'marctl-agent-network-'));
  vi.stubEnv('HOME', directory);
  vi.stubEnv('USERPROFILE', directory);
  vi.stubEnv('CODEX_HOME', directory);
  const database = new NodeDatabase(':memory:', 'network-fixture');
  const workspace = database.saveWorkspace({
    path: directory,
    kind: 'DIRECTORY',
    gitSummary: null
  });
  const otherPath = join(directory, 'other');
  await mkdir(otherPath);
  const other = database.saveWorkspace({ path: otherPath, kind: 'DIRECTORY', gitSummary: null });
  let sequence = 0;
  const startTurn = vi.fn<CodexAppServerClient['startTurn']>(async () => ({
    turn: { id: `turn-${++sequence}` }
  }));
  const respond = vi.fn();
  let settleCancellation!: () => void;
  const cancellation = new Promise<void>((resolve) => {
    settleCancellation = resolve;
  });
  const interruptTurn = vi.fn(async () => cancellation);
  const client = {
    onNotification: () => () => undefined,
    start: async () => undefined,
    stop: () => undefined,
    configureEnvironment: () => undefined,
    clearEnvironment: () => undefined,
    startThread: async () => ({ thread: { id: 'thread-new' } }),
    resumeThread: async (threadId: string) => ({ thread: { id: threadId } }),
    startTurn,
    respond,
    interruptTurn
  } as unknown as CodexAppServerClient;
  const connector = new NodeConnector({
    reconnect: false,
    capabilities: capabilities(),
    database,
    codexClient: client,
    codexRunClientFactory: () => client,
    codexProfileClientFactory
  });
  const node = connector as unknown as {
    runtime: NodeRuntimeState;
    send(type: string, payload: unknown): void;
    executeNodeOperation(operation: string, input: unknown): Promise<unknown>;
    codexRunController: {
      handleNotification(notification: {
        method: string;
        requestId?: string;
        params: unknown;
      }): void;
    };
  };
  await node.executeNodeOperation('runner.profiles.list', { workspaceId: workspace.id });
  const coordinator = node.runtime.createAgentSession({
    workspaceId: workspace.id,
    runner: 'codex',
    externalSessionId: 'coordinator-thread',
    nativeControl: 'MAR_MANAGED',
    cwd: directory
  });
  const session = node.runtime.createAgentSession({
    workspaceId: workspace.id,
    runner: 'codex',
    externalSessionId: 'network-thread',
    nativeControl: 'MAR_MANAGED',
    ...(title === undefined ? {} : { customTitle: title }),
    parentSessionId: coordinator.id,
    cwd: directory
  });
  const pool = {
    execute: async () => [[{ id: 7, username: 'owner' }]]
  } as unknown as Pool;
  const signingKey = Buffer.alloc(32, 7);
  const token = new MarctlUserCredentials(pool, signingKey).issue(
    { userId: 7, sessionHash: 'a'.repeat(43) },
    { nodeId: 'node', workspaceId: workspace.id }
  );
  const app = Fastify();
  const sockets = new WebSocketServer({ server: app.server });
  sockets.on('connection', (socket) =>
    socket.on('message', () => {
      socket.send(
        JSON.stringify({ type: 'workbench.ready', workbenchConnectionId: 'network-connection' })
      );
    })
  );
  const send = vi.spyOn(node, 'send').mockImplementation((type, event) => {
    if (type !== 'watch.event') return;
    for (const socket of sockets.clients)
      if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'watch.event', event }));
  });
  const schedules = vi.fn(
    async (scope: { nodeId: string; workspaceId: string }, command: { action: string }) => {
      if (scope.workspaceId !== other.id || scope.nodeId !== 'node')
        throw Error('WORKSPACE_ACCESS_DENIED');
      return { action: command.action, tasks: [] };
    }
  );
  const routeOptions: Parameters<typeof registerMarctlSessionRoutes>[0] = {
    automation: schedules,
    app,
    // A fresh validator must accept credentials issued before the Server restarted.
    credentials: new MarctlUserCredentials(pool, signingKey),
    publicOrigin: undefined,
    authorizedNode: async () => true,
    workDirectory: {
      nodes: async () => [{ id: 'node', name: 'dev', connected: true, canUseNode: false }],
      workspaces: async () => [{ id: other.id }]
    },
    canUseWorkspace: async (user, node, id) => user === 7 && node === 'node' && id === other.id,
    ownsWorkbenchConnection: (_hash, connectionId) => connectionId === 'network-connection',
    requestNode: async (_node, operation, data, user) =>
      node.executeNodeOperation(operation, {
        ...projectPreparedExecution(operation, data, user.preparedExecution, user.marctlCaller),
        __requestUserId: user.userId,
        __marctlCaller: user.marctlCaller
      }),
    secrets: { resolve: async () => ({}) }
  };
  let dropStart = false;
  app.addHook('onSend', async (request, reply, payload) => {
    const body = request.body as { command?: { operation?: string } };
    if (dropStart && body?.command?.operation === 'start' && reply.statusCode === 200) {
      dropStart = false;
      reply.raw.destroy();
    }
    return payload;
  });
  registerMarctlSessionRoutes(routeOptions);
  const relay = executeWorkspaceSession.bind(undefined, routeOptions);
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const command = async (...args: string[]) => {
    const result = await promisify(execFile)(
      process.execPath,
      [cliPath, ...(args[0] === 'workspaces' ? [] : ['agents']), ...args, '--json'],
      {
        timeout: 10_000,
        env: {
          ...process.env,
          MAR_CTL_CONTEXT_REQUIRED: '1',
          MAR_CTL_SERVER_URL: origin,
          MAR_CTL_USER_TOKEN: token,
          MAR_CTL_SESSION_ID: coordinator.id
        }
      }
    ).catch((error: Error & { stdout?: string }) => {
      const output = error.stdout ? JSON.parse(error.stdout) : undefined;
      throw new Error(`CLI command failed: ${output?.error?.code ?? error.message}`);
    });
    expect(result.stderr).toBe('');
    return JSON.parse(result.stdout);
  };
  const finish = (turnId: string, status = 'completed') =>
    node.codexRunController.handleNotification({
      method: 'turn/completed',
      params: { threadId: 'network-thread', turn: { id: turnId, status } }
    });
  return {
    directory,
    loseStart: () => {
      dropStart = true;
    },
    relay,
    schedules,
    node,
    database,
    other,
    session,
    startTurn,
    respond,
    interruptTurn,
    settleCancellation,
    command,
    finish,
    send,
    close: async () => {
      settleCancellation();
      send.mockRestore();
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      await app.close();
      await connector.stop();
      await rm(directory, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  };
}

describe('marctl Agent network over isolated CLI, HTTP and Node', () => {
  it('uses one target and returns the same native results over a sandbox socket and HTTP', async () => {
    const h = await fixture();
    const cli = await acquireSandboxMarctl(h.directory, async (command) => {
      if (command.action !== 'session') throw Error('MARCTL_SESSION_INPUT_INVALID');
      return h.relay(
        { userId: 7, sessionHash: 'b'.repeat(43) },
        { nodeId: command.nodeId, workspaceId: command.workspaceId },
        command.command,
        { sourceNode: 'host', conversationId: 'chat', messageId: 'm', revision: 2, userId: 7 }
      );
    });
    const target = ['--node', 'node', '--workspace', h.other.id];
    const run = async (...args: string[]) =>
      JSON.parse(
        (
          await promisify(execFile)(
            process.execPath,
            [cli.profile.command.source, 'agents', ...args, '--json'],
            { timeout: 8000, env: { MARCTL_SOCKET: join(cli.profile.mount.source, 'relay.sock') } }
          )
        ).stdout
      );
    try {
      const { agentId } = await run(
        'start',
        ...target,
        '--runner',
        'codex',
        '--model-id',
        'gpt-5.6-terra',
        '-m',
        'Review target',
        '--client-message-id',
        'recover-1'
      );
      expect(h.node.runtime.getAgentSession(agentId)).toMatchObject({
        workspaceId: h.other.id,
        parentSessionId: null
      });
      await vi.waitFor(() => expect(h.startTurn).toHaveBeenCalledOnce());
      const activeTurnId = h.node.runtime.conversationTail(agentId).at(-1)!.id;
      const query = ['history', ...target, '--runner', 'codex', '--input', 'recover-1'];
      expect(await run(...query)).toMatchObject({
        accepted: true,
        sessionId: agentId,
        turnId: activeTurnId,
        status: 'RUNNING'
      });
      expect(await h.command(...query)).toEqual({
        clientMessageId: 'recover-1',
        status: 'UNKNOWN'
      });
      for (const invoke of [run, h.command]) {
        const view = await invoke('view', agentId, ...target);
        expect(view).toMatchObject({ activeTurnId });
        expect(view.session).not.toHaveProperty('runId');
      }
      expect(await run('schedule', 'list', ...target)).toEqual(
        await h.command('schedule', 'list', ...target)
      );
      expect(h.schedules).toHaveBeenCalledTimes(2);
      expect(await run('show', agentId, ...target)).toEqual(
        await h.command('show', agentId, ...target)
      );
      expect(await run('list', ...target)).toMatchObject({ sessions: [{ id: agentId }] });
      expect(await run('wait', agentId, ...target, '--timeout', '0ms')).toMatchObject({
        waitOutcome: 'snapshot'
      });
      expect(await run('send', agentId, ...target, '--queue', '-m', 'next')).toMatchObject({
        message: { status: 'accepted', result: { delivery: 'QUEUED' } }
      });
      expect(await h.command('stop', agentId, ...target)).toMatchObject({
        cancel: { status: 'accepted' }
      });
      await expect(run('list', '--node', 'node', '--workspace', 'other')).rejects.toMatchObject({
        code: 3
      });
    } finally {
      await cli.close();
      await h.close();
    }
  });
  it('reconciles a lost HTTP reply against the accepted input without a second write', async () => {
    const h = await fixture();
    try {
      const scope = ['--node', 'node', '--workspace', h.other.id, '--runner', 'codex'];
      h.loseStart();
      await expect(
        h.command(
          'start',
          ...scope,
          '--client-message-id',
          'lost',
          '--model-id',
          'gpt-5.6-terra',
          '-m',
          'One dispatch'
        )
      ).rejects.toThrow('MARCTL_OUTCOME_UNKNOWN');
      const read = () => h.command('history', ...scope, '--input', 'lost');
      const [first, second] = await Promise.all([read(), read()]);
      expect(first).toEqual({
        clientMessageId: 'lost',
        sessionId: expect.any(String),
        accepted: true,
        turnId: expect.any(String),
        status: 'RUNNING'
      });
      expect(second).toEqual(first);
      expect(h.startTurn).toHaveBeenCalledOnce();
    } finally {
      await h.close();
    }
  });
  it('requires an explicit pair and keeps remote start, list, send, wait and stop in the selected workspace', async () => {
    const h = await fixture();
    try {
      expect(await h.command('workspaces', '--node', 'node')).toMatchObject({
        workspaces: [{ nodeId: 'node', workspaceId: h.other.id }]
      });
      const scope = ['--node', 'node', '--workspace', h.other.id];
      await expect(h.command('list', '--node', 'node')).rejects.toThrow(
        'MARCTL_SESSION_INPUT_INVALID'
      );
      await expect(h.command('list', '--node', 'node', '--workspace', 'denied')).rejects.toThrow(
        'RESOURCE_ACCESS_DENIED'
      );
      await expect(h.command('view', h.session.id, ...scope)).rejects.toThrow('SESSION_NOT_FOUND');
      const submit = () =>
        h.command(
          'start',
          ...scope,
          '--runner',
          'codex',
          '--model-id',
          'gpt-5.6-terra',
          '-m',
          'Review other workspace',
          '--client-message-id',
          'ordinary'
        );
      const [{ agentId }, duplicate] = await Promise.all([submit(), submit()]);
      expect(duplicate.agentId).toBe(agentId);
      const sessionCard = await h.command('history', agentId, ...scope, '--cite', 'session');
      expect(sessionCard.reference).toEqual({
        nodeId: 'node',
        workspaceId: h.other.id,
        sessionId: agentId,
        title: expect.any(String)
      });
      expect(h.node.runtime.getAgentSession(agentId)).toMatchObject({
        workspaceId: h.other.id,
        parentSessionId: null
      });
      await vi.waitFor(() => expect(h.startTurn).toHaveBeenCalledOnce());
      const lookup = ['history', ...scope, '--runner', 'codex', '--input', 'ordinary'];
      expect(await h.command(...lookup)).toMatchObject({ accepted: true, sessionId: agentId });
      await expect(
        h.command(
          'history',
          '--node',
          'node',
          '--workspace',
          'denied',
          '--runner',
          'codex',
          '--input',
          'ordinary'
        )
      ).rejects.toThrow('RESOURCE_ACCESS_DENIED');
      expect(h.startTurn).toHaveBeenCalledOnce();
      const page = await h.command('history', agentId, ...scope, '--cite', '1');
      expect(page.reference).toMatchObject({
        nodeId: 'node',
        workspaceId: h.other.id,
        sessionId: agentId,
        segmentId: expect.any(String),
        itemId: expect.any(String)
      });
      const exact = await h.command(
        'history',
        agentId,
        ...scope,
        '--segment-id',
        page.reference.segmentId,
        '--item-id',
        page.reference.itemId,
        '--cite',
        'anchor'
      );
      expect(exact).toEqual(page);
      for (const [query, queryMatched] of [
        ['Review other workspace', true],
        ['missing keyword', false]
      ] as const) {
        const focused = await h.command(
          'history',
          agentId,
          ...scope,
          '--segment-id',
          page.reference.segmentId,
          '--item-id',
          page.reference.itemId,
          '--cite',
          'anchor',
          '--query',
          query
        );
        expect(focused).toEqual({ ...page, queryMatched });
      }
      expect(await h.command('list', ...scope)).toMatchObject({
        scope: 'active',
        sessions: [{ id: agentId }]
      });
      expect(await h.command('send', agentId, ...scope, '--queue', '-m', 'later')).toMatchObject({
        message: { status: 'accepted', result: { delivery: 'QUEUED' } }
      });
      expect(await h.command('wait', agentId, ...scope, '--timeout', '0ms')).toMatchObject({
        waitOutcome: 'snapshot'
      });
      expect(await h.command('stop', agentId, ...scope)).toMatchObject({
        cancel: { status: 'accepted' }
      });
    } finally {
      await h.close();
    }
  });
  it('starts an independent peer through the CLI and explicitly waits by Agent ID', async () => {
    const h = await fixture();
    try {
      const defaults = {
        runner: 'codex' as const,
        modelId: 'gpt-5.6-sol',
        effort: 'low',
        access: 'full-access'
      };
      h.database.saveRunnerDefaults(defaults);
      const { agentId } = await h.command(
        'start',
        '--relation',
        'peer',
        '--runner',
        'codex',
        '--model-id',
        'gpt-5.6-terra',
        '--effort',
        'high',
        '--title',
        'Horizontal collaboration',
        '-m',
        'Start independent work'
      );
      expect(h.node.runtime.getAgentSession(agentId)).toMatchObject({
        parentSessionId: null,
        workspaceId: h.session.workspaceId,
        runnerTitle: 'Horizontal collaboration',
        modelId: 'gpt-5.6-terra',
        effort: 'high'
      });
      expect(h.database.getRunnerDefaults()).toContainEqual(defaults);
      await vi.waitFor(() => expect(h.startTurn).toHaveBeenCalledOnce());
      expect(h.startTurn.mock.calls[0]?.[1]).toContain('Start independent work');
      expect(await h.command('wait', agentId, '--timeout', '0ms')).toMatchObject({
        agents: [expect.objectContaining({ agentId, waitOutcome: 'snapshot' })]
      });
    } finally {
      await h.close();
    }
  });

  it('sends with the default intent and returns an explicit single-target wait as a group snapshot', async () => {
    const h = await fixture();
    try {
      await expect(h.command('wait', h.session.id, '--timeout', '0ms')).rejects.toThrow(
        'CLI command failed: AGENT_IDLE'
      );
      const sent = await h.command('send', h.session.id, '-m', 'Start work');
      expect(await h.command('view', h.session.id)).not.toHaveProperty('activeTurnId');
      expect(sent.message).toMatchObject({ status: 'accepted', result: { delivery: 'STARTED' } });
      await vi.waitFor(() => expect(h.startTurn).toHaveBeenCalledOnce());

      expect(
        await h.command('wait', h.session.id, '--mode', 'all', '--timeout', '0ms')
      ).toMatchObject({
        mode: 'all',
        waitOutcome: 'snapshot',
        agents: [{ agentId: h.session.id, status: 'RUNNING' }],
        pendingAgentIds: [h.session.id]
      });
      expect(h.interruptTurn).not.toHaveBeenCalled();
      h.finish('turn-1');
    } finally {
      await h.close();
    }
  });

  it.each([{ flags: [] }, { flags: ['--steer'] }])(
    'uses the existing steer fallback for a busy Codex Session (flags: $flags)',
    async ({ flags }) => {
      const h = await fixture();
      try {
        await h.command('send', h.session.id, '--queue', '-m', 'Current work');
        await vi.waitFor(() => expect(h.startTurn).toHaveBeenCalledOnce());

        const sent = await h.command('send', h.session.id, ...flags, '-m', 'New guidance');
        expect(sent.message).toMatchObject({
          status: 'accepted',
          result: { delivery: 'ACCEPTED' }
        });
        await vi.waitFor(() => expect(h.interruptTurn).toHaveBeenCalledOnce());
        expect(h.startTurn).toHaveBeenCalledOnce();
        h.settleCancellation();
        await vi.waitFor(() => expect(h.startTurn).toHaveBeenCalledTimes(2));
        expect(h.startTurn.mock.calls[1]?.[1]).toContain('New guidance');
        h.finish('turn-2');
      } finally {
        await h.close();
      }
    }
  );

  it('lists active Sessions with a pre-restart terminal credential without inventing a source', async () => {
    const h = await fixture('Ｎｅｔｗｏｒｋ Task');
    try {
      expect(await h.command('list')).toEqual({
        scope: 'active',
        currentAgentId: null,
        sessions: [],
        truncated: false
      });
      await h.command('send', h.session.id, '--queue', '-m', 'Public work');
      await vi.waitFor(() => expect(h.startTurn).toHaveBeenCalledOnce());
      const listed = await h.command(
        'list',
        '--scope',
        'active',
        '--query',
        'network task',
        '--limit',
        '1'
      );
      expect(listed).toEqual({
        scope: 'active',
        currentAgentId: null,
        sessions: [
          {
            id: h.session.id,
            parentSessionId: h.session.parentSessionId,
            title: 'Ｎｅｔｗｏｒｋ Task',
            status: 'RUNNING'
          }
        ],
        truncated: false
      });
      h.finish('turn-1');
    } finally {
      await h.close();
    }
  });

  it('sets persistent instructions and reads their latest value when queued input executes', async () => {
    const h = await fixture();
    try {
      expect(await h.command('prompt', 'set', h.session.id, '-m', 'Initial rule')).toEqual({
        sessionId: h.session.id,
        sessionPrompt: 'Initial rule'
      });
      const first = await h.command('send', h.session.id, '--queue', '-m', 'First input');
      expect(first.message.status).toBe('accepted');
      const firstRunId = first.message.result.run.id;
      await vi.waitFor(() => expect(h.startTurn).toHaveBeenCalledTimes(1));
      expect(h.startTurn.mock.calls[0]?.[3]).toMatchObject({
        developerInstructions: 'Initial rule'
      });
      const second = await h.command('send', h.session.id, '--queue', '-m', 'Queued input');
      expect(second.message).toMatchObject({ status: 'accepted', result: { delivery: 'QUEUED' } });
      await h.command('prompt', 'set', h.session.id, '-m', 'Updated rule');
      expect(h.interruptTurn).not.toHaveBeenCalled();
      h.finish('turn-1');
      await vi.waitFor(() => expect(h.startTurn).toHaveBeenCalledTimes(2));
      expect(h.startTurn.mock.calls[1]?.[1]).toBe('Queued input');
      expect(h.startTurn.mock.calls[1]?.[1]).not.toContain('<mar_session_origin');
      expect(h.startTurn.mock.calls[1]?.[3]).toMatchObject({
        developerInstructions: 'Updated rule'
      });
      h.finish('turn-2');
      expect(
        (await h.command('wait', h.session.id, '--run', firstRunId, '--timeout', '2s')).run.status
      ).toBe('SUCCEEDED');
      expect(await h.command('prompt', 'clear', h.session.id)).toEqual({
        sessionId: h.session.id,
        sessionPrompt: null
      });
    } finally {
      await h.close();
    }
  });

  it('observes and decides one native approval with public Run identity, then waits for completion', async () => {
    const h = await fixture();
    try {
      const sent = await h.command('send', h.session.id, '--queue', '-m', 'Review request');
      expect(sent.message.status).toBe('accepted');
      const sentRunId = sent.message.result.run.id;
      await vi.waitFor(() => expect(h.startTurn).toHaveBeenCalledOnce());
      const waiting = h.command(
        'wait',
        h.session.id,
        '--run',
        sentRunId,
        '--until',
        'approval',
        '--timeout',
        '3s'
      );
      await vi.waitFor(() =>
        expect(h.send.mock.calls.some((call) => call[0] === 'watch.event')).toBe(true)
      );
      h.node.codexRunController.handleNotification({
        method: 'item/commandExecution/requestApproval',
        requestId: 'native-request',
        params: { threadId: 'network-thread', turnId: 'turn-1', command: 'private raw command' }
      });
      const blocked = await waiting;
      expect(blocked.stopReason).toBe('APPROVAL_REQUIRED');
      expect(blocked.pendingApprovals).toHaveLength(1);
      const approval = blocked.pendingApprovals[0];
      expect(approval.runId).toBe(sentRunId);
      expect(approval.approvalId).toContain('native-request');
      expect(JSON.stringify(blocked)).not.toContain('private raw command');
      expect((await h.command('show', h.session.id)).session.pendingApprovals).toEqual(
        blocked.pendingApprovals
      );
      expect(
        await h.command(
          'approval',
          'decide',
          h.session.id,
          '--run',
          sentRunId,
          '--approval',
          approval.approvalId,
          '--decision',
          'approve'
        )
      ).toMatchObject({ runId: sentRunId, decision: 'APPROVED' });
      expect(h.respond).toHaveBeenCalledExactlyOnceWith('native-request', { decision: 'accept' });
      expect((await h.command('show', h.session.id)).session.pendingApprovals).toEqual([]);
      const completed = h.command('wait', h.session.id, '--run', sentRunId, '--timeout', '3s');
      await vi.waitFor(() =>
        expect(
          h.send.mock.calls.filter((call) => call[0] === 'watch.event').length
        ).toBeGreaterThan(2)
      );
      h.finish('turn-1');
      expect((await completed).run.status).toBe('SUCCEEDED');
    } finally {
      await h.close();
    }
  });

  it.each([false, true])(
    'resumes queued work after cancellation (explicit resume: %s) without duplicates',
    async (explicitResume) => {
      const h = await fixture();
      try {
        const initial = await h.command('send', h.session.id, '--queue', '-m', 'Running input');
        expect(initial.message.status).toBe('accepted');
        const initialRunId = initial.message.result.run.id;
        await vi.waitFor(() => expect(h.startTurn).toHaveBeenCalledOnce());
        await h.command('send', h.session.id, '--queue', '-m', 'Old first');
        await h.command('send', h.session.id, '--queue', '-m', 'Old second');
        const executionId = h.node.runtime.currentExecutionId(initialRunId);
        expect(executionId).toBeDefined();
        await h.command('stop', h.session.id);
        expect(h.node.runtime.activeSessionRun(h.session.id)?.status).toBe('CANCELLING');
        if (explicitResume)
          await h.node.executeNodeOperation('workspace.queue.resume', {
            sessionId: h.session.id,
            workspaceId: h.session.workspaceId,
            __requestUserId: 7
          });
        const receipt = await h.command(
          'send',
          h.session.id,
          '--queue',
          '-m',
          'Recover now',
          '--client-message-id',
          'recovery'
        );
        expect(receipt.message).toMatchObject({
          status: 'accepted',
          result: { delivery: 'QUEUED' }
        });
        const duplicate = await h.command(
          'send',
          h.session.id,
          '--queue',
          '-m',
          'Recover now',
          '--client-message-id',
          'recovery'
        );
        expect(duplicate.message.result.queueItemId).toBe(receipt.message.result.queueItemId);
        expect(h.startTurn).toHaveBeenCalledOnce();
        h.settleCancellation();
        const expected = explicitResume
          ? ['Old first', 'Old second', 'Recover now']
          : ['Recover now', 'Old first', 'Old second'];
        for (const [index, content] of expected.entries()) {
          await vi.waitFor(() => expect(h.startTurn).toHaveBeenCalledTimes(index + 2));
          if (index === 0)
            expect(h.node.runtime.activeSessionRun(h.session.id)?.id).not.toBe(initialRunId);
          expect(h.startTurn.mock.calls[index + 1]?.[1]).toBe(content);
          h.finish('turn-' + (index + 2));
        }
        expect(h.node.runtime.sessionQueue(h.session.id).itemIds).toEqual([]);
      } finally {
        await h.close();
      }
    }
  );
});

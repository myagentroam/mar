import { conversationSegments } from '../../src/service/conversation-segment-service.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase } from '../../src/database.js';
import { FakeRunner } from '../../src/fake-runner.js';
import type { NodeRuntimeState } from '../../src/runtime-state.js';
import { AgentNetworkService } from '../../src/orchestration/agent-network/agent-network-service.js';
import type { NodeAgentSession } from '../../src/session/contracts.js';
import { projectMarAgentHistory } from '../../src/runner/mar-agent/history-projection.js';
import { invokeAgentNetwork } from '../../src/orchestration/agent-network/agent-network-invoke.js';
import { SESSION_CONTEXT_PROVIDER } from '@myagentroam/agent/extensions';
import { orchestrationExtension } from '../../src/orchestration/orchestration-extension.js';
import { MarAgentConversationNormalizer } from '../../src/runner/mar-agent/conversation-normalizer.js';
import { AgentNetworkObservations } from '../../src/orchestration/agent-network/agent-network-observations.js';
import { LocalAgentHost } from '../../../mar-agent/dist/host.js';
import { SecretValue, type AgentModelConfiguration } from '../../../mar-agent/dist/index.js';
import { createAgentWithAdapter } from '../../../mar-agent/dist/sdk/agent.js';
import type { ModelEvent, ModelRequest } from '../../../mar-agent/dist/model/contracts.js';
import { NodeOrchestration } from '../../src/orchestration/node-orchestration.js';
import { WhiteboardService } from '../../src/orchestration/whiteboard/whiteboard-service.js';
import { WhiteboardStore } from '../../src/orchestration/whiteboard/whiteboard-store.js';

describe('Node Agent Network owner integration', () => {
  it.each([false, true])(
    'reports the fourth-level rejection through the SDK tool boundary (codeMode=%s)',
    async (codeMode) => {
      const directory = await mkdtemp(join(tmpdir(), 'mar-network-depth-'));
      const database = new NodeDatabase(':memory:', 'network-depth');
      const workspace = database.saveWorkspace({
        path: directory,
        kind: 'DIRECTORY',
        gitSummary: null
      });
      const connector = new NodeConnector({ reconnect: false, database });
      const { runtime, agentNetworkService, agentNetworkObservations } = connector as unknown as {
        runtime: NodeRuntimeState;
        agentNetworkService: AgentNetworkService;
        agentNetworkObservations: AgentNetworkObservations;
      };
      const create = (externalSessionId: string, parentSessionId?: string) =>
        runtime.createAgentSession({
          workspaceId: workspace.id,
          runner: 'codex',
          cwd: directory,
          externalSessionId,
          ...(parentSessionId === undefined ? {} : { parentSessionId })
        });
      const parent = create('root');
      const child = create('child', parent.id);
      const grandchild = create('grandchild', child.id);
      const observer = agentNetworkObservations.attach(grandchild.id);
      const actor = { sessionId: grandchild.id, requestUserId: 7 };
      const input = { title: 'Fourth level', content: 'Must not start', modelId: 'fixture' };
      const configuration: AgentModelConfiguration = {
        id: 'fixture',
        name: 'Fixture',
        protocol: 'OPENAI_RESPONSES',
        baseUrl: 'https://example.test',
        apiKey: new SecretValue('fixture'),
        modelId: 'fixture',
        contextWindowTokens: 200000,
        maxOutputTokens: 4096,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: [],
        titleGeneration: false,
        codeMode,
        hostedWebSearch: false,
        responsesPreviousResponseId: false,
        enabled: true
      };
      const requests: ModelRequest[] = [];
      const agent = await createAgentWithAdapter(
        {
          mode: 'node',
          host: new LocalAgentHost({
            mode: 'node',
            homeDirectory: directory,
            workspace: directory
          }),
          models: [configuration],
          extensions: [
            orchestrationExtension(
              (_execution, action, args, context, onResolved) =>
                invokeAgentNetwork(
                  agentNetworkService,
                  actor,
                  action,
                  args,
                  context,
                  undefined,
                  onResolved
                ),
              () => 'execution'
            )
          ]
        },
        () => ({
          configuration,
          async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
            requests.push(request);
            if (requests.length === 1) {
              yield {
                type: 'client_tool.call',
                callId: 'depth-call',
                name: codeMode ? 'run_code' : 'agent_start',
                arguments: codeMode
                  ? {
                      code: `try { await tools.agent_start(${JSON.stringify(input)}); } catch (error) { observe.text(error.code); }`
                    }
                  : input
              };
              yield { type: 'completed', reason: 'tool_use' };
            } else {
              yield { type: 'text.completed', itemId: 'answer', text: 'Done.' };
              yield { type: 'completed', reason: 'completed' };
            }
          }
        })
      );
      try {
        const session = await agent.createSession({ workspace: directory });
        const execution = session.run({ prompt: 'Try delegating.', permissionMode: 'full-access' });
        const events = [];
        for await (const event of execution) events.push(event);
        expect(await execution.result()).toMatchObject({ status: 'completed' });
        expect(
          events.find((event) => event.type === 'tool.failed' && event.toolName === 'agent_start')
        ).toMatchObject({
          type: 'tool.failed',
          toolName: 'agent_start',
          code: 'SESSION_DEPTH_EXCEEDED',
          message: 'A third-level Session cannot create another child Session.',
          ...(codeMode ? { parentCallId: 'depth-call' } : { callId: 'depth-call' })
        });
        if (codeMode) {
          const cell = events.find(
            (event) => event.type === 'tool.completed' && event.toolName === 'run_code'
          );
          if (cell?.type !== 'tool.completed') throw new Error('Missing cell result');
          expect(cell.data).toMatchObject({ observations: [{ value: 'SESSION_DEPTH_EXCEEDED' }] });
        } else {
          const result = requests[1]?.messages.find(
            (message) => message.role === 'tool' && message.callId === 'depth-call'
          );
          expect(JSON.parse(result?.content ?? 'null')).toMatchObject({
            error: 'SESSION_DEPTH_EXCEEDED',
            message: 'A third-level Session cannot create another child Session.'
          });
        }
        expect(
          runtime
            .listAgentSessions()
            .map(({ id }) => id)
            .sort()
        ).toEqual([parent.id, child.id, grandchild.id].sort());
      } finally {
        await agent.dispose();
        observer.close();
        await connector.stop();
        await rm(directory, { recursive: true, force: true });
      }
    }
  );
  it('does not follow a board through child, peer, Goal or idle-send admission without an explicit join', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-orchestration-admission-'));
    const database = new NodeDatabase(':memory:', 'orchestration-admission');
    const workspace = database.saveWorkspace({
      path: directory,
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      fakeRunner: new FakeRunner(),
      fakeScript: () => [{ type: 'long-running' }],
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        marAgent: { available: true },
        codex: { available: false },
        claudeCode: { available: false }
      }
    });
    const core = connector as unknown as {
      runtime: NodeRuntimeState;
      orchestration: NodeOrchestration;
      agentNetworkService: AgentNetworkService;
      sessionLifecycleService: import('../../src/session/session-lifecycle-service.js').SessionLifecycleService;
    };
    const model = {
      id: 'fixture',
      name: 'Fixture',
      modelId: 'fixture',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://example.test',
      credential: { type: 'INLINE_API_KEY', value: 'fixture-only' },
      contextWindowTokens: 128000,
      maxOutputTokens: 4096,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: [],
      hostedWebSearch: false,
      titleGeneration: false,
      codeMode: false,
      conversationModel: true,
      subagentModel: true,
      enabled: true,
      sortOrder: 0
    };
    const conversation = { ...model, id: 'conversation-only', subagentModel: false };
    const resources = { marAgentModel: model, marAgentModels: [model, conversation] };
    const create = async (clientMessageId: string, content?: string) => {
      const result = await core.sessionLifecycleService.operations()[
        content ? 'session.start' : 'session.create'
      ]!({
        workspaceId: workspace.id,
        cwd: directory,
        runner: 'mar-agent',
        modelId: model.id,
        __requestUserId: 7,
        clientMessageId,
        ...(content === undefined ? {} : { content }),
        ...resources
      });
      return (result as { session: { id: string } }).session.id;
    };
    const actor = (sessionId: string) => ({
      sessionId,
      runId: core.runtime.activeSessionRun(sessionId)!.id,
      requestUserId: 7,
      runnerConfiguration: resources
    });
    const board = core.orchestration.whiteboard;
    const seeBoards = (sessionId: string, boardAgentId?: string) =>
      vi.waitFor(() => {
        const runId = core.runtime.activeSessionRun(sessionId)!.id;
        const executionId = core.runtime.currentExecutionId(runId)!;
        expect(core.runtime.executionSnapshot(executionId)?.status).toBe('RUNNING');
        expect(board.capture(runId, []).views.map(({ snapshot }) => snapshot.boardId)).toEqual(
          boardAgentId ? [sessionId, boardAgentId] : [sessionId]
        );
      });
    try {
      const a = await create('orchestration-root', 'Own the board');
      const other = await create('orchestration-independent', 'Independent work');
      const b = (
        (await core.agentNetworkService.start(actor(a), {
          title: 'First child',
          content: 'Coordinate',
          modelId: model.id,
          goal: { objective: 'Complete the delegated work' }
        })) as { agentId: string }
      ).agentId;
      await seeBoards(b);
      expect(board.join(actor(b).runId, a).changed).toBe(true);
      const c = (
        (await core.agentNetworkService.start(actor(b), {
          title: 'Grandchild',
          content: 'Continue the work',
          clientMessageId: 'orchestration-c',
          modelId: model.id
        })) as { agentId: string }
      ).agentId;
      await seeBoards(c);
      expect(board.join(actor(c).runId, a).changed).toBe(true);
      await expect(
        core.agentNetworkService.start(actor(a), {
          title: 'Same message ID, different parent',
          content: 'Do not reuse a child of B',
          clientMessageId: 'orchestration-c'
        })
      ).rejects.toMatchObject({ code: 'AGENT_START_INVALID' });
      const peerInput = {
        title: 'Horizontal collaboration',
        content: 'Do independent work',
        modelId: conversation.id,
        clientMessageId: 'orchestration-peer',
        relation: 'peer' as const
      };
      await expect(
        core.agentNetworkService.start(actor(b), { ...peerInput, relation: 'child' })
      ).rejects.toMatchObject({ code: 'MAR_AGENT_SUBAGENT_MODEL_UNAVAILABLE' });
      await expect(
        core.agentNetworkService.start(actor(c), {
          ...peerInput,
          relation: 'child',
          modelId: model.id
        })
      ).rejects.toMatchObject({ code: 'SESSION_DEPTH_EXCEEDED' });
      await expect(
        core.agentNetworkService.start(actor(c), { ...peerInput, modelId: 'ungranted' })
      ).rejects.toMatchObject({ code: 'MAR_AGENT_CONVERSATION_MODEL_UNAVAILABLE' });
      const peer = (await core.agentNetworkService.start(actor(c), peerInput)) as {
        agentId: string;
      };
      expect(core.runtime.getAgentSession(peer.agentId)).toMatchObject({
        parentSessionId: null,
        modelId: conversation.id
      });
      await seeBoards(peer.agentId);
      await expect(core.agentNetworkService.start(actor(c), peerInput)).resolves.toMatchObject(
        peer
      );
      await expect(core.agentNetworkService.start(actor(other), peerInput)).rejects.toMatchObject({
        code: 'AGENT_START_INVALID'
      });
      await expect(
        core.agentNetworkService.start(actor(b), {
          ...peerInput,
          relation: 'child',
          modelId: model.id
        })
      ).rejects.toMatchObject({ code: 'AGENT_START_INVALID' });
      await expect(core.agentNetworkService.list(actor(c))).resolves.toMatchObject({
        sessions: expect.not.arrayContaining([expect.objectContaining({ id: peer.agentId })])
      });
      await expect(core.agentNetworkService.wait(actor(c), { waitMs: 0 })).rejects.toMatchObject({
        code: 'AGENT_WAIT_NO_TARGETS'
      });
      await expect(
        core.agentNetworkService.wait(actor(c), { agentIds: [peer.agentId], waitMs: 0 })
      ).resolves.toMatchObject({ agents: [expect.objectContaining({ agentId: peer.agentId })] });
      database.saveRunnerDefaults({
        runner: 'mar-agent',
        modelId: conversation.id,
        effort: '',
        access: 'auto'
      });
      const goalPeer = (await core.agentNetworkService.start(actor(b), {
        title: 'Peer with a Goal',
        content: 'Use the target Runner default',
        relation: 'peer',
        clientMessageId: 'orchestration-peer-goal',
        goal: { objective: 'Advance independent work' }
      })) as { agentId: string };
      expect(core.runtime.getAgentSession(goalPeer.agentId)).toMatchObject({
        parentSessionId: null,
        modelId: conversation.id
      });
      await seeBoards(goalPeer.agentId);
      await expect(
        core.agentNetworkService.view(actor(b), { agentId: goalPeer.agentId })
      ).resolves.toMatchObject({
        goal: expect.objectContaining({ objective: 'Advance independent work' })
      });
      const side = await create('orchestration-side');
      const idleBoard = 'known-idle-mar-session';
      database.saveNativeSessionMetadata({
        runner: 'mar-agent',
        externalSessionId: idleBoard,
        workspaceId: workspace.id
      });
      expect(board.read(actor(a).runId, idleBoard)).toMatchObject({
        boardAgentId: idleBoard,
        entries: []
      });
      await core.agentNetworkService.send(actor(a), { agentId: side, content: 'Join the work' });
      await seeBoards(side);
      const firstInput = (id: string) => {
        const turn = core.runtime.conversationTurnForRun(actor(id).runId)!;
        return conversationSegments(turn)[0]!.items.find((item) => item.id === turn.userItemId)!;
      };
      expect(firstInput(c).processGroup).toBeUndefined();
      const wakeMessage = firstInput(side);
      expect(wakeMessage.processGroup).toBeUndefined();
      expect(wakeMessage.payload).toMatchObject({ text: expect.stringContaining('Join the work') });
      const goalSide = await create('orchestration-side-goal');
      await core.agentNetworkService.send(actor(a), {
        agentId: goalSide,
        goal: { objective: 'Join with a Goal' }
      });
      await seeBoards(goalSide);
      await core.agentNetworkService.send(actor(a), {
        agentId: other,
        content: 'This does not switch boards'
      });
      await seeBoards(other);
      expect(board.join(actor(a).runId, other)).toEqual({ boardAgentId: other, changed: true });
      await seeBoards(a, other);
      await core.agentNetworkService.send(actor(a), {
        agentId: b,
        content: 'Keep your own follow'
      });
      await seeBoards(b, a);
    } finally {
      await connector.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('wakes on edits, appends a clear, and reports detachment only on tool use', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-orchestration-whiteboard-'));
    const database = new NodeDatabase(':memory:', 'orchestration-board');
    const storage = new WhiteboardStore(database.raw);
    const runs = new Map(
      ['owner', 'worker', 'other'].map((id) => [
        id,
        { id, sessionId: id, workspaceId: 'workspace', initiatedByUserId: 7 }
      ])
    );
    const board = new WhiteboardService({
      store: () => storage,
      activeRun: (id) => runs.get(id),
      activeOwnerRunId: (id) => runs.get(id)?.id,
      boardInWorkspace: (id, workspaceId) => workspaceId === 'workspace' && runs.has(id)
    });
    const orchestration = new NodeOrchestration(board);
    board.join('worker', 'owner');
    const context = orchestration.context(() => 'worker', { collect: () => [] });
    const edit = (ops: Parameters<typeof board.update>[1]['ops']) =>
      board.update('owner', { expectedBoardId: 'owner', ops });
    edit([
      { op: 'add', content: 'INITIAL_SHARED_DECISION' },
      { op: 'add', content: 'UNCHANGED_SHARED_ENTRY' }
    ]);
    const configuration: AgentModelConfiguration = {
      id: 'fixture',
      name: 'Fixture',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://example.test',
      apiKey: new SecretValue('fixture'),
      modelId: 'fixture',
      contextWindowTokens: 200000,
      maxOutputTokens: 4096,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: [],
      titleGeneration: false,
      codeMode: false,
      hostedWebSearch: false,
      responsesPreviousResponseId: false,
      enabled: true
    };
    const requests: ModelRequest[] = [];
    const invokeBoard = vi.fn<
      import('../../src/orchestration/whiteboard/whiteboard-tool.js').WhiteboardInvoke
    >((_id, input) => {
      if (input.action === 'read') return { data: board.read('worker', input.boardAgentId) };
      if (input.action === 'join') return { data: board.join('worker', input.boardAgentId) };
      if (input.action === 'leave') return { data: board.leave('worker') };
      const { entryChanges, ...data } = board.update('worker', {
        expectedBoardId: input.boardAgentId,
        ops: input.ops
      });
      return { data, entryChanges };
    });
    const blocks = (request: ModelRequest) =>
      request.messages.filter((m) => m.contextualBlock?.id === 'request:mar.node.whiteboard');
    const agent = await createAgentWithAdapter(
      {
        mode: 'node',
        host: new LocalAgentHost({ mode: 'node', homeDirectory: directory, workspace: directory }),
        models: [configuration],
        extensions: [
          {
            id: 'orchestration-board-test',
            apiVersion: '1.0',
            attachSession(session) {
              session.services.provide(SESSION_CONTEXT_PROVIDER, { collect: () => [], ...context });
            }
          },
          orchestrationExtension(vi.fn(), () => 'worker', invokeBoard)
        ]
      },
      () => ({
        configuration,
        async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
          requests.push(request);
          const round = requests.length;
          if (round === 1)
            for (const [callId, args] of [
              ['invalid-board-read', { action: 'read', entryId: 'w1' }],
              ['padded-board-read', { action: 'read', boardAgentId: null, ops: null }]
            ] as const)
              yield { type: 'client_tool.call', callId, name: 'whiteboard', arguments: args };
          if (round === 5) {
            yield {
              type: 'client_tool.call',
              callId: 'edit-after-detach',
              name: 'whiteboard',
              arguments: {
                action: 'update',
                boardAgentId: 'owner',
                ops: [{ op: 'add', content: 'must not write' }]
              }
            };
            yield { type: 'completed', reason: 'tool_use' };
            return;
          }
          if (round >= 7 && round <= 9) {
            const action = round === 7 ? 'read' : round === 8 ? 'join' : 'leave';
            yield {
              type: 'client_tool.call',
              callId: `${action}-other`,
              name: 'whiteboard',
              arguments: action === 'leave' ? { action } : { action, boardAgentId: 'other' }
            };
            yield { type: 'completed', reason: 'tool_use' };
            return;
          }
          if (round < 3) {
            yield {
              type: 'client_tool.call',
              callId: `sleep-${round}`,
              name: 'sleep',
              arguments: { durationMs: 300000 }
            };
            yield { type: 'completed', reason: 'tool_use' };
          } else {
            yield { type: 'text.completed', itemId: 'answer', text: 'done' };
            yield { type: 'completed', reason: 'completed' };
          }
        }
      })
    );
    try {
      const session = await agent.createSession({ workspace: directory });
      const execution = session.run({ prompt: 'Coordinate the work', clientMessageId: 'initial' });
      const wakeReasons = [];
      const boardErrors = [];
      const boardEventData = [];
      for await (const event of execution) {
        if (event.type === 'sleep.started' && event.callId === 'sleep-1')
          edit([
            { op: 'update', id: 'w1', expectedRevision: 1, content: 'REVISED_SHARED_DECISION' }
          ]);
        if (event.type === 'sleep.started' && event.callId === 'sleep-2')
          edit([{ op: 'clear', expectedBoardRevision: 2 }]);
        if (event.type === 'tool.completed' && event.toolName === 'sleep')
          wakeReasons.push(event.data);
        if (event.type === 'tool.failed' && event.toolName === 'whiteboard')
          boardErrors.push({ callId: event.callId, code: event.code });
        if (event.type === 'tool.completed' && event.toolName === 'whiteboard')
          boardEventData.push(event.data);
      }
      expect((await execution.result()).status).toBe('completed');
      expect(boardErrors).toEqual([
        { callId: 'invalid-board-read', code: 'WHITEBOARD_INPUT_INVALID' }
      ]);
      expect(invokeBoard.mock.calls).toEqual([['worker', { action: 'read' }]]);
      expect(boardEventData).toEqual([
        {
          whiteboardOperation: {
            action: 'read',
            boardAgentId: 'worker',
            boardRevision: 0,
            entryCount: 0
          }
        }
      ]);
      expect(wakeReasons).toEqual([
        expect.objectContaining({ wakeReason: 'context_update' }),
        expect.objectContaining({ wakeReason: 'context_update' })
      ]);
      expect(requests).toHaveLength(3);
      const guidance = requests[0]!.messages.find(
        (message) => message.contextualBlock?.id === 'mar.node.orchestration'
      )?.content;
      expect(guidance?.match(/^(?:# Orchestration|## .+)$/gm)).toEqual([
        '# Orchestration',
        '## Delegation and coordination',
        '## Workspace collaboration',
        '## Workspace management',
        '## Whiteboard'
      ]);
      const whiteboardGuidance = guidance?.split('## Whiteboard\n\n')[1];
      expect(whiteboardGuidance).toContain(
        'Starting or messaging an Agent does not create a new follow.'
      );
      expect(whiteboardGuidance).toContain('Use leave when you no longer need to follow the board');
      expect(whiteboardGuidance).toContain('An existing follow can resume after an interruption.');
      expect(whiteboardGuidance).toContain('not whether you still follow the board or can edit it');
      const whiteboardTool = requests[0]!.tools.find(({ name }) => name === 'whiteboard');
      expect(whiteboardTool?.description).toContain('without changing your follow or write access');
      expect(whiteboardTool?.description).toContain(
        'Leave cancels your follow without deleting board contents'
      );
      expect(whiteboardTool?.inputSchema).toMatchObject({
        properties: {
          boardAgentId: {
            description:
              'The Agent ID of the board owner. Required for join and update. For read, omit to read your own board.'
          },
          ops: { description: 'Required for update only. Operations run in the order listed.' }
        }
      });
      expect(blocks(requests[0]!).at(-1)?.content).toContain('INITIAL_SHARED_DECISION');
      expect(blocks(requests[0]!).at(-1)?.content).toContain('UNCHANGED_SHARED_ENTRY');
      expect(blocks(requests[0]!).at(-1)?.content).toContain('"kind":"snapshot"');
      expect(blocks(requests[0]!).at(-1)?.content).not.toContain('lastChange');
      expect(blocks(requests[1]!).slice(0, -1)).toEqual(blocks(requests[0]!));
      expect(blocks(requests[1]!).at(-1)?.content).toContain(
        'apply only these changes to this board at baseRevision; keep all other entries'
      );
      expect(blocks(requests[1]!).at(-1)?.content).not.toContain(
        'It replaces only earlier versions'
      );
      expect(blocks(requests[1]!).at(-1)?.content).not.toContain('UNCHANGED_SHARED_ENTRY');
      expect(blocks(requests[1]!).at(-1)?.content).toContain('REVISED_SHARED_DECISION');
      expect(blocks(requests[1]!).at(-1)?.content).toContain('"baseRevision":1');
      expect(blocks(requests[1]!).at(-1)?.content).toContain(
        '"lastChange":{"actorAgentId":"owner","summary":"update: 1"}'
      );
      expect(blocks(requests[2]!).at(-1)?.contextualBlock).toMatchObject({
        authority: 'context',
        operation: 'replace'
      });
      expect(blocks(requests[2]!).at(-1)?.content).toContain(
        '"upsertedEntries":[],"removedEntryIds":["w1","w2"],"lastChange":{"actorAgentId":"owner","summary":"clear: 1"}'
      );
      expect(blocks(requests[1]!).at(-1)?.content).not.toContain('recentChanges');

      edit([{ op: 'add', content: 'SHARED_BEFORE_DETACH' }]);
      expect((await session.run({ prompt: 'Continue while shared' }).result()).status).toBe(
        'completed'
      );
      const lastSharedRequest = requests[3]!;
      expect(blocks(lastSharedRequest).at(-1)?.content).toContain('SHARED_BEFORE_DETACH');
      const wakeOnDetach = vi.fn();
      const unsubscribe = context.wake!.subscribe(wakeOnDetach);
      runs.delete('owner');
      orchestration.release('owner', 'workspace');
      unsubscribe();
      expect(board.isDetached('worker')).toBe(true);
      expect(context.wake!.pending()).toBe(false);
      expect(wakeOnDetach).not.toHaveBeenCalled();
      expect(requests).toHaveLength(4);
      board.update('worker', {
        expectedBoardId: 'worker',
        ops: [{ op: 'add', content: 'OWN_AFTER_DETACH' }]
      });
      expect((await session.run({ prompt: 'Continue independently' }).result()).status).toBe(
        'completed'
      );
      expect(requests).toHaveLength(6);
      for (const request of requests.slice(4))
        expect(blocks(request)).toEqual(blocks(lastSharedRequest));
      const own = (request: ModelRequest) =>
        request.messages.filter(
          ({ contextualBlock }) => contextualBlock?.id === 'request:mar.node.whiteboard.own'
        );
      expect(own(requests[0]!).at(-1)?.content).toContain('your Agent ID: "worker"');
      expect(own(requests[4]!).at(-1)?.content).toContain('OWN_AFTER_DETACH');
      const detachedReceipt = requests[5]!.messages.find(
        (message) => message.role === 'tool' && message.callId === 'edit-after-detach'
      );
      expect(detachedReceipt).toMatchObject({
        isError: true,
        content: expect.stringContaining(
          'You still follow this whiteboard, but you cannot edit it right now.'
        )
      });
      expect(detachedReceipt?.content).not.toMatch(/agent_send|join using/);

      expect(
        (await session.run({ prompt: 'Read, join, then stop following another board' }).result())
          .status
      ).toBe('completed');
      expect(requests).toHaveLength(10);
      expect(blocks(requests[7]!)).toEqual(blocks(lastSharedRequest));
      const joined = blocks(requests[8]!).at(-1);
      expect(joined?.contextualBlock?.operation).toBe('replace');
      expect(joined?.content).toContain('full snapshot (use as the new baseline for this block)');
      expect(joined?.content).toContain(
        '{"kind":"snapshot","boardAgentId":"other","boardRevision":0,"entries":[]}'
      );
      expect(
        requests[8]!.messages.find(
          (message) => message.callId === 'join-other' && message.role === 'tool'
        )?.content
      ).toBe('{"boardAgentId":"other","changed":true}');
      expect(own(requests[8]!)).toEqual(own(requests[4]!));
      expect(blocks(requests[9]!)).toEqual(blocks(requests[8]!));
      expect(own(requests[9]!)).toEqual(own(requests[8]!));
      expect(board.capture('worker', []).views.map(({ role }) => role)).toEqual(['own']);
      expect(
        requests[9]!.messages.find(
          (message) => message.callId === 'leave-other' && message.role === 'tool'
        )
      ).toMatchObject({
        isError: false,
        content: expect.stringContaining('"changed":true')
      });
      expect(
        requests[7]!.messages.find(
          (message) => message.callId === 'read-other' && message.role === 'tool'
        )
      ).toMatchObject({
        isError: false,
        content: expect.stringContaining('"boardAgentId":"other","boardRevision":0,"entries":[]')
      });

      for (let index = 1; index < requests.length; index++) {
        const prior = requests[index - 1]!;
        const current = requests[index]!;
        expect(current.messages.slice(0, prior.messages.length)).toEqual(prior.messages);
        expect(current.system).toEqual(prior.system);
        expect(current.tools).toEqual(prior.tools);
      }

      expect((await session.compact().result()).status).toBe('completed');
      expect((await session.run({ prompt: 'Continue after compaction' }).result()).status).toBe(
        'completed'
      );
      const rebuilt = requests.at(-1)!;
      expect(blocks(rebuilt)).toEqual([]);
      expect(own(rebuilt)).toHaveLength(1);
      expect(own(rebuilt)[0]?.content).toContain('"kind":"snapshot"');
      expect(own(rebuilt)[0]?.content).toContain('OWN_AFTER_DETACH');
    } finally {
      await agent.dispose();
      database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it.each([false, true])(
    'allows parallel reads while publishing resolved wait titles and replaying history (nested=%s)',
    async (nested) => {
      const directory = await mkdtemp(join(tmpdir(), 'mar-network-wait-titles-'));
      await writeFile(join(directory, 'input.txt'), 'NETWORK_PARALLEL_READ_OK\n');
      const network = new AgentNetworkObservations();
      const observer = network.attach('parent');
      const children = ['a', 'b'].map(
        (id, index) =>
          ({
            id,
            parentSessionId: 'parent',
            customTitle: index ? null : 'First task',
            runnerTitle: index ? 'Second task' : null,
            createdAt: index
          }) as NodeAgentSession
      );
      let completed = false;
      const service = new AgentNetworkService({
        observations: network,
        target: async (_actor, id) => children.find((session) => session.id === id)!,
        authorize: async () => {},
        validateSend: async () => {},
        observe: () => {},
        freezeExecution: (session) => ({
          agentId: session.id,
          runId: `run-${session.id}`,
          executionId: `exec-${session.id}`,
          read: () => ({ status: completed && session.id === 'a' ? 'SUCCEEDED' : 'RUNNING' })
        })
      } satisfies Partial<
        ConstructorParameters<typeof AgentNetworkService>[0]
      > as unknown as ConstructorParameters<typeof AgentNetworkService>[0]);
      const configuration: AgentModelConfiguration = {
        id: 'fixture',
        name: 'Fixture',
        protocol: 'OPENAI_RESPONSES',
        baseUrl: 'https://example.test',
        apiKey: new SecretValue('fixture-secret'),
        modelId: 'fixture',
        contextWindowTokens: 200000,
        maxOutputTokens: 4096,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: [],
        titleGeneration: false,
        codeMode: nested,
        hostedWebSearch: false,
        responsesPreviousResponseId: false,
        enabled: true
      };
      let requests = 0;
      const agent = await createAgentWithAdapter(
        {
          mode: 'node',
          host: new LocalAgentHost({
            mode: 'node',
            homeDirectory: directory,
            workspace: directory
          }),
          models: [configuration],
          extensions: [
            orchestrationExtension(
              (_execution, action, input, context, onResolved) =>
                invokeAgentNetwork(
                  service,
                  { sessionId: 'parent' },
                  action,
                  input,
                  context,
                  undefined,
                  onResolved
                ),
              () => 'execution'
            )
          ]
        },
        () => ({
          configuration,
          async *start(): AsyncIterable<ModelEvent> {
            if (requests++ === 0) {
              const input = { agentIds: ['a', 'b'], mode: 'any', waitMs: 30000 };
              yield {
                type: 'client_tool.call',
                callId: 'wait-call',
                name: nested ? 'run_code' : 'agent_wait',
                arguments: nested
                  ? {
                      code: `await Promise.all([tools.agent_wait(${JSON.stringify(input)}), tools.read({reads:[{path:"input.txt"}]})]);`
                    }
                  : input
              };
              if (!nested)
                yield {
                  type: 'client_tool.call',
                  callId: 'read-call',
                  name: 'read',
                  arguments: { reads: [{ path: 'input.txt' }] }
                };
              yield { type: 'completed', reason: 'tool_use' };
            } else {
              yield { type: 'text.completed', itemId: 'answer', text: 'done' };
              yield { type: 'completed', reason: 'completed' };
            }
          }
        })
      );
      try {
        const session = await agent.createSession({ workspace: directory });
        const run = session.run({ prompt: 'wait for both' });
        const normalizer = new MarAgentConversationNormalizer();
        const targets = [
          expect.objectContaining({ agentId: 'a', sessionId: 'a', title: 'First task' }),
          expect.objectContaining({ agentId: 'b', sessionId: 'b', title: 'Second task' })
        ];
        const completedTargets = [
          expect.objectContaining({
            agentId: 'a',
            sessionId: 'a',
            title: 'First task',
            status: 'SUCCEEDED'
          }),
          expect.objectContaining({
            agentId: 'b',
            sessionId: 'b',
            title: 'Second task',
            status: 'RUNNING'
          })
        ];
        let running = false;
        let finished = false;
        let readCompleted = false;
        for await (const event of run) {
          const items = normalizer.normalize(event);
          if (event.type === 'tool.updated' && event.toolName === 'agent_wait') {
            running = true;
            expect(completed).toBe(false);
            expect(items[0]).toMatchObject({
              status: 'IN_PROGRESS',
              payload: { agentOperation: { targets } }
            });
            const history = await agent.sessionHistory(session.id);
            const projected = projectMarAgentHistory(
              {
                id: session.id,
                modelId: null,
                effort: null,
                access: null
              } as unknown as NodeAgentSession,
              history.entries
            );
            expect(projected.flatMap((turn) => turn.items)).toContainEqual(
              expect.objectContaining({
                status: 'IN_PROGRESS',
                payload: expect.objectContaining({
                  agentOperation: expect.objectContaining({ targets })
                })
              })
            );
          }
          if (event.type === 'tool.completed' && event.toolName === 'read') {
            expect(completed).toBe(false);
            readCompleted = true;
          }
          if (running && readCompleted && !completed) {
            completed = true;
            network.publishChild({
              parentId: 'parent',
              childId: 'a',
              runId: 'run-a',
              executionId: 'exec-a',
              kind: 'terminal',
              value: 'SUCCEEDED'
            });
          }
          if (event.type === 'tool.completed' && event.toolName === 'agent_wait') {
            finished = true;
            expect(items[0]).toMatchObject({
              status: 'COMPLETED',
              payload: {
                agentOperation: {
                  targets: completedTargets,
                  detail: { wait: { mode: 'any', waitFor: 'completion', waitMs: 30000 } }
                }
              }
            });
          }
        }
        expect({ running, finished, readCompleted }).toEqual({
          running: true,
          finished: true,
          readCompleted: true
        });
        expect(await run.result()).toMatchObject({ status: 'completed' });
        const history = await agent.sessionHistory(session.id);
        const projected = projectMarAgentHistory(
          {
            id: session.id,
            modelId: null,
            effort: null,
            access: null
          } as unknown as NodeAgentSession,
          history.entries
        );
        expect(projected.flatMap((turn) => turn.items)).toContainEqual(
          expect.objectContaining({
            status: 'COMPLETED',
            payload: expect.objectContaining({
              agentOperation: expect.objectContaining({ targets: completedTargets })
            })
          })
        );
      } finally {
        observer.close();
        await agent.dispose();
        await rm(directory, { recursive: true, force: true });
      }
    }
  );
  it.each(['send', 'wait'] as const)(
    'repairs automatic direct-child observations through %s but never for non-children',
    async (operation) => {
      const directory = await mkdtemp(join(tmpdir(), 'mar-network-parent-observation-'));
      const database = new NodeDatabase(':memory:', 'network-parent-observation');
      const workspace = database.saveWorkspace({
        path: directory,
        kind: 'DIRECTORY',
        gitSummary: null
      });
      const connector = new NodeConnector({
        reconnect: false,
        database,
        fakeRunner: new FakeRunner(),
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: process.version,
          codex: { available: true, version: 'codex-cli 0.147.0' },
          claudeCode: { available: false }
        }
      });
      const core = connector as unknown as {
        runtime: NodeRuntimeState;
        agentNetworkService: AgentNetworkService;
        agentNetworkObservations: AgentNetworkObservations;
      };
      const create = (id: string, parentSessionId?: string) => {
        const session = core.runtime.createAgentSession({
          workspaceId: workspace.id,
          runner: 'codex',
          cwd: directory,
          externalSessionId: id,
          modelId: 'gpt-5.3-codex',
          effort: 'medium',
          nativeControl: 'MAR_MANAGED',
          ...(parentSessionId ? { parentSessionId } : {})
        });
        const run = core.runtime.createMessageRun({
          sessionId: session.id,
          clientMessageId: id,
          content: 'work',
          initiatedByUserId: 7
        }).run;
        const execution = core.runtime.createExecution(run.id);
        core.runtime.transitionRun(run.id, 'RUNNING');
        return { session, run, execution };
      };
      try {
        const parent = create('parent');
        const child = create('child', parent.session.id);
        const unrelated = create('unrelated');
        const actor = {
          sessionId: parent.session.id,
          runId: parent.run.id,
          executionId: parent.execution.id,
          requestUserId: 7
        };
        const act = (agentId: string) =>
          operation === 'send'
            ? core.agentNetworkService.send(actor, { agentId, goal: { clear: true } })
            : core.agentNetworkService.wait(actor, { agentId, waitMs: 0 });
        expect(core.agentNetworkObservations.get(parent.session.id)).toBeUndefined();
        await act(child.session.id);
        const observations = core.agentNetworkObservations.get(parent.session.id);
        expect(observations).toBeDefined();
        core.agentNetworkObservations.publishChild({
          parentId: parent.session.id,
          childId: child.session.id,
          runId: child.run.id,
          executionId: child.execution.id,
          kind: 'message',
          value: 'child update after repair'
        });
        expect((await observations!.collect(new AbortController().signal))[0]?.content).toContain(
          'child update after repair'
        );
        observations!.close();
        await act(unrelated.session.id);
        expect(core.agentNetworkObservations.get(parent.session.id)).toBeUndefined();
      } finally {
        await connector.stop();
        await rm(directory, { recursive: true, force: true });
      }
    }
  );
  it('admits an escaped Node observation through the real Core context provider', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-network-context-budget-'));
    const network = new AgentNetworkObservations();
    const observer = network.attach('parent');
    const configuration: AgentModelConfiguration = {
      id: 'fixture',
      name: 'Fixture',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://example.test',
      apiKey: new SecretValue('fixture'),
      modelId: 'fixture',
      contextWindowTokens: 200000,
      maxOutputTokens: 4096,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: [],
      titleGeneration: false,
      codeMode: false,
      hostedWebSearch: false,
      responsesPreviousResponseId: false,
      enabled: true
    };
    const requests: ModelRequest[] = [];
    const agent = await createAgentWithAdapter(
      {
        mode: 'node',
        host: new LocalAgentHost({ mode: 'node', homeDirectory: directory, workspace: directory }),
        models: [configuration],
        extensions: [
          {
            id: 'network-observer-test',
            apiVersion: '1.0',
            attachSession(context) {
              context.services.provide(SESSION_CONTEXT_PROVIDER, observer);
            }
          }
        ]
      },
      () => ({
        configuration,
        async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
          requests.push(request);
          yield { type: 'text.completed', itemId: 'answer', text: 'done' };
          yield { type: 'completed', reason: 'completed' };
        }
      })
    );
    try {
      const session = await agent.createSession({ workspace: directory });
      const identity = {
        parentId: 'parent',
        childId: 'child',
        runId: 'run',
        executionId: 'execution'
      };
      network.publish({ ...identity, kind: 'message', value: 'Blocker: choose A or B' });
      network.publish({ ...identity, kind: 'message', value: 'Waiting for guidance' });
      network.publish({
        ...identity,
        kind: 'message',
        value: '<'.repeat(8192),
        final: true,
        turnId: 'turn'
      });
      network.publish({ ...identity, kind: 'terminal', value: 'SUCCEEDED' });
      expect((await session.run({ prompt: 'continue' }).result()).status).toBe('completed');
      const update = requests[0]!.messages.find((message) =>
        message.content.includes('<mar_subagent_update>')
      );
      expect(update).toBeDefined();
      expect(Buffer.byteLength(update!.content)).toBeLessThanOrEqual(32768);
      expect(update!.content).toContain('"summaryTruncated":true');
      expect(update!.content).toContain('Blocker: choose A or B');
      expect(update!.content).toContain('Waiting for guidance');
      expect(observer.capture('child')).toBeUndefined();
    } finally {
      observer.close();
      await agent.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

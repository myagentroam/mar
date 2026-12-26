import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase } from '../../src/database.js';
import * as executionPaths from '../../src/workspace/path-access.js';
import { FakeRunner } from '../../src/fake-runner.js';
import type { NodeRuntimeState } from '../../src/runtime-state.js';
import { AgentNetworkService } from '../../src/orchestration/agent-network/agent-network-service.js';
import type { NodeAgentSession } from '../../src/session/contracts.js';
import { projectMarAgentHistory } from '../../src/runner/mar-agent/history-projection.js';
import {
  agentNetworkExecutionCommand,
  agentNetworkInvoke
} from '../../src/orchestration/agent-network/agent-network-invoke.js';
import type { ContinuousRunCoordinator } from '../../src/service/continuous-run-coordinator.js';
import { type ExtensionOperationContext } from '@myagentroam/agent/extensions';
import { orchestrationExtension } from '../../src/orchestration/orchestration-extension.js';
import { MarAgentConversationNormalizer } from '../../src/runner/mar-agent/conversation-normalizer.js';
import {
  AgentNetworkObservations,
  agentObservationFromRunEvent
} from '../../src/orchestration/agent-network/agent-network-observations.js';
import { waitForAgentTargets } from '../../src/orchestration/agent-network/agent-network-wait.js';
import { NodeRequestService } from '../../src/service/node-request-service.js';
import { createEnvelope } from '@myagentroam/protocol';
import { LocalAgentHost } from '../../../mar-agent/dist/host.js';
import { SecretValue, type AgentModelConfiguration } from '../../../mar-agent/dist/index.js';
import { createAgentWithAdapter } from '../../../mar-agent/dist/sdk/agent.js';
import type { ModelEvent, ModelRequest } from '../../../mar-agent/dist/model/contracts.js';

describe('Node Agent Network owner integration', () => {
  it('projects real MAR final text and apply_patch changes through the Node wait owner', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-network-result-'));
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
      codeMode: false,
      hostedWebSearch: false,
      responsesPreviousResponseId: false,
      enabled: true
    };
    let requests = 0;
    const agent = await createAgentWithAdapter(
      {
        mode: 'node',
        host: new LocalAgentHost({ mode: 'node', homeDirectory: directory, workspace: directory }),
        models: [configuration]
      },
      () => ({
        configuration,
        async *start(): AsyncIterable<ModelEvent> {
          if (requests++ === 0) {
            yield {
              type: 'client_tool.call',
              callId: 'patch',
              name: 'apply_patch',
              arguments: {
                input: '*** Begin Patch\n*** Add File: changed.txt\n+content\n*** End Patch'
              }
            };
            yield { type: 'completed', reason: 'tool_use' };
          } else {
            yield { type: 'text.completed', itemId: 'answer', text: 'Finished child work.' };
            yield { type: 'completed', reason: 'completed' };
          }
        }
      })
    );
    try {
      const session = await agent.createSession({ workspace: directory });
      const execution = session.run({ prompt: 'make a file' });
      const normalizer = new MarAgentConversationNormalizer();
      const network = new AgentNetworkObservations();
      const parent = network.attach('parent');
      const identity = {
        parentId: 'parent',
        childId: session.id,
        runId: 'run',
        executionId: 'execution'
      };
      for await (const event of execution)
        for (const item of normalizer.normalize(event)) {
          const observation = agentObservationFromRunEvent({
            eventType: 'conversation.item',
            payload: item,
            terminalStatus: undefined
          });
          if (observation) network.publish({ ...identity, ...observation });
        }
      expect(await execution.result()).toMatchObject({ status: 'completed' });
      network.publish({ ...identity, kind: 'terminal', value: 'SUCCEEDED' });
      const result = await waitForAgentTargets({
        targets: [
          {
            agentId: session.id,
            runId: 'run',
            executionId: 'execution',
            read: () => ({ status: 'SUCCEEDED' })
          }
        ],
        observations: parent,
        waitMs: 1,
        single: true
      });
      expect(result).toMatchObject({
        status: 'SUCCEEDED',
        summary: 'Finished child work.',
        changedFiles: [expect.stringContaining('changed.txt')]
      });
      expect(await readFile(join(directory, 'changed.txt'), 'utf8')).toBe('content\n');
      parent.close();
    } finally {
      await agent.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it.each([
    {
      action: 'start' as const,
      nested: false,
      operation: 'START',
      input: {
        title: 'Text task',
        content: 'Review the task details',
        goal: { objective: 'Finish the task' }
      }
    },
    {
      action: 'start' as const,
      nested: true,
      input: {
        title: 'Nested text task',
        content: 'Review the nested task details',
        goal: { objective: 'Finish the nested task' }
      }
    },
    {
      action: 'send' as const,
      nested: false,
      operation: 'MESSAGE',
      input: { agentId: 'child', approval: { approvalId: 'approval-1', decision: 'approve' } }
    },
    {
      action: 'stop' as const,
      nested: false,
      operation: 'CANCEL',
      input: { agentId: 'child' }
    },
    {
      action: 'send' as const,
      nested: true,
      input: { agentId: 'child', delivery: 'STEER', content: 'Review now' }
    }
  ])(
    'preserves SDK $action input (nested=$nested) while keeping private results out of public history',
    async ({ action, input, nested }) => {
      const directory = await mkdtemp(join(tmpdir(), 'mar-network-public-event-'));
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
      const invoke = vi.fn(async () => ({ agentId: 'child', privateField: 'secret-result' }));
      const agent = await createAgentWithAdapter(
        {
          mode: 'node',
          host: new LocalAgentHost({
            mode: 'node',
            homeDirectory: directory,
            workspace: directory
          }),
          models: [configuration],
          extensions: [orchestrationExtension(invoke, () => 'execution')]
        },
        () => ({
          configuration,
          async *start(): AsyncIterable<ModelEvent> {
            if (requests++ === 0) {
              yield {
                type: 'client_tool.call',
                callId: 'call',
                name: nested ? 'run_code' : `agent_${action}`,
                arguments: nested ? `await tools.agent_${action}(${JSON.stringify(input)});` : input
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
        const run = session.run({ prompt: 'test public projection' });
        const normalizer = new MarAgentConversationNormalizer();
        const events = [];
        const items = [];
        for await (const event of run) {
          events.push(event);
          items.push(...normalizer.normalize(event));
        }
        expect(await run.result()).toMatchObject({ status: 'completed' });
        expect(invoke).toHaveBeenCalledWith(
          'execution',
          action,
          'delivery' in input
            ? { agentId: input.agentId, content: input.content, deliveryIntent: 'REPLACE_CURRENT' }
            : input,
          expect.anything(),
          expect.any(Function)
        );
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'tool.started',
            toolName: `agent_${action}`,
            input
          })
        );
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'tool.completed',
            toolName: `agent_${action}`,
            data: expect.objectContaining({
              agentOperation: expect.objectContaining({
                action: action.toUpperCase(),
                ...('title' in input && 'content' in input
                  ? { detail: { title: input.title, message: input.content } }
                  : 'content' in input
                    ? { detail: { message: input.content } }
                    : {}),
                targets: [
                  expect.objectContaining({
                    agentId: 'child',
                    sessionId: 'child',
                    ...('title' in input ? { title: input.title } : {})
                  })
                ]
              })
            }),
            summary: '{}'
          })
        );
        expect(items).toContainEqual(
          expect.objectContaining({
            status: 'COMPLETED',
            payload: expect.objectContaining({
              inputSummary: JSON.stringify(input),
              agentOperation: expect.objectContaining({
                action: action.toUpperCase(),
                targets: [expect.objectContaining({ agentId: 'child', sessionId: 'child' })]
              })
            })
          })
        );
        expect(
          items.filter((item) => item.status === 'COMPLETED' && item.payload.agentOperation)
        ).toHaveLength(1);
        expect(items).toContainEqual(
          expect.objectContaining({
            kind: 'assistant_message',
            status: 'COMPLETED',
            payload: expect.objectContaining({ text: 'done', phase: 'final_answer' })
          })
        );
        const network = new AgentNetworkObservations();
        const parent = network.attach('parent');
        const identity = {
          parentId: 'parent',
          childId: session.id,
          runId: 'run',
          executionId: 'execution'
        };
        for (const item of items) {
          const observation = agentObservationFromRunEvent({
            eventType: 'conversation.item',
            payload: item,
            terminalStatus: undefined
          });
          if (observation) network.publish({ ...identity, ...observation });
        }
        network.publish({ ...identity, kind: 'terminal', value: 'SUCCEEDED' });
        expect(parent.capture(session.id)?.result).toMatchObject({ summary: 'done' });
        parent.close();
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
            kind: 'tool_call',
            status: 'COMPLETED',
            payload: expect.objectContaining({
              toolName: `agent_${action}`,
              inputSummary: JSON.stringify(input)
            })
          })
        );
        expect(JSON.stringify({ events, items, history, projected })).not.toMatch(
          /secret-result|fixture-secret/
        );
      } finally {
        await agent.dispose();
        await rm(directory, { recursive: true, force: true });
      }
    }
  );
  it('retains rejected tool input without invoking Node or exposing private configuration', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-network-invalid-event-'));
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
      codeMode: false,
      hostedWebSearch: false,
      responsesPreviousResponseId: false,
      enabled: true
    };
    const input = {
      attachments: [{ name: 42, mime: 'image/png', dataBase64: 'invalid-image-data' }],
      extra: 'unknown-input-field'
    };
    let requests = 0;
    const invoke = vi.fn();
    const agent = await createAgentWithAdapter(
      {
        mode: 'node',
        host: new LocalAgentHost({ mode: 'node', homeDirectory: directory, workspace: directory }),
        models: [configuration],
        extensions: [orchestrationExtension(invoke, () => 'execution')]
      },
      () => ({
        configuration,
        async *start(): AsyncIterable<ModelEvent> {
          if (requests++ === 0) {
            yield {
              type: 'client_tool.call',
              callId: 'call',
              name: 'agent_start',
              arguments: input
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
      const run = session.run({ prompt: 'test invalid projection' });
      const normalizer = new MarAgentConversationNormalizer();
      const events = [];
      const items = [];
      for await (const event of run) {
        events.push(event);
        items.push(...normalizer.normalize(event));
      }
      expect(await run.result()).toMatchObject({ status: 'completed' });
      expect(invoke).not.toHaveBeenCalled();
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'tool.failed',
          toolName: 'agent_start',
          code: 'MAR_AGENT_TOOL_INPUT_INVALID'
        })
      );
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'tool.started', toolName: 'agent_start', input })
      );
      expect(items).toContainEqual(
        expect.objectContaining({
          kind: 'tool_call',
          status: 'FAILED',
          payload: expect.objectContaining({ inputSummary: JSON.stringify(input) })
        })
      );
      expect(
        JSON.stringify({ events, items, history: await agent.sessionHistory(session.id) })
      ).not.toContain('fixture-secret');
    } finally {
      await agent.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('allows all six native operations in the live cell and executes a programmatic call', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-network-catalog-'));
    const names = [
      'agent_start',
      'agent_send',
      'agent_wait',
      'agent_stop',
      'agent_list',
      'agent_view'
    ];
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
      codeMode: true,
      hostedWebSearch: false,
      responsesPreviousResponseId: false,
      enabled: true
    };
    const requests: ModelRequest[] = [];
    const invoke = vi.fn(
      async (_executionId: string, action: string, input: Record<string, unknown>) =>
        action === 'start' ? { agentId: 'programmatic-child', title: input.title } : {}
    );
    const agent = await createAgentWithAdapter(
      {
        mode: 'node',
        host: new LocalAgentHost({ mode: 'node', homeDirectory: directory, workspace: directory }),
        models: [configuration],
        extensions: [orchestrationExtension(invoke, () => 'execution')]
      },
      () => ({
        configuration,
        async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
          requests.push(request);
          if (requests.length === 1) {
            yield {
              type: 'client_tool.call',
              callId: 'network-cell',
              name: 'run_code',
              arguments: {
                code: "const child=await tools.agent_start({title:'Cell child',content:'work'}); await tools.agent_list({}); observe.text(JSON.stringify({child:child.data.agentId,eligible:Object.keys(tools).filter((name)=>name.startsWith('agent_')),read:Object.hasOwn(tools,'read')}));"
              }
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
      const run = session.run({ prompt: 'inspect tools', permissionMode: 'full-access' });
      const events = (async () => {
        const all = [];
        for await (const event of run) all.push(event);
        return all;
      })();
      expect((await run.result()).status).toBe('completed');
      expect(
        requests[0]!.tools.map((tool) => tool.name).filter((name) => names.includes(name))
      ).toEqual([]);
      const completed = (await events).find(
        (event) => event.type === 'tool.completed' && event.toolName === 'run_code'
      );
      if (completed?.type !== 'tool.completed') throw new Error('Missing cell result');
      const cell = JSON.parse(completed.summary) as { observations: Array<{ value: string }> };
      const observed = JSON.parse(cell.observations[0]!.value);
      expect(observed.child).toBe('programmatic-child');
      expect(invoke).toHaveBeenCalledWith(
        'execution',
        'start',
        expect.objectContaining({ title: 'Cell child', content: 'work' }),
        expect.anything(),
        expect.any(Function)
      );
      expect(observed.eligible).toEqual(expect.arrayContaining(names));
      expect(observed.read).toBe(true);
    } finally {
      await agent.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it.each([false, true])('binds native actors (promoted: %s)', async (promoted) => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-network-actor-'));
    const database = new NodeDatabase(':memory:', 'network-actor');
    const workspace = database.saveWorkspace({
      path: directory,
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      fakeRunner: new FakeRunner(),
      fakeScript: () => [{ type: 'long-running' }] as const,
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
      continuousRunCoordinator: ContinuousRunCoordinator<unknown>;
      agentNetworkService: AgentNetworkService;
      agentNetworkObservations: AgentNetworkObservations;
      externalSessionResumeService: import('../../src/service/external-session-resume-service.js').ExternalSessionResumeService;
      sessionIdentityService: import('../../src/session/session-identity-service.js').SessionIdentityService;
      sessionMessageService: {
        operations(): Record<string, (input: Record<string, unknown>) => Promise<unknown>>;
      };
    };
    let parent = core.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: workspace.path,
      externalSessionId: 'actor-parent',
      modelId: 'gpt-5.3-codex',
      effort: 'medium',
      nativeControl: 'MAR_MANAGED'
    });
    let observer = core.agentNetworkObservations.attach(parent.id);
    try {
      await core.sessionMessageService.operations()['session.message']!({
        sessionId: parent.id,
        content: 'parent',
        clientMessageId: 'parent-first',
        personalInstructions: {
          common: 'Shared rule'.repeat(1200),
          codex: 'Runner rule'.repeat(1200)
        },
        __requestUserId: 7
      });
      const run = core.runtime.activeSessionRun(parent.id)!;
      await vi.waitFor(() => expect(core.runtime.currentExecutionId(run.id)).toBeTruthy());
      const executionId = core.runtime.currentExecutionId(run.id)!;
      const callerSessionId = parent.id;
      const invoke = agentNetworkInvoke({
        sessionId: callerSessionId,
        runtime: core.runtime,
        coordinator: core.continuousRunCoordinator,
        service: core.agentNetworkService
      });
      if (promoted) {
        const bootstrapId = parent.id;
        core.sessionIdentityService.promote(bootstrapId, 'promoted-actor-parent');
        core.agentNetworkObservations.promote(bootstrapId, 'promoted-actor-parent');
        parent = core.runtime.getAgentSessionById(bootstrapId)!;
        expect(parent.id).toBe('promoted-actor-parent');
        expect(core.continuousRunCoordinator.pending(executionId)?.sessionId).toBe(parent.id);
      }
      const context = { signal: new AbortController().signal } as ExtensionOperationContext;
      await expect(invoke(executionId, 'list', {}, context)).resolves.toMatchObject({
        currentAgentId: parent.id,
        sessions: [{ id: parent.id, parentSessionId: null, status: 'RUNNING' }],
        truncated: false
      });
      const viewed = await invoke(executionId, 'view', { agentId: parent.id }, context);
      expect(viewed).toMatchObject({
        session: { id: parent.id, status: 'RUNNING', recentTools: expect.any(Array) },
        goal: null
      });
      expect(Object.keys(viewed as object).sort()).toEqual(['goal', 'session']);
      await expect(
        invoke(executionId, 'view', { agentId: parent.id, includeHistory: true }, context)
      ).rejects.toMatchObject({ code: 'AGENT_VIEW_INVALID' });
      const abortedStart = new AbortController();
      const starting = invoke(executionId, 'start', { title: 'Child', content: 'must not start' }, {
        signal: abortedStart.signal
      } as ExtensionOperationContext);
      abortedStart.abort();
      await expect(starting).rejects.toThrow();
      expect(database.listChildSessionRecords(workspace.id, parent.id)).toEqual([]);
      const originalDirectory = executionPaths.resolveWorkspaceExecutionDirectory;
      let releaseDirectory!: () => void;
      let enteredDirectory!: () => void;
      const directoryGate = new Promise<void>((resolve) => {
        releaseDirectory = resolve;
      });
      const directoryEntered = new Promise<void>((resolve) => {
        enteredDirectory = resolve;
      });
      const directorySpy = vi
        .spyOn(executionPaths, 'resolveWorkspaceExecutionDirectory')
        .mockImplementationOnce(async (...args) => {
          const resolved = await originalDirectory(...args);
          enteredDirectory();
          await directoryGate;
          return resolved;
        });
      const ownerStartAbort = new AbortController();
      const ownerStart = invoke(
        executionId,
        'start',
        { title: 'Child', content: 'cancel during directory preparation' },
        { signal: ownerStartAbort.signal } as ExtensionOperationContext
      );
      await directoryEntered;
      ownerStartAbort.abort();
      releaseDirectory();
      await expect(ownerStart).rejects.toThrow();
      expect(database.listChildSessionRecords(workspace.id, parent.id)).toEqual([]);
      directorySpy.mockRestore();
      const created = (await invoke(
        executionId,
        'start',
        { title: 'Child', content: 'child' },
        context
      )) as { agentId: string };
      expect(core.runtime.getAgentSession(created.agentId)?.parentSessionId).toBe(parent.id);
      const instructionRun = core.runtime.activeSessionRun(created.agentId)!;
      await vi.waitFor(() =>
        expect(core.runtime.currentExecutionId(instructionRun.id)).toBeTruthy()
      );
      expect(
        core.continuousRunCoordinator.pending(core.runtime.currentExecutionId(instructionRun.id)!)
          ?.personalInstructions
      ).toBe('Shared rule'.repeat(1200) + '\n\n' + 'Runner rule'.repeat(1200));
      const messageOperations = vi.spyOn(core.sessionMessageService, 'operations');
      const abortedSend = new AbortController();
      const sending = invoke(
        executionId,
        'send',
        { agentId: created.agentId, content: 'must not send' },
        { signal: abortedSend.signal } as ExtensionOperationContext
      );
      abortedSend.abort();
      await expect(sending).rejects.toThrow();
      expect(messageOperations).not.toHaveBeenCalled();
      messageOperations.mockRestore();
      const originalResolve = core.externalSessionResumeService.acceptForMessage.bind(
        core.externalSessionResumeService
      );
      let releaseResolve!: () => void;
      let enteredResolve!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseResolve = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        enteredResolve = resolve;
      });
      const resolution = vi
        .spyOn(core.externalSessionResumeService, 'acceptForMessage')
        .mockImplementationOnce(async (sessionId) => {
          const resolved = await originalResolve(sessionId);
          enteredResolve();
          await gate;
          return resolved;
        });
      const ownerAbort = new AbortController();
      const ownerPending = invoke(
        executionId,
        'send',
        {
          agentId: created.agentId,
          content: 'cancel before owner acceptance',
          clientMessageId: 'cancel-before-accept'
        },
        { signal: ownerAbort.signal } as ExtensionOperationContext
      );
      await entered;
      ownerAbort.abort();
      releaseResolve();
      await expect(ownerPending).rejects.toThrow();
      expect(
        core.runtime.findMessageSubmission(created.agentId, 'cancel-before-accept')
      ).toBeUndefined();
      resolution.mockRestore();
      let releasePreparation!: () => void;
      let enteredPreparation!: () => void;
      const preparationGate = new Promise<void>((resolve) => {
        releasePreparation = resolve;
      });
      const preparationEntered = new Promise<void>((resolve) => {
        enteredPreparation = resolve;
      });
      const preparationSpy = vi
        .spyOn(executionPaths, 'resolveWorkspaceExecutionDirectory')
        .mockImplementationOnce(async (...args) => {
          const resolved = await originalDirectory(...args);
          enteredPreparation();
          await preparationGate;
          return resolved;
        });
      const afterAcceptAbort = new AbortController();
      const afterAccept = invoke(
        executionId,
        'send',
        {
          agentId: created.agentId,
          content: 'accepted before cancellation',
          clientMessageId: 'accepted-before-cancel',
          deliveryIntent: 'QUEUE'
        },
        { signal: afterAcceptAbort.signal } as ExtensionOperationContext
      );
      await preparationEntered;
      const acceptedSubmission = core.runtime.findMessageSubmission(
        created.agentId,
        'accepted-before-cancel'
      );
      expect(acceptedSubmission).toBeDefined();
      afterAcceptAbort.abort();
      releasePreparation();
      expect(await afterAccept).toMatchObject({ message: { status: 'accepted' } });
      expect(
        core.runtime.findMessageSubmission(created.agentId, 'accepted-before-cancel')
      ).toBeDefined();
      preparationSpy.mockRestore();
      const command = agentNetworkExecutionCommand({
        runtime: core.runtime,
        coordinator: core.continuousRunCoordinator,
        service: core.agentNetworkService,
        observations: core.agentNetworkObservations
      });
      const request = {
        workspaceId: workspace.id,
        action: 'list',
        input: {},
        __requestUserId: 7,
        __marctlCaller: { type: 'execution', sessionId: callerSessionId, executionId }
      };
      expect(await command(request)).toMatchObject({
        sessions: expect.arrayContaining([expect.objectContaining({ id: created.agentId })])
      });
      await expect(command({ ...request, __requestUserId: 8 })).rejects.toThrow(
        'MARCTL_EXECUTION_CREDENTIAL_INVALID'
      );
      await expect(command({ ...request, workspaceId: 'another' })).rejects.toThrow(
        'MARCTL_EXECUTION_CREDENTIAL_INVALID'
      );
      await expect(
        command({ ...request, __marctlCaller: { ...request.__marctlCaller, executionId: 'stale' } })
      ).rejects.toThrow('AGENT_ACTOR_NOT_ACTIVE');
      const terminal = {
        workspaceId: workspace.id,
        __requestUserId: 7,
        __marctlCaller: { type: 'terminal' },
        action: 'view',
        input: { agentId: parent.id }
      };
      expect(await command(terminal)).toMatchObject({ session: { id: parent.id } });
      await expect(command({ ...terminal, workspaceId: 'another' })).rejects.toThrow(
        'SESSION_NOT_FOUND'
      );
      await expect(
        command({ ...terminal, action: 'list', input: { scope: 'tree' } })
      ).rejects.toThrow('AGENT_TARGET_REQUIRED');
      expect(
        await command({
          ...terminal,
          action: 'list',
          input: { scope: 'active' }
        })
      ).toMatchObject({
        currentAgentId: null,
        sessions: expect.arrayContaining([expect.objectContaining({ id: parent.id })])
      });
      await expect(
        invoke('unknown-execution', 'send', { agentId: created.agentId, content: 'no' }, context)
      ).rejects.toThrow('AGENT_ACTOR_NOT_ACTIVE');
      const currentExecution = vi
        .spyOn(core.runtime, 'currentExecutionId')
        .mockReturnValueOnce('new-execution');
      await expect(
        invoke(executionId, 'send', { agentId: created.agentId, content: 'stale' }, context)
      ).rejects.toThrow('AGENT_ACTOR_NOT_ACTIVE');
      currentExecution.mockRestore();
      const snapshot = core.runtime.executionSnapshot(executionId)!;
      const executionSnapshot = vi
        .spyOn(core.runtime, 'executionSnapshot')
        .mockReturnValueOnce({ ...snapshot, status: 'SUCCEEDED' });
      await expect(
        invoke(executionId, 'send', { agentId: created.agentId, content: 'terminal' }, context)
      ).rejects.toThrow('AGENT_ACTOR_NOT_ACTIVE');
      executionSnapshot.mockRestore();
      const childRun = core.runtime.activeSessionRun(created.agentId)!;
      await vi.waitFor(() => expect(core.runtime.currentExecutionId(childRun.id)).toBeTruthy());
      const childExecutionId = core.runtime.currentExecutionId(childRun.id)!;
      await expect(invoke(childExecutionId, 'list', {}, context)).rejects.toThrow(
        'AGENT_ACTOR_NOT_ACTIVE'
      );
      const childInvoke = agentNetworkInvoke({
        sessionId: created.agentId,
        runtime: core.runtime,
        coordinator: core.continuousRunCoordinator,
        service: core.agentNetworkService
      });
      expect(observer.capture(created.agentId)).toBeUndefined();
      expect(
        await childInvoke(
          childExecutionId,
          'send',
          { agentId: parent.id, content: 'upward report' },
          context
        )
      ).toMatchObject({ agentId: parent.id, message: { status: 'accepted' } });
      expect(core.runtime.activeSessionRun(parent.id)?.id).toBe(run.id);
      expect(core.runtime.currentExecutionId(run.id)).toBe(executionId);
      expect(observer.wake.pending()).toBe(false);
      expect(
        core.runtime.sessionQueue(parent.id).itemIds.map((id) => core.runtime.getQueueItem(id))
      ).toContainEqual(
        expect.objectContaining({
          content: expect.stringContaining('upward report'),
          initiatedByUserId: 7
        })
      );
      expect(core.agentNetworkObservations.get(created.agentId)).toBeUndefined();
      observer.capture(created.agentId, childExecutionId)?.acknowledge();
      observer.close();
      expect(
        await childInvoke(
          childExecutionId,
          'send',
          { agentId: parent.id, content: 'cold report' },
          context
        )
      ).toMatchObject({ agentId: parent.id, message: { status: 'accepted' } });
      expect(core.agentNetworkObservations.get(parent.id)).toBeUndefined();
      expect(core.runtime.activeSessionRun(parent.id)?.id).toBe(run.id);
      observer = core.agentNetworkObservations.attach(parent.id);
      core.agentNetworkObservations.publishChild({
        parentId: parent.id,
        childId: created.agentId,
        runId: childRun.id,
        executionId: childExecutionId,
        kind: 'message',
        value: 'unread progress'
      });
      const abort = new AbortController();
      const cancelledWait = command({
        ...request,
        action: 'wait',
        input: { agentId: created.agentId, waitFor: 'completion', waitMs: 10_000 },
        __requestAbortSignal: abort.signal
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      abort.abort();
      await expect(cancelledWait).rejects.toThrow();
      expect(observer.capture(created.agentId, childExecutionId)?.updates).toContainEqual(
        expect.objectContaining({ kind: 'message', value: 'unread progress' })
      );
      expect(
        await invoke(executionId, 'stop', { agentId: created.agentId }, context)
      ).toMatchObject({ agentId: created.agentId, cancel: { status: 'accepted' } });
    } finally {
      observer.close();
      await connector.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('uses Server-prepared MAR resources for a non-MAR Execution through the Node request boundary', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-network-cross-runner-'));
    const database = new NodeDatabase(':memory:', 'network-cross-runner');
    const workspace = database.saveWorkspace({
      path: directory,
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      fakeRunner: new FakeRunner(),
      fakeScript: () => [{ type: 'long-running' }] as const,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: true, version: 'codex-cli 0.147.0' },
        claudeCode: { available: false },
        marAgent: { available: true }
      }
    });
    const core = connector as unknown as {
      runtime: NodeRuntimeState;
      continuousRunCoordinator: ContinuousRunCoordinator<unknown>;
      agentNetworkService: AgentNetworkService;
      runnerService: {
        operations(): Record<string, (input: Record<string, unknown>) => Promise<unknown>>;
      };
      sessionLifecycleService: {
        operations(): Record<string, (input: Record<string, unknown>) => Promise<unknown>>;
      };
      sessionMessageService: {
        operations(): Record<string, (input: Record<string, unknown>) => Promise<unknown>>;
      };
    };
    const parent = core.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: workspace.path,
      externalSessionId: 'cross-runner-parent',
      modelId: 'gpt-5.3-codex',
      effort: 'medium',
      nativeControl: 'MAR_MANAGED'
    });
    try {
      await core.sessionMessageService.operations()['session.message']!({
        sessionId: parent.id,
        content: 'parent',
        clientMessageId: 'cross-parent',
        __requestUserId: 7
      });
      core.runtime.updateSessionMetadata({ sessionId: parent.id, customTitle: '  Parent title  ' });
      const messageOperations = core.sessionMessageService.operations();
      const deliver = vi.fn(messageOperations['session.message']);
      vi.spyOn(core.sessionMessageService, 'operations').mockReturnValue({
        ...messageOperations,
        'session.message': deliver
      });
      const lifecycleOperations = core.sessionLifecycleService.operations();
      const start = vi.fn(lifecycleOperations['session.start']);
      vi.spyOn(core.sessionLifecycleService, 'operations').mockReturnValue({
        ...lifecycleOperations,
        'session.start': start
      });
      const run = core.runtime.activeSessionRun(parent.id)!;
      await vi.waitFor(() => expect(core.runtime.currentExecutionId(run.id)).toBeTruthy());
      const executionId = core.runtime.currentExecutionId(run.id)!;
      const caller = { type: 'execution' as const, sessionId: parent.id, executionId };
      const command = agentNetworkExecutionCommand({
        runtime: core.runtime,
        coordinator: core.continuousRunCoordinator,
        service: core.agentNetworkService
      });
      const responses: Array<{ result?: unknown; error?: unknown }> = [];
      const nodeRequest = new NodeRequestService({
        nodeId: () => 'node',
        databaseAvailable: () => true,
        resolveMarctlCaller: () => caller,
        authorizeMarctlOperation: async () => {},
        execute: async (_operation, data) => command(data),
        send: (_type, payload) => {
          responses.push(payload as { result?: unknown; error?: unknown });
        }
      });
      const model = {
        id: 'eligible',
        name: 'Eligible',
        protocol: 'OPENAI_RESPONSES',
        baseUrl: 'https://example.test',
        credential: { type: 'INLINE_API_KEY', value: 'fixture-only' },
        modelId: 'fixture',
        contextWindowTokens: 128000,
        maxOutputTokens: 8192,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: [],
        titleGeneration: false,
        codeMode: false,
        hostedWebSearch: false,
        enabled: true,
        conversationModel: true,
        subagentModel: true,
        sortOrder: 0
      };
      const { credential: _fixtureCredential, ...modelSummary } = model;
      await core.runnerService.operations()['runner.profiles.list']!({
        marAgentModels: [modelSummary]
      });
      await expect(
        command({
          workspaceId: workspace.id,
          action: 'start',
          input: {
            runner: 'mar-agent',
            modelId: 'eligible',
            title: 'Child',
            content: 'forged parent',
            parentSessionId: 'someone-else'
          },
          __requestUserId: 7,
          __marctlCaller: caller,
          __marctlExecutionResources: { marAgentModel: model, marAgentModels: [model] }
        })
      ).rejects.toThrow('AGENT_TARGET_NOT_AUTHORIZED');
      await expect(
        command({
          workspaceId: workspace.id,
          action: 'send',
          input: { agentId: 'absent', content: 'wrong source' },
          __requestUserId: 7,
          __marctlCaller: { ...caller, sessionId: 'missing' }
        })
      ).rejects.toThrow('AGENT_ACTOR_NOT_ACTIVE');
      let sequence = 0;
      const request = async (
        action: string,
        input: Record<string, unknown>,
        resources: Record<string, unknown> = { marAgentModel: model, marAgentModels: [model] }
      ) => {
        const id = `cross-${++sequence}`;
        const issuedAt = Date.now();
        await nodeRequest.handle(
          createEnvelope(
            'node.request',
            {
              operation: 'agent.network',
              data: {
                workspaceId: workspace.id,
                action,
                input,
                __marctlExecutionResources: { marAgentModel: { id: 'forged' } }
              },
              userAuthorization: {
                userId: 7,
                sessionHash: 'a'.repeat(43),
                nodeId: 'node',
                operation: 'agent.network',
                requestId: id,
                issuedAt,
                expiresAt: issuedAt + 15000,
                marctlCaller: caller,
                preparedExecution: {
                  model: { selected: resources.marAgentModel, catalog: resources.marAgentModels }
                }
              }
            },
            { id }
          )
        );
        const response = responses.pop();
        expect(response?.error).toBeUndefined();
        return response?.result as Record<string, unknown>;
      };
      const listing = await request(
        'list',
        { scope: 'tree' },
        {
          marAgentModels: [
            modelSummary,
            { ...modelSummary, id: 'disabled', enabled: false },
            { ...modelSummary, id: 'no-conversation', conversationModel: false },
            { ...modelSummary, id: 'no-subagent', subagentModel: false }
          ]
        }
      );
      expect(listing.sessions).toEqual([expect.objectContaining({ id: parent.id })]);
      expect(JSON.stringify(listing)).not.toContain('fixture-only');
      expect(JSON.stringify(listing)).not.toContain('unauthorized');
      const sessionsBefore = core.runtime.listAgentSessions();
      await expect(
        core.sessionLifecycleService.operations()['session.create']!({
          workspaceId: workspace.id,
          runner: 'mar-agent',
          cwd: workspace.path,
          parentSessionId: parent.id,
          modelId: 'eligible',
          title: 'Rejected child'
        })
      ).rejects.toThrow('MAR_AGENT_SUBAGENT_MODEL_UNAVAILABLE');
      expect(core.runtime.listAgentSessions()).toEqual(sessionsBefore);
      // Another viewer's empty catalog must not revoke this Execution's resources.
      await core.runnerService.operations()['runner.profiles.list']!({});
      const started = await request('start', {
        runner: 'mar-agent',
        modelId: 'eligible',
        title: 'Child',
        content: 'first',
        clientMessageId: 'cross-start'
      });
      expect(typeof started.agentId).toBe('string');
      const childId = started.agentId as string;
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({
          __suppressNotifications: true,
          __marctlOrigin: { sessionId: parent.id, name: 'Parent title' }
        })
      );
      expect(core.runtime.activeSessionRun(childId)?.suppressNotifications).toBe(true);
      expect(core.runtime.activeSessionRun(parent.id)?.suppressNotifications).not.toBe(true);
      expect(core.runtime.getAgentSession(childId)).toMatchObject({
        parentSessionId: parent.id,
        runner: 'mar-agent',
        modelId: 'eligible'
      });
      const peerModel = { ...model, id: 'peer-only', subagentModel: false };
      const peer = await request(
        'start-peer',
        { runner: 'mar-agent', modelId: peerModel.id, title: 'Peer', content: 'Independent work' },
        { marAgentModel: peerModel, marAgentModels: [peerModel] }
      );
      expect(core.runtime.getAgentSession(peer.agentId as string)).toMatchObject({
        parentSessionId: null,
        modelId: peerModel.id
      });
      const childBefore = { ...core.runtime.getAgentSession(childId)! };
      const queueBefore = structuredClone(core.runtime.sessionQueue(childId));
      await expect(
        core.sessionLifecycleService.operations()['session.config.update']!({
          sessionId: childId,
          modelId: 'not-authorized'
        })
      ).rejects.toThrow('MAR_AGENT_SUBAGENT_MODEL_UNAVAILABLE');
      await expect(
        core.sessionMessageService.operations()['session.message']!({
          sessionId: childId,
          content: 'Rejected message',
          clientMessageId: 'rejected-profile-message'
        })
      ).rejects.toThrow('MAR_AGENT_SUBAGENT_MODEL_UNAVAILABLE');
      expect(core.runtime.getAgentSession(childId)).toEqual(childBefore);
      expect(core.runtime.sessionQueue(childId)).toEqual(queueBefore);
      await expect(
        core.sessionLifecycleService.operations()['session.config.update']!({
          sessionId: childId,
          modelId: 'eligible',
          marAgentModels: [modelSummary]
        })
      ).resolves.toMatchObject({ session: { modelId: 'eligible' } });
      await core.runnerService.operations()['runner.profiles.list']!({
        marAgentModels: [{ ...modelSummary, id: 'another-viewer-model' }]
      });
      const sent = await request('send', {
        agentId: childId,
        content: 'follow-up',
        deliveryIntent: 'QUEUE',
        clientMessageId: 'cross-send'
      });
      expect(sent).toMatchObject({ agentId: childId, message: { status: 'accepted' } });
      expect(deliver).toHaveBeenCalledWith(
        expect.objectContaining({
          __suppressNotifications: true,
          __marctlOrigin: { sessionId: parent.id, sendId: expect.any(String), name: 'Parent title' }
        })
      );
      expect(core.runtime.findMessageSubmission(childId, 'cross-send')).toBeDefined();
      core.runtime.updateSessionMetadata({ sessionId: parent.id, customTitle: null });
      await request('send', {
        agentId: childId,
        content: 'again',
        deliveryIntent: 'QUEUE',
        clientMessageId: 'cross-send-id',
        sourceSessionName: 'Forged'
      });
      expect(deliver).toHaveBeenLastCalledWith(
        expect.objectContaining({
          __marctlOrigin: { sessionId: parent.id, sendId: expect.any(String), name: 'parent' }
        })
      );
      core.runtime.setRunnerTitleFromNative(parent.id, 'Runner title');
      await request('send', {
        agentId: childId,
        content: 'more',
        deliveryIntent: 'QUEUE',
        clientMessageId: 'cross-send-title'
      });
      expect(deliver).toHaveBeenLastCalledWith(
        expect.objectContaining({
          __marctlOrigin: { sessionId: parent.id, sendId: expect.any(String), name: 'Runner title' }
        })
      );
      const getSession = core.runtime.getAgentSession.bind(core.runtime);
      vi.spyOn(core.runtime, 'getAgentSession').mockImplementation((id) => {
        const session = getSession(id);
        return session && id === parent.id
          ? { ...session, customTitle: null, runnerTitle: null }
          : session;
      });
      await request('send', {
        agentId: childId,
        content: 'last',
        deliveryIntent: 'QUEUE',
        clientMessageId: 'cross-send-untitled'
      });
      expect(deliver).toHaveBeenLastCalledWith(
        expect.objectContaining({
          __marctlOrigin: { sessionId: parent.id, sendId: expect.any(String), name: parent.id }
        })
      );
    } finally {
      await connector.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

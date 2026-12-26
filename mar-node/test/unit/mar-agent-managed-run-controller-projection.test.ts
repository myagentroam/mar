import { runtimeTicketModel } from './support/mar-agent-managed-run-controller-fixture.js';
import { runtimeModelDefaults } from './support/runtime-model-defaults.js';
import { executionActivity } from './support/execution-activity.js';
import { MarAgentRuntimeModelFactory } from '../../src/runner/mar-agent/runtime-model-factory.js';
import { describe, expect, it, vi } from 'vitest';
import {
  MarAgentManagedRunController,
  resolveRunModels
} from '../../src/runner/mar-agent/managed-run-controller.js';
import { MarAgentConversationNormalizer } from '../../src/runner/mar-agent/conversation-normalizer.js';
import { projectMarAgentHistory } from '../../src/runner/mar-agent/history-projection.js';
import type { NodeAgentSession } from '../../src/database.js';
import { MarAgentRunner } from '../../src/runner/mar-agent-runner.js';
import {
  conversationItemSchema,
  type MarAgentRuntimeModelConfiguration
} from '../../../packages/protocol/src/index.js';
import type { AgentEvent } from '../../../mar-agent/src/index.js';

const base = {
  eventId: 'event',
  sequence: 1,
  timestamp: '2026-01-01T00:00:00.000Z',
  sessionId: 'session',
  executionId: 'execution',
  turnId: 'turn'
};
function expectNormalizedItemsValid(
  items: readonly ReturnType<MarAgentConversationNormalizer['normalize']>[number][]
): void {
  for (const item of items)
    expect(
      conversationItemSchema.safeParse({
        id: item.itemId,
        sessionId: 'session',
        turnId: 'turn',
        runId: 'run',
        parentItemId: null,
        sourceSequence: 1,
        revision: 0,
        status: item.status,
        startedAt: 1,
        completedAt: item.status === 'IN_PROGRESS' ? null : 2,
        kind: item.kind,
        payload: item.payload
      }).success
    ).toBe(true);
}

describe('MAR Agent managed run projection', () => {
  it('closes dynamic providers that the SDK rejects during Session runtime rebinding', async () => {
    const dispose = vi.fn();
    const rejectedProvider = {
      acquire: vi.fn(async () => {
        throw new Error('not used');
      }),
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    };
    const replacementModels: import('../../src/runner/mar-agent/runtime-model-factory.js').MarAgentRuntimeModel[] =
      [
        {
          id: 'coding',
          name: 'Coding',
          protocol: 'OPENAI_RESPONSES',
          baseUrl: 'https://models.example.test/v1',
          credentialProvider: rejectedProvider,
          modelId: 'gpt-5.6',
          contextWindowTokens: 200_000,
          maxOutputTokens: 4_096,
          inputCapabilities: ['TEXT'],
          outputCapabilities: ['TEXT'],
          reasoningEfforts: [],
          titleGeneration: false,
          codeMode: false,
          hostedWebSearch: false,
          responsesPreviousResponseId: false,
          enabled: true
        }
      ];
    const handle = () => ({
      executionId: 'execution',
      initialInputCommit: async () => true,
      async *[Symbol.asyncIterator]() {},
      result: async () => ({
        executionId: 'execution',
        status: 'completed' as const,
        finalAnswer: 'done'
      }),
      cancel: vi.fn()
    });
    const session = {
      id: 'native-session',
      subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })),
      openRun: vi.fn(),
      joinExecution: () => undefined,
      run: vi.fn(handle),
      steer: vi.fn(async () => ({ status: 'notAccepted' as const })),
      plan: vi.fn(handle),
      compact: vi.fn(handle),
      cancel: vi.fn()
    };
    const reconfigureModels = vi.fn(async () => {
      throw new Error('MAR_AGENT_MODEL_CONFIG_INVALID');
    });
    const createAgent = vi.fn(async () => ({
      createSession: vi.fn(async () => session),
      openSession: vi.fn(async () => session),
      listSessions: vi.fn(),
      sessionHistory: vi.fn(async () => ({ entries: [] })),
      sessionInputReceipt: vi.fn(async () => undefined),
      sessionExecutionWasInterrupted: vi.fn(async () => false),
      getSession: vi.fn(async () => ({
        id: 'native-session',
        title: 'New session',
        workspace: '/workspace',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastActivityAt: '2026-01-01T00:00:00.000Z',
        source: { type: 'user' as const },
        automaticTitlePending: false
      })),
      setSessionTitle: vi.fn(async () => true),
      deleteSession: vi.fn(),
      deleteSessions: vi.fn(),
      clearSession: vi.fn(),
      setSystemInstruction: vi.fn(),
      reconfigureModels,
      extensionDiagnostics: () => [],
      observeSessionExecutions: () => ({ sessions: [], unsubscribe() {} }),
      dispose
    }));
    const modelFactory = {
      create: vi.fn().mockReturnValueOnce([]).mockReturnValueOnce(replacementModels)
    };
    const controller = new MarAgentManagedRunController(
      new MarAgentRunner(),
      {
        ...executionActivity(),
        adopt: vi.fn(),
        promote: vi.fn(),
        syncTitle: vi.fn(),
        emit: vi.fn(),
        emitItem: vi.fn(),
        run: vi.fn(),
        commandState: vi.fn(),
        setCommandState: vi.fn(),
        clearCommandState: vi.fn(),
        commandStates: vi.fn(() => []),
        webSearch: vi.fn()
      },
      { createAgent, modelFactory }
    );
    const run = (
      controller as unknown as {
        run(input: unknown): Promise<void>;
      }
    ).run.bind(controller);
    const firstModel = runtimeTicketModel('scope-1', 'ticket-1');
    const secondModel = runtimeTicketModel('scope-2', 'ticket-2');
    const input = {
      sessionId: 'native-session',
      input: 'continue',
      cwd: '/workspace',
      model: firstModel,
      models: [firstModel],
      runtimeScopeId: 'scope-1',
      effort: '',
      access: 'full-access' as const,
      mode: 'run' as const,
      externalSessionId: 'native-session',
      mcpServers: [] as const,
      images: [] as const
    };

    await run({ ...input, runId: 'run-1' });
    await run({
      ...input,
      runId: 'run-2',
      model: secondModel,
      models: [secondModel],
      runtimeScopeId: 'scope-2'
    });

    expect(reconfigureModels).toHaveBeenCalledOnce();
    expect(rejectedProvider.close).toHaveBeenCalledOnce();
    await controller.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });
  it('forwards Composer image names and pixels into the MAR Agent SDK input', () => {
    const controller = new MarAgentManagedRunController(new MarAgentRunner(), {
      ...executionActivity(),
      adopt: vi.fn(),
      promote: vi.fn(),
      syncTitle: vi.fn(),
      emit: vi.fn(),
      emitItem: vi.fn(),
      run: vi.fn(),
      commandState: vi.fn(),
      setCommandState: vi.fn(),
      clearCommandState: vi.fn(),
      commandStates: vi.fn(() => []),
      webSearch: vi.fn()
    });
    const run = vi
      .spyOn(
        controller as unknown as {
          run(input: unknown): Promise<void>;
        },
        'run'
      )
      .mockResolvedValue();

    controller.start({
      payload: {
        runner: 'mar-agent',
        runId: 'image-run',
        sessionId: 'image-session',
        input: 'view the image',
        cwd: process.cwd(),
        model: 'vision',
        marAgentModel: {
          id: 'vision',
          name: 'Vision',
          protocol: 'ANTHROPIC_MESSAGES',
          baseUrl: 'https://example.test',
          credential: { type: 'INLINE_API_KEY', value: 'secret' },
          modelId: 'vision',
          contextWindowTokens: 200_000,
          maxOutputTokens: 4096,
          inputCapabilities: ['TEXT', 'IMAGE'],
          outputCapabilities: ['TEXT'],
          reasoningEfforts: [],
          hostedWebSearch: false,
          responsesPreviousResponseId: false,
          enabled: true
        },
        attachments: [{ name: 'diagram.png', mime: 'image/png', dataBase64: 'aW1hZ2U=' }]
      }
    } as never);

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        images: [{ name: 'diagram.png', mimeType: 'image/png', dataBase64: 'aW1hZ2U=' }]
      })
    );
  });
  it('updates models but rebuilds a retained Session runtime when the Host environment changes', async () => {
    const environmentKey = 'MAR_AGENT_RUNTIME_FINGERPRINT_TEST';
    const previous = process.env[environmentKey];
    const dispose = vi.fn();
    const reconfigureModels = vi.fn(async () => undefined);
    const handle = () => ({
      executionId: 'execution',
      initialInputCommit: async () => true,
      async *[Symbol.asyncIterator]() {},
      result: async () => ({
        executionId: 'execution',
        status: 'completed' as const,
        finalAnswer: 'done'
      }),
      cancel: vi.fn()
    });
    const session = {
      id: 'native-session',
      subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })),
      openRun: vi.fn(),
      joinExecution: () => undefined,
      run: vi.fn(handle),
      steer: vi.fn(async () => ({ status: 'notAccepted' as const })),
      plan: vi.fn(handle),
      compact: vi.fn(handle),
      cancel: vi.fn()
    };
    const createAgent = vi.fn(async () => ({
      createSession: vi.fn(async () => session),
      openSession: vi.fn(async () => session),
      listSessions: vi.fn(),
      sessionHistory: vi.fn(async () => ({ entries: [] })),
      sessionInputReceipt: vi.fn(async () => undefined),
      sessionExecutionWasInterrupted: vi.fn(async () => false),
      getSession: vi.fn(async () => ({
        id: 'native-session',
        title: 'New session',
        workspace: '/workspace',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastActivityAt: '2026-01-01T00:00:00.000Z',
        source: { type: 'user' as const },
        automaticTitlePending: false
      })),
      setSessionTitle: vi.fn(async () => true),
      deleteSession: vi.fn(),
      deleteSessions: vi.fn(),
      clearSession: vi.fn(),
      setSystemInstruction: vi.fn(),
      reconfigureModels,
      extensionDiagnostics: () => [],
      observeSessionExecutions: () => ({ sessions: [], unsubscribe() {} }),
      dispose
    }));
    const controller = new MarAgentManagedRunController(
      new MarAgentRunner(),
      {
        ...executionActivity(),
        adopt: vi.fn(),
        promote: vi.fn(),
        syncTitle: vi.fn(),
        emit: vi.fn(),
        emitItem: vi.fn(),
        run: vi.fn(),
        commandState: vi.fn(),
        setCommandState: vi.fn(),
        clearCommandState: vi.fn(),
        commandStates: vi.fn(() => []),
        webSearch: vi.fn()
      },
      { createAgent }
    );
    const current: MarAgentRuntimeModelConfiguration = {
      ...runtimeModelDefaults,
      id: 'coding',
      name: 'Coding',
      protocol: 'ANTHROPIC_MESSAGES',
      baseUrl: 'https://example.test',
      credential: { type: 'INLINE_API_KEY', value: 'secret' },
      modelId: 'coding',
      contextWindowTokens: 200_000,
      maxOutputTokens: 4096,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: [],
      hostedWebSearch: false,
      responsesPreviousResponseId: false,
      enabled: true
    };
    const model = resolveRunModels(current, [current])[0]!;
    const run = (
      controller as unknown as {
        run(input: unknown): Promise<void>;
      }
    ).run.bind(controller);
    const input = {
      sessionId: 'native-session',
      input: 'continue',
      cwd: '/workspace',
      model,
      models: [model],
      effort: '',
      access: 'full-access' as const,
      mode: 'run' as const,
      externalSessionId: 'native-session',
      mcpServers: [] as const,
      images: [] as const
    };

    try {
      process.env[environmentKey] = 'first';
      await run({ ...input, runId: 'run-1' });
      await run({ ...input, runId: 'run-2' });
      expect(createAgent).toHaveBeenCalledTimes(1);

      process.env[environmentKey] = 'second';
      await run({ ...input, runId: 'run-3' });
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(createAgent).toHaveBeenCalledTimes(2);

      const switchedConfiguration: MarAgentRuntimeModelConfiguration = {
        ...current,
        id: 'gpt-5.6-luna',
        name: 'GPT-5.6-Luna',
        protocol: 'OPENAI_RESPONSES',
        modelId: 'gpt-5.6-luna'
      };
      const switchedModel = resolveRunModels(switchedConfiguration, [switchedConfiguration])[0]!;
      await run({
        ...input,
        runId: 'run-4',
        model: switchedModel,
        models: [switchedModel]
      });
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(createAgent).toHaveBeenCalledTimes(2);
      expect(reconfigureModels).toHaveBeenCalledOnce();
      expect(reconfigureModels).toHaveBeenCalledWith({
        models: expect.arrayContaining([expect.objectContaining({ id: switchedModel.id })]),
        defaultModelId: switchedModel.id
      });
      await run({
        ...input,
        runId: 'run-personal-git',
        secretEnvironment: {
          GIT_AUTHOR_NAME: 'Personal Git User',
          MAR_GIT_TOKEN: 'test-capability'
        }
      });
      expect(createAgent).toHaveBeenCalledTimes(3);
      await run({
        ...input,
        runId: 'run-personal-git-other-user',
        secretEnvironment: { GIT_AUTHOR_NAME: 'Other Git User', MAR_GIT_TOKEN: 'other-capability' }
      });
      expect(createAgent).toHaveBeenCalledTimes(4);
    } finally {
      if (previous === undefined) delete process.env[environmentKey];
      else process.env[environmentKey] = previous;
      await controller.dispose();
    }
  });
  it.each(['releaseSession', 'dispose'] as const)(
    'waits for in-flight runtime creation before %s completes',
    async (operation) => {
      let finishCreateAgent: (() => void) | undefined;
      const createAgentGate = new Promise<void>((resolve) => (finishCreateAgent = resolve));
      const dispose = vi.fn();
      const factory = new MarAgentRuntimeModelFactory({
        resolve: async () => {
          throw new Error('unused');
        }
      });
      const handle = () => ({
        executionId: 'execution',
        initialInputCommit: async () => true,
        async *[Symbol.asyncIterator]() {},
        result: async () => ({
          executionId: 'execution',
          status: 'completed' as const,
          finalAnswer: 'done'
        }),
        cancel: vi.fn()
      });
      const session = {
        id: 'native-session',
        subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })),
        openRun: vi.fn(),
        joinExecution: () => undefined,
        run: vi.fn(handle),
        steer: vi.fn(async () => ({ status: 'notAccepted' as const })),
        plan: vi.fn(handle),
        compact: vi.fn(handle),
        cancel: vi.fn()
      };
      const createAgent = vi.fn(async () => {
        await createAgentGate;
        return {
          createSession: vi.fn(async () => session),
          openSession: vi.fn(async () => session),
          listSessions: vi.fn(),
          sessionHistory: vi.fn(async () => ({ entries: [] })),
          sessionInputReceipt: vi.fn(async () => undefined),
          sessionExecutionWasInterrupted: vi.fn(async () => false),
          getSession: vi.fn(async () => ({
            id: 'native-session',
            title: 'New session',
            workspace: '/workspace',
            createdAt: '2026-01-01T00:00:00.000Z',
            lastActivityAt: '2026-01-01T00:00:00.000Z',
            source: { type: 'user' as const },
            automaticTitlePending: false
          })),
          setSessionTitle: vi.fn(async () => true),
          deleteSession: vi.fn(),
          deleteSessions: vi.fn(),
          clearSession: vi.fn(),
          setSystemInstruction: vi.fn(),
          reconfigureModels: vi.fn(async () => undefined),
          extensionDiagnostics: () => [],
          observeSessionExecutions: () => ({ sessions: [], unsubscribe() {} }),
          dispose
        };
      });
      const controller = new MarAgentManagedRunController(
        new MarAgentRunner(),
        {
          ...executionActivity(),
          adopt: vi.fn(),
          promote: vi.fn(),
          syncTitle: vi.fn(),
          emit: vi.fn(),
          emitItem: vi.fn(),
          run: vi.fn(),
          commandState: vi.fn(),
          setCommandState: vi.fn(),
          clearCommandState: vi.fn(),
          commandStates: vi.fn(() => []),
          webSearch: vi.fn()
        },
        {
          createAgent,
          modelFactory: {
            create: (configurations, context) => factory.create(configurations, context)
          }
        }
      );
      const current: MarAgentRuntimeModelConfiguration = {
        ...runtimeModelDefaults,
        id: 'coding',
        name: 'Coding',
        protocol: 'ANTHROPIC_MESSAGES',
        baseUrl: 'https://example.test',
        credential: { type: 'INLINE_API_KEY', value: 'secret' },
        modelId: 'coding',
        contextWindowTokens: 200_000,
        maxOutputTokens: 4096,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: [],
        hostedWebSearch: false,
        responsesPreviousResponseId: false,
        enabled: true
      };
      const model = resolveRunModels(current, [current])[0]!;
      const run = (
        controller as unknown as {
          run(input: unknown): Promise<void>;
        }
      ).run.bind(controller);
      const runPromise = run({
        runId: 'run',
        sessionId: 'native-session',
        input: 'continue',
        cwd: '/workspace',
        model,
        models: [model],
        effort: '',
        access: 'full-access',
        mode: 'run',
        externalSessionId: 'native-session',
        mcpServers: [],
        images: []
      });
      await vi.waitFor(() => expect(createAgent).toHaveBeenCalledTimes(1));

      let releaseSettled = false;
      const releasePromise = (
        operation === 'dispose' ? controller.dispose() : controller.releaseSession('native-session')
      ).then(() => {
        releaseSettled = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(releaseSettled).toBe(false);

      finishCreateAgent?.();
      await Promise.all([releasePromise, runPromise]);
      expect(dispose).toHaveBeenCalledTimes(1);
      if (operation === 'releaseSession') await controller.dispose();
    }
  );
  it('keeps run_command and run_command_wait calls independent with their own process snapshots', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const started = normalizer.normalize({
      ...base,
      type: 'tool.started',
      toolName: 'run_command',
      callId: 'start-call',
      input: { command: 'pnpm test', cwd: '/workspace' }
    });
    const running = normalizer.normalize({
      ...base,
      type: 'tool.completed',
      toolName: 'run_command',
      callId: 'start-call',
      summary: 'running',
      truncated: false,
      data: {
        status: 'running',
        processId: 'process-1',
        stdout: 'first',
        stderr: '',
        truncated: false,
        stdoutBytes: 5,
        stderrBytes: 0,
        stdoutDroppedBytes: 0,
        stderrDroppedBytes: 0
      }
    });
    const pollStarted = normalizer.normalize({
      ...base,
      type: 'tool.started',
      toolName: 'run_command_wait',
      callId: 'poll-call',
      input: { action: 'poll', processId: 'process-1' }
    });
    const completed = normalizer.normalize({
      ...base,
      type: 'tool.completed',
      toolName: 'run_command_wait',
      callId: 'poll-call',
      summary: 'done',
      truncated: false,
      data: {
        status: 'completed',
        processId: 'process-1',
        executionSource: { kind: 'SHELL', text: 'pnpm test', cwd: '/workspace' },
        stdout: 'ok',
        stderr: '',
        exitCode: 0,
        truncated: false,
        stdoutBytes: 7,
        stderrBytes: 0,
        stdoutDroppedBytes: 0,
        stderrDroppedBytes: 0
      }
    });

    expect(started[0]).toMatchObject({
      itemId: 'mar-agent-tool:start-call',
      kind: 'command_execution',
      status: 'IN_PROGRESS'
    });
    expect(running[0]).toMatchObject({
      itemId: 'mar-agent-tool:start-call',
      kind: 'command_execution',
      status: 'COMPLETED',
      payload: {
        command: 'pnpm test',
        output: { blocks: [{ channel: 'COMBINED', text: 'first' }] },
        exitCode: null
      }
    });
    expect(pollStarted).toEqual([
      expect.objectContaining({
        itemId: 'mar-agent-tool:poll-call',
        kind: 'command_execution',
        status: 'IN_PROGRESS',
        payload: expect.objectContaining({
          command: '',
          toolPresentation: expect.objectContaining({
            kind: 'EXECUTION',
            execution: expect.objectContaining({
              kind: 'CONTROL',
              toolName: 'run_command_wait',
              action: 'poll',
              targetId: 'process-1'
            })
          })
        })
      })
    ]);
    expect(pollStarted[0]?.payload).not.toHaveProperty('toolPresentation.execution.source');
    expect(completed[0]).toMatchObject({
      itemId: 'mar-agent-tool:poll-call',
      kind: 'command_execution',
      status: 'COMPLETED',
      payload: {
        command: '',
        output: {
          blocks: [
            { channel: 'STDOUT', text: 'ok' },
            { channel: 'STDERR', text: '' }
          ]
        },
        exitCode: 0,
        toolPresentation: {
          kind: 'EXECUTION',
          execution: {
            kind: 'CONTROL',
            toolName: 'run_command_wait',
            action: 'poll',
            targetId: 'process-1',
            source: { kind: 'SHELL', text: 'pnpm test', cwd: '/workspace' }
          }
        }
      }
    });
    const replayStarted = normalizer.normalize({
      ...base,
      type: 'tool.started',
      toolName: 'run_command_wait',
      callId: 'replay-call',
      input: { action: 'poll', processId: 'process-1' }
    });
    const [replayed] = normalizer.normalize({
      ...base,
      type: 'tool.completed',
      toolName: 'run_command_wait',
      callId: 'replay-call',
      summary: 'cached',
      truncated: false,
      data: {
        status: 'completed',
        processId: 'process-1',
        stdout: 'first\nok',
        stderr: '',
        exitCode: 0,
        truncated: false,
        cached: true,
        stdoutBytes: 7,
        stderrBytes: 0,
        stdoutDroppedBytes: 0,
        stderrDroppedBytes: 0
      }
    });
    expect(replayed).toMatchObject({
      itemId: 'mar-agent-tool:replay-call',
      status: 'COMPLETED',
      payload: {
        output: {
          blocks: [
            { channel: 'STDOUT', text: 'first\nok' },
            { channel: 'STDERR', text: '' }
          ]
        },
        exitCode: 0
      }
    });
    expect(running[0]?.payload.output).toMatchObject({
      blocks: [{ channel: 'COMBINED', text: 'first' }]
    });
    expect(completed[0]?.payload.output).toMatchObject({
      blocks: [
        { channel: 'STDOUT', text: 'ok' },
        { channel: 'STDERR', text: '' }
      ]
    });
    expectNormalizedItemsValid([
      ...started,
      ...running,
      ...pollStarted,
      ...completed,
      ...replayStarted,
      replayed!
    ]);
  });
  it('keeps apply_patch as a regular tool projection when structured results are absent from old history', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const started = normalizer.normalize({
      ...base,
      type: 'tool.started',
      toolName: 'apply_patch',
      callId: 'legacy-patch'
    } as AgentEvent);
    const completed = normalizer.normalize({
      ...base,
      type: 'tool.completed',
      toolName: 'apply_patch',
      callId: 'legacy-patch',
      summary: 'patched'
    } as AgentEvent);

    expect(started[0]?.kind).toBe('tool_call');
    expect(completed[0]).toMatchObject({
      itemId: started[0]?.itemId,
      kind: 'tool_call',
      payload: { outputSummary: 'patched' }
    });
  });
  it('projects file state only from structured apply_patch results and expands move operations', () => {
    const normalizer = new MarAgentConversationNormalizer();
    normalizer.normalize({
      ...base,
      type: 'tool.started',
      toolName: 'apply_patch',
      callId: 'patch-call',
      input: { patch: 'unstable text must not be parsed' }
    });
    const [item] = normalizer.normalize({
      ...base,
      type: 'tool.completed',
      toolName: 'apply_patch',
      callId: 'patch-call',
      summary: 'ignored summary',
      truncated: false,
      data: {
        files: [
          { path: 'added.ts', operation: 'added', addedLines: 1, deletedLines: 0 },
          { path: 'deleted.ts', operation: 'deleted', addedLines: 0, deletedLines: 2 },
          { path: 'unknown.ts', operation: 'unknown' },
          { path: '', operation: 'modified', addedLines: 0, deletedLines: 0 },
          {
            path: 'old.ts',
            targetPath: 'new.ts',
            operation: 'moved',
            addedLines: 0,
            deletedLines: 0
          }
        ]
      }
    } as unknown as AgentEvent);

    expect(item).toMatchObject({
      kind: 'file_change',
      payload: {
        changes: [
          { path: 'added.ts', change: 'ADDED' },
          { path: 'deleted.ts', change: 'DELETED' },
          { path: 'unknown.ts', change: 'MODIFIED' },
          { path: 'old.ts', change: 'DELETED' },
          { path: 'new.ts', change: 'ADDED' }
        ]
      }
    });
    expectNormalizedItemsValid(item === undefined ? [] : [item]);
  });
  it('registers image attachments only after Node registration and reuses the same reference for realtime and history', () => {
    const started: AgentEvent = {
      ...base,
      type: 'tool.started',
      toolName: 'openai_imagegen',
      callId: 'image-call',
      input: { prompt: 'A lighthouse in a storm.' }
    };
    const completed: AgentEvent = {
      ...base,
      eventId: 'image-completed',
      sequence: 2,
      type: 'tool.completed',
      toolName: 'openai_imagegen',
      callId: 'image-call',
      summary: '/private/session/generated_images/image-call.png',
      truncated: false,
      artifacts: [
        {
          kind: 'image',
          name: 'image-call.png',
          mimeType: 'image/png',
          byteSize: 68,
          sha256: 'a'.repeat(64),
          fileName: 'image-call.png'
        }
      ]
    };
    const normalized = new MarAgentConversationNormalizer();
    const [startedItem] = normalized.normalize(started);
    expect(startedItem).toMatchObject({
      kind: 'tool_call',
      status: 'IN_PROGRESS',
      payload: { toolCategory: 'IMAGE_GENERATION' }
    });
    const [pending] = normalized.normalize(completed);
    expect(pending).toMatchObject({
      kind: 'tool_call',
      payload: { toolCategory: 'IMAGE_GENERATION' },
      generatedImages: [
        {
          name: 'image-call.png',
          mime: 'image/png',
          byteSize: 68,
          fileName: 'image-call.png'
        }
      ]
    });
    expect(pending?.payload).not.toHaveProperty('attachments');
    expect(JSON.stringify(pending?.payload)).not.toContain('/private/session');

    const attachments = [
      {
        name: 'image-call.png',
        mime: 'image/png',
        runId: 'native-history:node-session',
        imageIndex: 0
      }
    ];
    const registerGeneratedImages = vi.fn(() => attachments);
    const emitItem = vi.fn();
    const controller = new MarAgentManagedRunController(new MarAgentRunner('/node/home'), {
      ...executionActivity(),
      adopt: vi.fn(),
      promote: vi.fn(),
      syncTitle: vi.fn(),
      emit: vi.fn(),
      emitItem,
      run: vi.fn(),
      commandState: vi.fn(),
      setCommandState: vi.fn(),
      clearCommandState: vi.fn(),
      commandStates: vi.fn(() => []),
      webSearch: vi.fn(),
      registerGeneratedImages
    });
    const project = (event: AgentEvent) =>
      (
        controller as unknown as {
          project(runId: string, event: AgentEvent): void;
        }
      ).project('managed-run', event);
    project(started);
    project(completed);

    expect(registerGeneratedImages).toHaveBeenCalledWith('managed-run', 'session', [
      {
        name: 'image-call.png',
        mime: 'image/png',
        byteSize: 68,
        fileName: 'image-call.png'
      }
    ]);
    const realtimePayload = emitItem.mock.calls.at(-1)?.[1].payload;
    expect(realtimePayload).toMatchObject({
      toolCategory: 'IMAGE_GENERATION',
      attachments
    });
    expect(JSON.stringify(realtimePayload)).not.toContain('/node/home');

    const historyRegistration = vi.fn(() => attachments);
    const historyItem = projectMarAgentHistory(
      {
        id: 'node-session',
        runner: 'mar-agent',
        externalSessionId: 'session',
        modelId: null,
        effort: null,
        access: null
      } as NodeAgentSession,
      [started, completed].map((event) => ({
        kind: 'event' as const,
        sequence: event.sequence,
        event
      })),
      { registerGeneratedImages: historyRegistration }
    )[0]?.items[0];

    expect(historyRegistration).toHaveBeenCalledWith('session', [
      {
        name: 'image-call.png',
        mime: 'image/png',
        byteSize: 68,
        fileName: 'image-call.png'
      }
    ]);
    expect(historyItem?.payload).toEqual(realtimePayload);
  });
  it('allows only the current MAR Session generated_images directory into the native image root', () => {
    const runner = new MarAgentRunner('/node/home');
    const session = {
      id: 'node-session',
      runner: 'mar-agent',
      cwd: '/workspace',
      externalSessionId: 'native-session'
    } as NodeAgentSession;
    const attachments = [
      {
        name: 'image-call.png',
        mime: 'image/png',
        runId: 'native-history:node-session',
        imageIndex: 0
      }
    ];
    const register = vi.fn(() => attachments);
    runner.setGeneratedImageRegistrar(register);

    expect(runner.nativeImageRoots(session)).toEqual([
      '/workspace',
      '/node/home/.mar/agent/sessions/native-session/generated_images'
    ]);
    expect(
      runner.registerGeneratedImages(session, 'native-session', [
        {
          name: 'image-call.png',
          mime: 'image/png',
          byteSize: 68,
          fileName: 'image-call.png'
        }
      ])
    ).toEqual(attachments);
    expect(register).toHaveBeenCalledWith(session, [
      {
        sourceId: 'native-session:image-call.png',
        name: 'image-call.png',
        mime: 'image/png',
        localPath: '/node/home/.mar/agent/sessions/native-session/generated_images/image-call.png'
      }
    ]);
    expect(
      runner.registerGeneratedImages(session, 'different-session', [
        {
          name: 'image-call.png',
          mime: 'image/png',
          byteSize: 68,
          fileName: 'image-call.png'
        }
      ])
    ).toEqual([]);
  });
  it('reuses the MAR Normalizer for history and produces the same exec projection as realtime events', () => {
    const started: AgentEvent = {
      ...base,
      type: 'tool.started',
      toolName: 'run_command',
      callId: 'command-call',
      input: { action: 'start', command: 'pwd' }
    };
    const result = {
      status: 'completed' as const,
      stdout: '/workspace',
      stderr: '',
      exitCode: 0,
      truncated: false,
      stdoutBytes: 10,
      stderrBytes: 0,
      stdoutDroppedBytes: 0,
      stderrDroppedBytes: 0
    };
    const completed: AgentEvent = {
      ...base,
      eventId: 'completed',
      sequence: 2,
      type: 'tool.completed',
      toolName: 'run_command',
      callId: 'command-call',
      summary: JSON.stringify(result),
      truncated: false,
      data: {
        status: result.status,
        exitCode: result.exitCode,
        truncated: result.truncated,
        stdoutBytes: result.stdoutBytes,
        stderrBytes: result.stderrBytes,
        stdoutDroppedBytes: result.stdoutDroppedBytes,
        stderrDroppedBytes: result.stderrDroppedBytes
      }
    };
    const realtime = new MarAgentConversationNormalizer();
    const realtimeItem = [started, { ...completed, data: result }]
      .flatMap((event) => realtime.normalize(event))
      .at(-1);
    const historyItem = projectMarAgentHistory(
      {
        id: 'session',
        runner: 'mar-agent',
        modelId: null,
        effort: null,
        access: null
      } as NodeAgentSession,
      [started, completed].map((event) => ({
        kind: 'event' as const,
        sequence: event.sequence,
        event
      }))
    )[0]?.items[0];

    expect(historyItem).toMatchObject({
      id: realtimeItem?.itemId,
      kind: 'command_execution',
      status: 'COMPLETED',
      payload: {
        command: 'pwd',
        output: { blocks: [{ channel: 'COMBINED', text: '/workspace' }] },
        exitCode: 0
      }
    });
  });
});

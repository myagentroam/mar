import { runtimeTicketModel } from './support/mar-agent-managed-run-controller-fixture.js';
import { runtimeModelDefaults } from './support/runtime-model-defaults.js';
import { WorkbenchOperatorControl } from '../../src/service/workbench-operator.js';
import { workbenchDebugSkill } from '../../src/runner/mar-agent/workbench-debug-skill.js';
import { executionActivity } from './support/execution-activity.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  MarAgentManagedRunController,
  resolveRunModels
} from '../../src/runner/mar-agent/managed-run-controller.js';
import type { NodeAgentSession } from '../../src/database.js';
import { MarAgentRunner } from '../../src/runner/mar-agent-runner.js';
import { type MarAgentRuntimeModelConfiguration } from '../../../packages/protocol/src/index.js';
import type { ClientToolDefinition, AgentHost } from '../../../mar-agent/src/host.js';
import type { AgentEvent } from '../../../mar-agent/src/index.js';
import type { SessionStore } from '@myagentroam/agent/session-store';
import { AgentError } from '../../../mar-agent/src/error.js';
import { acquireFileLock } from '../../../mar-agent/src/storage/file-lock.js';
type CreateAgent = NonNullable<
  NonNullable<ConstructorParameters<typeof MarAgentManagedRunController>[2]>['createAgent']
>;

describe('MAR Agent managed run projection', () => {
  it('forwards the Compact command owner without passing the command text as focus', async () => {
    const host = {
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
    };
    const controller = new MarAgentManagedRunController(new MarAgentRunner(), host);
    const run = vi
      .spyOn(
        controller as unknown as {
          run(input: unknown): Promise<void>;
        },
        'run'
      )
      .mockResolvedValue();
    const model: MarAgentRuntimeModelConfiguration = {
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

    await controller.executeCommand(
      {
        id: 'session',
        runner: 'mar-agent',
        cwd: '/workspace',
        externalSessionId: 'native-session',
        nativeControl: 'MAR_MANAGED',
        modelId: 'coding',
        effort: null,
        access: 'full-access'
      } as NodeAgentSession,
      { id: 'compact' } as never,
      '/compact',
      {
        secretEnvironment: {},
        executionContext: new MarAgentRunner().prepareExecutionContext({ marAgentModel: model }),
        initiatedByUserId: 7
      }
    );

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session',
        mode: 'compact',
        input: '',
        initiatedByUserId: 7
      })
    );

    controller.start({
      type: 'run.start',
      id: 'message',
      payload: {
        runner: 'mar-agent',
        runId: 'run-start',
        sessionId: 'session',
        input: 'continue',
        cwd: '/workspace',
        model: 'coding',
        access: 'auto',
        marAgentModel: model
      }
    } as never);
    expect(run).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: 'session', access: 'auto', mode: 'run' })
    );
    const permissionStop = {
      action: 'ask' as const,
      reason: 'Confirm before changing files.',
      source: {
        sessionId: 'session',
        executionId: 'execution',
        callId: 'blocked-call',
        toolName: 'write_file'
      }
    };
    (
      controller as unknown as {
        project(runId: string, event: AgentEvent): void;
      }
    ).project('run-start', {
      eventId: 'event',
      sequence: 1,
      timestamp: '2026-10-15T00:00:00.000Z',
      sessionId: 'session',
      executionId: 'execution',
      turnId: 'turn',
      type: 'tool.failed',
      toolName: 'write_file',
      callId: 'blocked-call',
      code: 'MAR_AGENT_PERMISSION_ASK',
      message: permissionStop.reason,
      permissionStop
    });
    const projectedItem = host.emitItem.mock.calls.at(-1)?.[1];
    expect(projectedItem).toMatchObject({ kind: 'tool_call', permissionStop });
    expect(projectedItem?.payload).not.toHaveProperty('permissionStop');
  });
  it('publishes a real SDK lock error before run.failed without exposing its cause', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-node-runner-domain-error-'));
    const lockPath = join(directory, 'index.lock');
    let releaseHeldLock: (() => Promise<void>) | undefined;
    let lockFailure: unknown;
    let unexpectedRelease: (() => Promise<void>) | undefined;

    try {
      releaseHeldLock = await acquireFileLock(lockPath);
      try {
        unexpectedRelease = await acquireFileLock(lockPath, 'Session index is busy.', 0);
      } catch (error) {
        lockFailure = error;
      }
      expect(unexpectedRelease).toBeUndefined();
      expect(lockFailure).toBeInstanceOf(AgentError);
      expect(lockFailure).toMatchObject({
        code: 'MAR_AGENT_SESSION_LOCKED',
        publicMessage: 'Session index is busy.'
      });
      const sdkError = lockFailure as AgentError;
      const originalCause = sdkError.cause;
      expect(originalCause).toBeInstanceOf(Error);
      expect(['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EPERM']).toContain(
        (originalCause as NodeJS.ErrnoException).code
      );

      const publications: Array<{ readonly type: string; readonly value: unknown }> = [];
      const dispose = vi.fn(async () => undefined);
      const handle = () => ({
        executionId: 'execution-lock-error',
        initialInputCommit: async () => false,
        async *[Symbol.asyncIterator]() {},
        result: async () => {
          throw lockFailure;
        },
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
          workspace: directory,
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
      }));
      const host = {
        ...executionActivity(),
        adopt: vi.fn(),
        promote: vi.fn(),
        syncTitle: vi.fn(async () => false),
        emit: vi.fn((_runId: string, type: string, payload: unknown, status?: string) =>
          publications.push({ type, value: { payload, status } })
        ),
        emitItem: vi.fn((_runId: string, item: unknown) =>
          publications.push({ type: 'item', value: item })
        ),
        run: vi.fn(),
        commandState: vi.fn(),
        setCommandState: vi.fn(),
        clearCommandState: vi.fn(),
        commandStates: vi.fn(() => []),
        webSearch: vi.fn()
      };
      const controller = new MarAgentManagedRunController(new MarAgentRunner(), host, {
        createAgent
      });
      let controllerDisposed = false;

      try {
        const model: MarAgentRuntimeModelConfiguration = {
          ...runtimeModelDefaults,
          id: 'coding',
          name: 'Coding',
          protocol: 'ANTHROPIC_MESSAGES',
          baseUrl: 'https://example.test',
          credential: { type: 'INLINE_API_KEY', value: 'test-key' },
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
        controller.start({
          type: 'run.start',
          id: 'message',
          payload: {
            runner: 'mar-agent',
            runId: 'run-lock-projection',
            sessionId: 'native-session',
            input: 'continue',
            cwd: directory,
            model: 'coding',
            access: 'full-access',
            externalSessionId: 'native-session',
            marAgentModel: model
          }
        } as never);

        await vi.waitFor(() =>
          expect(host.emit).toHaveBeenCalledWith(
            'run-lock-projection',
            'run.failed',
            expect.anything(),
            'FAILED'
          )
        );

        const itemIndex = publications.findIndex(({ type }) => type === 'item');
        const failureIndex = publications.findIndex(({ type }) => type === 'run.failed');
        expect(itemIndex).toBeGreaterThanOrEqual(0);
        expect(itemIndex).toBeLessThan(failureIndex);
        expect(publications[itemIndex]?.value).toMatchObject({
          kind: 'error',
          status: 'FAILED',
          payload: {
            code: 'MAR_AGENT_SESSION_LOCKED',
            message: 'Session index is busy.',
            httpStatus: null,
            recoverable: true,
            retryAfterMs: null
          }
        });
        expect(publications[failureIndex]?.value).toEqual({
          payload: {
            code: 'MAR_AGENT_SESSION_LOCKED',
            message: 'Session index is busy.',
            httpStatus: null
          },
          status: 'FAILED'
        });
        expect(
          publications
            .filter(({ type }) => ['run.failed', 'run.completed', 'run.cancelled'].includes(type))
            .map(({ type }) => type)
        ).toEqual(['run.failed']);
        expect(JSON.stringify(publications)).not.toContain(lockPath);
        expect(sdkError.cause).toBe(originalCause);

        await controller.dispose();
        controllerDisposed = true;
        expect(dispose).toHaveBeenCalledOnce();
      } finally {
        if (!controllerDisposed) await controller.dispose();
      }
    } finally {
      try {
        await unexpectedRelease?.();
      } finally {
        try {
          await releaseHeldLock?.();
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
    }
  });
  it('renews a Session runtime lease at Execution admission before asynchronous setup', async () => {
    vi.useFakeTimers();
    try {
      const store = { close: vi.fn(async () => undefined) };
      const openSessionStore = vi.fn(async () => store as unknown as SessionStore);
      let blockDispose = false;
      let releaseBlockedDispose: (() => void) | undefined;
      const dispose = vi.fn(async () => {
        if (!blockDispose) return;
        await new Promise<void>((resolve) => (releaseBlockedDispose = resolve));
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
      const createAgent = vi.fn(async (_options: Parameters<CreateAgent>[0]) => ({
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
        { createAgent, openSessionStore }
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
        titleGeneration: false,
        codeMode: false,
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

      expect(openSessionStore).not.toHaveBeenCalled();
      await run({ ...input, runId: 'run-1' });
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
      const continuation = run({ ...input, runId: 'run-2' });
      vi.advanceTimersByTime(1);
      await Promise.resolve();

      expect(createAgent).toHaveBeenCalledTimes(1);
      expect(dispose).not.toHaveBeenCalled();
      await continuation;
      expect(session.run).toHaveBeenCalledTimes(2);

      blockDispose = true;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(dispose).toHaveBeenCalledTimes(1);
      const takeover = run({ ...input, runId: 'run-3' });
      await Promise.resolve();
      expect(createAgent).toHaveBeenCalledTimes(1);
      blockDispose = false;
      releaseBlockedDispose?.();
      await takeover;
      expect(createAgent).toHaveBeenCalledTimes(2);
      expect(openSessionStore).toHaveBeenCalledTimes(1);
      expect(createAgent.mock.calls.map(([options]) => options.sessionStore)).toEqual([
        store,
        store
      ]);
      expect(store.close).not.toHaveBeenCalled();
      await run({ ...input, runId: 'run-4', personalInstructions: 'changed' });
      expect(createAgent).toHaveBeenCalledTimes(2);
      expect(dispose).toHaveBeenCalledTimes(1);
      const latestAgent = await createAgent.mock.results.at(-1)!.value;
      expect(latestAgent.setSystemInstruction).toHaveBeenCalledWith('changed');
      await run({
        ...input,
        runId: 'guided-reply',
        personalInstructions: 'changed',
        intelligentUi: true
      });
      expect(latestAgent.setSystemInstruction).toHaveBeenCalledExactlyOnceWith('changed');
      await run({
        ...input,
        runId: 'plain-reply',
        personalInstructions: 'changed',
        intelligentUi: false
      });
      expect(latestAgent.setSystemInstruction).toHaveBeenCalledExactlyOnceWith('changed');
      expect(createAgent).toHaveBeenCalledTimes(2);
      await controller.releaseSession('native-session');
      expect(dispose).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(dispose).toHaveBeenCalledTimes(2);
      expect(store.close).not.toHaveBeenCalled();
      await run({ ...input, runId: 'run-5' });
      blockDispose = true;
      const shutdown = controller.dispose();
      await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(3));
      try {
        expect(store.close).not.toHaveBeenCalled();
      } finally {
        releaseBlockedDispose?.();
      }
      await shutdown;
      await controller.dispose();
      expect(store.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it('makes the Session runtime available before publishing a terminal continuation event', async () => {
    const dispose = vi.fn(async () => undefined);
    let execution = 0;
    let permissionStopNext = false;
    const handle = () => {
      const executionId = `execution-${++execution}`;
      const permissionStop = permissionStopNext
        ? {
            action: 'ask' as const,
            reason: 'Confirm before changing files.',
            source: {
              sessionId: 'native-session',
              executionId,
              callId: 'blocked-call',
              toolName: 'apply_patch'
            }
          }
        : undefined;
      permissionStopNext = false;
      return {
        executionId,
        initialInputCommit: async () => true,
        async *[Symbol.asyncIterator]() {},
        result: async () => ({
          executionId,
          status: 'completed' as const,
          finalAnswer: permissionStop === undefined ? 'done' : '',
          ...(permissionStop === undefined ? {} : { permissionStop })
        }),
        cancel: vi.fn()
      };
    };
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
      reconfigureModels: vi.fn(async () => undefined),
      extensionDiagnostics: () => [],
      observeSessionExecutions: () => ({ sessions: [], unsubscribe() {} }),
      dispose
    }));
    let startContinuation: (() => void) | undefined;
    const host = {
      ...executionActivity(),
      adopt: vi.fn(),
      promote: vi.fn(),
      syncTitle: vi.fn(),
      emit: vi.fn((runId: string, _eventType: string, _payload: unknown, status?: string) => {
        if (runId === 'run-1' && status === 'SUCCEEDED') startContinuation?.();
      }),
      emitItem: vi.fn(),
      run: vi.fn(),
      commandState: vi.fn(),
      setCommandState: vi.fn(),
      clearCommandState: vi.fn(),
      commandStates: vi.fn(() => []),
      webSearch: vi.fn()
    };
    const controller = new MarAgentManagedRunController(new MarAgentRunner(), host, {
      createAgent
    });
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
      input: 'continue goal',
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
    let continuation: Promise<void> | undefined;
    startContinuation = () => {
      continuation = run({ ...input, runId: 'run-2' });
    };

    try {
      await run({ ...input, runId: 'run-1' });
      await continuation;

      expect(session.run).toHaveBeenCalledTimes(2);
      expect(session.run).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ permissionMode: 'full-access' })
      );
      expect(createAgent).toHaveBeenCalledTimes(1);
      expect(dispose).not.toHaveBeenCalled();
      expect(host.emit).not.toHaveBeenCalledWith(
        'run-2',
        'run.failed',
        expect.objectContaining({ message: 'MAR_AGENT_SESSION_RUNTIME_ACTIVE' }),
        'FAILED'
      );

      permissionStopNext = true;
      await run({ ...input, runId: 'run-3', access: 'auto' });
      expect(session.run).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({ permissionMode: 'auto' })
      );
      expect(host.emit).toHaveBeenCalledWith(
        'run-3',
        'run.completed',
        expect.objectContaining({
          status: 'INTERRUPTED',
          code: 'MAR_AGENT_PERMISSION_ASK',
          message: 'Confirm before changing files.'
        }),
        'INTERRUPTED'
      );
      await run({ ...input, runId: 'run-4', access: 'auto', mode: 'plan' });
      expect(session.plan).toHaveBeenCalledWith(
        expect.objectContaining({ permissionMode: 'auto' })
      );
    } finally {
      await controller.dispose();
    }
  });
  it('rebinds Execution-scoped MCP without disposing the warm Session runtime', async () => {
    const dispose = vi.fn(async () => undefined);
    const observed: Array<{ executionId: string; tools: string[]; content: string }> = [];
    const executionIds: string[] = [];
    let execution = 0;
    const createAgent: CreateAgent = vi.fn(async (options) => {
      const session = {
        id: 'native-session',
        subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })),
        openRun: vi.fn(),
        joinExecution: () => undefined,
        run: vi.fn(() => {
          const executionId = `sdk-execution-${++execution}`;
          executionIds.push(executionId);
          return {
            executionId,
            initialInputCommit: async () => true,
            async *[Symbol.asyncIterator]() {},
            result: async () => {
              const signal = new AbortController().signal;
              await options.host.prepareExecution?.('native-session', signal);
              const tools =
                (await options.host.listMcpTools?.({
                  sessionId: 'native-session',
                  executionId,
                  claimExecutionScope: true
                })) ?? [];
              const output = await options.host.callMcpTool?.(
                {
                  name: 'mcp__execution_server__echo',
                  arguments: { value: executionId }
                },
                signal,
                { sessionId: 'native-session', executionId }
              );
              observed.push({
                executionId,
                tools: tools.map((tool: ClientToolDefinition) => tool.name),
                content: output?.content ?? ''
              });
              return {
                executionId,
                status: 'completed' as const,
                finalAnswer: 'done'
              };
            },
            cancel: vi.fn()
          };
        }),
        steer: vi.fn(async () => ({ status: 'notAccepted' as const })),
        plan: vi.fn(),
        compact: vi.fn(),
        cancel: vi.fn()
      };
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
    const mcpServer = (capability: string) => ({
      name: 'execution server',
      transport: 'STDIO' as const,
      command: process.execPath,
      args: [fileURLToPath(new URL('../support/mar-agent-mcp-server.mjs', import.meta.url))],
      environment: { CAPABILITY: capability },
      lifecycle: 'EXECUTION' as const
    });
    const input = {
      sessionId: 'native-session',
      input: 'continue',
      cwd: process.cwd(),
      model,
      models: [model],
      effort: '',
      access: 'full-access' as const,
      mode: 'run' as const,
      externalSessionId: 'native-session',
      images: [] as const
    };

    try {
      await run({ ...input, runId: 'run-1', mcpServers: [mcpServer('first')] });
      const createdHost = (createAgent as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]
        .host as AgentHost;
      await expect(
        createdHost.callMcpTool?.(
          { name: 'mcp__execution_server__echo', arguments: { value: 'stale' } },
          new AbortController().signal,
          { sessionId: 'native-session', executionId: executionIds[0]! }
        )
      ).rejects.toMatchObject({ code: 'MAR_AGENT_MCP_FAILED' });

      await run({ ...input, runId: 'run-2', mcpServers: [mcpServer('second')] });

      expect(createAgent).toHaveBeenCalledTimes(1);
      expect(dispose).not.toHaveBeenCalled();
      expect(observed).toEqual([
        {
          executionId: 'sdk-execution-1',
          tools: ['mcp__execution_server__echo'],
          content: '{"value":"sdk-execution-1"}'
        },
        {
          executionId: 'sdk-execution-2',
          tools: ['mcp__execution_server__echo'],
          content: '{"value":"sdk-execution-2"}'
        }
      ]);
      await run({
        ...input,
        runId: 'run-3',
        secretEnvironment: {
          MAR_CTL_CONTEXT_REQUIRED: '1',
          MAR_CTL_USER_TOKEN: 'execution-credential',
          MAR_CTL_SERVER_URL: 'https://server.test',
          MAR_CTL_NODE_ID: 'node',
          MAR_CTL_WORKSPACE_ID: 'workspace'
        },
        mcpServers: [
          mcpServer('third'),
          { ...mcpServer('hidden'), name: 'mar_schedule', command: 'must-not-start-schedule-mcp' }
        ]
      });
      expect(observed.at(-1)?.tools).toEqual(['mcp__execution_server__echo']);
      await run({
        ...input,
        runId: 'run-4',
        mcpServers: [mcpServer('fourth'), { ...mcpServer('fallback'), name: 'mar_schedule' }]
      });
      expect(observed.at(-1)?.tools).toContain('mcp__mar_schedule__echo');
    } finally {
      await controller.dispose();
    }
  });
  it('rebinds Computer Use and keeps debug discovery stable across manual and scheduled Runs', async () => {
    const operator = new WorkbenchOperatorControl(vi.fn());
    const releaseTab = vi.fn(async () => {});
    const local = vi.spyOn(operator, 'local').mockResolvedValue({
      environment: {
        MAR_WORKBENCH_ROOT: '/workspace',
        MAR_WORKBENCH_SOCKET: 'manual',
        PATH: '/bin'
      },
      close: releaseTab
    });
    const close = vi.fn(async () => undefined);
    const releaseSession = vi.fn(async () => undefined);
    const disposeComputerUse = vi.fn(async () => undefined);
    const calls: string[] = [];
    const computerUse = {
      bind: vi.fn(async () => ({
        tools: [
          {
            name: 'mcp__mar_computer__exec',
            description: 'Computer Use',
            inputSchema: { type: 'object', properties: {} }
          },
          {
            name: 'mcp__mar_computer__wait',
            description: 'Wait for Computer Use',
            inputSchema: { type: 'object', properties: {} }
          }
        ],
        call: vi.fn(async (_call: unknown) => {
          calls.push('called');
          return { content: 'observed' };
        }),
        close
      })),
      releaseSession,
      dispose: disposeComputerUse
    };
    let execution = 0;
    const createAgent: CreateAgent = vi.fn(async (options) => {
      const session = {
        id: 'native-session',
        subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })),
        openRun: vi.fn(),
        joinExecution: () => undefined,
        run: vi.fn(() => {
          const executionId = `sdk-execution-${++execution}`;
          return {
            executionId,
            initialInputCommit: async () => true,
            async *[Symbol.asyncIterator]() {},
            result: async () => {
              const signal = new AbortController().signal;
              await options.host.prepareExecution?.('native-session', signal);
              const tools =
                (await options.host.listMcpTools?.({
                  sessionId: 'native-session',
                  executionId,
                  claimExecutionScope: true
                })) ?? [];
              expect(tools.map((tool: ClientToolDefinition) => tool.name)).toContain(
                'mcp__mar_computer__exec'
              );
              const catalog = await options.host.listMcpToolCatalog?.({
                sessionId: 'native-session',
                executionId,
                claimExecutionScope: true
              });
              expect(
                catalog?.tools.map(
                  ({
                    definition,
                    rawName
                  }: {
                    definition: ClientToolDefinition;
                    rawName: string;
                  }) => [definition.name, rawName]
                )
              ).toEqual([
                ['mcp__mar_computer__exec', 'exec'],
                ['mcp__mar_computer__wait', 'wait']
              ]);
              const extensions = await options.host.listExecutionExtensions?.({
                sessionId: 'native-session',
                executionId,
                claimExecutionScope: true
              });
              expect(
                extensions?.skills?.map(
                  (skill: import('@myagentroam/agent/host').HostSkill) => skill.name
                )
              ).toContain('computer-use');
              expect(extensions?.skills).toContainEqual(workbenchDebugSkill);
              expect(extensions?.skills).not.toContainEqual(
                expect.objectContaining({ name: 'mini-app-dev' })
              );
              expect(extensions).not.toHaveProperty('environment');
              await options.host.callMcpTool?.(
                { name: 'mcp__mar_computer__exec', arguments: { code: '' } },
                signal,
                { sessionId: 'native-session', executionId }
              );
              return {
                executionId,
                status: 'completed' as const,
                finalAnswer: 'done'
              };
            },
            cancel: vi.fn()
          };
        }),
        steer: vi.fn(async () => ({ status: 'notAccepted' as const })),
        plan: vi.fn(),
        compact: vi.fn(),
        cancel: vi.fn()
      };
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
        dispose: vi.fn(async () => undefined)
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
        operator,
        run: (id) =>
          ({
            workspaceId: 'workspace',
            initiatedByUserId: 7,
            ...(id === 'run-2' ? { source: 'SCHEDULED' } : {})
          }) as import('../../src/runtime-model.js').NodeAgentRun,
        commandState: vi.fn(),
        setCommandState: vi.fn(),
        clearCommandState: vi.fn(),
        commandStates: vi.fn(() => []),
        webSearch: vi.fn()
      },
      { createAgent, computerUse, resourceIdleTtlMs: 20 }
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
      inputCapabilities: ['TEXT', 'IMAGE'],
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
      sessionId: 'temporary-session',
      input: 'continue',
      cwd: '/workspace',
      model,
      models: [model],
      effort: '',
      access: 'full-access' as const,
      mode: 'run' as const,
      externalSessionId: 'native-session',
      mcpServers: [] as const,
      images: [] as const,
      computerUseEnabled: true
    };

    await run({ ...input, runId: 'run-1' });
    await run({ ...input, runId: 'run-2' });

    expect(local).toHaveBeenCalledExactlyOnceWith(
      7,
      'workspace',
      input.sessionId,
      'run-1',
      input.cwd
    );
    expect(releaseTab).toHaveBeenCalledOnce();
    expect(computerUse.bind).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ runId: 'run-1', sessionId: 'native-session' })
    );
    expect(computerUse.bind).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ runId: 'run-2', sessionId: 'native-session' })
    );
    expect(calls).toEqual(['called', 'called']);
    expect(close).toHaveBeenCalledTimes(2);
    expect(releaseSession).not.toHaveBeenCalled();

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(releaseSession).toHaveBeenCalledWith('native-session');
    await controller.dispose();
    expect(disposeComputerUse).toHaveBeenCalledTimes(1);
  });
  it('rebinds a dynamic runtime ticket without releasing retained Session resources', async () => {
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
    const modelFactory = {
      create: vi.fn(() => [])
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

    expect(createAgent).toHaveBeenCalledTimes(1);
    expect(dispose).not.toHaveBeenCalled();
    expect(reconfigureModels).toHaveBeenCalledWith({
      models: [],
      defaultModelId: 'coding'
    });
    expect(modelFactory.create).toHaveBeenLastCalledWith([secondModel], {
      runtimeScopeId: 'scope-2',
      executionId: 'run-2'
    });
    await controller.dispose();
  });
});

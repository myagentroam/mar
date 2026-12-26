import { runtimeModelDefaults } from './support/runtime-model-defaults.js';
import { chromium } from 'playwright';
import { executionActivity } from './support/execution-activity.js';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as operational from '../../src/operational.js';
import type { ExecutionHandle } from '@myagentroam/agent';
import { LocalAgentHost } from '@myagentroam/agent/host';
import { createEnvelope, type MarAgentRuntimeModelConfiguration } from '@myagentroam/protocol';
import * as browserCli from '../../src/browser/browser-cli-scope.js';
import { MarAgentRunner } from '../../src/runner/mar-agent-runner.js';
import { RunnerRegistry } from '../../src/runner/runner-registry.js';
import { NodeControlMessageService } from '../../src/service/node-control-message-service.js';
import {
  MarAgentManagedRunController,
  resolveRunModels
} from '../../src/runner/mar-agent/managed-run-controller.js';
import { MarAgentMcpClientCache, MarAgentMcpClientPool } from '@myagentroam/agent/host/mcp';

type Options = NonNullable<ConstructorParameters<typeof MarAgentManagedRunController>[2]>;
type Phase = 'admission' | 'open' | 'refresh' | 'computer' | 'mcp' | 'browser';

afterEach(() => vi.restoreAllMocks());
beforeEach(() => vi.spyOn(operational, 'nodeLog').mockImplementation(() => undefined));

async function fixture(phase: Phase, mode: 'run' | 'plan' | 'compact' = 'run') {
  const cwd = await mkdtemp(join(tmpdir(), 'mar-preparation-cancellation-'));
  let entered!: () => void;
  let unblock!: () => void;
  const reached = new Promise<void>((resolve) => (entered = resolve));
  const gate = new Promise<void>((resolve) => (unblock = resolve));
  let blocked = false;
  let preparationFailure = false;
  const wait = async (stage: Phase) => {
    if (stage !== phase || blocked) return;
    blocked = true;
    entered();
    await gate;
    if (preparationFailure) throw new Error('FIXTURE_PREPARATION_FAILED');
  };
  const handle: ExecutionHandle = {
    executionId: 'sdk-execution',
    initialInputCommit: async () => true,
    async *[Symbol.asyncIterator]() {},
    result: async () => ({
      executionId: 'sdk-execution',
      status: 'completed',
      finalAnswer: 'done'
    }),
    cancel: vi.fn()
  };
  const session = {
    id: 'native-session',
    run: vi.fn(() => handle),
    plan: vi.fn(() => handle),
    compact: vi.fn(() => handle)
  };
  let sdkHost!: LocalAgentHost;
  // The port mock follows the SDK boundary: a receipt is available independently
  // of preparation; completion and execution events remain behind preparation.
  const sdkSession = {
    id: session.id,
    ...Object.fromEntries(
      (['run', 'plan', 'compact'] as const).map((kind) => [
        kind,
        () => {
          const execution = session[kind]();
          const lifetime = new AbortController();
          const prepared = sdkHost.prepareExecution(session.id, lifetime.signal);
          void prepared.catch(() => undefined);
          return {
            ...execution,
            cancel: () => {
              lifetime.abort();
              execution.cancel();
            },
            async *[Symbol.asyncIterator]() {
              try {
                await prepared;
              } catch {
                return;
              }
              yield* execution;
            },
            async result() {
              try {
                await prepared;
              } catch (error) {
                if (!lifetime.signal.aborted) throw error;
                return { executionId: execution.executionId, status: 'cancelled', finalAnswer: '' };
              }
              return execution.result();
            }
          };
        }
      ])
    )
  };
  const agent = {
    createSession: vi.fn(async () => {
      await wait('open');
      return sdkSession;
    }),
    openSession: vi.fn(async () => {
      await wait('open');
      return sdkSession;
    }),
    getSession: vi.fn(async () => ({
      id: session.id,
      title: 'Fixture',
      automaticTitlePending: false
    })),
    reconfigureModels: vi.fn(async () => undefined),
    dispose: vi.fn(async () => sdkHost?.dispose())
  };
  const createAgent = vi.fn(async (input: { host: LocalAgentHost }) => {
    sdkHost = input.host;
    return agent;
  });
  if (phase === 'browser') {
    // Exercise real scope creation and cleanup even on hosts without Chromium.
    vi.spyOn(chromium, 'executablePath').mockReturnValue(process.execPath);
    const open = browserCli.openBrowserCliScope;
    vi.spyOn(browserCli, 'openBrowserCliScope').mockImplementation(async (scope) => {
      const binding = await open(scope);
      await wait('browser');
      return binding;
    });
  }
  const releaseEnvironment = vi.fn();
  const retainEnvironment = vi.fn(() => releaseEnvironment);
  const binding = { tools: [], call: vi.fn(), close: vi.fn(async () => undefined) };
  const bind = vi.fn<NonNullable<Options['computerUse']>['bind']>(async () => {
    await wait('computer');
    return binding;
  });
  const refresh = vi
    .spyOn(MarAgentMcpClientPool.prototype, 'refreshForExecution')
    .mockImplementation(async () => wait('refresh'));
  const releaseMcp = vi.fn(async () => undefined);
  if (phase === 'mcp') {
    const acquire = MarAgentMcpClientCache.prototype.acquire;
    vi.spyOn(MarAgentMcpClientCache.prototype, 'acquire').mockImplementation(async function (
      this: MarAgentMcpClientCache,
      servers,
      directory,
      options
    ) {
      if (options?.reusable !== false) return acquire.call(this, servers, directory, options);
      await wait('mcp');
      return {
        pool: new MarAgentMcpClientPool(),
        release: releaseMcp
      };
    });
  }
  const activity = executionActivity();
  type BrowserUse = NonNullable<
    ConstructorParameters<typeof MarAgentManagedRunController>[1]['browserUse']
  >;
  const host = {
    ...activity,
    browserUse: vi.fn<BrowserUse>().mockResolvedValue(undefined),
    adopt: vi.fn(),
    promote: vi.fn(),
    syncTitle: vi.fn(async () => false),
    recordExecutionModel: vi.fn(),
    settleSdkInitialInput: vi.fn(),
    emit: vi.fn((runId: string, _type: string, _payload: unknown, status?: string) => {
      if (
        status === 'SUCCEEDED' ||
        status === 'FAILED' ||
        status === 'CANCELLED' ||
        status === 'INTERRUPTED'
      )
        activity.active.delete(runId);
    }),
    emitItem: vi.fn(),
    run: vi.fn(),
    commandState: vi.fn(),
    setCommandState: vi.fn(),
    clearCommandState: vi.fn(),
    commandStates: vi.fn(() => []),
    webSearch: vi.fn()
  };
  const runner = new MarAgentRunner();
  const computerUse = {
    bind,
    releaseSession: vi.fn(),
    dispose: vi.fn()
  };
  const controller = new MarAgentManagedRunController(runner, host, {
    createAgent: createAgent as unknown as NonNullable<Options['createAgent']>,
    retainEnvironment,
    computerUse
  });
  runner.bindControl({
    start: (envelope) => controller.start(envelope),
    cancel: (runId, intent) => controller.cancel(runId, intent),
    respondUserInput: (runId, requestId, answers) =>
      controller.respondUserInput(runId, requestId, answers)
  });
  const configuration: MarAgentRuntimeModelConfiguration = {
    ...runtimeModelDefaults,
    id: 'fixture',
    name: 'Fixture',
    protocol: 'ANTHROPIC_MESSAGES',
    baseUrl: 'https://fixture.invalid',
    credential: { type: 'INLINE_API_KEY', value: 'fixture-only' },
    modelId: 'upstream-fixture',
    contextWindowTokens: 200_000,
    maxOutputTokens: 4096,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: [],
    hostedWebSearch: false,
    responsesPreviousResponseId: false,
    enabled: true
  };
  const model = resolveRunModels(configuration, [configuration])[0]!;
  const input = {
    sessionId: session.id,
    input: 'fixture input',
    cwd,
    model,
    models: [model],
    effort: '',
    mode,
    mcpServers:
      phase === 'mcp'
        ? [{ name: 'fixture', transport: 'HTTP' as const, lifecycle: 'EXECUTION' as const }]
        : [],
    images: []
  };
  const run = (controller as unknown as { run(input: unknown): Promise<void> }).run.bind(
    controller
  );
  return {
    cwd,
    controller,
    computerUse,
    runners: new RunnerRegistry([runner]),
    host,
    session,
    handle,
    createAgent,
    retainEnvironment,
    releaseEnvironment,
    agent,
    model,
    binding,
    releaseMcp,
    refresh,
    reached,
    unblock,
    failPreparation: () => {
      preparationFailure = true;
    },
    run: (runId: string, overrides: Record<string, unknown> = {}) =>
      run({ ...input, runId, ...overrides }),
    close: async () => {
      unblock();
      try {
        await controller.dispose();
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    }
  };
}

it.each(['run', 'plan'] as const)(
  'forwards the SDK input receipt before %s finishes',
  async (mode) => {
    const f = await fixture('open', mode);
    const committed = Promise.withResolvers<boolean>();
    const done = Promise.withResolvers<Awaited<ReturnType<ExecutionHandle['result']>>>();
    const result = {
      executionId: f.handle.executionId,
      status: 'completed' as const,
      finalAnswer: ''
    };
    f.session[mode].mockReturnValueOnce({
      ...f.handle,
      turnId: 'native-turn',
      initialInputTimestamp: '2026-12-19T14:09:08.987Z',
      initialInputCommit: () => committed.promise,
      result: () => done.promise
    });
    const running = f.run('awaiting-input');
    try {
      await f.reached;
      f.unblock();
      await vi.waitFor(() => expect(f.session[mode]).toHaveBeenCalledOnce());
      expect(f.host.settleSdkInitialInput).not.toHaveBeenCalled();

      expect(f.host.recordExecutionModel).not.toHaveBeenCalled();
      committed.resolve(true);
      await vi.waitFor(() =>
        expect(f.host.settleSdkInitialInput).toHaveBeenCalledExactlyOnceWith(
          'awaiting-input',
          'committed',
          'before:native-turn',
          Date.parse('2026-12-19T14:09:08.987Z')
        )
      );
      expect(f.host.recordExecutionModel).toHaveBeenCalledExactlyOnceWith(
        'native-session',
        'fixture',
        'upstream-fixture'
      );
      expect(f.host.emit).not.toHaveBeenCalledWith(
        'awaiting-input',
        'run.completed',
        expect.anything(),
        'SUCCEEDED'
      );
    } finally {
      committed.resolve(false);
      done.resolve(result);
      await running;
      await f.close();
    }
  }
);

it.each(['result', 'events'] as const)(
  'reports ambiguous input independently of a rejected SDK %s',
  async (failure) => {
    const f = await fixture('open');
    const error = Object.assign(new Error('Fixture execution failed.'), {
      code: 'FIXTURE_EXECUTION_FAILED'
    });
    f.session.run.mockReturnValueOnce({
      ...f.handle,
      initialInputCommit: async () => undefined,
      async *[Symbol.asyncIterator]() {
        if (failure === 'events') throw error;
        yield* f.handle;
      },
      result:
        failure === 'result'
          ? async () => {
              throw error;
            }
          : f.handle.result
    });
    const running = f.run('ambiguous-input');
    try {
      await f.reached;
      f.unblock();
      await running;
      expect(f.host.settleSdkInitialInput).toHaveBeenCalledExactlyOnceWith(
        'ambiguous-input',
        'unconfirmed'
      );
      expect(f.host.emit).toHaveBeenCalledWith(
        'ambiguous-input',
        'run.failed',
        expect.objectContaining({ code: error.code, message: error.message }),
        'FAILED'
      );
    } finally {
      await f.close();
    }
  }
);

it.each(['SUCCEEDED', 'FAILED', 'CANCELLED'] as const)(
  'closes the Playwright scope when a Run ends as %s',
  async (status) => {
    const f = await fixture('browser');
    f.host.browserUse.mockResolvedValue(vi.fn());
    if (status === 'FAILED')
      f.handle.result = async () => {
        throw new Error('FIXTURE_EXECUTION_FAILED');
      };
    const running = f.run('browser-scope', { browserUseEnabled: true });
    try {
      await f.reached;
      const [, scope, signal] = f.host.browserUse.mock.calls[0]!;
      const root = browserCli.browserCliRoot(scope);
      await access(join(root, 'active'));
      if (status === 'CANCELLED') expect(f.controller.cancel('browser-scope', 'CANCEL')).toBe(true);
      f.unblock();
      await running;
      await expect(access(root)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(signal.aborted).toBe(true);
      expect(f.host.emit).toHaveBeenCalledWith(
        'browser-scope',
        expect.any(String),
        expect.anything(),
        status
      );
    } finally {
      await f.close();
      await running;
    }
  }
);

it.each(['idle expiry', 'session release', 'controller disposal'] as const)(
  'retains the environment until Runtime %s and releases it exactly once',
  async (release) => {
    const f = await fixture('admission');
    vi.useFakeTimers();
    try {
      const environment = { MAR_GIT_TOKEN: 'fixture-capability' };
      await f.run('first', { secretEnvironment: environment });
      await f.run('second', { secretEnvironment: environment });
      expect(f.retainEnvironment).toHaveBeenCalledExactlyOnceWith(environment);
      expect(f.releaseEnvironment).not.toHaveBeenCalled();
      if (release === 'idle expiry') {
        await vi.advanceTimersByTimeAsync(599_999);
        expect(f.releaseEnvironment).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      } else if (release === 'session release') {
        await f.controller.releaseSession('native-session');
      } else await f.controller.dispose();
      expect(f.agent.dispose).toHaveBeenCalledOnce();
      expect(f.releaseEnvironment).toHaveBeenCalledOnce();
      expect(f.agent.dispose.mock.invocationCallOrder[0]).toBeLessThan(
        f.releaseEnvironment.mock.invocationCallOrder[0]!
      );
      await f.controller.dispose();
      expect(f.releaseEnvironment).toHaveBeenCalledOnce();
    } finally {
      await f.close();
      vi.useRealTimers();
    }
  }
);

it('returns the environment reference after Runtime creation fails and acquires it again on retry', async () => {
  const f = await fixture('admission');
  try {
    f.createAgent.mockRejectedValueOnce(new Error('FIXTURE_AGENT_CREATION_FAILED'));
    await f.run('failed');
    expect(f.host.emit).toHaveBeenCalledWith('failed', 'run.failed', expect.anything(), 'FAILED');
    expect(f.retainEnvironment).toHaveBeenCalledOnce();
    expect(f.releaseEnvironment).toHaveBeenCalledOnce();
    await f.run('retry');
    expect(f.retainEnvironment).toHaveBeenCalledTimes(2);
    expect(f.releaseEnvironment).toHaveBeenCalledOnce();
    await f.controller.dispose();
    expect(f.releaseEnvironment).toHaveBeenCalledTimes(2);
  } finally {
    await f.close();
  }
});

it('rejects an expired environment before creating an Agent and permits a fresh retry', async () => {
  const f = await fixture('admission');
  try {
    f.retainEnvironment.mockImplementationOnce(() => {
      throw new Error('GIT_CREDENTIAL_CONTEXT_EXPIRED');
    });
    await f.run('failed');
    expect(f.host.emit).toHaveBeenCalledWith('failed', 'run.failed', expect.anything(), 'FAILED');
    expect(f.createAgent).not.toHaveBeenCalled();
    expect(f.releaseEnvironment).not.toHaveBeenCalled();
    await f.run('retry');
    expect(f.createAgent).toHaveBeenCalledOnce();
    await f.controller.dispose();
    expect(f.releaseEnvironment).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

it.each(['acquiring', 'running', 'idle'] as const)(
  'does not let an old finalizer reclaim or extend the %s continuation lease',
  async (phase) => {
    const f = await fixture('admission');
    let enterClose!: () => void;
    let finishClose!: () => void;
    let enterNext!: () => void;
    let finishNext!: () => void;
    const closing = new Promise<void>((resolve) => (enterClose = resolve));
    const closeGate = new Promise<void>((resolve) => (finishClose = resolve));
    const nextEntered = new Promise<void>((resolve) => (enterNext = resolve));
    const nextGate = new Promise<void>((resolve) => (finishNext = resolve));
    f.binding.close.mockImplementationOnce(async () => {
      enterClose();
      await closeGate;
    });
    let first: Promise<void> | undefined;
    let next: Promise<void> | undefined;
    vi.useFakeTimers();
    try {
      first = f.run('first');
      await closing;
      expect(f.host.emit).not.toHaveBeenCalledWith(
        'first',
        'run.completed',
        { status: 'SUCCEEDED' },
        'SUCCEEDED'
      );
      if (phase === 'acquiring') {
        f.agent.reconfigureModels.mockImplementationOnce(async () => {
          enterNext();
          await nextGate;
        });
        const changed = { ...f.model, name: 'Updated fixture' };
        next = f.run('next', { model: changed, models: [changed] });
      } else {
        f.session.run.mockReturnValueOnce({
          ...f.handle,
          // eslint-disable-next-line require-yield -- This fixture fails or waits for cancellation without emitting model events.
          async *[Symbol.asyncIterator]() {
            enterNext();
            await nextGate;
          }
        });
        next = f.run('next');
      }
      await nextEntered;
      if (phase === 'idle') {
        finishNext();
        await next;
        await vi.advanceTimersByTimeAsync(300_000);
      }
      finishClose();
      await first;
      expect(f.host.emit).toHaveBeenCalledWith(
        'first',
        'run.completed',
        { status: 'SUCCEEDED' },
        'SUCCEEDED'
      );
      await vi.advanceTimersByTimeAsync(phase === 'idle' ? 300_000 : 600_000);
      expect(f.agent.dispose).toHaveBeenCalledTimes(phase === 'idle' ? 1 : 0);
      expect(f.createAgent).toHaveBeenCalledTimes(1);
      if (phase !== 'idle') {
        finishNext();
        await next;
        await vi.advanceTimersByTimeAsync(599_999);
        expect(f.agent.dispose).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(f.agent.dispose).toHaveBeenCalledTimes(1);
      }
    } finally {
      finishClose();
      finishNext();
      await Promise.allSettled([first, next]);
      await f.close();
      vi.useRealTimers();
    }
  }
);

it('restores idle expiry after a retained Runtime fails model reconfiguration', async () => {
  const f = await fixture('admission');
  vi.useFakeTimers();
  try {
    await f.run('first');
    f.agent.reconfigureModels.mockRejectedValueOnce(new Error('FIXTURE_RECONFIGURATION_FAILED'));
    const changed = { ...f.model, name: 'Updated fixture' };
    await f.run('failed', { model: changed, models: [changed] });
    expect(f.host.emit).toHaveBeenCalledWith('failed', 'run.failed', expect.anything(), 'FAILED');
    await vi.advanceTimersByTimeAsync(599_999);
    expect(f.agent.dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.agent.dispose).toHaveBeenCalledOnce();
  } finally {
    await f.close();
    vi.useRealTimers();
  }
});

it('disposes a Run reentrantly started before Runtime acquisition without admitting the SDK', async () => {
  const f = await fixture('admission');
  let disposal: Promise<void> | undefined;
  f.host.emit.mockImplementation((runId, _event, _payload, status) => {
    if (status === 'STARTING') disposal = f.controller.dispose();
    if (
      status === 'SUCCEEDED' ||
      status === 'FAILED' ||
      status === 'CANCELLED' ||
      status === 'INTERRUPTED'
    )
      f.host.active.delete(runId);
  });
  try {
    await f.run('first');
    await disposal;
    expect(f.createAgent).not.toHaveBeenCalled();
    expect(f.session.run).not.toHaveBeenCalled();
    expect(f.host.active.size).toBe(0);
  } finally {
    await f.close();
  }
});

it('joins a failed event stream with the accepted result and cleanup before publishing failure', async () => {
  const f = await fixture('admission');
  const result = Promise.withResolvers<Awaited<ReturnType<ExecutionHandle['result']>>>();
  const streamFailed = Promise.withResolvers<void>();
  f.session.run.mockReturnValueOnce({
    ...f.handle,
    async *[Symbol.asyncIterator]() {
      streamFailed.resolve();
      yield* [];
      throw new Error('STREAM_FAILURE');
    },
    result: () => result.promise,
    cancel: vi.fn()
  });
  try {
    const running = f.run('stream-failure');
    await streamFailed.promise;
    expect(f.host.emit).not.toHaveBeenCalledWith(
      'stream-failure',
      'run.failed',
      expect.anything(),
      'FAILED'
    );
    expect(f.binding.close).not.toHaveBeenCalled();
    result.resolve({ executionId: 'sdk-execution', status: 'completed', finalAnswer: 'done' });
    await running;
    expect(f.binding.close).toHaveBeenCalledOnce();
    expect(f.host.emit).toHaveBeenCalledWith(
      'stream-failure',
      'run.failed',
      expect.objectContaining({ code: 'MAR_AGENT_RUN_FAILED' }),
      'FAILED'
    );
  } finally {
    result.resolve({ executionId: 'sdk-execution', status: 'completed', finalAnswer: 'done' });
    await f.close();
  }
});

it('drains a late Computer Use binding before Session release completes', async () => {
  const f = await fixture('computer');
  try {
    const running = f.run('first');
    await f.reached;
    let released = false;
    const release = f.controller.releaseSession('native-session').then(() => {
      released = true;
    });
    await Promise.resolve();
    expect(released).toBe(false);
    expect(f.agent.dispose).not.toHaveBeenCalled();
    f.unblock();
    await Promise.all([running, release]);
    expect(f.session.run).toHaveBeenCalledOnce();
    expect(f.binding.close).toHaveBeenCalledOnce();
    expect(f.agent.dispose).toHaveBeenCalledOnce();
    await f.run('next');
    expect(f.session.run).toHaveBeenCalledTimes(2);
  } finally {
    await f.close();
  }
});

it('settles Run cleanup and still releases Execution MCP when Computer Use unbinding fails', async () => {
  const f = await fixture('mcp');
  f.binding.close.mockRejectedValueOnce(new Error('COMPUTER_CLOSE_FAILED'));
  try {
    const running = f.run('first');
    await f.reached;
    f.unblock();
    await running;
    await f.controller.dispose();
    expect(f.releaseMcp).toHaveBeenCalledOnce();
    expect(f.releaseEnvironment).toHaveBeenCalledOnce();
    expect(f.host.active.size).toBe(0);
    const terminals = f.host.emit.mock.calls.filter((call) =>
      ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(call[3] as string)
    );
    expect(terminals).toHaveLength(1);
    expect(terminals[0]?.[3]).toBe('SUCCEEDED');
  } finally {
    await f.close();
  }
});

it('still disposes Computer Use when closing the global MCP cache fails', async () => {
  const f = await fixture('admission');
  try {
    await f.run('first');
    vi.spyOn(MarAgentMcpClientCache.prototype, 'close').mockRejectedValueOnce(
      new Error('CACHE_CLOSE_FAILED')
    );
    const disposal = f.controller.dispose();
    expect(f.controller.dispose()).toBe(disposal);
    await expect(disposal).rejects.toThrow('CACHE_CLOSE_FAILED');
    expect(f.computerUse.dispose).toHaveBeenCalledOnce();
    expect(f.releaseEnvironment).toHaveBeenCalledOnce();
  } finally {
    await f.close().catch(() => undefined);
  }
});

it('correlates Runtime reuse and release without logging Host configuration', async () => {
  const f = await fixture('admission');
  try {
    await f.run('first');
    await f.run('second');
    await f.run('changed', { secretEnvironment: { FIXTURE_SECRET: 'not-for-logs' } });
    await f.controller.releaseSession('native-session');
    const records = vi.mocked(operational.nodeLog).mock.calls;
    expect(records.map(([event]) => event)).toEqual([
      'runner.mar-agent.runtime.created',
      'runner.mar-agent.runtime.reused',
      'runner.mar-agent.runtime.releasing',
      'runner.mar-agent.runtime.created',
      'runner.mar-agent.runtime.releasing'
    ]);
    const firstId = records[0]![1]!.runtimeId;
    expect(firstId).toEqual(expect.any(String));
    expect(records[1]![1]!.runtimeId).toBe(firstId);
    expect(records[2]![1]).toEqual({
      runtimeId: firstId,
      sessionId: 'native-session',
      reason: 'host_configuration_changed',
      changedCategories: ['environment']
    });
    expect(records[3]![1]!.runtimeId).not.toBe(firstId);
    expect(records[4]![1]).toEqual({
      runtimeId: records[3]![1]!.runtimeId,
      sessionId: 'native-session',
      reason: 'session_released'
    });
    for (const [, fields] of records)
      expect(
        Object.keys(fields!).every((key) =>
          ['runtimeId', 'sessionId', 'runId', 'reason', 'changedCategories'].includes(key)
        )
      ).toBe(true);
    expect(JSON.stringify(records)).not.toContain('not-for-logs');
    expect(JSON.stringify(records)).not.toContain('FIXTURE_SECRET');
  } finally {
    await f.close();
  }
});

it('confirms the SDK receipt while preparing local tools and waiting for the shared catalog', async () => {
  const f = await fixture('refresh');
  const pending = f.run('first');
  try {
    await f.reached;
    await vi.waitFor(() => expect(f.computerUse.bind).toHaveBeenCalledTimes(1));
    expect(f.host.settleSdkInitialInput).toHaveBeenCalledWith(
      'first',
      'committed',
      undefined,
      undefined
    );
    expect(f.session.run).toHaveBeenCalledOnce();
    f.unblock();
    await pending;
    expect(f.session.run).toHaveBeenCalledTimes(1);
    expect(f.binding.close).toHaveBeenCalledTimes(1);
  } finally {
    f.unblock();
    await pending;
    await f.close();
  }
});

it('settles and closes a late execution binding when the shared catalog wait fails', async () => {
  const f = await fixture('computer');
  const refresh = Promise.withResolvers<void>();
  f.refresh.mockReturnValueOnce(refresh.promise);
  const pending = f.run('first');
  try {
    await f.reached;
    const signal = f.computerUse.bind.mock.calls[0]![0].signal;
    refresh.reject(new Error('FIXTURE_PREPARATION_FAILED'));
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    expect(f.host.active.has('first')).toBe(true);
    expect(f.binding.close).not.toHaveBeenCalled();
    f.unblock();
    await pending;
    expect(f.session.run).toHaveBeenCalledOnce();
    expect(f.binding.close).toHaveBeenCalledTimes(1);
    expect(f.host.emit).toHaveBeenCalledWith('first', 'run.failed', expect.anything(), 'FAILED');
  } finally {
    refresh.resolve();
    f.unblock();
    await pending;
    await f.close();
  }
});

it.each(['admission', 'open', 'refresh', 'computer', 'mcp'] as const)(
  'handles interruption during %s without a late SDK start or a busy continuation',
  async (phase) => {
    const f = await fixture(phase);
    const pending = f.run('first');
    try {
      if (phase !== 'admission') await f.reached;
      expect(f.controller.cancel('first', 'INTERRUPT')).toBe(true);
      expect(f.host.emit).toHaveBeenCalledWith('first', 'run.cancelling', { intent: 'INTERRUPT' });
      expect(f.host.emit).not.toHaveBeenCalledWith(
        'first',
        'run.cancelled',
        expect.anything(),
        'CANCELLED'
      );
      f.unblock();
      await pending;

      const started = phase === 'admission' || phase === 'open' ? 0 : 1;
      expect(f.session.run).toHaveBeenCalledTimes(started);
      expect(f.host.emitItem).not.toHaveBeenCalled();
      expect(f.host.emit).toHaveBeenCalledWith(
        'first',
        'run.cancelled',
        { status: 'CANCELLED' },
        'CANCELLED'
      );
      expect(f.host.active.has('first')).toBe(false);
      expect(f.controller.cancel('first', 'INTERRUPT')).toBe(false);
      if (phase === 'computer') expect(f.binding.close).toHaveBeenCalledTimes(1);
      if (phase === 'mcp') expect(f.releaseMcp).toHaveBeenCalledTimes(1);

      await f.run('second');
      expect(f.session.run).toHaveBeenCalledTimes(started + 1);
      expect(f.host.emit).toHaveBeenCalledWith(
        'second',
        'run.completed',
        { status: 'SUCCEEDED' },
        'SUCCEEDED'
      );
      expect(f.host.emitItem).not.toHaveBeenCalled();
    } finally {
      f.unblock();
      await pending;
      await f.close();
    }
  }
);

it.each(['run', 'plan', 'compact'] as const)(
  'interrupts %s preparation and successfully admits the next execution',
  async (mode) => {
    const f = await fixture('computer', mode);
    const pending = f.run('first');
    try {
      await f.reached;
      expect(f.controller.cancel('first', 'INTERRUPT')).toBe(true);
      f.unblock();
      await pending;
      expect(f.session[mode]).toHaveBeenCalledOnce();
      await f.run('second');
      expect(f.session[mode]).toHaveBeenCalledTimes(2);
      expect(f.host.emitItem).not.toHaveBeenCalled();
    } finally {
      f.unblock();
      await pending;
      await f.close();
    }
  }
);

it.each([
  { scope: 'warm', blockedMethod: 'tools/list' },
  { scope: 'cold', blockedMethod: 'tools/list' },
  { scope: 'cold', blockedMethod: 'notifications/initialized' },
  { scope: 'execution', blockedMethod: 'tools/list' },
  { scope: 'execution', blockedMethod: 'notifications/initialized' }
] as const)(
  'stops during a stalled $scope MCP $blockedMethod without waiting for a response',
  async ({ scope, blockedMethod }) => {
    const f = await fixture('admission');
    f.refresh.mockRestore();
    const reached = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const disconnected = vi.fn();
    let stall = scope !== 'warm';
    let initializations = 0;
    let clock: ReturnType<typeof vi.spyOn> | undefined;
    const server = createServer(async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      let body = '';
      for await (const chunk of request) body += chunk;
      const { id, method, params } = JSON.parse(body) as {
        id?: number;
        method: string;
        params?: { protocolVersion: string };
      };
      if (method === 'initialize') initializations += 1;
      if (method === blockedMethod && stall) {
        response.once('close', () => {
          if (!response.writableEnded) disconnected();
        });
        reached.resolve();
        await unblock.promise;
      }
      if (id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const result =
        method === 'initialize'
          ? {
              protocolVersion: params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'fixture', version: '1' }
            }
          : { tools: [] };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture server did not bind.');
    const mcpServers = [
      {
        name: 'fixture',
        transport: 'HTTP',
        url: `http://127.0.0.1:${address.port}/mcp`,
        ...(scope === 'execution' ? { lifecycle: 'EXECUTION' } : {})
      }
    ];
    let pending: Promise<void> | undefined;
    try {
      if (scope === 'warm') {
        await f.run('warmup', { mcpServers });
        stall = true;
        clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
      }
      const previousExecutions = f.session.run.mock.calls.length;
      pending = f.run('stopped', { mcpServers });
      await reached.promise;
      expect(f.controller.cancel('stopped', 'INTERRUPT')).toBe(true);
      await vi.waitFor(() =>
        expect(f.host.emit).toHaveBeenCalledWith(
          'stopped',
          'run.cancelled',
          { status: 'CANCELLED' },
          'CANCELLED'
        )
      );
      expect(f.session.run).toHaveBeenCalledTimes(previousExecutions + 1);
      expect(f.host.emitItem).not.toHaveBeenCalled();
      if (scope !== 'warm') await vi.waitFor(() => expect(disconnected).toHaveBeenCalled());
      else expect(disconnected).not.toHaveBeenCalled();

      stall = false;
      if (scope === 'warm') unblock.resolve();
      await f.run('next', { mcpServers });
      expect(initializations).toBe(scope === 'warm' ? 1 : 2);
      expect(f.session.run).toHaveBeenCalledTimes(previousExecutions + 2);
      expect(f.host.emit).toHaveBeenCalledWith(
        'next',
        'run.completed',
        { status: 'SUCCEEDED' },
        'SUCCEEDED'
      );
    } finally {
      unblock.resolve();
      clock?.mockRestore();
      try {
        await pending;
        await f.close();
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }
);

it.each([
  [undefined, undefined],
  [true, undefined],
  [false, undefined],
  [false, 'events'],
  [false, 'result']
] as const)(
  'delegates SDK cancellation exactly once (commit: %s, rejected: %s)',
  async (initialInputCommitted, rejected) => {
    const f = await fixture('admission');
    let entered!: () => void;
    let stop!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    const stopped = new Promise<void>((resolve) => (stop = resolve));
    const cancel = vi.fn(() => stop());
    f.session.run.mockReturnValueOnce({
      ...f.handle,
      initialInputCommit: async () => {
        await stopped;
        return initialInputCommitted;
      },
      // eslint-disable-next-line require-yield -- This fixture fails or waits for cancellation without emitting model events.
      async *[Symbol.asyncIterator]() {
        entered();
        await stopped;
        if (rejected === 'events') throw new Error('Fixture event stream failed.');
      },
      result: async () => {
        await stopped;
        if (rejected === 'result') throw new Error('Fixture finalization failed.');
        return {
          executionId: 'sdk-execution',
          status: 'cancelled',
          finalAnswer: '',
          ...(initialInputCommitted === undefined ? {} : { initialInputCommitted })
        };
      },
      cancel
    });
    const pending = f.run('first', { clientMessageId: 'stopped' });
    try {
      await started;
      expect(f.controller.cancel('first', 'INTERRUPT')).toBe(true);
      expect(f.controller.cancel('first', 'CANCEL')).toBe(true);
      expect(cancel).toHaveBeenCalledTimes(1);
      await pending;
      expect(f.host.emit).toHaveBeenCalledWith(
        'first',
        'run.cancelled',
        { status: 'CANCELLED' },
        'CANCELLED',
        ...(initialInputCommitted === false ? ['stopped'] : [])
      );
      await f.run('second');
      expect(f.session.run).toHaveBeenCalledTimes(2);
      expect(f.host.emitItem).not.toHaveBeenCalled();
    } finally {
      stop();
      await pending;
      await f.close();
    }
  }
);

it.each(['run', 'plan', 'compact'] as const)(
  'cancels %s preparation even when its pending setup fails',
  async (mode) => {
    const f = await fixture('open', mode);
    const pending = f.run('first', { clientMessageId: 'stopped' });
    try {
      await f.reached;
      expect(f.controller.cancel('first', 'CANCEL')).toBe(true);
      f.failPreparation();
      f.unblock();
      await pending;
      expect(f.host.emitItem).not.toHaveBeenCalled();
      expect(f.host.emit).toHaveBeenCalledWith(
        'first',
        'run.cancelled',
        { status: 'CANCELLED' },
        'CANCELLED',
        ...(mode === 'compact' ? [] : ['stopped'])
      );
      expect(f.session[mode]).not.toHaveBeenCalled();
      expect(f.host.active.has('first')).toBe(false);
    } finally {
      f.unblock();
      await pending;
      await f.close();
    }
  }
);

it('keeps control ownership until cancelled preparation cleanup finishes', async () => {
  const f = await fixture('computer');
  let cleanupEntered!: () => void;
  let finishCleanup!: () => void;
  const reachedCleanup = new Promise<void>((resolve) => (cleanupEntered = resolve));
  const cleanup = new Promise<void>((resolve) => (finishCleanup = resolve));
  f.binding.close.mockImplementationOnce(async () => {
    cleanupEntered();
    await cleanup;
  });
  const pending = f.run('first');
  try {
    await f.reached;
    expect(f.controller.cancel('first', 'INTERRUPT')).toBe(true);
    f.unblock();
    await reachedCleanup;
    expect(f.host.active.has('first')).toBe(true);
    expect(f.controller.cancel('first', 'INTERRUPT')).toBe(true);
    expect(f.host.emit).not.toHaveBeenCalledWith(
      'first',
      'run.cancelled',
      expect.anything(),
      'CANCELLED'
    );
    finishCleanup();
    await pending;
    await f.run('second');
    expect(f.session.run).toHaveBeenCalledTimes(2);
    expect(f.host.emitItem).not.toHaveBeenCalled();
  } finally {
    f.unblock();
    finishCleanup();
    await pending;
    await f.close();
  }
});

it('does not use the uncontrolled-cancellation fallback while the Runner is preparing', async () => {
  const f = await fixture('computer');
  const completeUncontrolledCancellation = vi.fn();
  const close = vi.fn();
  const send = vi.fn();
  const control = new NodeControlMessageService({
    config: () => undefined,
    register: vi.fn(),
    connected: vi.fn(),
    close,
    inspectWorkspace: vi.fn(),
    handleNodeRequest: vi.fn(),
    handleRuntimeCredentialResponse: () => false,
    runners: f.runners,
    completeUncontrolledCancellation,
    send
  });
  const pending = f.run('first');
  try {
    await f.reached;
    control.handle(JSON.stringify(createEnvelope('run.interrupt', { runId: 'first' })));
    expect(close).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith('ack', { type: 'run.interrupt' }, expect.any(String));
    expect(f.host.emit).toHaveBeenCalledWith('first', 'run.cancelling', { intent: 'INTERRUPT' });
    expect(completeUncontrolledCancellation).not.toHaveBeenCalled();
    f.unblock();
    await pending;
    expect(f.session.run).toHaveBeenCalledOnce();
    await f.run('second');
    expect(f.session.run).toHaveBeenCalledTimes(2);
    expect(f.host.emitItem).not.toHaveBeenCalled();
  } finally {
    f.unblock();
    await pending;
    await f.close();
  }
});

it('prepares and retires an isolated CLI scope without requesting shared access', async () => {
  const f = await fixture('browser');
  const running = f.run('isolated', { browserUseEnabled: false });
  try {
    await Promise.race([f.reached, running]);
    expect(f.host.browserUse).not.toHaveBeenCalled();
    expect(browserCli.openBrowserCliScope).toHaveBeenCalledOnce();
    const root = browserCli.browserCliRoot(
      vi.mocked(browserCli.openBrowserCliScope).mock.calls[0]![0]
    );
    await access(join(root, 'active'));
    f.unblock();
    await running;
    await expect(access(root)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await f.close();
  }
});

it('continues ordinary execution without a browser installation', async () => {
  const f = await fixture('admission');
  f.host.browserUse.mockResolvedValue(vi.fn());
  const bind = vi.spyOn(LocalAgentHost.prototype, 'bindExecutionExtensions');
  vi.spyOn(chromium, 'executablePath').mockReturnValue(join(f.cwd, 'missing-chrome'));
  try {
    await f.run('missing-browser', { browserUseEnabled: true });
    const [extensions] = bind.mock.calls[0]!;
    expect(extensions.environment).not.toHaveProperty('MAR_PLAYWRIGHT_CLI');
    expect(extensions.skills?.map((skill) => skill.name)).not.toContain('mar-browser-use');
    expect((extensions.tools ?? []).map((tool) => tool.name)).not.toContain('mar_browser');
    expect(f.session.run).toHaveBeenCalledOnce();
    expect(f.host.emit).toHaveBeenCalledWith(
      'missing-browser',
      expect.any(String),
      expect.anything(),
      'SUCCEEDED'
    );
  } finally {
    await f.close();
  }
});

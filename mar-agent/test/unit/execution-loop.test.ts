import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalAgentHost } from '../../src/host/local-agent-host.js';
import { AgentError } from '../../src/error.js';
import * as modelHttp from '../../src/model/http.js';
import { MAX_MODEL_ATTEMPTS } from '../../src/model/http.js';
import type { ModelEvent, ModelRequest } from '../../src/model/contracts.js';
import type { ModelMessage } from '../../src/model/contracts.js';
import type { ClientToolDefinition } from '../../src/tools/contracts.js';
import type { EventPayload } from '../../src/runtime/events.js';
import type { ToolRuntimeContext } from '../../src/tools/runtime-context.js';
import { ExecutionLoop, type ExecutionLoopInput } from '../../src/runtime/execution.js';
import { observeModelProgress } from '../../src/runtime/model-progress.js';
import { TodoStore } from '../../src/tools/agent/todo.js';
import { sleepToolDefinition } from '../../src/tools/agent/sleep.js';
import {
  createStreamingToolRound,
  executeRoundTools,
  type RoundToolScope
} from '../../src/tools/execution.js';
import { execToolDefinition } from '../../src/tools/local/exec.js';
import { ExecutionToolPermissions } from '../../src/tools/permissions.js';
import { RecoverableModelError } from '../../src/model/errors/common.js';
import { createSessionToolScheduler } from '../../src/tools/scheduler.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(
  events: ExecutionLoopInput['startModel'],
  tools: readonly ClientToolDefinition[] = []
) {
  const root = await mkdtemp(join(tmpdir(), 'mar-execution-loop-'));
  const host = new LocalAgentHost({ homeDirectory: root, workspace: root });
  cleanups.push(async () => {
    await host.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const controller = new AbortController();
  const publish = vi.fn(async (_event: EventPayload) => {});
  const appendContext = vi.fn(async (_message: ModelMessage) => {});
  const observeUsage = vi.fn();
  const observeContextTokens = vi.fn();
  const closeMailbox = vi.fn();
  const context: ToolRuntimeContext = {
    host,
    todo: new TodoStore(),
    mode: 'run',
    sessionId: 'fixture-session',
    executionId: 'fixture-execution',
    signal: controller.signal,
    emit: publish,
    skills: new Map()
  };
  const input: ExecutionLoopInput<RoundToolScope> = {
    mode: 'run',
    sourceType: 'user',
    signal: controller.signal,
    model: { id: 'fixture', name: 'Fixture' },
    messages: [],
    toolImages: [],
    publish,
    appendContext,
    observeUsage,
    observeContextTokens,
    mailbox: { hasPending: () => false, append: async () => false, close: closeMailbox },
    compactContext: async () => false,
    recoverySignal: () => controller.signal,
    checkpoint: async () => {},
    startModel: events,
    runTools: executeRoundTools,
    prepareRound: async () => ({
      request: { system: 'Fixture.', messages: input.messages, tools },
      toolScope: {
        context,
        tools,
        expectations: new Map(),
        extensionToolNames: new Set(),
        schedule: createSessionToolScheduler(),
        assertLive: () => {},
        assertExecutionLive: () => {},
        emit: publish,
        searchMcpTools: async () => ({ summary: 'No tools.', content: 'No tools.' }),
        recentImages: async () => [],
        captureCodeContext: () => context,
        codeModeContext: async () => ({ tools: [], state: [], supportsImages: false })
      }
    })
  };
  return {
    input,
    controller,
    publish,
    appendContext,
    observeUsage,
    observeContextTokens,
    closeMailbox
  };
}

describe('Execution loop boundaries', () => {
  it('pairs the accepted call without starting it when the model boundary fails', async () => {
    const failure = new Error('Fixture model boundary failed.');
    const closeRollout = vi.fn(async () => {});
    const f = await fixture(async function* () {
      yield { type: 'client_tool.call', callId: 'deferred', name: 'sleep', arguments: {} };
      yield { type: 'completed', reason: 'tool_use' };
    });
    const loop = new ExecutionLoop({
      ...f.input,
      closeRollout,
      openToolRound: (scope) => createStreamingToolRound(scope, async () => {}),
      afterModel: async () => {
        throw failure;
      }
    });

    await expect(loop.run()).rejects.toBe(failure);
    expect(f.appendContext.mock.calls.map(([message]) => message)).toEqual([
      expect.objectContaining({ role: 'tool_call', callId: 'deferred' }),
      expect.objectContaining({
        role: 'tool',
        callId: 'deferred',
        isError: true,
        content: expect.stringContaining('MAR_AGENT_TOOL_RESULT_UNAVAILABLE')
      })
    ]);
    expect(f.publish.mock.calls.some(([event]) => event.type === 'tool.started')).toBe(false);
    expect(closeRollout).not.toHaveBeenCalled();
  });

  it('keeps tool history paired when cancellation prevents later calls from starting', async () => {
    const closeRollout = vi.fn(async () => {});
    const f = await fixture(
      async function* () {
        yield { type: 'client_tool.call', callId: 'first', name: 'sleep', arguments: {} };
        yield { type: 'client_tool.call', callId: 'second', name: 'sleep', arguments: {} };
        yield { type: 'completed', reason: 'tool_use' };
      },
      [{ ...sleepToolDefinition, parallelSafety: 'serial' }]
    );
    f.publish.mockImplementation(async (event) => {
      if (event.type === 'tool.started' && event.callId === 'first') f.controller.abort();
    });
    const loop = new ExecutionLoop({
      ...f.input,
      closeRollout,
      openToolRound: (scope) => createStreamingToolRound(scope, async () => {})
    });

    await expect(loop.run()).rejects.toThrow();
    expect(closeRollout).not.toHaveBeenCalled();
    expect(
      f.appendContext.mock.calls.map(([message]) => [
        message.role,
        'callId' in message && message.callId
      ])
    ).toEqual([
      ['tool_call', 'first'],
      ['tool_call', 'second'],
      ['tool', 'first'],
      ['tool', 'second']
    ]);
    expect(f.appendContext.mock.lastCall?.[0]).toMatchObject({
      isError: true,
      content: expect.stringContaining('MAR_AGENT_TOOL_RESULT_UNAVAILABLE')
    });
    expect(
      f.publish.mock.calls.flatMap(([event]) =>
        event.type === 'tool.started' ? [event.callId] : []
      )
    ).toEqual(['first']);
  });

  it.each(['disconnect', 'output limit', 'provider cancellation'] as const)(
    'does not admit a queued exec after %s requires discarding the tool batch',
    async (ending) => {
      const closeRollout = vi.fn(async () => {});
      const queued = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const admit = vi.fn(async () => {});
      const invoke = vi.fn(async () => ({ content: 'must not execute' }));
      let starts = 0;
      const f = await fixture(
        async function* ({ retryState }) {
          if (starts++ > 0) {
            yield { type: 'text.completed', itemId: 'answer', text: 'Recovered.' };
            yield { type: 'completed', reason: 'completed' };
            return;
          }
          yield { type: 'client_tool.call', callId: 'queued', name: 'run_command', arguments: {} };
          await queued.promise;
          if (ending !== 'provider cancellation')
            yield {
              type: 'client_tool.call',
              callId: 'partial',
              name: 'run_command',
              arguments: {},
              argumentError: 'Incomplete arguments.'
            };
          if (ending === 'disconnect') {
            retryState!.retryDelayMs = 25;
            // The Session lock becomes available after the disconnect, during the retry delay.
            setImmediate(() => release.resolve());
            throw new RecoverableModelError(
              'MAR_AGENT_MODEL_PROTOCOL_ERROR',
              'Fixture disconnect.'
            );
          }
          yield { type: 'usage', usage: { outputTokens: 32 } };
          yield {
            type: 'completed',
            reason: ending === 'output limit' ? 'max_output' : 'cancelled'
          };
          // An adapter can do asynchronous cleanup after yielding its terminal event.
          release.resolve();
          await new Promise<void>((resolve) => setImmediate(resolve));
        },
        [execToolDefinition]
      );
      const loop = new ExecutionLoop({
        ...f.input,
        closeRollout,
        openToolRound: (scope) =>
          createStreamingToolRound(
            {
              ...scope,
              canDispatchEarly: (call) => call.argumentError === undefined,
              schedule: async (_tool, run) => {
                queued.resolve();
                await release.promise;
                return run();
              },
              context: {
                ...scope.context,
                invokeTool: async (_call, context) => {
                  await context.admitEarlyHandler?.(true);
                  return invoke();
                }
              }
            },
            admit
          )
      });
      if (ending === 'disconnect') {
        expect(await loop.run()).toMatchObject({ finalAnswer: 'Recovered.' });
        expect(starts).toBe(2);
      } else {
        await expect(loop.run()).rejects.toMatchObject({
          code:
            ending === 'output limit'
              ? 'MAR_AGENT_MODEL_OUTPUT_INCOMPLETE'
              : 'MAR_AGENT_EXECUTION_CANCELLED'
        });
        expect(starts).toBe(1);
      }
      expect(admit).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
      expect(closeRollout).toHaveBeenCalledTimes(ending === 'disconnect' ? 1 : 0);
      expect(f.input.messages.some((message) => message.role === 'tool_call')).toBe(false);
    }
  );

  it.each(['serial', 'unhandled approval'] as const)(
    'runs an early exec without letting a later exec overtake %s',
    async (boundary) => {
      const first = Promise.withResolvers<void>();
      const afterModel = vi.fn(async () => {});
      const invoke = vi.fn(async (id: string) => {
        if (id === 'a') first.resolve();
      });
      const admission = vi.fn(async () => {});
      const serial = {
        ...execToolDefinition,
        name: 'serial_fixture',
        parallelSafety: boundary === 'serial' ? 'serial' : 'safe'
      } as const;
      let round = 0;
      const f = await fixture(
        async function* () {
          if (round++ === 0) {
            for (const [callId, name] of [
              ['a', 'run_command'],
              ['b', serial.name],
              ['c', 'run_command']
            ] as const)
              yield {
                type: 'client_tool.call',
                callId,
                name,
                arguments:
                  callId === 'b' && boundary === 'unhandled approval'
                    ? { permission: { action: 'ask', reason: 'Fixture approval' } }
                    : {}
              };
            await first.promise;
            expect(invoke.mock.calls).toEqual([['a']]);
            expect(afterModel).not.toHaveBeenCalled();
            yield { type: 'completed', reason: 'tool_use' };
          } else {
            yield { type: 'text.completed', itemId: 'answer', text: 'Done.' };
            yield { type: 'completed', reason: 'completed' };
          }
        },
        [execToolDefinition, serial]
      );
      const loop = new ExecutionLoop({
        ...f.input,
        afterModel,
        openToolRound: (scope) =>
          createStreamingToolRound(
            {
              ...scope,
              canDispatchEarly: (call) => call.name === 'run_command',
              context: {
                ...scope.context,
                permissionPolicy: new ExecutionToolPermissions('auto', {
                  sessionId: 'fixture-session',
                  executionId: 'fixture-execution'
                }),
                invokeTool: async (call, context) => {
                  await context.admitEarlyHandler?.(true);
                  await invoke(call.callId!);
                  return { content: call.callId! };
                }
              }
            },
            admission
          )
      });
      expect((await loop.run()).finalAnswer).toBe('Done.');
      expect(invoke.mock.calls).toEqual([['a'], ['b'], ['c']]);
      expect(admission.mock.calls).toEqual([[expect.objectContaining({ callId: 'a' })]]);
      expect(
        f.input.messages
          .filter((message) => message.role === 'tool')
          .map((message) => message.callId)
      ).toEqual(['a', 'b', 'c']);
    }
  );

  it('keeps compaction output transient and never invokes the completed-output writer', async () => {
    const f = await fixture(async function* () {
      yield { type: 'text.completed', itemId: 'summary', text: 'Transient summary' };
      yield { type: 'completed', reason: 'completed' };
    });
    const appendOutput = vi.fn<NonNullable<ExecutionLoopInput['appendOutput']>>();
    const loop = new ExecutionLoop({ ...f.input, mode: 'compact', appendOutput });
    expect(await loop.run()).toHaveProperty('finalAnswer', 'Transient summary');
    expect(appendOutput).not.toHaveBeenCalled();
    expect(f.appendContext).not.toHaveBeenCalled();
    expect(f.publish.mock.calls.some(([event]) => event.type === 'message.completed')).toBe(false);
  });

  it('settles response usage before continuing with pending mailbox input', async () => {
    let pending = true;
    const startModel = vi.fn(async function* () {
      yield { type: 'text.completed', itemId: 'answer', text: 'Done.' } as ModelEvent;
      yield { type: 'usage', usage: { rolloutBudgetUnits: 100 } } as ModelEvent;
      yield { type: 'completed', reason: 'completed' } as ModelEvent;
    });
    const state = await fixture(startModel);
    const checkpoint = vi.fn(async () => {});
    const loop = new ExecutionLoop({
      ...state.input,
      checkpoint,
      mailbox: {
        hasPending: () => pending,
        append: async () => {
          expect(checkpoint).toHaveBeenLastCalledWith({ rolloutBudgetUnits: 100 }, []);
          pending = false;
          return true;
        },
        close: state.closeMailbox
      }
    });
    await expect(loop.run()).resolves.toMatchObject({ finalAnswer: 'Done.' });
    expect(startModel).toHaveBeenCalledTimes(2);
    expect(state.closeMailbox).toHaveBeenCalledOnce();
  });

  it('keeps cancellation ahead of a high-usage final answer', async () => {
    let abort = () => {};
    const state = await fixture(async function* () {
      yield { type: 'text.completed', itemId: 'answer', text: 'Partial answer.' };
      yield { type: 'usage', usage: { rolloutBudgetUnits: 1_250_000 } };
      abort();
      yield { type: 'completed', reason: 'completed' };
    });
    abort = () => state.controller.abort();
    await expect(new ExecutionLoop(state.input).run()).rejects.toMatchObject({
      code: 'MAR_AGENT_EXECUTION_CANCELLED'
    });
    expect(state.closeMailbox).not.toHaveBeenCalled();
  });

  it('keeps cancellation ahead of an empty completed response', async () => {
    let abort = () => {};
    const startModel = vi.fn(async function* () {
      abort();
      yield { type: 'completed', reason: 'completed' } as ModelEvent;
    });
    const state = await fixture(startModel);
    abort = () => state.controller.abort();
    await expect(new ExecutionLoop(state.input).run()).rejects.toMatchObject({
      code: 'MAR_AGENT_EXECUTION_CANCELLED'
    });
    expect(startModel).toHaveBeenCalledOnce();
    expect(state.closeMailbox).not.toHaveBeenCalled();
  });

  it('allows just one visible timeout recovery across silent provider pauses', async () => {
    const closeRollout = vi.fn(async () => {});
    let requests = 0;
    const state = await fixture((request) =>
      observeModelProgress(
        async function* (signal) {
          expect(request.retryState?.attempts).toBe(requests === 5 ? 1 : 0);
          request.retryState!.attempts++;
          const requestNumber = ++requests;
          if (requestNumber > 10) {
            yield { type: 'text.completed', itemId: 'unexpected', text: 'Unexpected retry.' };
            yield { type: 'completed', reason: 'completed' };
            return;
          }
          await new Promise<void>((resolve, reject) => {
            const abort = () => {
              clearTimeout(timer);
              reject(signal.reason);
            };
            const timer = setTimeout(() => {
              signal.removeEventListener('abort', abort);
              resolve();
            }, 65_000);
            signal.addEventListener('abort', abort, { once: true });
          });
          yield { type: 'completed', reason: 'pause' };
        },
        state.controller.signal,
        request.retryState
      )
    );
    const backoff = vi.spyOn(modelHttp, 'waitForModelRetry').mockResolvedValue(undefined);
    vi.useFakeTimers();
    try {
      const outcome = new ExecutionLoop({ ...state.input, closeRollout }).run().then(
        (result) => result,
        (error: unknown) => error
      );
      await vi.advanceTimersByTimeAsync(600_000);
      expect(await outcome).toMatchObject({
        code: 'MAR_AGENT_MODEL_TIMEOUT',
        details: { reason: 'MODEL_VISIBLE_PROGRESS_TIMEOUT' }
      });
      expect(requests).toBe(10);
      expect(backoff).toHaveBeenCalledOnce();
      expect(closeRollout).not.toHaveBeenCalled();
    } finally {
      backoff.mockRestore();
      vi.useRealTimers();
    }
  });

  it('settles an empty response and accepts pending input before retry exhaustion', async () => {
    let pending = true;
    const usage = { contextInputTokens: 1200, outputTokens: 20 };
    const startModel = vi.fn(async function* (request: ModelRequest) {
      if (!request.retryState) throw new Error('Expected the shared model retry state.');
      if (pending) {
        request.retryState.attempts = MAX_MODEL_ATTEMPTS;
        yield { type: 'usage', usage } as ModelEvent;
      } else {
        expect(request.retryState.attempts).toBe(0);
        yield { type: 'text.completed', itemId: 'answer', text: 'Updated answer.' } as ModelEvent;
      }
      yield { type: 'completed', reason: 'completed' } as ModelEvent;
    });
    const state = await fixture(startModel);
    const checkpoint = vi.fn(async () => {});
    const closeRollout = vi.fn(async () => {});
    const afterModel = vi.fn(async () => {});
    const append = vi.fn(async () => {
      expect(state.observeUsage).toHaveBeenLastCalledWith(usage);
      expect(afterModel).toHaveBeenCalledOnce();
      expect(checkpoint).toHaveBeenLastCalledWith(usage, []);
      expect(closeRollout).not.toHaveBeenCalled();
      pending = false;
      return true;
    });
    const loop = new ExecutionLoop({
      ...state.input,
      checkpoint,
      afterModel,
      closeRollout,
      mailbox: { hasPending: () => pending, append, close: state.closeMailbox }
    });
    await expect(loop.run()).resolves.toMatchObject({ finalAnswer: 'Updated answer.' });
    expect(startModel).toHaveBeenCalledTimes(2);
    expect(append).toHaveBeenCalledOnce();
    expect(closeRollout).toHaveBeenCalledOnce();
    expect(state.closeMailbox).toHaveBeenCalledOnce();
  });

  it('returns the answer without publishing an SDK lifecycle terminal', async () => {
    const state = await fixture(async function* () {
      yield { type: 'text.completed', itemId: 'answer', text: 'Done.' };
      yield { type: 'completed', reason: 'completed' };
    });
    const result = await new ExecutionLoop(state.input).run();
    expect(result.finalAnswer).toBe('Done.');
    expect(state.closeMailbox).toHaveBeenCalledOnce();
    const eventTypes = state.publish.mock.calls.map(([event]) => event.type);
    expect(eventTypes).toContain('message.completed');
    expect(eventTypes.every((type) => !type.startsWith('execution.'))).toBe(true);
  });

  it('observes authoritative context usage before a stream failure can lose the round', async () => {
    const failure = new AgentError('FIXTURE_STREAM_FAILURE', 'Fixture stream failed.');
    const state = await fixture(async function* () {
      yield { type: 'usage', usage: { contextInputTokens: 1200, outputTokens: 10 } };
      throw failure;
    });
    await expect(new ExecutionLoop(state.input).run()).rejects.toBe(failure);
    expect(state.observeContextTokens).toHaveBeenCalledExactlyOnceWith(1200);
    expect(state.observeUsage).not.toHaveBeenCalled();
    expect(state.closeMailbox).not.toHaveBeenCalled();
  });

  it.each(['empty answer', 'visible timeout'])(
    'recovers from %s without replaying completed tools',
    async (failure) => {
      const seenAttempts: number[] = [];
      let toolStepRetryState: object | undefined;
      let answerStepRetryState: object | undefined;
      const state = await fixture(
        async function* (request): AsyncGenerator<ModelEvent> {
          const retryState = request.retryState;
          if (!retryState) throw new Error('Expected the shared model retry state.');
          if (seenAttempts.length === 0) toolStepRetryState = retryState;
          else if (seenAttempts.length === 1) {
            expect(retryState).not.toBe(toolStepRetryState);
            answerStepRetryState = retryState;
          } else expect(retryState).toBe(answerStepRetryState);
          seenAttempts.push(retryState.attempts);
          if (seenAttempts.length === 1) {
            retryState.attempts++;
            yield {
              type: 'client_tool.call',
              callId: 'sleep',
              name: 'sleep',
              arguments: { durationMs: 1 }
            };
            yield { type: 'completed', reason: 'tool_use' };
            return;
          }
          if (seenAttempts.length === 2) {
            if (failure === 'visible timeout') {
              let now = 0;
              const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
              const backoff = vi.spyOn(modelHttp, 'modelRetryDelay').mockReturnValue(0);
              try {
                yield* observeModelProgress(
                  async function* () {
                    retryState.attempts++;
                    for (let i = 0; i < 3; i++) {
                      now += 100_000;
                      yield { type: 'output.delta' };
                    }
                  },
                  state.controller.signal,
                  retryState
                );
              } finally {
                clock.mockRestore();
                backoff.mockRestore();
              }
            }
            retryState.attempts++;
            retryState.retryDelayMs = 0;
            yield {
              type: 'text.completed',
              itemId: 'empty',
              text: '',
              phase: 'final_answer'
            };
          } else {
            retryState.attempts++;
            yield { type: 'text.completed', itemId: 'answer', text: 'Recovered.' };
          }
          yield { type: 'completed', reason: 'completed' };
        },
        [sleepToolDefinition]
      );
      const outcome = new ExecutionLoop(state.input).run().then(
        (result) => ({ result }),
        (error: unknown) => ({ error })
      );
      expect(await outcome).toMatchObject({ result: { finalAnswer: 'Recovered.' } });
      expect(seenAttempts).toEqual([0, 0, 1]);
      expect(
        state.publish.mock.calls.filter(([event]) => event.type === 'sleep.started')
      ).toHaveLength(1);
      expect(state.closeMailbox).toHaveBeenCalledOnce();
    }
  );

  it('retains the incomplete-output error after exhausting the shared retry budget', async () => {
    let attempts = 0;
    const state = await fixture(async function* (request) {
      if (!request.retryState) throw new Error('Expected the shared model retry state.');
      request.retryState.retryDelayMs = 0;
      request.retryState.attempts += 1;
      attempts += 1;
      yield {
        type: 'text.completed',
        itemId: `progress-${attempts}`,
        text: 'Checking.',
        phase: 'commentary'
      };
      yield {
        type: 'text.completed',
        itemId: `empty-${attempts}`,
        text: '',
        phase: 'final_answer'
      };
      yield { type: 'completed', reason: 'completed' };
    });
    const loop = new ExecutionLoop(state.input);
    const outcome = loop.run().then(
      (result) => ({ result }),
      (error: unknown) => ({ error })
    );
    expect(await outcome).toMatchObject({
      error: { code: 'MAR_AGENT_MODEL_OUTPUT_INCOMPLETE', retryable: true }
    });
    expect(attempts).toBe(MAX_MODEL_ATTEMPTS);
    expect(loop.finalAnswer).toBe('');
    expect(state.publish.mock.calls.every(([event]) => !event.type.startsWith('execution.'))).toBe(
      true
    );
  });

  it('retains partial answer state while cancellation wins over a late completion', async () => {
    let abort = () => {};
    const state = await fixture(async function* () {
      yield { type: 'text.completed', itemId: 'answer', text: 'Partial answer.' };
      abort();
      yield { type: 'completed', reason: 'completed' };
    });
    abort = () => state.controller.abort();
    const loop = new ExecutionLoop(state.input);
    await expect(loop.run()).rejects.toMatchObject({ code: 'MAR_AGENT_EXECUTION_CANCELLED' });
    expect(loop.finalAnswer).toBe('Partial answer.');
    expect(state.closeMailbox).not.toHaveBeenCalled();
  });
});

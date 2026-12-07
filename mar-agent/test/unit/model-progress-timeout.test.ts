import { afterEach, expect, it, vi } from 'vitest';
import type { ModelAdapter, ModelEvent, ModelRequest } from '../../src/model/contracts.js';
import { SecretValue } from '../../src/index.js';
import { createModelTurnSession } from '../../src/sdk/model-runtime.js';
import { recoverModelStream } from '../../src/model/recovery.js';
import { AgentError } from '../../src/error.js';
import { observeModelProgress } from '../../src/runtime/model-progress.js';

const controllers: AbortController[] = [];
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.abort();
  vi.useRealTimers();
});

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

function fixture(start: (signal: AbortSignal) => AsyncIterable<ModelEvent>) {
  vi.useFakeTimers();
  const parent = new AbortController();
  controllers.push(parent);
  let requestSignal!: AbortSignal;
  let closed = false;
  const adapter: ModelAdapter = {
    configuration: {
      id: 'progress',
      name: 'Progress',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://example.test',
      apiKey: new SecretValue('test-only'),
      modelId: 'fake',
      contextWindowTokens: 100_000,
      maxOutputTokens: 4096,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: ['high'],
      defaultReasoningEffort: 'high',
      hostedWebSearch: false,
      responsesPreviousResponseId: false,
      enabled: true
    },
    async *start(_request, signal) {
      requestSignal = signal;
      try {
        yield* start(signal);
      } finally {
        closed = true;
      }
    }
  };
  const turn = createModelTurnSession(adapter);
  const request: ModelRequest = {
    system: 'Test.',
    messages: [],
    tools: [],
    retryState: { attempts: 0 }
  };
  return { parent, turn, request, signal: () => requestSignal, closed: () => closed };
}

function collect(stream: AsyncIterable<ModelEvent>) {
  const events: ModelEvent[] = [];
  let failure: unknown;
  const done = (async () => {
    try {
      for await (const event of stream) events.push(event);
    } catch (error) {
      failure = error;
    }
  })();
  return { events, done, failure: () => failure };
}

it.each(['complete', 'fail'] as const)(
  'reports the correct failure when model progress cleanup fails after %s',
  async (outcome) => {
    const primary = new Error('model failed');
    const cleanup = new Error('cleanup failed');
    const start = (): AsyncIterable<ModelEvent> => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          if (outcome === 'fail') throw primary;
          return { done: true, value: undefined };
        },
        return: async () => {
          throw cleanup;
        }
      })
    });
    const events = observeModelProgress(start, new AbortController().signal);
    await expect(async () => {
      for await (const event of events) expect(event).toBeDefined();
    }).rejects.toBe(outcome === 'fail' ? primary : cleanup);
  }
);

it('times out a completely silent model at 180 seconds and only aborts that request', async () => {
  const f = fixture(async function* (signal) {
    await pause(900_000, signal);
    yield* [];
  });
  const run = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(179_999);
  expect(run.failure()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.signal().aborted).toBe(true);
  await run.done;
  expect(run.failure()).toMatchObject({
    code: 'MAR_AGENT_MODEL_TIMEOUT',
    publicMessage: 'Model request produced no generation progress for 180 seconds.',
    retryable: true,
    details: { reason: 'MODEL_PROGRESS_TIMEOUT' }
  });
  expect(f.parent.signal.aborted).toBe(false);
  expect(f.closed()).toBe(true);
  expect(f.request.retryState?.attempts).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('does not let empty content, lifecycle, heartbeat or usage events keep a request alive', async () => {
  const noise: ModelEvent[] = [
    { type: 'unknown', nativeType: 'ping' },
    { type: 'response.started', responseId: 'pending' },
    { type: 'usage', usage: { outputTokens: 0 } },
    { type: 'text.delta', itemId: 'empty', phase: 'commentary', delta: '' },
    { type: 'reasoning.completed', representation: 'summary', itemId: 'empty', text: '' },
    { type: 'text.completed', itemId: 'empty', text: '' },
    { type: 'response.item', provider: 'OPENAI_RESPONSES', item: { type: 'reasoning' } },
    { type: 'output.started' },
    { type: 'output.reset' },
    { type: 'output.paused' }
  ];
  const f = fixture(async function* (signal) {
    for (let i = 0; ; i++) {
      await pause(10_000, signal);
      yield noise[i % noise.length]!;
    }
  });
  const run = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(180_000);
  expect(f.signal().aborted).toBe(true);
  await run.done;
  expect(run.events.length).toBeGreaterThan(0);
  expect(run.failure()).toMatchObject({ details: { reason: 'MODEL_PROGRESS_TIMEOUT' } });
});

it.each<ModelEvent>([
  { type: 'text.delta', itemId: 'text', phase: 'commentary', delta: 'Working.' },
  { type: 'reasoning.completed', representation: 'summary', itemId: 'thinking', text: 'Summary.' },
  { type: 'text.completed', itemId: 'text', text: 'Working.' },
  { type: 'client_tool.call', callId: 'call', name: 'read', arguments: {} }
])(
  'allows long generation with %s progress and times out relative to its last increment',
  async (progress) => {
    const f = fixture(async function* (signal) {
      for (let i = 0; i < 3; i++) {
        await pause(150_000, signal);
        // Distinct summary items and call IDs are fresh progress; replays are not.
        yield progress.type === 'client_tool.call'
          ? { ...progress, callId: `call-${i}` }
          : 'itemId' in progress && progress.type !== 'text.delta'
            ? { ...progress, itemId: `${progress.itemId}-${i}` }
            : progress;
      }
      await pause(900_000, signal);
    });
    const run = collect(f.turn.start(f.request, f.parent.signal));
    await vi.advanceTimersByTimeAsync(629_999);
    expect(run.events).toHaveLength(3);
    expect(run.failure()).toBeUndefined();
    expect(f.signal().aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.signal().aborted).toBe(true);
    await run.done;
    expect(run.failure()).toMatchObject({ details: { reason: 'MODEL_PROGRESS_TIMEOUT' } });
  }
);

it('counts a private delta as generation progress before the ten-minute fallback', async () => {
  const f = fixture(async function* (signal) {
    await pause(150_000, signal);
    yield { type: 'output.delta' };
    await pause(900_000, signal);
  });
  const run = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(329_999);
  expect(f.signal().aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await run.done;
  expect(run.failure()).toMatchObject({ details: { reason: 'MODEL_PROGRESS_TIMEOUT' } });
});

it('does not refresh progress for duplicate hosted-tool states', async () => {
  const f = fixture(async function* (signal) {
    for (;;) {
      await pause(50_000, signal);
      yield {
        type: 'hosted_tool',
        itemId: 'search',
        kind: 'WEB_SEARCH',
        status: 'RUNNING',
        summary: { query: 'test' }
      };
    }
  });
  const run = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(229_999);
  expect(run.failure()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.signal().aborted).toBe(true);
  await run.done;
  expect(run.failure()).toMatchObject({ details: { reason: 'MODEL_PROGRESS_TIMEOUT' } });
});

it('aborts at ten minutes when only private deltas and blank text keep streaming', async () => {
  const f = fixture(async function* (signal) {
    for (let i = 0; ; i++) {
      await pause(50_000, signal);
      if (i % 2 === 0) yield { type: 'output.delta' };
      else yield { type: 'text.delta', itemId: 'blank', phase: 'commentary', delta: ' \n' };
    }
  });
  const run = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(599_999);
  expect(f.signal().aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.signal().aborted).toBe(true);
  await run.done;
  expect(run.failure()).toMatchObject({
    code: 'MAR_AGENT_MODEL_TIMEOUT',
    details: { reason: 'MODEL_VISIBLE_PROGRESS_TIMEOUT' },
    retryable: false
  });
  expect(f.parent.signal.aborted).toBe(false);
  expect(f.closed()).toBe(true);
  await expect(
    recoverModelStream(run.failure(), f.request.retryState!, f.parent.signal)
  ).resolves.toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('does not let a replayed summary postpone the ten-minute limit', async () => {
  const summary: ModelEvent = {
    type: 'reasoning.completed',
    representation: 'summary',
    itemId: 'same-summary',
    text: 'Summary.'
  };
  const f = fixture(async function* (signal) {
    for (;;) {
      await pause(60_000, signal);
      yield summary;
    }
  });
  const run = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(659_999);
  expect(f.signal().aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await run.done;
  expect(run.failure()).toMatchObject({ details: { reason: 'MODEL_VISIBLE_PROGRESS_TIMEOUT' } });
});

it('shares the visible-progress budget across retries but starts fresh for the next step', async () => {
  let requests = 0;
  const f = fixture(async function* (signal) {
    const retry = ++requests;
    for (let i = 0; ; i++) {
      await pause(100_000, signal);
      if (retry === 1 && i === 3) throw new Error('First stream disconnected.');
      yield { type: 'output.delta' };
    }
  });
  const first = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(400_000);
  await first.done;
  expect(first.failure()).toMatchObject({ message: 'First stream disconnected.' });
  const retry = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(199_999);
  expect(f.signal().aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.signal().aborted).toBe(true);
  await retry.done;
  expect(retry.failure()).toMatchObject({ details: { reason: 'MODEL_VISIBLE_PROGRESS_TIMEOUT' } });
  const next = collect(
    f.turn.start({ ...f.request, retryState: { attempts: 0 } }, f.parent.signal)
  );
  await vi.advanceTimersByTimeAsync(200_000);
  expect(f.signal().aborted).toBe(false);
  f.parent.abort();
  await next.done;
});

it('gives the exhausted visible deadline priority over a retryable pull failure', async () => {
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const parent = new AbortController();
  const retryState = { attempts: 1 };
  let requestSignal: AbortSignal | undefined;
  const start = vi.fn(async function* (signal: AbortSignal): AsyncIterable<ModelEvent> {
    requestSignal = signal;
    // Settle via microtasks while the watchdog's timer callback cannot run.
    for (let i = 0; i < 5; i++) {
      now += 100_000;
      yield { type: 'output.delta' };
    }
    now += 100_000;
    throw new AgentError('MAR_AGENT_MODEL_TIMEOUT', 'Transport failure.', {
      details: { reason: 'MODEL_STREAM_IDLE_TIMEOUT' },
      retryable: true
    });
  });
  try {
    const run = collect(observeModelProgress(start, parent.signal, retryState));
    await run.done;
    expect(run.failure()).toMatchObject({
      details: { reason: 'MODEL_VISIBLE_PROGRESS_TIMEOUT' },
      retryable: false
    });
    expect(requestSignal?.reason).toBe(run.failure());
    const retry = collect(observeModelProgress(start, parent.signal, retryState));
    await retry.done;
    expect(retry.failure()).toMatchObject({
      details: { reason: 'MODEL_VISIBLE_PROGRESS_TIMEOUT' }
    });
    expect(start).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
  }
});

it('enforces the three-minute generation deadline even when ready pulls starve its timer', async () => {
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const parent = new AbortController();
  try {
    const run = collect(
      observeModelProgress(async function* () {
        now += 100_000;
        yield { type: 'unknown', nativeType: 'metadata' };
        now += 80_000;
        yield { type: 'text.completed', itemId: 'late', text: 'Late answer.' };
      }, parent.signal)
    );
    await run.done;
    expect(run.events).toEqual([{ type: 'unknown', nativeType: 'metadata' }]);
    expect(run.failure()).toMatchObject({
      details: { reason: 'MODEL_PROGRESS_TIMEOUT' },
      retryable: true
    });
  } finally {
    clock.mockRestore();
  }
});

it('counts distinct citation URLs sharing a provider ID but not replayed citations', async () => {
  const f = fixture(async function* (signal) {
    for (let i = 1; ; i++) {
      await pause(100_000, signal);
      // Messages can reuse the text block's citation ID for several sources.
      yield {
        type: 'citation',
        citation: { id: 'text-block-citation', url: `https://example.test/${Math.min(i, 2)}` }
      };
    }
  });
  const run = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(799_999);
  expect(f.signal().aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await run.done;
  expect(run.failure()).toMatchObject({ details: { reason: 'MODEL_VISIBLE_PROGRESS_TIMEOUT' } });
});

it('allows generation past ten minutes when nonblank text continues to arrive', async () => {
  const f = fixture(async function* (signal) {
    for (let i = 0; i < 7; i++) {
      await pause(100_000, signal);
      yield { type: 'text.delta', itemId: 'answer', phase: 'final_answer', delta: 'Word. ' };
    }
    yield { type: 'completed', reason: 'completed' };
  });
  const run = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(700_000);
  await run.done;
  expect(run.failure()).toBeUndefined();
  expect(run.events.at(-1)).toEqual({ type: 'completed', reason: 'completed' });
});

it('preserves caller cancellation rather than classifying it as a retryable timeout', async () => {
  const f = fixture(async function* (signal) {
    await pause(900_000, signal);
    yield* [];
  });
  const run = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(179_999);
  const reason = new Error('Caller cancelled.');
  f.parent.abort(reason);
  await run.done;
  expect(run.failure()).toBe(reason);
  expect(f.closed()).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('excludes consumer handling time and cleans up after completion or early return', async () => {
  const f = fixture(async function* () {
    yield { type: 'text.delta', itemId: 'text', phase: 'commentary', delta: 'Working.' };
    yield { type: 'completed', reason: 'completed' };
  });
  const iterator = f.turn.start(f.request, f.parent.signal)[Symbol.asyncIterator]();
  expect(await iterator.next()).toMatchObject({ value: { type: 'text.delta' } });
  await vi.advanceTimersByTimeAsync(900_000);
  expect(f.signal().aborted).toBe(false);
  expect(await iterator.next()).toMatchObject({ value: { type: 'completed' } });
  expect(await iterator.next()).toMatchObject({ done: true });
  expect(vi.getTimerCount()).toBe(0);
  const early = f.turn.start(f.request, f.parent.signal)[Symbol.asyncIterator]();
  await early.next();
  await early.return?.();
  expect(f.signal().aborted).toBe(true);
  expect(f.closed()).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('preserves the parent timeout reason when cancellation interrupts recovery backoff', async () => {
  const parent = new AbortController();
  const timeout = new AgentError('MAR_AGENT_MODEL_TIMEOUT', 'No generation progress.', {
    details: { reason: 'MODEL_PROGRESS_TIMEOUT' },
    retryable: true
  });
  const retry = recoverModelStream(timeout, { attempts: 1 }, parent.signal);
  const deadline = new AgentError('MAR_AGENT_MODEL_TIMEOUT', 'Compaction deadline reached.', {
    details: { reason: 'COMPACTION_DEADLINE_EXCEEDED' }
  });
  parent.abort(deadline);
  await expect(retry).rejects.toBe(deadline);
});

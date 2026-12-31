import { afterEach, expect, it, vi } from 'vitest';
import type {
  ModelAdapter,
  ModelEvent,
  ModelRequest,
  ModelRetryState
} from '../../src/model/contracts.js';
import { SecretValue } from '../../src/index.js';
import { createModelTurnSession } from '../../src/sdk/model-runtime.js';
import { recoverModelStream } from '../../src/model/recovery.js';
import { AgentError } from '../../src/error.js';
import {
  observeModelProgress,
  type ModelProgressReporter
} from '../../src/runtime/model-progress.js';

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

function fixture(
  start: (signal: AbortSignal) => AsyncIterable<ModelEvent>,
  report?: ModelProgressReporter
) {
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
  const turn = createModelTurnSession(adapter, undefined, report);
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

it('samples pending pulls once a minute, excludes consumer time and isolates diagnostic failures', async () => {
  vi.useFakeTimers();
  const report = vi.fn(async () => {
    throw new Error('Diagnostic store failed.');
  });
  const stream = observeModelProgress(
    async function* (signal) {
      await pause(70_000, signal);
      yield { type: 'text.delta', itemId: 'answer', phase: 'final_answer', delta: 'PRIVATE_BODY' };
      await pause(30_000, signal);
      yield { type: 'text.delta', itemId: 'answer', phase: 'final_answer', delta: '  ' };
      await pause(100_000, signal);
    },
    new AbortController().signal,
    { attempts: 1 },
    report
  )[Symbol.asyncIterator]();
  const first = stream.next();
  await vi.advanceTimersByTimeAsync(59_999);
  expect(report).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({
      visibleIdleMs: 60_000,
      generationIdleMs: 60_000,
      generationEvents: 0
    })
  );
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await first).toMatchObject({ done: false });
  await vi.advanceTimersByTimeAsync(900_000);
  expect(report).toHaveBeenCalledTimes(1);
  const rest = stream.next();
  await vi.advanceTimersByTimeAsync(30_000);
  await rest;
  const done = stream.next();
  await vi.advanceTimersByTimeAsync(100_000);
  expect(await done).toMatchObject({ done: true });
  expect(report).toHaveBeenCalledTimes(3);
  expect(report).toHaveBeenLastCalledWith(
    expect.objectContaining({
      visibleIdleMs: 120_000,
      generationIdleMs: 90_000,
      lastVisibleType: 'text.delta',
      blankTextDeltas: 1,
      generationEvents: 1
    })
  );
  expect(JSON.stringify(report.mock.calls)).not.toContain('PRIVATE_BODY');
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  [179_999, 'MODEL_TOOL_INPUT_STALL'],
  [180_000, 'MODEL_PROGRESS_TIMEOUT'],
  [300_000, 'MODEL_VISIBLE_PROGRESS_TIMEOUT']
] as const)(
  'honors the original deadlines when a blank delta arrives after %i ms',
  async (elapsed, reason) => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const state = { attempts: 0 };
      const report = vi.fn<ModelProgressReporter>();
      const run = collect(
        observeModelProgress(
          async function* (_signal, activity) {
            const call = { toolName: 'run_code' };
            for (let i = 0; i < 1023; i++) activity?.({ kind: 'toolInput', call, blank: true });
            yield { type: 'output.delta' };
            // The final pull settles before a delayed watchdog timer can run.
            now += elapsed;
            activity?.({ kind: 'toolInput', call, blank: true });
            yield { type: 'output.delta' };
          },
          new AbortController().signal,
          state,
          report
        )
      );
      await run.done;
      expect(run.failure()).toMatchObject({ details: { reason } });
      expect(run.events).toEqual([{ type: 'output.delta' }]);
      expect(report).toHaveBeenCalledOnce();
      expect(report).toHaveBeenCalledWith(
        expect.objectContaining({ toolName: 'run_code', consecutiveBlankToolInputDeltas: 1024 })
      );
      if (reason === 'MODEL_PROGRESS_TIMEOUT') expect(state).not.toHaveProperty('retryDelayMs');
    } finally {
      clock.mockRestore();
    }
  }
);

it.each([
  { maxAttempts: 1, priorAttempts: 0, resetAttempts: false, expected: 1 },
  { maxAttempts: 2, priorAttempts: 0, resetAttempts: false, expected: 2 },
  { maxAttempts: 5, priorAttempts: 0, resetAttempts: false, expected: 3 },
  { maxAttempts: 5, priorAttempts: 1, resetAttempts: false, expected: 2 },
  { maxAttempts: 5, priorAttempts: 0, resetAttempts: true, expected: 3 }
])(
  'bounds blank code retries (cap $maxAttempts, prior $priorAttempts, pause $resetAttempts)',
  async ({ maxAttempts, priorAttempts, resetAttempts, expected }) => {
    vi.useFakeTimers();
    const state: ModelRetryState = { attempts: priorAttempts, maxAttempts };
    const parent = new AbortController();
    const start = () =>
      collect(
        observeModelProgress(
          async function* (signal, activity) {
            state.attempts++;
            const call = { toolName: 'run_code' };
            activity?.({ kind: 'toolInput', call, blank: false });
            for (let i = 0; i < 1023; i++) activity?.({ kind: 'toolInput', call, blank: true });
            await pause(60_000, signal);
            activity?.({ kind: 'toolInput', call, blank: true });
            yield { type: 'output.delta' };
            for (let i = 0; i < 4; i++) {
              await pause(60_000, signal);
              yield { type: 'output.delta' };
            }
          },
          parent.signal,
          state
        )
      );
    for (let attempt = 1; attempt <= expected; attempt++) {
      // A provider pause without a tool result resets only the request counter.
      if (resetAttempts) state.attempts = 0;
      const run = start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(run.failure()).toMatchObject({
        code: 'MAR_AGENT_MODEL_TIMEOUT',
        details: {
          reason: 'MODEL_TOOL_INPUT_STALL',
          modelAttempts: resetAttempts ? 1 : priorAttempts + attempt
        },
        retryable: attempt < expected
      });
      await run.done;
      if (attempt < expected) {
        const baseDelay = state.attempts * 5_000;
        expect(state.retryDelayMs).toBeGreaterThanOrEqual(baseDelay);
        expect(state.retryDelayMs).toBeLessThanOrEqual(baseDelay + 3_000);
        // Runtime consumes each delay before starting the next stream.
        delete state.retryDelayMs;
      } else expect(state.retryDelayMs).toBeUndefined();
      expect(run.events).toEqual([]);
    }
    expect(vi.getTimerCount()).toBe(0);
  }
);

it.each([
  'short burst',
  'just before deadline',
  'few blanks',
  'nonblank',
  'reasoning',
  'parallel',
  'unknown',
  'other tool',
  'new attempt'
])('does not interrupt a code input stream for %s', async (scenario) => {
  vi.useFakeTimers();
  const state = { attempts: 0, maxAttempts: 3 };
  const run = collect(
    observeModelProgress(
      async function* (signal, activity) {
        const call =
          scenario === 'unknown'
            ? undefined
            : { toolName: scenario === 'other tool' ? 'run_command' : 'run_code' };
        const blank = () => activity?.({ kind: 'toolInput', call, blank: true });
        if (scenario === 'short burst') await pause(100_000, signal);
        for (let i = 0; i < (scenario === 'few blanks' ? 1022 : 1023); i++) blank();
        if (scenario === 'nonblank') activity?.({ kind: 'toolInput', call, blank: false });
        if (scenario === 'reasoning') activity?.('reasoningDeltas');
        if (scenario === 'parallel')
          activity?.({ kind: 'toolInput', call: { toolName: 'run_code' }, blank: false });
        if (scenario === 'new attempt') state.attempts = 2;
        if (scenario !== 'short burst')
          await pause(scenario === 'just before deadline' ? 59_999 : 100_000, signal);
        blank();
        yield { type: 'output.delta' };
      },
      new AbortController().signal,
      state,
      vi.fn()
    )
  );
  await vi.advanceTimersByTimeAsync(100_000);
  await run.done;
  expect(run.failure()).toBeUndefined();
  expect(run.events).toEqual([{ type: 'output.delta' }]);
});

it('samples the latest call independently across interleaved inputs and visible windows', async () => {
  vi.useFakeTimers();
  const report = vi.fn<ModelProgressReporter>();
  const a = { toolName: 'run_code' };
  const b = { toolName: 'run_code' };
  const run = collect(
    observeModelProgress(
      async function* (signal, activity) {
        const input = (call: typeof a, blank: boolean) =>
          activity?.({ kind: 'toolInput', call, blank });
        input(a, false);
        yield { type: 'output.delta' };
        input(a, true);
        input(b, true);
        await pause(65_000, signal);
        input(a, true);
        await pause(60_000, signal);
        input(a, false);
        yield { type: 'output.delta' };
        await pause(60_000, signal);
        yield { type: 'text.delta', itemId: 'answer', phase: 'final_answer', delta: 'Done' };
        await pause(65_000, signal);
      },
      new AbortController().signal,
      undefined,
      report
    )
  );
  await vi.advanceTimersByTimeAsync(250_000);
  await run.done;
  expect(run.failure()).toBeUndefined();
  const samples = report.mock.calls.map(([sample]) => sample);
  expect(samples[0]).toMatchObject({
    toolName: 'run_code',
    toolInputDeltas: 3,
    blankToolInputDeltas: 2,
    consecutiveBlankToolInputDeltas: 1
  });
  expect(samples[0]).not.toHaveProperty('lastNonBlankToolInputIdleMs');
  expect(samples[1]).toMatchObject({
    consecutiveBlankToolInputDeltas: 2,
    lastNonBlankToolInputIdleMs: 120_000
  });
  expect(samples[2]).toMatchObject({
    consecutiveBlankToolInputDeltas: 0,
    lastNonBlankToolInputIdleMs: 55_000
  });
  expect(samples[3]).not.toHaveProperty('toolName');
  expect(samples[3]).not.toHaveProperty('consecutiveBlankToolInputDeltas');
});

it('clears stale attribution on orphaned input without resetting totals', async () => {
  vi.useFakeTimers();
  const report = vi.fn<ModelProgressReporter>();
  const run = collect(
    observeModelProgress(
      async function* (signal, activity) {
        activity?.({ kind: 'toolInput', call: { toolName: 'read' }, blank: false });
        yield { type: 'output.delta' };
        activity?.({ kind: 'toolInput', call: undefined, blank: true });
        await pause(61_000, signal);
      },
      new AbortController().signal,
      undefined,
      report
    )
  );
  await vi.advanceTimersByTimeAsync(61_000);
  await run.done;
  expect(run.failure()).toBeUndefined();
  const sample = report.mock.calls[0]?.[0];
  expect(sample).toMatchObject({ toolInputDeltas: 2, blankToolInputDeltas: 1 });
  expect(sample).not.toHaveProperty('toolName');
  expect(sample).not.toHaveProperty('consecutiveBlankToolInputDeltas');
  expect(sample).not.toHaveProperty('lastNonBlankToolInputIdleMs');
});

it('keeps pulling while a diagnostic write is pending and joins it before close', async () => {
  vi.useFakeTimers();
  const parent = new AbortController();
  const write = Promise.withResolvers<void>();
  const report = vi.fn(() => write.promise);
  const run = collect(
    observeModelProgress(
      async function* (signal) {
        await pause(65_000, signal);
        yield { type: 'output.delta' };
        await pause(100_000, signal);
      },
      parent.signal,
      undefined,
      report
    )
  );
  const closed = vi.fn();
  void run.done.then(closed);
  await vi.advanceTimersByTimeAsync(70_000);
  expect(run.events).toEqual([{ type: 'output.delta' }]);
  const reason = new Error('Cancelled.');
  parent.abort(reason);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(report).toHaveBeenCalledOnce();
  expect(closed).not.toHaveBeenCalled();
  write.resolve();
  await run.done;
  expect(run.failure()).toBe(reason);
  expect(vi.getTimerCount()).toBe(0);
});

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

it('counts a private delta as generation progress before the five-minute fallback', async () => {
  const f = fixture(async function* (signal) {
    await pause(100_000, signal);
    yield { type: 'output.delta' };
    await pause(900_000, signal);
  });
  const run = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(279_999);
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

it('validates the attempt cap before a custom stream can arm a timeout', async () => {
  const start = vi.fn(async function* () {
    yield* [];
  });
  const f = fixture(start);
  const run = collect(
    f.turn.start({ ...f.request, retryState: { attempts: 0, maxAttempts: 0 } }, f.parent.signal)
  );
  await run.done;
  expect(run.failure()).toMatchObject({ code: 'MAR_AGENT_MODEL_CONFIG_INVALID' });
  expect(start).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('preserves cancellation during cleanup of a retryable visible timeout', async () => {
  const cleanup = Promise.withResolvers<void>();
  const f = fixture(async function* (signal) {
    try {
      for (;;) {
        await pause(100_000, signal);
        yield { type: 'output.delta' };
      }
    } finally {
      await cleanup.promise;
    }
  });
  const run = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(300_000);
  expect(f.signal().reason).toMatchObject({
    details: { reason: 'MODEL_VISIBLE_PROGRESS_TIMEOUT' },
    retryable: true
  });
  const cancelled = new Error('Stopped during disconnect.');
  f.parent.abort(cancelled);
  cleanup.resolve();
  await run.done;
  expect(run.failure()).toBe(cancelled);
  expect(f.closed()).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('allows one fresh five-minute window for private deltas and blank text', async () => {
  const f = fixture(async function* (signal) {
    for (let i = 0; ; i++) {
      await pause(50_000, signal);
      if (i % 2 === 0) yield { type: 'output.delta' };
      else yield { type: 'text.delta', itemId: 'blank', phase: 'commentary', delta: ' \n' };
    }
  });
  const run = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(299_999);
  expect(f.signal().aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.signal().aborted).toBe(true);
  await run.done;
  expect(run.failure()).toMatchObject({
    code: 'MAR_AGENT_MODEL_TIMEOUT',
    details: { reason: 'MODEL_VISIBLE_PROGRESS_TIMEOUT' },
    retryable: true
  });
  expect(f.parent.signal.aborted).toBe(false);
  expect(f.closed()).toBe(true);
  const retry = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(299_999);
  expect(f.signal().aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await retry.done;
  expect(retry.failure()).toMatchObject({
    details: { reason: 'MODEL_VISIBLE_PROGRESS_TIMEOUT' },
    retryable: false
  });
  await expect(
    recoverModelStream(retry.failure(), f.request.retryState!, f.parent.signal)
  ).resolves.toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('does not let a replayed summary postpone the five-minute limit', async () => {
  const summary: ModelEvent = {
    type: 'reasoning.completed',
    representation: 'summary',
    itemId: 'same-summary',
    text: 'Summary.'
  };
  let streams = 0;
  const f = fixture(async function* (signal) {
    if (++streams === 2) {
      // A new summary refreshes the clock, not the one-time recovery or the
      // deduplication of the original summary repeated by this connection.
      await pause(60_000, signal);
      yield { ...summary, itemId: 'next-summary', text: 'More progress.' };
    }
    for (;;) {
      await pause(60_000, signal);
      yield summary;
    }
  });
  for (const retryable of [true, false]) {
    const run = collect(f.turn.start(f.request, f.parent.signal));
    await vi.advanceTimersByTimeAsync(359_999);
    expect(f.signal().aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await run.done;
    expect(run.failure()).toMatchObject({
      details: { reason: 'MODEL_VISIBLE_PROGRESS_TIMEOUT' },
      retryable
    });
  }
});

it('shares the visible-progress budget across retries but starts fresh for the next step', async () => {
  let requests = 0;
  const report = vi.fn<ModelProgressReporter>();
  const f = fixture(async function* (signal) {
    const retry = ++requests;
    for (let i = 0; ; i++) {
      await pause(100_000, signal);
      if (retry === 1 && i === 1) throw new Error('First stream disconnected.');
      yield { type: 'output.delta' };
    }
  }, report);
  const first = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(200_000);
  await first.done;
  expect(first.failure()).toMatchObject({ message: 'First stream disconnected.' });
  const retry = collect(f.turn.start(f.request, f.parent.signal));
  await vi.advanceTimersByTimeAsync(99_999);
  expect(f.signal().aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.signal().aborted).toBe(true);
  await retry.done;
  expect(retry.failure()).toMatchObject({ details: { reason: 'MODEL_VISIBLE_PROGRESS_TIMEOUT' } });
  expect(report.mock.calls.map(([sample]) => [sample.attempt, sample.visibleIdleMs])).toEqual([
    [1, 60_000],
    [1, 120_000],
    [1, 180_000],
    [2, 240_000],
    [2, 300_000]
  ]);
  const next = collect(
    f.turn.start({ ...f.request, retryState: { attempts: 0 } }, f.parent.signal)
  );
  await vi.advanceTimersByTimeAsync(200_000);
  expect(f.signal().aborted).toBe(false);
  expect(report.mock.calls[5]?.[0]).toMatchObject({
    attempt: 1,
    visibleIdleMs: 60_000,
    generationEvents: 0
  });
  f.parent.abort();
  await next.done;
});

it('prefers the visible deadline when a late timer wakes after both deadlines', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    const report = vi.fn();
    const parent = new AbortController();
    const run = collect(
      observeModelProgress(
        async function* (signal) {
          await pause(900_000, signal);
          yield* [];
        },
        parent.signal,
        { attempts: 0 },
        report
      )
    );
    // The event loop was unavailable until after the five-minute fallback.
    now = 301_000;
    await vi.advanceTimersByTimeAsync(60_000);
    await run.done;
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ visibleIdleMs: 300_000 }));
    expect(run.failure()).toMatchObject({
      details: { reason: 'MODEL_VISIBLE_PROGRESS_TIMEOUT' },
      retryable: true
    });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    clock.mockRestore();
  }
});

it('charges one recovery when generation cancellation itself crosses the visible deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const parent = new AbortController();
  const retryState = { attempts: 0 };
  const start = async function* (signal: AbortSignal): AsyncIterable<ModelEvent> {
    retryState.attempts++;
    now += 119_999;
    yield { type: 'output.delta' };
    signal.addEventListener(
      'abort',
      () => {
        now += 2;
      },
      { once: true }
    );
    await pause(900_000, signal);
  };
  try {
    for (const retryable of [true, false]) {
      const run = collect(observeModelProgress(start, parent.signal, retryState));
      await vi.advanceTimersByTimeAsync(0);
      now += 180_000;
      await vi.advanceTimersByTimeAsync(180_000);
      await run.done;
      expect(run.failure()).toMatchObject({
        details: { reason: 'MODEL_VISIBLE_PROGRESS_TIMEOUT' },
        retryable
      });
    }
    expect(retryState.attempts).toBe(2);
  } finally {
    clock.mockRestore();
  }
});

it('gives the exhausted visible deadline priority over a retryable pull failure', async () => {
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const parent = new AbortController();
  const retryState = { attempts: 4 };
  let requestSignal: AbortSignal | undefined;
  const start = vi.fn(async function* (signal: AbortSignal): AsyncIterable<ModelEvent> {
    requestSignal = signal;
    retryState.attempts++;
    // Settle via microtasks while the watchdog's timer callback cannot run.
    for (let i = 0; i < 2; i++) {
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
    const report = vi.fn();
    const run = collect(observeModelProgress(start, parent.signal, retryState, report));
    await run.done;
    expect(report.mock.calls.map(([sample]) => sample.visibleIdleMs)).toEqual([
      100_000, 200_000, 300_000
    ]);
    expect(run.failure()).toMatchObject({
      details: { reason: 'MODEL_VISIBLE_PROGRESS_TIMEOUT' },
      retryable: false
    });
    expect(requestSignal?.reason).toBe(run.failure());
    await expect(recoverModelStream(run.failure(), retryState, parent.signal)).resolves.toBe(false);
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
  await vi.advanceTimersByTimeAsync(499_999);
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

import { AgentError } from '../error.js';
import type {
  ModelEvent,
  ModelRetryState,
  ModelStreamActivity,
  ModelToolInputCall
} from '../model/contracts.js';
import { RecoverableModelError } from '../model/errors/common.js';
import { modelRetryDelay, modelRetryMaxAttempts } from '../model/http.js';

const MODEL_PROGRESS_TIMEOUT_MS = 180_000;
const MODEL_VISIBLE_PROGRESS_TIMEOUT_MS = 300_000;
// A long indent or slow private reasoning alone is not a stalled code call.
const CODE_BLANK_RUN_MS = 60_000;
const CODE_BLANK_RUN_DELTAS = 1024;
const CODE_BLANK_MAX_ATTEMPTS = 3;
const SAMPLE_INTERVAL_MS = 60_000;

function emptyCounters() {
  return {
    parsedEvents: 0,
    reasoningDeltas: 0,
    summaryDeltas: 0,
    toolInputDeltas: 0,
    blankToolInputDeltas: 0,
    generationEvents: 0,
    blankTextDeltas: 0
  };
}

export type ModelProgressDiagnostic = ReturnType<typeof emptyCounters> & {
  toolName?: string;
  consecutiveBlankToolInputDeltas?: number;
  lastNonBlankToolInputIdleMs?: number;
  visibleIdleMs: number;
  generationIdleMs: number;
  lastVisibleType?: ModelEvent['type'];
  attempt: number;
};
export type ModelProgressReporter = (sample: ModelProgressDiagnostic) => void | Promise<void>;

interface InputProgress {
  toolName: string | undefined;
  attempt: number;
  blanks: number;
  lastNonBlankMs?: number;
}

/** One logical step owns the deadline, deduplication and counters across retried streams. */
class VisibleProgressBudget {
  remainingMs = MODEL_VISIBLE_PROGRESS_TIMEOUT_MS;
  readonly seen = new Set<string>();
  counters = emptyCounters();
  lastVisibleType?: ModelEvent['type'];
  nextSampleMs = SAMPLE_INTERVAL_MS;
  recoveries = 0;

  resetWindow() {
    this.remainingMs = MODEL_VISIBLE_PROGRESS_TIMEOUT_MS;
    this.nextSampleMs = SAMPLE_INTERVAL_MS;
    this.counters = emptyCounters();
  }

  observe(event: ModelEvent, generated: boolean) {
    if (isVisibleProgress(event, this.seen)) {
      this.resetWindow();
      this.lastVisibleType = event.type;
      return true;
    }
    if (generated) {
      this.counters.generationEvents++;
      if (event.type === 'text.delta') this.counters.blankTextDeltas++;
    }
    return false;
  }
}

// Runtime keeps the retry-state identity for one logical model step, even when
// it starts a new stream. Keep the watchdog state out of the provider request.
const visibleBudgets = new WeakMap<ModelRetryState, VisibleProgressBudget>();

/** Bound time spent pulling model events, not time spent consuming them. */
export async function* observeModelProgress(
  start: (
    signal: AbortSignal,
    activity?: (kind: ModelStreamActivity) => void
  ) => AsyncIterable<ModelEvent>,
  parent: AbortSignal,
  retryState?: ModelRetryState,
  report?: ModelProgressReporter
): AsyncIterable<ModelEvent> {
  parent.throwIfAborted();
  // Validate before starting a custom stream, never inside a timer callback.
  const maxAttempts = retryState ? modelRetryMaxAttempts(retryState) : 1;
  const visible = (retryState && visibleBudgets.get(retryState)) ?? new VisibleProgressBudget();
  if (retryState) visibleBudgets.set(retryState, visible);
  // Custom adapters may leave accounting to the turn's finally block. Native
  // adapters can advance beyond this first attempt while the same stream runs.
  const firstAttempt = (retryState?.attempts ?? 0) + 1;
  const currentAttempt = () => Math.max(firstAttempt, retryState?.attempts ?? 0);
  let visibleFailure: AgentError | undefined;
  const visibleTimeout = (blankInput = false) => {
    if (visibleFailure) return visibleFailure;
    // Only a confirmed blank run earns a second recovery. Provider pauses can
    // reset the request counter, so also bound recoveries across the step.
    const retry =
      retryState &&
      currentAttempt() < maxAttempts &&
      (blankInput
        ? Math.max(currentAttempt(), visible.recoveries + 1) < CODE_BLANK_MAX_ATTEMPTS
        : visible.recoveries === 0);
    if (retry) retryState.retryDelayMs = modelRetryDelay(null, currentAttempt() - 1);
    const Timeout = retry ? RecoverableModelError : AgentError;
    visibleFailure = new Timeout(
      'MAR_AGENT_MODEL_TIMEOUT',
      blankInput
        ? 'Model kept generating only whitespace for run_code input.'
        : `Model request produced no visible progress for ${MODEL_VISIBLE_PROGRESS_TIMEOUT_MS / 60_000} minutes.`,
      {
        details: {
          modelAttempts: currentAttempt(),
          reason: blankInput ? 'MODEL_TOOL_INPUT_STALL' : 'MODEL_VISIBLE_PROGRESS_TIMEOUT'
        }
      }
    );
    return visibleFailure;
  };
  const generationTimeout = () =>
    new AgentError(
      'MAR_AGENT_MODEL_TIMEOUT',
      'Model request produced no generation progress for 180 seconds.',
      {
        details: { reason: 'MODEL_PROGRESS_TIMEOUT', modelAttempts: currentAttempt() },
        retryable: true
      }
    );
  if (visible.remainingMs === 0) throw visibleTimeout();
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  // Aggregate counts span retries, but a tool belongs only to its own stream and
  // visible window. Object identity keeps interleaved calls to the same tool apart.
  let inputs: WeakMap<ModelToolInputCall, InputProgress> | undefined;
  let latest: InputProgress | undefined;
  let remainingMs = MODEL_PROGRESS_TIMEOUT_MS;
  let startedAt = 0;
  const windowMs = (elapsed: number) =>
    MODEL_VISIBLE_PROGRESS_TIMEOUT_MS - Math.max(0, visible.remainingMs - elapsed);
  // Diagnostics count per call even across interleaving. Early recovery instead
  // requires an uninterrupted run from one call, including the time threshold.
  let blankRun: { input: InputProgress; startMs: number; count: number } | undefined;
  const onActivity = (activity: ModelStreamActivity) => {
    if (typeof activity === 'string') {
      visible.counters[activity]++;
      if (activity !== 'parsedEvents') blankRun = undefined;
      return;
    }
    const { call, blank } = activity;
    visible.counters.toolInputDeltas++;
    if (blank) visible.counters.blankToolInputDeltas++;
    if (!call) {
      latest = undefined;
      blankRun = undefined;
      return;
    }
    inputs ??= new WeakMap();
    let progress = inputs.get(call);
    if (!progress || progress.attempt !== currentAttempt()) {
      progress = { blanks: 0, toolName: call.toolName, attempt: currentAttempt() };
      inputs.set(call, progress);
    }
    const elapsed = performance.now() - startedAt;
    const now = windowMs(elapsed);
    latest = progress;
    if (blank) progress.blanks++;
    else {
      progress.blanks = 0;
      progress.lastNonBlankMs = now;
    }
    if (!blank || progress.toolName !== 'run_code') {
      blankRun = undefined;
      return;
    }
    if (blankRun?.input !== progress) blankRun = { input: progress, startMs: now, count: 0 };
    blankRun.count++;
    if (
      blankRun.count >= CODE_BLANK_RUN_DELTAS &&
      now - blankRun.startMs >= CODE_BLANK_RUN_MS &&
      // A delayed timer must not turn an expired pull into an early recovery.
      elapsed < Math.min(remainingMs, visible.remainingMs) &&
      !signal.aborted
    ) {
      // Abort before the adapter can retry locally or finish an incomplete call.
      const timeout = visibleTimeout(true);
      controller.abort(timeout);
      throw timeout;
    }
  };
  const iterator = start(signal, onActivity)[Symbol.asyncIterator]();
  const hostedStates = new Map<string, string>();
  // Enqueue in Execution order, but join only on stream exit. Waiting for disk
  // between deltas would pause the watchdog and stall otherwise ready pulls.
  const writes = new Set<Promise<void>>();
  const sample = (elapsed: number) => {
    if (!report || parent.aborted) return;
    const visibleIdleMs = windowMs(elapsed);
    if (
      visibleIdleMs < visible.nextSampleMs &&
      visibleFailure?.details?.reason !== 'MODEL_TOOL_INPUT_STALL'
    )
      return;
    visible.nextSampleMs =
      (Math.floor(visibleIdleMs / SAMPLE_INTERVAL_MS) + 1) * SAMPLE_INTERVAL_MS;
    const snapshot: ModelProgressDiagnostic = {
      ...visible.counters,
      visibleIdleMs: Math.floor(visibleIdleMs),
      generationIdleMs: Math.floor(MODEL_PROGRESS_TIMEOUT_MS - Math.max(0, remainingMs - elapsed)),
      ...(visible.lastVisibleType ? { lastVisibleType: visible.lastVisibleType } : {}),
      attempt: currentAttempt()
    };
    if (latest && latest.attempt === snapshot.attempt) {
      const { toolName, blanks, lastNonBlankMs } = latest;
      if (toolName && /^[a-zA-Z0-9_.-]{1,128}$/.test(toolName)) snapshot.toolName = toolName;
      snapshot.consecutiveBlankToolInputDeltas = blanks;
      if (lastNonBlankMs !== undefined)
        snapshot.lastNonBlankToolInputIdleMs = Math.max(
          0,
          Math.floor(visibleIdleMs - lastNonBlankMs)
        );
    }
    const write = (async () => {
      await report(snapshot);
    })().catch(() => undefined);
    writes.add(write);
    void write.then(() => writes.delete(write));
  };
  let failed = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const waitMs = Math.min(remainingMs, visible.remainingMs);
      startedAt = performance.now();
      let abort: (() => void) | undefined;
      // One timer per pull, even on high-frequency token streams.
      const schedule = (elapsed: number): NodeJS.Timeout => {
        const sampleAt = report
          ? visible.nextSampleMs - (MODEL_VISIBLE_PROGRESS_TIMEOUT_MS - visible.remainingMs)
          : Infinity;
        return setTimeout(
          () => {
            const waited = performance.now() - startedAt;
            sample(waited);
            if (waited < waitMs) {
              timer = schedule(waited);
              return;
            }
            // A late callback can cross both deadlines. Apply the stricter
            // visible-timeout recovery policy even if generation expired first.
            controller.abort(
              waited >= visible.remainingMs ? visibleTimeout() : generationTimeout()
            );
          },
          Math.ceil(Math.min(waitMs, sampleAt) - elapsed)
        ).unref();
      };
      let timer = schedule(0);
      let next: IteratorResult<ModelEvent>;
      try {
        next = await Promise.race([
          iterator.next(),
          new Promise<never>((_resolve, reject) => {
            abort = () => reject(signal.reason);
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort();
          })
        ]);
        signal.throwIfAborted();
      } finally {
        clearTimeout(timer);
        if (abort) signal.removeEventListener('abort', abort);
        const elapsed = performance.now() - startedAt;
        remainingMs = Math.max(0, remainingMs - elapsed);
        visible.remainingMs = Math.max(0, visible.remainingMs - elapsed);
        sample(0);
      }
      // A steady stream of immediately resolved pulls can delay timer callbacks.
      if (visible.remainingMs === 0) {
        controller.abort(visibleTimeout());
        signal.throwIfAborted();
      }
      if (remainingMs === 0) {
        controller.abort(generationTimeout());
        signal.throwIfAborted();
      }
      if (next.done) return;
      const generated = isGenerationProgress(next.value, hostedStates);
      if (generated) remainingMs = MODEL_PROGRESS_TIMEOUT_MS;
      if (visible.observe(next.value, generated)) {
        blankRun = undefined;
        inputs = undefined;
        latest = undefined;
      }
      yield next.value;
    }
  } catch (error) {
    failed = true;
    parent.throwIfAborted();
    // A rejected pull can beat the timer, or synchronous generation-abort
    // listeners can cross the visible deadline. Settle the same decision once.
    if (visibleFailure || visible.remainingMs === 0) {
      const timeout = visibleTimeout();
      controller.abort(timeout);
      if (timeout.retryable) {
        // Keep deduplication and the shared attempt count across provider pauses.
        visible.recoveries++;
        visible.resetWindow();
      }
      throw timeout;
    }
    signal.throwIfAborted();
    throw error;
  } finally {
    controller.abort();
    if (writes.size) await Promise.all(writes);
    if (failed) {
      try {
        await iterator.return?.();
      } catch {
        // Keep the generation failure rather than replacing it with a cleanup failure.
      }
      // Disconnect and diagnostic writes can outlive the caller's cancellation.
      // Do not hand a stale retryable timeout to recovery after that cancellation.
      parent.throwIfAborted();
    } else {
      await iterator.return?.();
    }
  }
}

function isVisibleProgress(event: ModelEvent, seen: Set<string>): boolean {
  let key: string;
  switch (event.type) {
    case 'text.delta':
      return event.delta.trim().length > 0;
    case 'text.completed':
    case 'reasoning.completed':
      if (!event.text.trim()) return false;
      key = `${event.type}:${event.itemId}`;
      break;
    case 'client_tool.call':
      if (event.argumentError !== undefined) return false;
      key = `${event.type}:${event.callId}`;
      break;
    case 'hosted_tool':
      key = `${event.type}:${event.status}:${event.itemId}`;
      break;
    case 'citation':
      // Multiple sources can share a provider citation ID within one text block.
      key = JSON.stringify([event.type, event.citation.id, event.citation.url]);
      break;
    default:
      return false;
  }
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

function isGenerationProgress(event: ModelEvent, hostedStates: Map<string, string>): boolean {
  switch (event.type) {
    case 'output.delta':
    case 'client_tool.call':
    case 'citation':
    case 'completed':
      return true;
    case 'text.delta':
      return event.delta.length > 0;
    case 'text.completed':
    case 'reasoning.completed':
      return event.text.length > 0;
    case 'hosted_tool': {
      const previous = hostedStates.get(event.itemId);
      hostedStates.set(event.itemId, event.status);
      return previous !== event.status;
    }
    default:
      return false;
  }
}

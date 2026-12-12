import { AgentError } from '../error.js';
import type { ModelEvent, ModelRetryState, ModelStreamActivity } from '../model/contracts.js';

const MODEL_PROGRESS_TIMEOUT_MS = 180_000;
const MODEL_VISIBLE_PROGRESS_TIMEOUT_MS = 300_000;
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
  visibleIdleMs: number;
  generationIdleMs: number;
  lastVisibleType?: ModelEvent['type'];
  attempt: number;
};
export type ModelProgressReporter = (sample: ModelProgressDiagnostic) => void | Promise<void>;

/** One logical step owns the deadline, deduplication and counters across retried streams. */
class VisibleProgressBudget {
  remainingMs = MODEL_VISIBLE_PROGRESS_TIMEOUT_MS;
  readonly seen = new Set<string>();
  counters = emptyCounters();
  lastVisibleType?: ModelEvent['type'];
  nextSampleMs = SAMPLE_INTERVAL_MS;

  observe(event: ModelEvent, generated: boolean) {
    if (isVisibleProgress(event, this.seen)) {
      this.remainingMs = MODEL_VISIBLE_PROGRESS_TIMEOUT_MS;
      this.nextSampleMs = SAMPLE_INTERVAL_MS;
      this.lastVisibleType = event.type;
      this.counters = emptyCounters();
    } else if (generated) {
      this.counters.generationEvents++;
      if (event.type === 'text.delta') this.counters.blankTextDeltas++;
    }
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
  const visible = (retryState && visibleBudgets.get(retryState)) ?? new VisibleProgressBudget();
  if (retryState) visibleBudgets.set(retryState, visible);
  const visibleTimeout = () =>
    new AgentError(
      'MAR_AGENT_MODEL_TIMEOUT',
      `Model request produced no visible progress for ${MODEL_VISIBLE_PROGRESS_TIMEOUT_MS / 60_000} minutes.`,
      {
        details: { reason: 'MODEL_VISIBLE_PROGRESS_TIMEOUT' }
      }
    );
  const generationTimeout = () =>
    new AgentError(
      'MAR_AGENT_MODEL_TIMEOUT',
      'Model request produced no generation progress for 180 seconds.',
      { details: { reason: 'MODEL_PROGRESS_TIMEOUT' }, retryable: true }
    );
  if (visible.remainingMs === 0) throw visibleTimeout();
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  // Custom adapters may leave accounting to the turn's finally block. Native
  // adapters can advance beyond this first attempt while the same stream runs.
  const firstAttempt = (retryState?.attempts ?? 0) + 1;
  const iterator = start(
    signal,
    report
      ? (kind) => {
          visible.counters[kind]++;
        }
      : undefined
  )[Symbol.asyncIterator]();
  const hostedStates = new Map<string, string>();
  let remainingMs = MODEL_PROGRESS_TIMEOUT_MS;
  // Enqueue in Execution order, but join only on stream exit. Waiting for disk
  // between deltas would pause the watchdog and stall otherwise ready pulls.
  const writes = new Set<Promise<void>>();
  const sample = (elapsed: number) => {
    if (!report || parent.aborted) return;
    const visibleIdleMs =
      MODEL_VISIBLE_PROGRESS_TIMEOUT_MS - Math.max(0, visible.remainingMs - elapsed);
    if (visibleIdleMs < visible.nextSampleMs) return;
    visible.nextSampleMs =
      (Math.floor(visibleIdleMs / SAMPLE_INTERVAL_MS) + 1) * SAMPLE_INTERVAL_MS;
    const snapshot = {
      ...visible.counters,
      visibleIdleMs: Math.floor(visibleIdleMs),
      generationIdleMs: Math.floor(MODEL_PROGRESS_TIMEOUT_MS - Math.max(0, remainingMs - elapsed)),
      ...(visible.lastVisibleType ? { lastVisibleType: visible.lastVisibleType } : {}),
      attempt: Math.max(firstAttempt, retryState?.attempts ?? 0)
    };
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
      const startedAt = performance.now();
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
            // A late callback may have crossed both deadlines. Never retry an
            // exhausted logical step just because generation expired first.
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
      visible.observe(next.value, generated);
      yield next.value;
    }
  } catch (error) {
    failed = true;
    parent.throwIfAborted();
    if (signal.aborted) throw signal.reason;
    // A rejected pull can also settle before the deadline callback runs.
    if (visible.remainingMs === 0) {
      const timeout = visibleTimeout();
      controller.abort(timeout);
      throw timeout;
    }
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

import { AgentError } from '../error.js';
import type { ModelEvent, ModelRetryState } from '../model/contracts.js';

const MODEL_PROGRESS_TIMEOUT_MS = 180_000;
const MODEL_VISIBLE_PROGRESS_TIMEOUT_MS = 600_000;

interface VisibleProgressBudget {
  remainingMs: number;
  readonly seen: Set<string>;
}

// Runtime keeps the retry-state identity for one logical model step, even when
// it starts a new stream. Keep the watchdog state out of the provider request.
const visibleBudgets = new WeakMap<ModelRetryState, VisibleProgressBudget>();

/** Bound time spent pulling model events, not time spent consuming them. */
export async function* observeModelProgress(
  start: (signal: AbortSignal) => AsyncIterable<ModelEvent>,
  parent: AbortSignal,
  retryState?: ModelRetryState
): AsyncIterable<ModelEvent> {
  parent.throwIfAborted();
  const visible = (retryState && visibleBudgets.get(retryState)) ?? {
    remainingMs: MODEL_VISIBLE_PROGRESS_TIMEOUT_MS,
    seen: new Set<string>()
  };
  if (retryState) visibleBudgets.set(retryState, visible);
  const visibleTimeout = () =>
    new AgentError(
      'MAR_AGENT_MODEL_TIMEOUT',
      'Model request produced no visible progress for 10 minutes.',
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
  const iterator = start(signal)[Symbol.asyncIterator]();
  const hostedStates = new Map<string, string>();
  let remainingMs = MODEL_PROGRESS_TIMEOUT_MS;
  let failed = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const waitMs = Math.min(remainingMs, visible.remainingMs);
      const startedAt = performance.now();
      let abort: (() => void) | undefined;
      const timer = setTimeout(
        () =>
          controller.abort(
            visible.remainingMs <= remainingMs ? visibleTimeout() : generationTimeout()
          ),
        Math.ceil(waitMs)
      );
      timer.unref();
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
      if (isGenerationProgress(next.value, hostedStates)) remainingMs = MODEL_PROGRESS_TIMEOUT_MS;
      if (isVisibleProgress(next.value, visible.seen))
        visible.remainingMs = MODEL_VISIBLE_PROGRESS_TIMEOUT_MS;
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

/** Share only a deadline. Each continuation resumes in its own host task so
 * siblings cannot reset the clock in the same microtask queue or cancel each other. */
export function createSliceScheduler({ budgetMs = 16 }: { budgetMs?: number } = {}) {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0)
    throw new RangeError('budgetMs must be finite and positive');
  let deadline: number | undefined;
  return {
    due() {
      const now = performance.now();
      deadline ??= now + budgetMs;
      return now >= deadline;
    },
    async resume(signal?: AbortSignal) {
      await yieldToHost(signal);
      signal?.throwIfAborted();
      deadline = performance.now() + budgetMs;
    }
  };
}
export type SliceOptions = { readonly signal?: AbortSignal | undefined } & (
  | { readonly scheduler: ReturnType<typeof createSliceScheduler>; readonly budgetMs?: never }
  | { readonly scheduler?: never; readonly budgetMs?: number }
);
type Step<T, R> = (item: T, index: number) => R extends PromiseLike<unknown> ? never : R;
function context(options: SliceOptions) {
  const { signal } = options;
  const scheduler = options.scheduler ?? createSliceScheduler(options);
  function shouldYield() {
    signal?.throwIfAborted();
    return scheduler.due();
  }
  async function pause() {
    signal?.throwIfAborted();
    await scheduler.resume(signal);
    signal?.throwIfAborted();
  }
  async function map<T, R>(items: readonly T[], process: Step<T, R>): Promise<R[]> {
    const result: R[] = [];
    for (let i = 0, n = items.length; i < n; i++) {
      if (shouldYield()) await pause();
      result.push(process(items[i]!, i));
    }
    signal?.throwIfAborted();
    return result;
  }
  return { signal, shouldYield, yield: pause, map };
}
/** Only short, explicit steps are interruptible. Native awaits and error handling
 * stay with the caller, which also owns the input snapshot and publication. */
async function run<R>(
  work: (ctx: ReturnType<typeof context>) => R | PromiseLike<R>,
  options: SliceOptions = {}
): Promise<R> {
  const ctx = context(options);
  if (ctx.shouldYield()) await ctx.yield();
  const result = await work(ctx);
  ctx.signal?.throwIfAborted();
  return result;
}
async function map<T, R>(
  items: readonly T[],
  process: Step<T, R>,
  options: SliceOptions = {}
): Promise<R[]> {
  return context(options).map(items, process);
}
export const sliced = Object.assign(run, { map });

// Post a regular task: chained high-priority continuations can starve input.
// A channel belongs to one suspension, so cancellation never affects other callers.
async function yieldToHost(signal?: AbortSignal): Promise<void> {
  const { port1, port2 } = new MessageChannel();
  const resume = Promise.withResolvers<void>();
  const abort = () => resume.reject(signal?.reason);
  try {
    signal?.addEventListener('abort', abort, { once: true });
    port1.addEventListener('message', () => resume.resolve(), { once: true });
    port1.start();
    port2.postMessage(null);
    await resume.promise;
  } finally {
    signal?.removeEventListener('abort', abort);
    port1.close();
    port2.close();
  }
}

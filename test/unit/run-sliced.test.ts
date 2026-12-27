import { afterEach, describe, expect, it, vi } from 'vitest';
import { sliced, createSliceScheduler } from '../../shared/run-sliced.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('sliced', () => {
  it('shares one deadline across composed and concurrent work, not unrelated calls', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const scheduler = createSliceScheduler();
    const log: number[] = [];
    const first = sliced(
      async (ctx) => {
        const rows = await ctx.map([1], (x) => {
          now += 16;
          log.push(x);
          return x;
        });
        return ctx.map(rows, (x) => x + 1);
      },
      { scheduler }
    );
    const second = sliced.map([2], (x) => log.push(x), { scheduler });
    const other = sliced.map([3], (x) => log.push(x));
    await Promise.resolve();
    expect(log).toEqual([1, 3]);
    await expect(Promise.all([first, second, other])).resolves.toEqual([[2], [3], [2]]);
  });
  it('cancels only one of two suspended tasks on the same scheduler', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const scheduler = createSliceScheduler({ budgetMs: 2 });
    const controller = new AbortController();
    const visited: number[] = [];
    const process = (value: number) => {
      now += 2;
      visited.push(value);
      return value;
    };
    const stale = sliced.map([1, 2], process, { scheduler, signal: controller.signal });
    const current = sliced.map([3, 4], process, { scheduler });
    expect(visited).toEqual([1]);
    controller.abort('superseded');
    await expect(stale).rejects.toBe('superseded');
    await expect(current).resolves.toEqual([3, 4]);
    expect(visited).toEqual([1, 3, 4]);
  });

  it('checks cancellation after native awaits', async () => {
    const c = new AbortController();
    const task = sliced(
      async (ctx) => {
        await Promise.resolve();
        return ctx.signal;
      },
      { signal: c.signal }
    );
    c.abort('changed');
    await expect(task).rejects.toBe('changed');
  });
  it('finishes short work without scheduling and preserves input order', async () => {
    const channel = vi.spyOn(globalThis, 'MessageChannel');
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const process = vi.fn((value: string, index: number) => `${index}:${value}`);
    await expect(sliced.map([], process)).resolves.toEqual([]);
    const result = sliced.map(['b', 'a'], process);
    expect(process).toHaveBeenCalledTimes(2);
    expect(channel).not.toHaveBeenCalled();
    await expect(result).resolves.toEqual(['0:b', '1:a']);
  });

  it('yields on the budget boundary, resets after resuming and skips a final yield', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const log: number[] = [];
    const posts = vi.spyOn(MessagePort.prototype, 'postMessage');
    const result = await sliced.map([1, 2, 3, 4], (value) => {
      log.push(value);
      now += 8;
      if (value === 2)
        queueMicrotask(() => {
          log.push(-1);
          now += 100;
        });
      return value * 2;
    });
    expect(log).toEqual([1, 2, -1, 3, 4]);
    expect(posts).toHaveBeenCalledOnce();
    expect(result).toEqual([2, 4, 6, 8]);
  });

  it('lets queued work run before continuing a custom slice', async () => {
    vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(1);
    const events: number[] = [];
    const task = sliced.map(
      [1, 2],
      (value) => {
        events.push(value);
      },
      { budgetMs: 1 }
    );
    await Promise.resolve();
    expect(events).toEqual([1]);
    await task;
    expect(events).toEqual([1, 2]);
  });

  it('cancels while suspended without waiting for the host or affecting another run', async () => {
    const close = vi.spyOn(MessagePort.prototype, 'close');
    vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(16);
    const controller = new AbortController();
    const process = vi.fn((value: number) => value);
    const stale = sliced.map([1, 2], process, { signal: controller.signal });
    controller.abort('superseded');
    await expect(stale).rejects.toBe('superseded');
    await expect(sliced.map([3], process)).resolves.toEqual([3]);
    expect(close).toHaveBeenCalledTimes(2);
    expect(process.mock.calls.map(([value]) => value)).toEqual([1, 3]);
  });

  it('checks cancellation before starting and before returning the last result', async () => {
    const controller = new AbortController();
    const process = vi.fn(() => controller.abort());
    const signal = controller.signal;
    await expect(sliced.map([1], process, { signal })).rejects.toMatchObject({
      name: 'AbortError'
    });
    await expect(sliced.map([], process, { signal })).rejects.toBe(signal.reason);
    expect(process).toHaveBeenCalledOnce();
  });

  it('stops and propagates a failed step without publishing partial results', async () => {
    const failure = new Error('step failed');
    const process = vi.fn((i: number) => {
      if (i === 2) throw failure;
      return i;
    });
    await expect(sliced.map([1, 2, 3], process)).rejects.toBe(failure);
    expect(process).toHaveBeenCalledTimes(2);
  });

  it.each([0, -1, NaN, Infinity])(
    'rejects invalid budget %s before doing work',
    async (budgetMs) => {
      const process = vi.fn();
      await expect(sliced.map([1], process, { budgetMs })).rejects.toThrow(RangeError);
      expect(process).not.toHaveBeenCalled();
    }
  );
});

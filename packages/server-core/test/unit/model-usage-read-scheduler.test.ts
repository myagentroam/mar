import { expect, it, vi } from 'vitest';
import { UsageReadScheduler } from '../../src/model-usage-read-scheduler.js';

it('reserves capacity for personal reads and bounds waiting time and queue size', async () => {
  vi.useFakeTimers();
  try {
    const scheduler = new UsageReadScheduler();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const calls = vi.fn(() => gate);
    const active = [0, 1].map((i) => scheduler.run('g' + i, true, false, calls));
    const blocked = Array.from({ length: 20 }, (_, i) =>
      scheduler.run('queued' + i, true, false, calls)
    );
    const outcomes = Promise.allSettled(blocked);
    await expect(scheduler.run('excess', true, false, calls)).rejects.toThrow('USAGE_BUSY');
    await scheduler.run('personal', false, false, async () => 1);
    expect(calls).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(
      (await outcomes).every((r) => r.status === 'rejected' && r.reason.message === 'USAGE_BUSY')
    ).toBe(true);
    release();
    await Promise.all(active);
    expect(calls).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
it('shares in-flight reads, reuses only eligible successful results briefly and retries failures', async () => {
  vi.useFakeTimers();
  try {
    const scheduler = new UsageReadScheduler();
    const read = vi.fn(async () => 42);
    const run = (key: string, reuse = true) => scheduler.run(key, false, reuse, read);
    await Promise.all([run('a'), run('a')]);
    await run('a');
    expect(read).toHaveBeenCalledTimes(1);
    await run('b', false);
    await run('b', false);
    expect(read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1001);
    await run('a');
    expect(read).toHaveBeenCalledTimes(4);
    read.mockRejectedValueOnce(new Error('unavailable'));
    await expect(run('c')).rejects.toThrow('unavailable');
    expect(await run('c')).toBe(42);
  } finally {
    vi.useRealTimers();
  }
});

it('releases expired summaries without further traffic and bounds eviction timers', async () => {
  vi.useFakeTimers();
  try {
    const scheduler = new UsageReadScheduler();
    const load = vi.fn(async () => 42);
    for (let i = 0; i < 17; i++) await scheduler.run(String(i), false, true, load);
    expect(vi.getTimerCount()).toBe(16);
    await vi.advanceTimersByTimeAsync(500);
    await scheduler.run('0', false, true, load);
    expect(load).toHaveBeenCalledTimes(18);
    await vi.advanceTimersByTimeAsync(500);
    expect(vi.getTimerCount()).toBe(1);
    await scheduler.run('0', false, true, load);
    expect(load).toHaveBeenCalledTimes(18);
    await vi.advanceTimersByTimeAsync(500);
    expect(vi.getTimerCount()).toBe(0);
    await scheduler.run('0', false, true, load);
    expect(load).toHaveBeenCalledTimes(19);
  } finally {
    vi.useRealTimers();
  }
});

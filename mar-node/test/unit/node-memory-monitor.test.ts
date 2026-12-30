import { afterEach, expect, it, vi } from 'vitest';
import { nodeLog } from '../../src/operational.js';
import { startNodeMemoryMonitor } from '../../src/service/node-memory-monitor.js';

vi.mock('../../src/operational.js', () => ({ nodeLog: vi.fn() }));
vi.mock('node:v8', () => ({ getHeapStatistics: () => ({ heap_size_limit: 1000 }) }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('records sampled peaks, escalating pressure and recovery without logging every tick', () => {
  vi.useFakeTimers();
  let used = 200;
  vi.spyOn(process, 'memoryUsage').mockImplementation(() => ({
    heapUsed: used,
    heapTotal: 1000,
    rss: used + 100,
    external: 10,
    arrayBuffers: 5
  }));
  const stop = startNodeMemoryMonitor();
  const tick = (value: number) => {
    used = value;
    vi.advanceTimersByTime(10_000);
  };
  tick(800);
  tick(790);
  tick(900);
  tick(960);
  tick(710);
  tick(690);
  const calls = vi.mocked(nodeLog).mock.calls;
  expect(calls.map(([, fields]) => fields?.['pressure'])).toEqual([
    'normal',
    'high',
    'critical',
    'normal'
  ]);
  expect(calls.at(-1)).toEqual([
    'node.memory',
    expect.objectContaining({
      heapLimitBytes: 1000,
      peakHeapUsedBytes: 960,
      peakRssBytes: 1060,
      heapUsedBytes: 690
    })
  ]);
  vi.advanceTimersByTime(300_000);
  expect(calls).toHaveLength(5);
  stop();
  vi.advanceTimersByTime(300_000);
  expect(calls).toHaveLength(5);
});

it('keeps sampling when the log sink temporarily fails', () => {
  vi.useFakeTimers();
  vi.mocked(nodeLog).mockImplementationOnce(() => {
    throw new Error('disk unavailable');
  });
  const stop = startNodeMemoryMonitor();
  vi.advanceTimersByTime(10_000);
  expect(nodeLog).toHaveBeenCalledTimes(2);
  stop();
});

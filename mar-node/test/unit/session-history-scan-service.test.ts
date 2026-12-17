import { expect, it, vi } from 'vitest';
import { SessionHistoryScanService } from '../../src/service/session-history-scan-service.js';

const request = { workspaceId: 'workspace', query: 'needle', scan: { id: 'job' } };
const hit = (itemId: string, timestamp: number | null = null) => ({
  sessionId: 'session',
  title: 'Session',
  segmentId: 'segment',
  itemId,
  timestamp,
  snippet: { before: '', match: 'needle', after: '' }
});

it('releases a single-page reader immediately and marks unfinished coverage partial', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const jobs = new SessionHistoryScanService();
  const gate = Promise.withResolvers<void>();
  let source: AbortSignal | undefined;
  try {
    const result = jobs.read(
      request,
      async (signal, accept) => {
        source = signal;
        await accept(hit('first'));
        await gate.promise;
        return false;
      },
      'single'
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toMatchObject({
      matches: [hit('first')],
      partial: true,
      scan: { done: true }
    });
    expect(source?.aborted).toBe(true);
    expect(await jobs.read(request, async () => false, 'single')).toMatchObject({
      matches: [],
      partial: false,
      scan: { done: true }
    });
  } finally {
    gate.resolve();
    await jobs.stop();
    vi.useRealTimers();
  }
});

it('aligns the first and later batches to fixed one-second scan windows and replays a batch', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const jobs = new SessionHistoryScanService();
  const firstHit = Promise.withResolvers<void>();
  const later = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const run = vi.fn(async (_signal, accept) => {
    await firstHit.promise;
    await accept(hit('first'));
    await later.promise;
    await accept(hit('later'));
    await finish.promise;
    return false;
  });
  try {
    const delivered = vi.fn();
    const initial = jobs.read(request, run);
    void initial.then(delivered);
    await vi.advanceTimersByTimeAsync(250);
    firstHit.resolve();
    await vi.advanceTimersByTimeAsync(749);
    expect(delivered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const first = await initial;
    expect(first).toMatchObject({ matches: [hit('first')], scan: { offset: 1, done: false } });
    await expect(jobs.read(request, run)).resolves.toEqual(first);
    await expect(jobs.read({ ...request, workspaceId: 'other' }, run)).rejects.toThrow(
      'EVENT_CURSOR_INVALID'
    );
    const continued = vi.fn();
    const remaining = jobs.read({ ...request, scan: { id: 'job', offset: 1 } }, run);
    void remaining.then(continued);
    await vi.advanceTimersByTimeAsync(300);
    later.resolve();
    await vi.advanceTimersByTimeAsync(699);
    expect(continued).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(remaining).resolves.toMatchObject({
      matches: [hit('later')],
      scan: { offset: 2, done: false }
    });
    await expect(jobs.read(request, run)).rejects.toThrow('EVENT_CURSOR_INVALID');
    finish.resolve();
    await expect(
      jobs.read({ ...request, scan: { id: 'job', offset: 2 } }, run)
    ).resolves.toMatchObject({ matches: [], partial: false, scan: { done: true } });
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    firstHit.resolve();
    later.resolve();
    finish.resolve();
    await jobs.stop();
    vi.useRealTimers();
  }
});

it('detaches a waiting read on lease expiry before the Store has finished opening', async () => {
  vi.useFakeTimers();
  const jobs = new SessionHistoryScanService();
  const opening = Promise.withResolvers<void>();
  let sourceSignal: AbortSignal | undefined;
  const run = async (signal: AbortSignal) => {
    sourceSignal = signal;
    await opening.promise;
    signal.throwIfAborted();
    return false;
  };
  try {
    const first = jobs.read(request, run);
    await vi.advanceTimersByTimeAsync(12_000);
    await expect(first).resolves.toMatchObject({ matches: [], scan: { offset: 0, done: false } });
    for (let i = 0; i < 4; i++) {
      const next = jobs.read({ ...request, scan: { id: 'job', offset: 0 } }, run);
      await vi.advanceTimersByTimeAsync(12_000);
      await next;
    }
    expect(sourceSignal?.aborted).toBe(true);
    await expect(
      jobs.read({ ...request, scan: { id: 'job', offset: 0 } }, run)
    ).resolves.toMatchObject({
      matches: [],
      partial: true,
      scan: { offset: 0, done: true }
    });
  } finally {
    opening.resolve();
    await jobs.stop();
    vi.useRealTimers();
  }
});

it('cancels one query without allowing a stale continuation to start another worker', async () => {
  const jobs = new SessionHistoryScanService();
  const aborted = vi.fn();
  const run = vi.fn(async (signal: AbortSignal) => {
    await new Promise<void>((resolve) =>
      signal.addEventListener('abort', () => {
        aborted();
        resolve();
      })
    );
    return true;
  });
  const first = jobs.read(request, run);
  await Promise.resolve();
  await jobs.read({ ...request, scan: { id: 'job', cancel: true } }, run);
  await expect(first).resolves.toMatchObject({ scan: { done: true }, partial: true });
  await expect(jobs.read({ ...request, scan: { id: 'job', offset: 0 } }, run)).rejects.toThrow(
    'EVENT_CURSOR_INVALID'
  );
  await jobs.stop();
  expect(run).toHaveBeenCalledTimes(1);
  expect(aborted).toHaveBeenCalledTimes(1);
});

it('blocks a delayed start for a cancelled query without blocking a different query', async () => {
  const jobs = new SessionHistoryScanService();
  const run = vi.fn(async () => false);
  try {
    await jobs.read({ ...request, scan: { id: 'job', cancel: true } }, run);
    await expect(jobs.read(request, run)).rejects.toThrow('EVENT_CURSOR_INVALID');
    await expect(jobs.read({ ...request, scan: { id: 'other' } }, run)).resolves.toMatchObject({
      scan: { done: true },
      partial: false
    });
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    await jobs.stop();
  }
});

it('keeps the newest 100 of a dense window without flushing early or spilling older hits', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const jobs = new SessionHistoryScanService();
  const newerWithinWindow = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  const run = async (_: AbortSignal, accept: (value: ReturnType<typeof hit>) => Promise<void>) => {
    await accept(hit('unknown'));
    for (let i = 1; i <= 100; i++) await accept(hit(String(i), i));
    await newerWithinWindow.promise;
    await accept(hit('101', 101));
    await accept(hit('101', 101));
    await late.promise;
    await accept(hit('newest', 200));
    return false;
  };
  try {
    const delivered = vi.fn();
    const initial = jobs.read(request, run);
    void initial.then(delivered);
    await vi.advanceTimersByTimeAsync(500);
    expect(delivered).not.toHaveBeenCalled();
    newerWithinWindow.resolve();
    await vi.advanceTimersByTimeAsync(499);
    expect(delivered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const first = await initial;
    expect(first.partial).toBe(false);
    expect(first.scan).toEqual({ offset: 100, done: false, truncated: true });
    expect(first.matches.map((match) => match.timestamp)).toEqual(
      Array.from({ length: 100 }, (_, i) => 101 - i)
    );
    // Finishing the full scan flushes the next nonempty window without another timer tick.
    late.resolve();
    await expect(jobs.read({ ...request, scan: { id: 'job', offset: 100 } }, run)).resolves.toEqual(
      {
        matches: [hit('newest', 200)],
        nextCursor: null,
        partial: false,
        scan: { offset: 101, done: true }
      }
    );
  } finally {
    newerWithinWindow.resolve();
    late.resolve();
    await jobs.stop();
    vi.useRealTimers();
  }
});

it('flushes a complete first window early with stable time ties and unknown times last', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const jobs = new SessionHistoryScanService();
  const a = hit('a', 7);
  const b = hit('b', 7);
  try {
    const pending = jobs.read(request, async (_signal, accept) => {
      for (const match of [hit('unknown'), b, b, a]) await accept(match);
      return false;
    });
    await vi.advanceTimersByTimeAsync(0);
    await expect(pending).resolves.toEqual({
      matches: [a, b, hit('unknown')],
      nextCursor: null,
      partial: false,
      scan: { offset: 3, done: true }
    });
  } finally {
    await jobs.stop();
    vi.useRealTimers();
  }
});

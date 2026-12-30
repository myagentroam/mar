import { freemem, totalmem } from 'node:os';
import { getHeapStatistics } from 'node:v8';
import { nodeLog } from '../operational.js';

type Pressure = 'normal' | 'high' | 'critical';

/** Sample the actual runner process, independently of control connections and Run lifetimes. */
export function startNodeMemoryMonitor(): () => void {
  let pressure: Pressure | undefined;
  let peakHeapUsedBytes = 0;
  let peakRssBytes = 0;
  let lastLog = 0;
  const sample = () => {
    try {
      const { heapUsed, heapTotal, rss, external } = process.memoryUsage();
      const { heap_size_limit: heapLimitBytes } = getHeapStatistics();
      peakHeapUsedBytes = Math.max(peakHeapUsedBytes, heapUsed);
      peakRssBytes = Math.max(peakRssBytes, rss);
      const ratio = heapUsed / heapLimitBytes;
      // Latch each pressure episode across small GC dips. Never restart or replay work.
      let next: Pressure = pressure ?? 'normal';
      if (ratio >= 0.9) next = 'critical';
      else if (ratio < 0.7) next = 'normal';
      else if (ratio >= 0.8 && next === 'normal') next = 'high';
      const now = performance.now();
      if (next === pressure && now - lastLog < (next === 'normal' ? 300_000 : 30_000)) return;
      nodeLog('node.memory', {
        pid: process.pid,
        pressure: next,
        heapLimitBytes,
        heapUsedBytes: heapUsed,
        heapTotalBytes: heapTotal,
        peakHeapUsedBytes,
        rssBytes: rss,
        peakRssBytes,
        externalBytes: external,
        hostFreeBytes: freemem(),
        hostTotalBytes: totalmem()
      });
      pressure = next;
      lastLog = now;
    } catch {
      // Diagnostic failures must not take down the process being observed.
    }
  };
  sample();
  const timer = setInterval(sample, 10_000);
  timer.unref();
  return () => clearInterval(timer);
}

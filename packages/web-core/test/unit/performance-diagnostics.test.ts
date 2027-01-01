import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebPerformanceDiagnostics } from '../../src/service/web-performance-diagnostic-service.js';
import { installPerformanceObserver } from './support/performance-observer-fixture.js';

describe('WebPerformanceDiagnosticService', () => {
  afterEach(() => vi.unstubAllGlobals());

  describe('Long Task collection availability', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000);
      vi.stubGlobal('document', {
        hidden: false,
        getElementsByTagName: () => [],
        querySelectorAll: () => []
      });
    });
    afterEach(() => vi.useRealTimers());

    it.each(['missing', 'unsupported', 'constructor', 'observe'] as const)(
      'exports unavailable collection without changing overall health when observer is %s',
      (mode) => {
        const observer = installPerformanceObserver({
          supportedEntryTypes: mode === 'unsupported' ? ['event'] : ['longtask', 'event'],
          ...(mode === 'constructor' || mode === 'observe' ? { failure: mode } : {})
        });
        if (mode === 'missing') vi.stubGlobal('PerformanceObserver', undefined);
        const diagnostics = createWebPerformanceDiagnostics({ now: () => Date.now() });
        try {
          expect(diagnostics.snapshot.value.longTasks).toMatchObject({ available: false });
          diagnostics.start();
          diagnostics.setConnectionState('connected');
          vi.advanceTimersByTime(6_000);
          expect(diagnostics.snapshot.value.longTasks).toEqual({
            available: false,
            count: 0,
            totalDurationMs: 0
          });
          expect(diagnostics.snapshot.value.health).toBe('healthy');
          const exported = JSON.parse(JSON.stringify(diagnostics.detail()));
          expect(exported.snapshot.longTasks.available).toBe(false);
          expect(exported.longTasks).toEqual([]);
          if (mode === 'unsupported') {
            expect(observer.observe).not.toHaveBeenCalledWith({ entryTypes: ['longtask'] });
            expect(observer.callbacks.has('event')).toBe(true);
          }
          if (mode === 'observe') expect(observer.disconnect).toHaveBeenCalledOnce();
        } finally {
          diagnostics.dispose();
        }
      }
    );

    it('copies the same long-task window in the summary and detail between ticks', () => {
      const observer = installPerformanceObserver();
      const d = createWebPerformanceDiagnostics({ now: Date.now });
      d.start();
      try {
        d.setConnectionState('connected');
        vi.advanceTimersByTime(6400);
        observer.callbacks.get('longtask')?.([
          { name: 'self', startTime: 7100, duration: 120 } as PerformanceEntry
        ]);
        const current = d.detail();
        expect(current.longTasks).toHaveLength(1);
        expect(current.snapshot).toMatchObject({
          health: 'warning',
          longTasks: { count: 1, totalDurationMs: 120 }
        });
        vi.advanceTimersByTime(9800);
        const expired = d.detail();
        expect(expired.longTasks).toHaveLength(0);
        expect(expired.snapshot).toMatchObject({
          health: 'healthy',
          longTasks: { count: 0, totalDurationMs: 0 }
        });
      } finally {
        d.dispose();
      }
    });

    it('distinguishes an available empty window from samples and resets availability and samples across restarts', () => {
      const observer = installPerformanceObserver();
      const diagnostics = createWebPerformanceDiagnostics({ now: () => Date.now() });
      try {
        diagnostics.start();
        diagnostics.setConnectionState('connected');
        expect(diagnostics.snapshot.value.longTasks).toEqual({
          available: true,
          count: 0,
          totalDurationMs: 0
        });
        observer.callbacks.get('longtask')?.([
          { name: 'warmup', startTime: 2_000, duration: 900 } as PerformanceEntry,
          { name: 'self', startTime: 6_500, duration: 120 } as PerformanceEntry
        ]);
        vi.advanceTimersByTime(6_000);
        expect(diagnostics.snapshot.value.longTasks).toEqual({
          available: true,
          count: 1,
          totalDurationMs: 120
        });
        expect(diagnostics.snapshot.value.health).toBe('warning');
        expect(diagnostics.detail().longTasks.map((task) => task.name)).toEqual(['self']);
        expect(JSON.parse(JSON.stringify(diagnostics.detail())).snapshot.longTasks.available).toBe(
          true
        );
        vi.advanceTimersByTime(10_001);
        expect(diagnostics.snapshot.value.longTasks).toEqual({
          available: true,
          count: 0,
          totalDurationMs: 0
        });
        observer.callbacks.get('longtask')?.([
          { name: 'before-dispose', startTime: Date.now(), duration: 80 } as PerformanceEntry
        ]);
        vi.advanceTimersByTime(1_000);
        expect(diagnostics.snapshot.value.longTasks.count).toBe(1);
        diagnostics.dispose();
        expect(diagnostics.snapshot.value.longTasks).toEqual({
          available: false,
          count: 0,
          totalDurationMs: 0
        });
        expect(diagnostics.detail().longTasks).toEqual([]);
        expect(diagnostics.detail().browserSamples).toEqual([]);
        vi.stubGlobal('PerformanceObserver', undefined);
        diagnostics.start();
        expect(diagnostics.snapshot.value.longTasks).toMatchObject({ available: false, count: 0 });
        diagnostics.dispose();
        installPerformanceObserver();
        diagnostics.start();
        expect(diagnostics.snapshot.value.longTasks).toEqual({
          available: true,
          count: 0,
          totalDurationMs: 0
        });
        expect(diagnostics.detail().longTasks).toEqual([]);
      } finally {
        diagnostics.dispose();
      }
    });

    it('retains severe Long Tasks beyond the live window and a page reload', () => {
      const stored = new Map<string, string>();
      vi.stubGlobal('sessionStorage', {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value)
      });
      const observer = installPerformanceObserver();
      const diagnostics = createWebPerformanceDiagnostics({ now: () => Date.now() });
      diagnostics.start();
      vi.advanceTimersByTime(6_000);
      diagnostics.observeFrame({
        contentLength: 115,
        durationMs: 4,
        message: { type: 'event', event: { category: 'conversation' } }
      });
      observer.callbacks.get('longtask')?.([
        { name: 'severe', startTime: 7_000, duration: 900 } as PerformanceEntry,
        { name: 'ordinary', startTime: 7_001, duration: 120 } as PerformanceEntry
      ]);
      expect(diagnostics.detail().retainedLongTasks.map((task) => task.name)).toEqual(['severe']);

      vi.advanceTimersByTime(11_000);
      expect(diagnostics.detail().longTasks).toEqual([]);
      expect(diagnostics.detail().retainedLongTasks.map((task) => task.name)).toEqual(['severe']);
      diagnostics.dispose();

      const restored = createWebPerformanceDiagnostics({ now: () => Date.now() });
      expect(restored.detail().retainedLongTasks.map((task) => task.name)).toEqual(['severe']);
      const relatedFrames = [
        {
          observedAtMs: 7_000,
          contentLength: 115,
          durationMs: 4,
          category: 'conversation',
          context: {}
        }
      ];
      expect(restored.detail().retainedLongTasks[0]?.relatedFrames).toEqual(relatedFrames);
      restored.dispose();

      // Previous payload metrics cannot be exported as content lengths.
      const key = 'mar.web-performance.severe.v1';
      const prior = JSON.parse(stored.get(key)!);
      const { contentLength, ...frame } = prior.longTasks[0].value.relatedFrames[0];
      prior.longTasks[0].value.relatedFrames = [{ ...frame, payloadBytes: contentLength }];
      stored.set(key, JSON.stringify(prior));
      const restoredLegacy = createWebPerformanceDiagnostics({ now: () => Date.now() });
      expect(restoredLegacy.detail().retainedLongTasks[0]?.relatedFrames).toEqual([]);
      restoredLegacy.dispose();

      vi.advanceTimersByTime(30 * 60_000 + 1);
      const expired = createWebPerformanceDiagnostics({ now: () => Date.now() });
      expect(expired.detail().retainedLongTasks).toEqual([]);
      expired.dispose();
    });

    it('distinguishes repeated, severe and background frame stalls without interactions', () => {
      const observer = installPerformanceObserver({
        supportedEntryTypes: ['long-animation-frame']
      });
      const visibility = vi.fn();
      vi.stubGlobal('document', { ...document, addEventListener: visibility });
      const d = createWebPerformanceDiagnostics({ now: Date.now });
      d.start();
      d.setConnectionState('connected');
      vi.advanceTimersByTime(6000);
      const frame = (duration: number) =>
        observer.callbacks.get('long-animation-frame')?.([
          {
            startTime: Date.now(),
            duration,
            firstUIEventTimestamp: 0,
            renderStart: 0,
            styleDuration: 0,
            layoutDuration: 3
          } as unknown as PerformanceEntry
        ]);
      frame(60);
      frame(55);
      expect(d.detail().snapshot).toMatchObject({
        health: 'healthy',
        interactionTimingAvailable: false
      });
      frame(65);
      expect(d.detail().snapshot.health).toBe('warning');
      frame(500);
      expect(d.detail().snapshot.health).toBe('critical');
      expect(d.detail().recentLongAnimationFrames?.[0]).toMatchObject({
        firstUIEventTimestampMs: 0,
        renderStartMs: 0,
        styleDurationMs: 0,
        layoutDurationMs: 3
      });
      vi.advanceTimersByTime(100);
      visibility.mock.calls[0]![1]();
      expect(d.detail().snapshot).toMatchObject({
        health: 'healthy',
        slowFrames: { count: 0, maxMs: 0 }
      });
      frame(100);
      expect(d.detail().snapshot.health).toBe('warning');
      d.dispose();
    });

    it('reports slow presentation without a Long Task and recovers after the window', () => {
      const observer = installPerformanceObserver({
        supportedEntryTypes: ['event', 'long-animation-frame', 'longtask']
      });
      const diagnostics = createWebPerformanceDiagnostics({ now: Date.now });
      diagnostics.start();
      diagnostics.setConnectionState('connected');
      vi.advanceTimersByTime(8_000);
      observer.callbacks.get('event')?.([
        { startTime: 2000, duration: 900, interactionId: 1 },
        { startTime: 6100, duration: 600, interactionId: 0, name: 'mouseover' },
        {
          startTime: 6500,
          duration: 232,
          processingStart: 6502.4,
          processingEnd: 6503.2,
          interactionId: 42,
          name: 'pointerdown'
        }
      ] as unknown as PerformanceEntry[]);
      const snapshot = () => diagnostics.detail().snapshot;
      expect(snapshot().health).toBe('warning');
      observer.callbacks.get('long-animation-frame')?.(
        [137.8, 51.3, 79.8, 110.4].map((duration, i) => ({
          startTime: 6501 + i * 500,
          duration,
          renderStart: 6510 + i * 500,
          styleAndLayoutStart: 6520 + i * 500
        })) as unknown as PerformanceEntry[]
      );
      expect(snapshot()).toMatchObject({
        health: 'warning',
        longTasks: { count: 0 },
        slowFrames: { count: 4, maxMs: 137.8 },
        worstInteraction: { durationMs: 232 }
      });
      expect(snapshot().worstInteraction?.presentationDelayMs).toBeCloseTo(228.8);
      expect(diagnostics.detail().recentLongAnimationFrames?.[0]).toMatchObject({
        renderStartMs: 6510,
        styleAndLayoutStartMs: 6520
      });
      vi.advanceTimersByTime(10_001);
      expect(snapshot()).toMatchObject({ health: 'healthy', slowFrames: { count: 0, maxMs: 0 } });
      expect(snapshot().worstInteraction).toBeUndefined();
      diagnostics.dispose();
    });

    it('keeps a visible delay spike after recovery but excludes warmup and expired samples', () => {
      const d = createWebPerformanceDiagnostics({ now: Date.now });
      d.start();
      d.setConnectionState('connected');
      const sample = (eventLoopDelayMs: number) =>
        d.updateBrowserMetrics({
          eventLoopDelayMs,
          domNodes: 0,
          messageCards: 0,
          longTasks: { count: 0, totalDurationMs: 0 }
        });
      sample(300);
      vi.advanceTimersByTime(6000);
      sample(112.6);
      sample(0);
      expect(d.snapshot.value).toMatchObject({
        health: 'warning',
        peakEventLoopDelayMs: 112.6,
        eventLoopDelayMs: 0
      });
      vi.advanceTimersByTime(11000);
      expect(d.snapshot.value.health).toBe('healthy');
      d.dispose();
    });

    it('keeps a bounded window of slow frames without persisting ordinary stalls', () => {
      const observer = installPerformanceObserver({
        supportedEntryTypes: ['long-animation-frame']
      });
      const diagnostics = createWebPerformanceDiagnostics({ now: () => Date.now() });
      diagnostics.start();
      vi.advanceTimersByTime(6_000);
      observer.callbacks.get('long-animation-frame')?.(
        Array.from(
          { length: 20 },
          (_, i) =>
            ({
              startTime: 6500 + i,
              duration: 80,
              scripts: [{ duration: 65, forcedStyleAndLayoutDuration: 34 }, { duration: 8 }]
            }) as unknown as PerformanceEntry
        )
      );
      const detail = diagnostics.detail();
      expect(detail.longAnimationFrames).toHaveLength(0);
      expect(detail.recentLongAnimationFrames).toHaveLength(16);
      expect(detail.snapshot.slowFrames).toEqual({ count: 20, maxMs: 80 });
      expect(detail.recentLongAnimationFrames?.[0]?.startTimeMs).toBe(6504);
      expect(
        detail.recentLongAnimationFrames?.[0]?.scripts[0]?.forcedStyleAndLayoutDurationMs
      ).toBe(34);
      expect(detail.recentLongAnimationFrames?.[0]?.scripts[1]).not.toHaveProperty(
        'forcedStyleAndLayoutDurationMs'
      );
      vi.advanceTimersByTime(10_001);
      expect(diagnostics.detail().recentLongAnimationFrames).toEqual([]);
      diagnostics.dispose();
      expect(diagnostics.detail().recentLongAnimationFrames).toBeUndefined();
    });

    it('does not substitute the page URL or include opaque script payloads in a frame', () => {
      vi.stubGlobal('location', new URL('https://console.example/console'));
      const observer = installPerformanceObserver({
        supportedEntryTypes: ['long-animation-frame']
      });
      const diagnostics = createWebPerformanceDiagnostics({ now: () => Date.now() });
      diagnostics.start();
      vi.advanceTimersByTime(6_000);
      observer.callbacks.get('long-animation-frame')?.([
        {
          startTime: 6500,
          duration: 90,
          scripts: [
            {},
            { sourceURL: 'data:text/javascript,private' },
            { sourceURL: '/app.js?private' }
          ]
        } as unknown as PerformanceEntry
      ]);
      expect(
        diagnostics.detail().recentLongAnimationFrames?.[0]?.scripts.map((s) => s.sourceURL)
      ).toEqual(['', '', 'https://console.example/app.js']);
      diagnostics.dispose();
    });

    it('keeps the most expensive script when a slow frame has more than eight callbacks', () => {
      const observer = installPerformanceObserver({
        supportedEntryTypes: ['long-animation-frame']
      });
      const diagnostics = createWebPerformanceDiagnostics({ now: () => Date.now() });
      diagnostics.start();
      vi.advanceTimersByTime(6_000);
      observer.callbacks.get('long-animation-frame')?.([
        {
          startTime: 6500,
          duration: 140,
          scripts: [
            ...Array.from({ length: 8 }, () => ({ duration: 6 })),
            { duration: 82, forcedStyleAndLayoutDuration: 70 }
          ]
        } as unknown as PerformanceEntry
      ]);
      const scripts = diagnostics.detail().recentLongAnimationFrames?.[0]?.scripts;
      expect(scripts).toHaveLength(8);
      expect(scripts).toContainEqual(
        expect.objectContaining({ forcedStyleAndLayoutDurationMs: 70 })
      );
      diagnostics.dispose();
    });

    it('keeps severe startup frames in history but outside the runtime window', () => {
      const observer = installPerformanceObserver({
        supportedEntryTypes: ['long-animation-frame']
      });
      const diagnostics = createWebPerformanceDiagnostics({ now: () => Date.now() });
      diagnostics.start();
      observer.callbacks.get('long-animation-frame')?.([
        { startTime: 1100, duration: 700 } as PerformanceEntry
      ]);
      expect(diagnostics.detail().longAnimationFrames).toHaveLength(1);
      expect(diagnostics.detail().recentLongAnimationFrames).toEqual([]);
      diagnostics.dispose();
    });

    it('retains severe animation frames with bounded script attribution and sanitized URLs', () => {
      const stored = new Map<string, string>();
      vi.stubGlobal('sessionStorage', {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value)
      });
      const observer = installPerformanceObserver({
        supportedEntryTypes: ['longtask', 'event', 'long-animation-frame']
      });
      const diagnostics = createWebPerformanceDiagnostics({
        now: () => Date.now(),
        context: () => ({ view: 'nodes', sessionId: 'session-1' })
      });
      diagnostics.start();
      vi.advanceTimersByTime(6_000);
      observer.callbacks.get('long-animation-frame')?.([
        {
          name: 'long-animation-frame',
          startTime: 7_000,
          duration: 850,
          blockingDuration: 600,
          scripts: Array.from({ length: 12 }, (_, index) => ({
            sourceFunctionName: `render-${index}`,
            sourceURL: `https://console.example/assets/index-${index}.js?private=query`,
            sourceCharPosition: index,
            duration: 500,
            invoker: 'requestAnimationFrame'
          }))
        } as unknown as PerformanceEntry
      ]);

      const frames = diagnostics.detail().longAnimationFrames;
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({
        durationMs: 850,
        blockingDurationMs: 600,
        context: { view: 'nodes', sessionId: 'session-1' }
      });
      expect(frames[0]?.scripts).toHaveLength(8);
      expect(frames[0]?.scripts[0]).toEqual({
        functionName: 'render-0',
        sourceURL: 'https://console.example/assets/index-0.js',
        sourceCharPosition: 0,
        durationMs: 500,
        invoker: 'requestAnimationFrame'
      });
      diagnostics.dispose();
      const restored = createWebPerformanceDiagnostics({ now: () => Date.now() });
      expect(restored.detail().longAnimationFrames).toEqual(frames);
      restored.dispose();

      // Older collectors concatenated a non-HTTP URL's opaque origin and path.
      const key = 'mar.web-performance.severe.v1';
      const prior = JSON.parse(stored.get(key)!);
      prior.longAnimationFrames[0].value.scripts[0].sourceURL = 'nulltext/javascript,private';
      delete prior.longAnimationFrames[0].value.scripts[2].sourceURL;
      stored.set(key, JSON.stringify(prior));
      vi.stubGlobal('location', new URL('https://console.example/console'));
      const reloaded = createWebPerformanceDiagnostics({ now: () => Date.now() });
      expect(reloaded.detail().longAnimationFrames[0]?.scripts[0]?.sourceURL).toBe('');
      expect(reloaded.detail().longAnimationFrames[0]?.scripts[1]).toEqual(frames[0]?.scripts[1]);
      expect(reloaded.detail().longAnimationFrames[0]?.scripts[2]?.sourceURL).toBe('');
      reloaded.dispose();
    });

    it.each(['longtask', 'long-animation-frame'])(
      'persists a severe %s delivery once before reload',
      (type) => {
        let stored: string | null = null;
        const setItem = vi.fn((_key: string, value: string) => {
          stored = value;
        });
        vi.stubGlobal('sessionStorage', { getItem: () => stored, setItem });
        const observer = installPerformanceObserver({ supportedEntryTypes: [type] });
        const diagnostics = createWebPerformanceDiagnostics({ now: () => Date.now() });
        diagnostics.start();
        vi.advanceTimersByTime(6_000);
        const deliver = observer.callbacks.get(type)!;
        const entries = [700, 100, 800].map(
          (duration, i) =>
            ({ name: type, startTime: 7_000 + i * 1000, duration }) as PerformanceEntry
        );
        deliver(entries);
        deliver([entries[1]!]);
        expect(setItem).toHaveBeenCalledTimes(1);
        const reloaded = createWebPerformanceDiagnostics({ now: () => Date.now() });
        const detail = reloaded.detail();
        const retained =
          type === 'longtask' ? detail.retainedLongTasks : detail.longAnimationFrames;
        expect(retained.map((entry) => entry.durationMs)).toEqual([700, 800]);
        reloaded.dispose();
        diagnostics.dispose();
      }
    );

    it('bounds retained history and tolerates malformed or unavailable storage', () => {
      vi.stubGlobal('sessionStorage', {
        getItem: () => '{malformed',
        setItem: () => {
          throw new Error('storage unavailable');
        }
      });
      const observer = installPerformanceObserver();
      const diagnostics = createWebPerformanceDiagnostics({ now: () => Date.now() });
      diagnostics.start();
      vi.advanceTimersByTime(6_000);
      for (let index = 0; index < 20; index += 1) {
        observer.callbacks.get('longtask')?.([
          {
            name: `severe-${index}`,
            startTime: 7_000 + index * 1_000,
            duration: 600
          } as PerformanceEntry
        ]);
      }
      const retained = diagnostics.detail().retainedLongTasks;
      expect(retained).toHaveLength(16);
      expect(retained[0]?.name).toBe('severe-4');
      expect(retained[15]?.name).toBe('severe-19');
      diagnostics.dispose();
    });
  });

  it('Statistics of real-time throughput and categories by scrolling window', () => {
    let now = 10_000;
    const diagnostics = createWebPerformanceDiagnostics({ now: () => now });

    diagnostics.observeFrame({
      contentLength: 1_024,
      durationMs: 4,
      message: { type: 'event', event: { nodeId: 'node-1', sequence: 1, category: 'conversation' } }
    });
    diagnostics.observeFrame({
      contentLength: 512,
      durationMs: 8,
      message: { type: 'watch.event', event: {} }
    });
    diagnostics.refresh();

    expect(diagnostics.snapshot.value.messagesPerSecond).toBe(2);
    expect(diagnostics.snapshot.value.contentLengthPerSecond).toBe(1_536);
    expect(diagnostics.snapshot.value.categories).toMatchObject({ conversation: 1, watch: 1 });
    expect(diagnostics.snapshot.value.processing.averageMs).toBe(6);
    expect(diagnostics.snapshot.value.processing.p95Ms).toBe(8);

    now += 1_100;
    diagnostics.refresh();
    expect(diagnostics.snapshot.value.messagesPerSecond).toBe(0);
    expect(diagnostics.snapshot.value.contentLengthPerSecond).toBe(0);
    expect(diagnostics.snapshot.value.peakMessagesPerSecond).toBe(2);
    expect(diagnostics.detail().frames).toHaveLength(2);

    now += 9_000;
    expect(diagnostics.detail().frames).toEqual([]);
  });

  it('Record round-trip latency for Workbench WebSocket pings', () => {
    const diagnostics = createWebPerformanceDiagnostics({ now: () => 1_000 });

    diagnostics.setPingLatency(37.4);

    expect(diagnostics.snapshot.value.pingLatencyMs).toBe(37.4);
    expect(diagnostics.detail().snapshot.pingLatencyMs).toBe(37.4);

    diagnostics.setConnectionState('disconnected');
    expect(diagnostics.snapshot.value.pingLatencyMs).toBeUndefined();
  });

  it('deduplicates active Runs by Session across Node callbacks and clears them on connection failure', () => {
    const diagnostics = createWebPerformanceDiagnostics({ now: () => 1_000 });
    const frame = (id: string, sessionId: string, status: string, nodeId: string) => ({
      contentLength: 100,
      durationMs: 1,
      message: {
        type: 'event',
        event: {
          nodeId,
          sequence: 1,
          category: 'run',
          payload: { run: { id, sessionId, status } }
        }
      }
    });

    diagnostics.observeFrame(frame('run-1', 'session-1', 'RUNNING', 'node-1'));
    diagnostics.observeFrame(frame('run-2', 'session-1', 'RUNNING', 'node-1'));
    diagnostics.observeFrame(frame('run-3', 'session-2', 'CANCELLING', 'node-2'));
    diagnostics.refresh();
    expect(diagnostics.snapshot.value.activeRunSessions).toBe(2);

    diagnostics.observeFrame(frame('run-1', 'session-1', 'SUCCEEDED', 'node-1'));
    diagnostics.refresh();
    expect(diagnostics.snapshot.value.activeRunSessions).toBe(2);
    diagnostics.observeFrame(frame('run-2', 'session-1', 'FAILED', 'node-1'));
    diagnostics.refresh();
    expect(diagnostics.snapshot.value.activeRunSessions).toBe(1);

    diagnostics.setConnectionState('disconnected');
    expect(diagnostics.snapshot.value.activeRunSessions).toBe(0);
    expect(diagnostics.snapshot.value.connectionState).toBe('disconnected');
  });

  it('Clean up live samples and active Runs when stopping desktop sampling to avoid displaying old status after the mobile end is switched back', () => {
    const diagnostics = createWebPerformanceDiagnostics({ now: () => 1_000 });
    diagnostics.observeFrame({
      contentLength: 100,
      durationMs: 2,
      message: {
        type: 'event',
        event: {
          category: 'run',
          payload: { run: { id: 'run-1', sessionId: 'session-1', status: 'RUNNING' } }
        }
      }
    });
    diagnostics.refresh();
    expect(diagnostics.snapshot.value.activeRunSessions).toBe(1);

    diagnostics.dispose();
    expect(diagnostics.snapshot.value.activeRunSessions).toBe(0);
    expect(diagnostics.snapshot.value.messagesPerSecond).toBe(0);
    expect(diagnostics.snapshot.value.lastMessageAt).toBeUndefined();
  });

  it('Status is only determined based on processing blocking, long tasks, main thread latency and memory pressure', () => {
    const diagnostics = createWebPerformanceDiagnostics({ now: () => 1_000 });
    diagnostics.setConnectionState('connected');
    diagnostics.updateBrowserMetrics({
      domNodes: 500,
      messageCards: 20,
      eventLoopDelayMs: 60,
      heap: { usedBytes: 75, limitBytes: 100 },
      longTasks: { count: 1, totalDurationMs: 120 }
    });
    expect(diagnostics.snapshot.value.health).toBe('warning');

    diagnostics.updateBrowserMetrics({
      domNodes: 500,
      messageCards: 20,
      eventLoopDelayMs: 220,
      heap: { usedBytes: 90, limitBytes: 100 },
      longTasks: { count: 2, totalDurationMs: 600 }
    });
    expect(diagnostics.snapshot.value.health).toBe('critical');
  });

  it('Do not judge the blocking of the page start preheating stage as an abnormal runtime', () => {
    let now = 1_000;
    vi.stubGlobal('document', {
      hidden: false,
      getElementsByTagName: () => [],
      querySelectorAll: () => []
    });
    const diagnostics = createWebPerformanceDiagnostics({ now: () => now });
    diagnostics.start();
    diagnostics.setConnectionState('connected');
    diagnostics.updateBrowserMetrics({
      domNodes: 1_000,
      messageCards: 20,
      eventLoopDelayMs: 250,
      longTasks: { count: 3, totalDurationMs: 600 }
    });
    expect(diagnostics.snapshot.value.health).toBe('healthy');

    now += 5_001;
    diagnostics.updateBrowserMetrics({
      domNodes: 1_000,
      messageCards: 20,
      eventLoopDelayMs: 250,
      longTasks: { count: 3, totalDurationMs: 600 }
    });
    expect(diagnostics.snapshot.value.health).toBe('critical');
    diagnostics.dispose();
  });

  it('Export individual Long Tasks, associated interactions, live frames, and page contexts instead of just copying card rollups', () => {
    let now = 1_000;
    const observerCallbacks = new Map<string, (entries: PerformanceEntry[]) => void>();
    class FakePerformanceObserver {
      static supportedEntryTypes = ['longtask', 'event'];
      constructor(
        private readonly callback: (list: { getEntries(): PerformanceEntry[] }) => void
      ) {}
      observe(options: { entryTypes?: string[]; type?: string }): void {
        const type = options.type ?? options.entryTypes?.[0];
        if (type !== undefined)
          observerCallbacks.set(type, (entries) => this.callback({ getEntries: () => entries }));
      }
      disconnect(): void {}
    }
    vi.stubGlobal('PerformanceObserver', FakePerformanceObserver);
    vi.stubGlobal('document', {
      hidden: false,
      visibilityState: 'visible',
      getElementsByTagName: () => [],
      querySelectorAll: () => []
    });
    const diagnostics = createWebPerformanceDiagnostics({
      now: () => now,
      context: () => ({
        view: 'NODES',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        sessionId: 'session-1'
      })
    });
    diagnostics.start();
    now = 7_200;
    observerCallbacks.get('event')?.([
      {
        name: 'click',
        entryType: 'event',
        startTime: 7_010,
        duration: 72,
        processingStart: 7_012,
        processingEnd: 7_080,
        interactionId: 42
      } as unknown as PerformanceEntry
    ]);
    observerCallbacks.get('longtask')?.([
      {
        name: 'self',
        entryType: 'longtask',
        startTime: 7_020,
        duration: 61,
        attribution: [
          {
            name: 'script',
            entryType: 'taskattribution',
            startTime: 7_020,
            duration: 61,
            containerType: 'window',
            containerName: 'Workbench',
            containerId: 'app',
            containerSrc: ''
          }
        ]
      } as unknown as PerformanceEntry
    ]);
    diagnostics.observeFrame({
      contentLength: 512,
      durationMs: 4,
      message: { type: 'event', event: { category: 'conversation' } }
    });
    diagnostics.updateBrowserMetrics({
      domNodes: 2_500,
      messageCards: 20,
      eventLoopDelayMs: 18,
      heap: { usedBytes: 100, limitBytes: 1_000 },
      longTasks: { count: 1, totalDurationMs: 61 }
    });

    const detail = diagnostics.detail();
    expect(detail.schemaVersion).toBe(4);
    expect(detail.context).toEqual({
      view: 'NODES',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: 'session-1'
    });
    expect(detail.longTasks).toEqual([
      expect.objectContaining({
        startTimeMs: 7_020,
        durationMs: 61,
        context: expect.objectContaining({ workspaceId: 'workspace-1' }),
        attribution: [expect.objectContaining({ containerId: 'app' })]
      })
    ]);
    expect(detail.interactions).toEqual([
      expect.objectContaining({
        startTimeMs: 7_010,
        name: 'click',
        durationMs: 72,
        inputDelayMs: 2,
        processingDurationMs: 68,
        presentationDelayMs: 2,
        interactionId: 42
      })
    ]);
    expect(detail.frames).toEqual([
      expect.objectContaining({
        observedAtMs: 7_200,
        category: 'conversation',
        contentLength: 512,
        durationMs: 4
      })
    ]);
    expect(detail.frames[0]).not.toHaveProperty('message');
    expect(detail.longTasks[0]?.relatedFrames).toEqual(detail.frames);
    expect(detail.longTasks[0]?.relatedInteractions).toEqual(detail.interactions);
    expect(detail.browserSamples.at(-1)).toEqual(
      expect.objectContaining({ sampledAtMs: 7_200, domNodes: 2_500, eventLoopDelayMs: 18 })
    );
    diagnostics.dispose();
  });
});

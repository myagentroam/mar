import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebPerformanceDiagnostics } from '../../src/service/web-performance-diagnostic-service.js';
import { createWorkbenchLiveService } from '../../src/service/workbench-live-service.js';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key)
  };
}

describe('Public Workbench Real-Time Connection', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([true, false])('routes text frames with diagnostics enabled=%s', (enabled) => {
    class FakeWebSocket extends EventTarget {
      static readonly OPEN = 1;
      static instance: FakeWebSocket;
      readonly readyState = FakeWebSocket.OPEN;
      constructor() {
        super();
        FakeWebSocket.instance = this;
      }
      send(): void {}
      close(): void {}
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('window', { location: { origin: 'https://console.example' } });
    const diagnostics = createWebPerformanceDiagnostics({
      now: () => 1_000,
      enabled: () => enabled
    });
    const onEvent = vi.fn();
    const onAutomationChanged = vi.fn();
    const onPromptCompletionChanged = vi.fn();
    const onInvalidMessage = vi.fn();
    const service = createWorkbenchLiveService({
      canConnect: () => true,
      onEvent,
      onAutomationChanged,
      onPromptCompletionChanged,
      onResyncRequired: vi.fn(),
      onNodeConnection: vi.fn(),
      onNodeReplaced: vi.fn(),
      onReconnect: vi.fn(),
      onUnauthenticated: vi.fn(),
      onInvalidMessage,
      diagnostics
    });
    const frame = (sequence: number, text: string) =>
      JSON.stringify({
        type: 'event',
        event: { nodeId: 'node-fake-01', sequence, category: 'conversation', payload: { text } }
      });
    const ascii = frame(1, 'abcd');
    const unicode = frame(2, '中文🙂');
    try {
      service.connect();
      for (const data of [ascii, unicode]) {
        FakeWebSocket.instance.dispatchEvent(new MessageEvent('message', { data }));
      }
      expect(onEvent).toHaveBeenCalledTimes(2);
      expect(onEvent).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ payload: { text: 'abcd' } })
      );
      expect(onEvent).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ payload: { text: '中文🙂' } })
      );
      diagnostics.refresh();
      const report = diagnostics.detail();
      if (!enabled) {
        expect(report.frames).toEqual([]);
        expect(report.snapshot.messagesPerSecond).toBe(0);
        return;
      }
      expect(ascii).toHaveLength(115);
      expect(unicode).toHaveLength(115);
      const metadata = (contentLength: number) => ({
        observedAtMs: 1_000,
        contentLength,
        durationMs: expect.any(Number),
        category: 'conversation',
        context: {}
      });
      expect(report.frames).toEqual([metadata(115), metadata(115)]);
      expect(report.snapshot.contentLengthPerSecond).toBe(230);
      const message = { type: 'automation.changed', nodeId: 'node-fake-01', workspaceId: 'work' };
      for (const data of [
        JSON.stringify(message),
        JSON.stringify({ ...message, sequence: 9 }),
        frame(3, 'next')
      ]) {
        FakeWebSocket.instance.dispatchEvent(new MessageEvent('message', { data }));
      }
      expect(onAutomationChanged).toHaveBeenCalledExactlyOnceWith(message);
      for (const enabled of [false, true, 'false']) {
        FakeWebSocket.instance.dispatchEvent(
          new MessageEvent('message', {
            data: JSON.stringify({ type: 'promptCompletion.changed', enabled })
          })
        );
      }
      expect(onPromptCompletionChanged.mock.calls).toEqual([[false], [true]]);
      expect(onInvalidMessage).toHaveBeenCalledTimes(2);
      expect(onEvent).toHaveBeenCalledTimes(3);
    } finally {
      service.close();
      diagnostics.dispose();
    }
  });

  it('shares readiness until the handshake, waits across reconnects, and cancels on close', async () => {
    class FakeWebSocket extends EventTarget {
      static readonly OPEN = 1;
      static readonly instances: FakeWebSocket[] = [];
      readyState = FakeWebSocket.OPEN;
      constructor(readonly url: string) {
        super();
        FakeWebSocket.instances.push(this);
      }
      send(): void {}
      close(): void {}
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('window', { location: { origin: 'https://console.example' } });
    const onDisconnected = vi.fn();
    const service = createWorkbenchLiveService({
      canConnect: () => true,
      onEvent: vi.fn(),
      onResyncRequired: vi.fn(),
      onNodeConnection: vi.fn(),
      onNodeReplaced: vi.fn(),
      onReconnect: vi.fn(),
      onDisconnected,
      onUnauthenticated: vi.fn(),
      onInvalidMessage: vi.fn()
    });
    const ready = (socket: FakeWebSocket, id: string) =>
      socket.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'workbench.ready',
            workbenchConnectionId: id,
            workbenchResumeToken: `token-${id}`
          })
        })
      );
    try {
      service.connect();
      const initial = service.waitForReady();
      expect(service.waitForReady()).toBe(initial);
      const completed = vi.fn();
      void initial.then(completed);
      FakeWebSocket.instances[0]!.dispatchEvent(new Event('open'));
      await Promise.resolve();
      expect(completed).not.toHaveBeenCalled();
      ready(FakeWebSocket.instances[0]!, 'connection-1');
      await expect(initial).resolves.toBe(true);
      await expect(service.waitForReady()).resolves.toBe(true);

      service.reconnect();
      expect(onDisconnected).toHaveBeenCalledOnce();
      const replacement = service.waitForReady();
      const resumed = vi.fn();
      void replacement.then(resumed);
      ready(FakeWebSocket.instances[0]!, 'stale-connection');
      await Promise.resolve();
      expect(resumed).not.toHaveBeenCalled();
      FakeWebSocket.instances[1]!.dispatchEvent(new Event('open'));
      ready(FakeWebSocket.instances[1]!, 'connection-2');
      await expect(replacement).resolves.toBe(true);

      service.reconnect();
      const cancelled = service.waitForReady();
      service.close();
      await expect(cancelled).resolves.toBe(false);
      service.connect();
      const reopened = service.waitForReady();
      expect(reopened).not.toBe(cancelled);
      FakeWebSocket.instances[3]!.dispatchEvent(new Event('open'));
      ready(FakeWebSocket.instances[3]!, 'connection-3');
      await expect(reopened).resolves.toBe(true);
    } finally {
      service.close();
    }
  });

  it('sends and receives only strict direct-transfer control frames on the ready socket', () => {
    const sent: string[] = [];
    class FakeWebSocket extends EventTarget {
      static readonly OPEN = 1;
      static instance: FakeWebSocket;
      readyState = FakeWebSocket.OPEN;
      constructor(readonly url: string) {
        super();
        FakeWebSocket.instance = this;
      }
      send(value: string): void {
        sent.push(value);
      }
      close(): void {}
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('window', { location: { origin: 'https://console.example' } });
    const onDirectMessage = vi.fn();
    const onInvalidMessage = vi.fn();
    const service = createWorkbenchLiveService({
      canConnect: () => true,
      onEvent: vi.fn(),
      onResyncRequired: vi.fn(),
      onNodeConnection: vi.fn(),
      onNodeReplaced: vi.fn(),
      onReconnect: vi.fn(),
      onUnauthenticated: vi.fn(),
      onInvalidMessage,
      onDirectMessage
    });
    service.connect();
    FakeWebSocket.instance.dispatchEvent(new Event('open'));
    expect(
      service.sendDirect({
        type: 'direct.prepare',
        requestId: 'request-0001',
        nodeId: 'node-1',
        nodeGeneration: 'generation-1',
        purpose: 'TRANSPORT'
      })
    ).toBe(false);
    FakeWebSocket.instance.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'workbench.ready',
          workbenchConnectionId: 'connection-1',
          workbenchResumeToken: 'resume-token-1'
        })
      })
    );
    expect(
      service.sendDirect({
        type: 'direct.prepare',
        requestId: 'request-0001',
        nodeId: 'node-1',
        nodeGeneration: 'generation-1',
        purpose: 'TRANSPORT'
      })
    ).toBe(true);
    FakeWebSocket.instance.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'direct.prepared',
          requestId: 'request-0001',
          directSessionId: 'session-0001',
          nodeId: 'node-1',
          nodeGeneration: 'generation-1',
          purpose: 'TRANSPORT',
          expiresAt: Date.now() + 60_000
        })
      })
    );
    expect(onDirectMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'direct.prepared', directSessionId: 'session-0001' })
    );
    FakeWebSocket.instance.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({ type: 'direct.prepared', directSessionId: 'bad' })
      })
    );
    expect(onInvalidMessage).toHaveBeenCalled();
    service.close();
  });

  it('routes strict desktop Direct and Relay control frames only on a ready page', () => {
    const sent: string[] = [];
    class FakeWebSocket extends EventTarget {
      static readonly OPEN = 1;
      static instance: FakeWebSocket;
      readyState = FakeWebSocket.OPEN;
      constructor(readonly url: string) {
        super();
        FakeWebSocket.instance = this;
      }
      send(value: string): void {
        sent.push(value);
      }
      close(): void {}
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('window', { location: { origin: 'https://console.example' } });
    const onDesktopDirectMessage = vi.fn();
    const onDesktopRelayMessage = vi.fn();
    const onInvalidMessage = vi.fn();
    const service = createWorkbenchLiveService({
      canConnect: () => true,
      onEvent: vi.fn(),
      onResyncRequired: vi.fn(),
      onNodeConnection: vi.fn(),
      onNodeReplaced: vi.fn(),
      onReconnect: vi.fn(),
      onUnauthenticated: vi.fn(),
      onInvalidMessage,
      onDesktopDirectMessage,
      onDesktopRelayMessage
    });
    const direct = { type: 'desktop.direct.cancel' as const, attachmentId: 'attachment-12345678' };
    const relay = { type: 'desktop.relay.cancel' as const, attachmentId: 'attachment-12345678' };
    service.connect();
    FakeWebSocket.instance.dispatchEvent(new Event('open'));
    expect(service.sendDesktopDirect(direct)).toBe(false);
    FakeWebSocket.instance.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'workbench.ready',
          workbenchConnectionId: 'connection-1',
          workbenchResumeToken: 'resume-token-1'
        })
      })
    );
    expect(service.sendDesktopDirect(direct)).toBe(true);
    expect(service.sendDesktopRelay(relay)).toBe(true);
    expect(
      sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type.startsWith('desktop.'))
    ).toEqual([direct, relay]);
    for (const type of ['desktop.direct.closed', 'desktop.relay.closed'])
      FakeWebSocket.instance.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({
            type,
            attachmentId: 'attachment-12345678',
            code: 'DESKTOP_LOCKED'
          })
        })
      );
    expect(onDesktopDirectMessage).toHaveBeenCalledOnce();
    expect(onDesktopRelayMessage).toHaveBeenCalledOnce();
    FakeWebSocket.instance.dispatchEvent(
      new MessageEvent('message', { data: JSON.stringify({ type: 'desktop.relay.closed' }) })
    );
    expect(onInvalidMessage).toHaveBeenCalledOnce();
    service.close();
    expect(service.sendDesktopRelay(relay)).toBe(false);
  });

  it('Project a Node takeover reason as an independent prompt event', () => {
    const sent: string[] = [];
    class FakeWebSocket extends EventTarget {
      static readonly OPEN = 1;
      static instance: FakeWebSocket;
      readyState = FakeWebSocket.OPEN;
      constructor(readonly url: string) {
        super();
        FakeWebSocket.instance = this;
      }
      send(value: string): void {
        sent.push(value);
      }
      close(): void {}
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('window', { location: { origin: 'https://console.example' } });
    vi.stubGlobal('sessionStorage', memoryStorage());
    const onNodeConnection = vi.fn();
    const onNodeReplaced = vi.fn();
    const onResyncRequired = vi.fn();
    const service = createWorkbenchLiveService({
      canConnect: () => true,
      onEvent: vi.fn(),
      onResyncRequired,
      onNodeConnection,
      onNodeReplaced,
      onReconnect: vi.fn(),
      onUnauthenticated: vi.fn(),
      onInvalidMessage: vi.fn()
    });
    service.connect();
    FakeWebSocket.instance.dispatchEvent(new Event('open'));
    expect(sent).toEqual([JSON.stringify({ type: 'resume' })]);
    FakeWebSocket.instance.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'node',
          nodeId: 'node-a',
          connected: true,
          reason: 'CONNECTION_REPLACED'
        })
      })
    );
    expect(onNodeConnection.mock.calls).toEqual([
      ['node-a', false],
      ['node-a', true]
    ]);
    expect(onResyncRequired).toHaveBeenCalledTimes(1);
    expect(onNodeReplaced).toHaveBeenCalledWith('node-a');
    expect(onResyncRequired).toHaveBeenCalledWith('node-a');
    service.close();
  });

  it('Record latency with an application-layer ping after the live channel is ready', () => {
    const sent: string[] = [];
    let now = 100;
    class FakeWebSocket extends EventTarget {
      static readonly OPEN = 1;
      static instance: FakeWebSocket;
      readyState = FakeWebSocket.OPEN;
      constructor(readonly url: string) {
        super();
        FakeWebSocket.instance = this;
      }
      send(value: string): void {
        sent.push(value);
      }
      close(): void {}
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('window', { location: { origin: 'https://console.example' } });
    vi.stubGlobal('performance', { now: () => now });
    const setPingLatency = vi.fn();
    const service = createWorkbenchLiveService({
      canConnect: () => true,
      onEvent: vi.fn(),
      onResyncRequired: vi.fn(),
      onNodeConnection: vi.fn(),
      onNodeReplaced: vi.fn(),
      onReconnect: vi.fn(),
      onUnauthenticated: vi.fn(),
      onInvalidMessage: vi.fn(),
      diagnostics: {
        observeFrame: vi.fn(),
        setConnectionState: vi.fn(),
        resetActiveRuns: vi.fn(),
        setPingLatency
      }
    });
    service.connect();
    FakeWebSocket.instance.dispatchEvent(new Event('open'));
    FakeWebSocket.instance.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'workbench.ready',
          workbenchConnectionId: 'connection-1',
          workbenchResumeToken: 'resume-1'
        })
      })
    );
    expect(JSON.parse(sent.at(-1)!)).toEqual({ type: 'ping', id: '1' });

    now = 137;
    FakeWebSocket.instance.dispatchEvent(
      new MessageEvent('message', { data: JSON.stringify({ type: 'pong', id: '1' }) })
    );
    expect(setPingLatency).toHaveBeenCalledWith(37);
    service.close();
  });

  function heartbeatFixture(ready = true) {
    vi.useFakeTimers();
    class FakeWebSocket extends EventTarget {
      static readonly OPEN = 1;
      static readonly instances: FakeWebSocket[] = [];
      readyState = FakeWebSocket.OPEN;
      readonly send = vi.fn();
      readonly close = vi.fn();
      constructor(readonly url: string) {
        super();
        FakeWebSocket.instances.push(this);
      }
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('window', { location: { origin: 'https://console.example' } });
    const onReconnect = vi.fn();
    const onDisconnected = vi.fn();
    const service = createWorkbenchLiveService({
      canConnect: () => true,
      onEvent: vi.fn(),
      onResyncRequired: vi.fn(),
      onNodeConnection: vi.fn(),
      onNodeReplaced: vi.fn(),
      onReconnect,
      onDisconnected,
      onUnauthenticated: vi.fn(),
      onInvalidMessage: vi.fn()
    });
    service.connect();
    const first = FakeWebSocket.instances[0]!;
    const fixture = {
      service,
      first,
      onReconnect,
      onDisconnected,
      sockets: FakeWebSocket.instances
    };
    if (!ready) return fixture;
    first.dispatchEvent(new Event('open'));
    first.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'workbench.ready',
          workbenchConnectionId: 'connection-1',
          workbenchResumeToken: 'resume-1'
        })
      })
    );

    return fixture;
  }

  it.each(['close event', 'probe timeout'])(
    'honors shutdown during disconnect after %s',
    async (cause) => {
      const { service, first, onDisconnected, sockets } = heartbeatFixture();
      onDisconnected.mockImplementationOnce(service.close);
      if (cause === 'close event') {
        first.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: '' }));
      } else {
        service.probe();
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(onDisconnected).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(10_000);
      if (cause === 'close event') expect(sockets).toHaveLength(1);
      else {
        expect(sockets).toHaveLength(2);
        expect(sockets[1]!.close).toHaveBeenCalledWith(1000, 'PAGE_CLOSED');
      }
    }
  );

  it.each(['close', 'reconnect'] as const)(
    'does not restart an old heartbeat after a restore callback calls %s',
    async (action) => {
      const { service, sockets, onReconnect } = heartbeatFixture();
      onReconnect.mockImplementationOnce(service[action]);
      service.reconnect();
      const second = sockets[1]!;
      second.dispatchEvent(new Event('open'));
      second.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({
            type: 'workbench.ready',
            workbenchConnectionId: 'connection-2',
            workbenchResumeToken: 'resume-2',
            resumed: true
          })
        })
      );
      if (action === 'close') {
        expect(vi.getTimerCount()).toBe(0);
        return;
      }
      const third = sockets[2]!;
      third.dispatchEvent(new Event('open'));
      expect(third.send).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(third.close).toHaveBeenCalledOnce();
      service.close();
    }
  );

  it('bounds the initial handshake even before open without extending it on probe', async () => {
    const { service, first, sockets } = heartbeatFixture(false);
    await vi.advanceTimersByTimeAsync(9999);
    service.probe();
    expect(first.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(first.close).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(2);
    service.close();
  });

  it('gives an automatic retry its own ready deadline after a failed foreground reconnect', async () => {
    const { service, sockets } = heartbeatFixture();
    service.probe();
    await vi.advanceTimersByTimeAsync(10_000);
    const second = sockets[1]!;
    second.dispatchEvent(new Event('open'));
    second.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: '' }));
    await vi.advanceTimersByTimeAsync(500);
    const third = sockets[2]!;
    third.dispatchEvent(new Event('open'));
    await vi.advanceTimersByTimeAsync(9999);
    expect(third.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(third.close).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(4);
    service.close();
  });

  it('keeps the ready socket on a matching probe pong and replaces it after a missed heartbeat', async () => {
    const { service, first, onReconnect, sockets } = heartbeatFixture();
    const pong = (id: string) =>
      first.dispatchEvent(
        new MessageEvent('message', { data: JSON.stringify({ type: 'pong', id }) })
      );
    service.probe();
    service.probe();
    expect(first.send).toHaveBeenCalledTimes(3);
    expect(JSON.parse(first.send.mock.calls.at(-1)![0])).toEqual({ type: 'ping', id: '2' });
    pong('2');
    expect(service.connected.value).toBe(true);
    expect(onReconnect).not.toHaveBeenCalled();
    service.probe();
    pong('1');
    pong('2');
    await vi.advanceTimersByTimeAsync(9999);
    expect(first.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(service.connected.value).toBe(false);
    expect(first.close).toHaveBeenCalledWith(4000, 'PAGE_VISIBLE_RECONNECT');
    expect(sockets).toHaveLength(2);
    // The replacement itself can stall while the phone switches networks.
    await vi.advanceTimersByTimeAsync(10000);
    expect(sockets).toHaveLength(3);
    service.close();
  });

  it('allows a foreground handshake to finish and replaces a stalled handshake only after one heartbeat', async () => {
    const { service, sockets } = heartbeatFixture();
    service.reconnect();
    const second = sockets[1]!;
    second.dispatchEvent(new Event('open'));
    service.probe();
    await vi.advanceTimersByTimeAsync(9999);
    expect(second.close).not.toHaveBeenCalled();
    second.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'workbench.ready',
          workbenchConnectionId: 'connection-2',
          workbenchResumeToken: 'resume-2'
        })
      })
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(service.connected.value).toBe(true);
    service.reconnect();
    const third = sockets[2]!;
    third.dispatchEvent(new Event('open'));
    service.probe();
    await vi.advanceTimersByTimeAsync(5000);
    service.probe();
    await vi.advanceTimersByTimeAsync(5000);
    expect(third.close).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(4);
    service.close();
  });

  it('bounds the replacement handshake when returning after a disconnect', async () => {
    const { service, first, sockets } = heartbeatFixture();
    first.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: '' }));
    service.probe();
    expect(sockets).toHaveLength(2);
    const replacement = sockets[1]!;
    replacement.dispatchEvent(new Event('open'));
    await vi.advanceTimersByTimeAsync(9999);
    expect(replacement.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(replacement.close).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(3);
    service.close();
    await vi.advanceTimersByTimeAsync(10000);
    expect(sockets).toHaveLength(3);
  });

  it('Reconnect proactively when the real-time channel misses a pong before the next heartbeat', async () => {
    const { service, first, sockets } = heartbeatFixture();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(first.close).toHaveBeenCalledWith(4000, 'PAGE_VISIBLE_RECONNECT');
    expect(sockets).toHaveLength(2);
    service.close();
  });

  it('Trigger one authoritative resynchronization after a successful reconnect', async () => {
    vi.useFakeTimers();
    class FakeWebSocket extends EventTarget {
      static readonly OPEN = 1;
      static readonly instances: FakeWebSocket[] = [];
      readyState = FakeWebSocket.OPEN;
      constructor(readonly url: string) {
        super();
        FakeWebSocket.instances.push(this);
      }
      send(): void {}
      close(): void {}
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('window', { location: { origin: 'https://console.example' } });
    const onReconnect = vi.fn();
    const onConnectionRestored = vi.fn();
    const onDisconnected = vi.fn();
    const onEvent = vi.fn();
    const service = createWorkbenchLiveService({
      canConnect: () => true,
      onEvent,
      onResyncRequired: vi.fn(),
      onNodeConnection: vi.fn(),
      onNodeReplaced: vi.fn(),
      onReconnect,
      onConnectionRestored,
      onDisconnected,
      onUnauthenticated: vi.fn(),
      onInvalidMessage: vi.fn()
    });

    service.connect();
    expect(service.connected.value).toBe(false);
    FakeWebSocket.instances[0]?.dispatchEvent(new Event('open'));
    FakeWebSocket.instances[0]?.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'workbench.ready',
          workbenchConnectionId: 'connection-1',
          workbenchResumeToken: 'token-1',
          resumed: false
        })
      })
    );
    expect(service.connected.value).toBe(true);
    FakeWebSocket.instances[0]?.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'event',
          event: { nodeId: 'node-1', sequence: 9, category: 'run', payload: {} }
        })
      })
    );
    FakeWebSocket.instances[0]?.dispatchEvent(new CloseEvent('close'));
    expect(service.connected.value).toBe(false);
    expect(onDisconnected).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(500);
    FakeWebSocket.instances[1]?.dispatchEvent(new Event('open'));
    expect(service.connected.value).toBe(false);
    FakeWebSocket.instances[1]?.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'workbench.ready',
          workbenchConnectionId: 'connection-1',
          workbenchResumeToken: 'token-1',
          resumed: true
        })
      })
    );
    expect(service.connected.value).toBe(true);
    FakeWebSocket.instances[1]?.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'event',
          event: { nodeId: 'node-1', sequence: 1, category: 'run', payload: {} }
        })
      })
    );

    expect(onReconnect).toHaveBeenCalledOnce();
    expect(onConnectionRestored).toHaveBeenCalledExactlyOnceWith(true);
    expect(onEvent).toHaveBeenCalledTimes(2);
    service.close();
    expect(service.connected.value).toBe(false);
  });

  it('Replace a possibly half-open live connection when the page becomes visible again', () => {
    class FakeWebSocket extends EventTarget {
      static readonly OPEN = 1;
      static readonly instances: FakeWebSocket[] = [];
      readonly close = vi.fn();
      readyState = FakeWebSocket.OPEN;
      constructor(readonly url: string) {
        super();
        FakeWebSocket.instances.push(this);
      }
      send(): void {}
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('window', { location: { origin: 'https://console.example' } });
    const onReconnect = vi.fn();
    const service = createWorkbenchLiveService({
      canConnect: () => true,
      onEvent: vi.fn(),
      onResyncRequired: vi.fn(),
      onNodeConnection: vi.fn(),
      onNodeReplaced: vi.fn(),
      onReconnect,
      onUnauthenticated: vi.fn(),
      onInvalidMessage: vi.fn()
    });

    service.connect();
    FakeWebSocket.instances[0]?.dispatchEvent(new Event('open'));
    FakeWebSocket.instances[0]?.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'workbench.ready',
          workbenchConnectionId: 'connection-1',
          workbenchResumeToken: 'token-1',
          resumed: false
        })
      })
    );
    service.reconnect();

    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[0]?.close).toHaveBeenCalledWith(4000, 'PAGE_VISIBLE_RECONNECT');
    FakeWebSocket.instances[1]?.dispatchEvent(new Event('open'));
    FakeWebSocket.instances[1]?.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'workbench.ready',
          workbenchConnectionId: 'connection-1',
          workbenchResumeToken: 'token-1',
          resumed: true
        })
      })
    );
    expect(onReconnect).toHaveBeenCalledOnce();
    service.close();
  });

  it('Refresh the authoritative list after token recovery without restoring the Watch repeatedly', async () => {
    vi.useFakeTimers();
    class FakeWebSocket extends EventTarget {
      static readonly OPEN = 1;
      static readonly instances: FakeWebSocket[] = [];
      readyState = FakeWebSocket.OPEN;
      constructor(readonly url: string) {
        super();
        FakeWebSocket.instances.push(this);
      }
      send(): void {}
      close(): void {}
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('window', { location: { origin: 'https://console.example' } });
    const onReconnect = vi.fn();
    const onConnectionRestored = vi.fn();
    const onReady = vi.fn();
    const service = createWorkbenchLiveService({
      canConnect: () => true,
      onEvent: vi.fn(),
      onResyncRequired: vi.fn(),
      onNodeConnection: vi.fn(),
      onNodeReplaced: vi.fn(),
      onReconnect,
      onConnectionRestored,
      onReady,
      onUnauthenticated: vi.fn(),
      onInvalidMessage: vi.fn()
    });
    service.connect();
    FakeWebSocket.instances[0]?.dispatchEvent(new Event('open'));
    FakeWebSocket.instances[0]?.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'workbench.ready',
          workbenchConnectionId: 'connection-1',
          workbenchResumeToken: 'token-1',
          resumed: false
        })
      })
    );
    FakeWebSocket.instances[0]?.dispatchEvent(new CloseEvent('close'));
    await vi.advanceTimersByTimeAsync(500);
    FakeWebSocket.instances[1]?.dispatchEvent(new Event('open'));
    FakeWebSocket.instances[1]?.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'workbench.ready',
          workbenchConnectionId: 'connection-2',
          workbenchResumeToken: 'token-2',
          resumed: false
        })
      })
    );
    expect(onReady).toHaveBeenLastCalledWith('connection-2', false);
    expect(onConnectionRestored).toHaveBeenCalledOnce();
    expect(onConnectionRestored).toHaveBeenCalledWith(false);
    expect(onReconnect).not.toHaveBeenCalled();
    service.close();
  });
});

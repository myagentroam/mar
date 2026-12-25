import { readonly, ref } from 'vue';
import {
  automationChangedMessageSchema,
  promptCompletionChangedMessageSchema,
  type AutomationChangedMessage,
  directBrowserMessageSchema,
  directServerMessageSchema,
  browserControlRequestSchema,
  browserControlResponseSchema,
  type BrowserControlRequest,
  type BrowserControlResponse,
  terminalDirectBrowserMessageSchema,
  terminalDirectServerMessageSchema,
  remoteDesktopDirectBrowserMessageSchema,
  remoteDesktopDirectServerMessageSchema,
  remoteDesktopRelayBrowserMessageSchema,
  remoteDesktopRelayServerMessageSchema,
  type DirectBrowserMessage,
  type DirectServerMessage,
  type TerminalDirectBrowserMessage,
  type TerminalDirectServerMessage,
  type RemoteDesktopDirectBrowserMessage,
  type RemoteDesktopDirectServerMessage,
  type RemoteDesktopRelayBrowserMessage,
  type RemoteDesktopRelayServerMessage
} from '@myagentroam/protocol';
import type { WebPerformanceFrameSample } from './web-performance-diagnostic-service.js';

export interface WorkbenchLiveEvent {
  readonly nodeId: string;
  readonly sequence: number;
  readonly category: 'node' | 'session' | 'conversation' | 'run' | 'queue' | 'workspace';
  readonly payload: unknown;
}

interface WorkbenchLiveConnectionOptions {
  readonly endpoint?: () => string;
  readonly canConnect: () => boolean;
  readonly onEvent: (event: WorkbenchLiveEvent) => void;
  readonly onOperator?: (frame: Record<string, unknown>) => void;
  readonly onMiniAppChanged?: (
    id: string,
    change: import('./mini-apps/mini-app-live-client.js').MiniAppStoreChange
  ) => void;
  readonly onPromptCompletionChanged?: (enabled: boolean) => void;
  readonly onAutomationChanged?: (message: AutomationChangedMessage) => void;
  readonly onNotificationMessage?: (message: unknown) => boolean;
  readonly onResyncRequired: (nodeId: string) => void;
  /** Returns true if the inventory also observed a transition from offline. */
  readonly onNodeConnection: (nodeId: string, connected: boolean) => boolean | void;
  readonly onNodeUpgrade?: (nodeId: string, snapshot: unknown) => void;
  /** UI notice only; transport consumers already saw the disconnect and reconnect. */
  readonly onNodeReplaced?: (nodeId: string) => void;
  readonly onReconnect: () => void;
  readonly onConnectionRestored?: (resumed: boolean) => void;
  readonly onDisconnected?: () => void;
  readonly onUnauthenticated: () => void;
  readonly onInvalidMessage: () => void;
  readonly onReady?: (connectionId: string, resumed: boolean) => void;
  readonly onWatchEvent?: (event: unknown) => void;
  readonly onDirectMessage?: (message: DirectServerMessage) => void;
  readonly onBrowserMessage?: (message: BrowserControlResponse) => void;
  readonly onTerminalDirectMessage?: (message: TerminalDirectServerMessage) => void;
  readonly onDesktopDirectMessage?: (message: RemoteDesktopDirectServerMessage) => void;
  readonly onDesktopRelayMessage?: (message: RemoteDesktopRelayServerMessage) => void;
  readonly diagnostics?: {
    observeFrame(sample: WebPerformanceFrameSample): void;
    setConnectionState(state: 'connecting' | 'connected' | 'disconnected'): void;
    resetActiveRuns(): void;
    setPingLatency?(durationMs: number): void;
  };
}

const PING_INTERVAL_MS = 10_000;

export function createWorkbenchLiveService(options: WorkbenchLiveConnectionOptions) {
  const sequences = new Map<string, number>();
  const disconnectedNodes = new Set<string>();
  let socket: WebSocket | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectDelay = 500;
  let hasOpened = false;
  let workbenchConnectionId: string | undefined;
  let workbenchResumeToken: string | undefined;
  let reconnectingSocket = false;
  const connected = ref(false);
  let pendingReady:
    { readonly promise: Promise<boolean>; readonly resolve: (ready: boolean) => void } | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  const pendingPings = new Map<string, number>();
  let nextPingId = 0;
  let foregroundProbe = false;
  let handshakeDeadline: ReturnType<typeof setTimeout> | undefined;

  // Native pickers can hide a healthy page. Replace only the outstanding ping,
  // not the socket. Its next regular heartbeat is also the probe deadline.
  function probe(): void {
    if (
      !socket ||
      (socket.readyState !== WebSocket.CONNECTING && socket.readyState !== WebSocket.OPEN)
    ) {
      reconnect();
      return;
    }
    if (connected.value && !foregroundProbe) startPing(true);
  }

  function clearConnectionTimers(): void {
    clearTimeout(handshakeDeadline);
    handshakeDeadline = undefined;
    foregroundProbe = false;
    if (pingTimer !== undefined) clearInterval(pingTimer);
    pingTimer = undefined;
    pendingPings.clear();
  }

  function ping(): void {
    if (socket === undefined || socket.readyState !== WebSocket.OPEN) return;
    if (pendingPings.size > 0) {
      reconnect();
      return;
    }
    const id = String(++nextPingId);
    pendingPings.set(id, performance.now());
    socket.send(JSON.stringify({ type: 'ping', id }));
  }

  function startPing(probe = false): void {
    clearConnectionTimers();
    foregroundProbe = probe;
    ping();
    pingTimer = setInterval(ping, PING_INTERVAL_MS);
  }

  function socketUrl(): string {
    const endpoint = new URL(options.endpoint?.() ?? '/api/workbench/live', window.location.origin);
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    return endpoint.toString();
  }

  function restore(): void {
    // Reconnects load authoritative state instead of restoring event history.
  }

  function waitForReady(): Promise<boolean> {
    if (connected.value) return Promise.resolve(true);
    if (pendingReady === undefined) {
      let resolve!: (ready: boolean) => void;
      const promise = new Promise<boolean>((complete) => {
        resolve = complete;
      });
      pendingReady = { promise, resolve };
    }
    return pendingReady.promise;
  }

  function finishReady(ready: boolean): void {
    const pending = pendingReady;
    pendingReady = undefined;
    pending?.resolve(ready);
  }

  function handleMessage(value: unknown): void {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
    const message = value as Record<string, unknown>;
    if (
      message.type === 'workbench.ready' &&
      typeof message.workbenchConnectionId === 'string' &&
      typeof message.workbenchResumeToken === 'string'
    ) {
      options.diagnostics?.setConnectionState('connected');
      workbenchConnectionId = message.workbenchConnectionId;
      workbenchResumeToken = message.workbenchResumeToken;
      const resumed = message.resumed === true;
      const restored = reconnectingSocket;
      reconnectingSocket = false;
      // Finish the timer transition before callbacks can close or replace this socket.
      startPing();
      connected.value = true;
      finishReady(true);
      options.onReady?.(workbenchConnectionId, resumed);
      if (!restored || !connected.value) return;
      options.onConnectionRestored?.(resumed);
      if (resumed && connected.value) options.onReconnect();
      return;
    }
    if (message.type === 'pong' && typeof message.id === 'string') {
      const startedAt = pendingPings.get(message.id);
      if (startedAt !== undefined) {
        pendingPings.delete(message.id);
        foregroundProbe = false;
        options.diagnostics?.setPingLatency?.(performance.now() - startedAt);
      }
      return;
    }
    if (message.type === 'watch.event' && message.event !== undefined) {
      options.onWatchEvent?.(message.event);
      return;
    }
    if (message.type === 'browser.response') {
      const parsed = browserControlResponseSchema.safeParse(message);
      if (parsed.success) options.onBrowserMessage?.(parsed.data);
      else options.onInvalidMessage();
      return;
    }
    if (typeof message.type === 'string' && message.type.startsWith('direct.')) {
      const direct = directServerMessageSchema.safeParse(message);
      if (!direct.success) {
        options.onInvalidMessage();
        return;
      }
      options.onDirectMessage?.(direct.data);
      return;
    }
    if (typeof message.type === 'string' && message.type.startsWith('terminal.direct.')) {
      const direct = terminalDirectServerMessageSchema.safeParse(message);
      if (!direct.success) {
        options.onInvalidMessage();
        return;
      }
      options.onTerminalDirectMessage?.(direct.data);
      return;
    }
    if (typeof message.type === 'string' && message.type.startsWith('desktop.direct.')) {
      const parsed = remoteDesktopDirectServerMessageSchema.safeParse(message);
      if (!parsed.success) options.onInvalidMessage();
      else options.onDesktopDirectMessage?.(parsed.data);
      return;
    }
    if (typeof message.type === 'string' && message.type.startsWith('desktop.relay.')) {
      const parsed = remoteDesktopRelayServerMessageSchema.safeParse(message);
      if (!parsed.success) options.onInvalidMessage();
      else options.onDesktopRelayMessage?.(parsed.data);
      return;
    }
    if (typeof message.type === 'string' && message.type.startsWith('operator.')) {
      options.onOperator?.(message);
      return;
    }
    if (message.type === 'miniApp.changed' && typeof message.appId === 'string') {
      const change =
        message.change as import('./mini-apps/mini-app-live-client.js').MiniAppStoreChange;
      if (
        change?.type === 'resync' ||
        (change?.type === 'receipt' && typeof change.receipt?.requestId === 'string') ||
        (change?.type === 'change' &&
          typeof change.key === 'string' &&
          Number.isSafeInteger(change.revision) &&
          (change.operation === 'set' || change.operation === 'delete'))
      )
        options.onMiniAppChanged?.(message.appId, change);
      else options.onInvalidMessage();
      return;
    }
    if (message.type === 'promptCompletion.changed') {
      const parsed = promptCompletionChangedMessageSchema.safeParse(message);
      if (parsed.success) options.onPromptCompletionChanged?.(parsed.data.enabled);
      else options.onInvalidMessage();
      return;
    }
    if (message.type === 'automation.changed') {
      const parsed = automationChangedMessageSchema.safeParse(message);
      if (parsed.success) options.onAutomationChanged?.(parsed.data);
      else options.onInvalidMessage();
      return;
    }
    if (options.onNotificationMessage?.(message)) return;
    if (message.type === 'resync-required' && typeof message.nodeId === 'string') {
      options.diagnostics?.resetActiveRuns();
      sequences.delete(message.nodeId);
      options.onResyncRequired(message.nodeId);
      return;
    }
    if (message.type === 'node.upgrade' && typeof message.nodeId === 'string') {
      options.onNodeUpgrade?.(message.nodeId, message.snapshot);
      return;
    }
    if (
      message.type === 'node' &&
      typeof message.nodeId === 'string' &&
      typeof message.connected === 'boolean'
    ) {
      const replaced = message.reason === 'CONNECTION_REPLACED';
      // A replacement can arrive without an offline frame. Normalize it before publishing readiness.
      if (replaced && message.connected && !disconnectedNodes.has(message.nodeId))
        options.onNodeConnection(message.nodeId, false);
      let needsResync = false;
      if (!message.connected) {
        disconnectedNodes.add(message.nodeId);
        sequences.delete(message.nodeId);
      } else if (disconnectedNodes.delete(message.nodeId)) {
        sequences.delete(message.nodeId);
        needsResync = true;
      }
      const restored = options.onNodeConnection(message.nodeId, message.connected);
      if (replaced) {
        options.diagnostics?.resetActiveRuns();
        sequences.delete(message.nodeId);
        options.onNodeReplaced?.(message.nodeId);
        needsResync = true;
      }
      if (needsResync || restored) options.onResyncRequired(message.nodeId);
      return;
    }
    if (message.type !== 'event' || typeof message.event !== 'object' || message.event === null)
      return;
    const event = message.event as Partial<WorkbenchLiveEvent>;
    if (
      typeof event.nodeId !== 'string' ||
      !Number.isInteger(event.sequence) ||
      typeof event.category !== 'string'
    )
      return;
    const sequence = event.sequence as number;
    if (sequence <= (sequences.get(event.nodeId) ?? 0)) return;
    sequences.set(event.nodeId, sequence);
    options.onEvent(event as WorkbenchLiveEvent);
  }

  function connect(): void {
    if (!options.canConnect() || socket !== undefined) return;
    options.diagnostics?.setConnectionState('connecting');
    const next = new WebSocket(socketUrl());
    socket = next;
    // Each socket has one deadline from creation through workbench.ready, not just open.
    handshakeDeadline = setTimeout(reconnect, PING_INTERVAL_MS);
    next.addEventListener('open', () => {
      if (socket !== next) return;
      const reconnecting = hasOpened;
      hasOpened = true;
      reconnectDelay = 500;
      sequences.clear();
      reconnectingSocket = reconnecting;
      connected.value = false;
      next.send(
        JSON.stringify({
          type: 'resume',
          ...(workbenchConnectionId === undefined ? {} : { workbenchConnectionId }),
          ...(workbenchResumeToken === undefined ? {} : { workbenchResumeToken })
        })
      );
    });
    next.addEventListener('message', (raw) => {
      if (socket !== next) return;
      const startedAt = performance.now();
      const text = String(raw.data);
      let message: unknown;
      try {
        message = JSON.parse(text) as unknown;
        handleMessage(message);
      } catch {
        options.onInvalidMessage();
      } finally {
        options.diagnostics?.observeFrame({
          contentLength: text.length,
          durationMs: performance.now() - startedAt,
          message
        });
      }
    });
    next.addEventListener('close', (event) => {
      if (socket !== next) return;
      socket = undefined;
      connected.value = false;
      clearConnectionTimers();
      options.diagnostics?.setConnectionState('disconnected');
      if (event.code === 4001 && event.reason === 'UNAUTHENTICATED') {
        finishReady(false);
        options.onUnauthenticated();
        options.onDisconnected?.();
        return;
      }
      // Install the retry before notifying consumers so close() can cancel it.
      if (options.canConnect()) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = undefined;
          connect();
        }, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
      } else {
        finishReady(false);
      }
      options.onDisconnected?.();
    });
  }

  function close(): void {
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    const current = socket;
    socket = undefined;
    connected.value = false;
    finishReady(false);
    clearConnectionTimers();
    options.diagnostics?.setConnectionState('disconnected');
    current?.close(1000, 'PAGE_CLOSED');
  }

  function reconnect(): void {
    if (!options.canConnect()) return;
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    const current = socket;
    const wasConnected = connected.value;
    socket = undefined;
    connected.value = false;
    clearConnectionTimers();
    options.diagnostics?.setConnectionState('connecting');
    current?.close(4000, 'PAGE_VISIBLE_RECONNECT');
    connect();
    if (wasConnected) options.onDisconnected?.();
  }

  function sendDirect(message: DirectBrowserMessage): boolean {
    const parsed = directBrowserMessageSchema.safeParse(message);
    if (
      !parsed.success ||
      !connected.value ||
      socket === undefined ||
      socket.readyState !== WebSocket.OPEN
    )
      return false;
    socket.send(JSON.stringify(parsed.data));
    return true;
  }

  function sendBrowser(message: BrowserControlRequest): boolean {
    const parsed = browserControlRequestSchema.safeParse(message);
    if (!parsed.success || !connected.value || socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(parsed.data));
    return true;
  }

  function sendTerminalDirect(message: TerminalDirectBrowserMessage): boolean {
    const parsed = terminalDirectBrowserMessageSchema.safeParse(message);
    if (
      !parsed.success ||
      !connected.value ||
      socket === undefined ||
      socket.readyState !== WebSocket.OPEN
    )
      return false;
    socket.send(JSON.stringify(parsed.data));
    return true;
  }

  function sendDesktopDirect(message: RemoteDesktopDirectBrowserMessage): boolean {
    const parsed = remoteDesktopDirectBrowserMessageSchema.safeParse(message);
    if (!parsed.success || !connected.value || socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(parsed.data));
    return true;
  }

  function sendDesktopRelay(message: RemoteDesktopRelayBrowserMessage): boolean {
    const parsed = remoteDesktopRelayBrowserMessageSchema.safeParse(message);
    if (!parsed.success || !connected.value || socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(parsed.data));
    return true;
  }

  function updateShareVisitor(visitor: import('@myagentroam/protocol').SessionShareVisitor): void {
    if (connected.value && socket?.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify({ type: 'session-share.visitor', visitor }));
  }
  return {
    connected: readonly(connected),
    probe,
    waitForReady,
    restore,
    connect,
    reconnect,
    close,
    sendDirect,
    sendBrowser,
    sendTerminalDirect,
    sendDesktopDirect,
    sendDesktopRelay,
    updateShareVisitor
  };
}

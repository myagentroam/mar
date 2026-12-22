import type { NodeWorkbenchManifest } from '../model/workbench.js';
import { createWorkbenchLiveService } from './workbench-live-service.js';
import { createMaintainedDirectTransport } from './direct-transport-recovery.js';
import type { ScopedHttpService } from './scoped-http-service.js';
import { createWorkbenchNodeConnectionService } from './workbench-node-connection-service.js';
import { conversationGeneration } from './conversation-file-transport.js';
import { openDirectFile } from './direct-file-stream.js';

const INITIAL_DIRECT_WAIT_MS = 800;

/** Each standalone preview owns its control connection and one Node peer until close. */
export function createStandaloneFileConnection(input: {
  http: ScopedHttpService;
  nodeId: string;
  conversationId?: string;
  relayOnly?: boolean;
}) {
  let connectionId: string | undefined;
  const lifetime = new AbortController();
  const active = () => !lifetime.signal.aborted;
  const { http } = input;
  let generation: string | undefined;
  let initialization = 0;
  let settleReady: ((available: boolean) => void) | undefined;
  const ready = new Promise<boolean>((resolve) => {
    settleReady = resolve;
  });
  const readyTimer = !input.relayOnly
    ? setTimeout(() => settleReady?.(false), INITIAL_DIRECT_WAIT_MS)
    : undefined;
  const direct = createMaintainedDirectTransport({
    conversationId: () => input.conversationId,
    send: (message) => live.sendDirect(message),
    onTransportReady: (nodeId) => void connections.directReady(nodeId),
    rediscover: initialize,
    shouldRetryProbe: (nodeId, nodeGeneration) =>
      active() && nodeId === input.nodeId && nodeGeneration === generation
  });
  const live = createWorkbenchLiveService({
    canConnect: active,
    onEvent: () => undefined,
    onResyncRequired: () => undefined,
    onNodeConnection: (nodeId, connected) => {
      if (nodeId === input.nodeId) updateConnection(connected);
    },
    onReconnect: () => undefined,
    onDisconnected: () => {
      connectionId = undefined;
      forgetGeneration();
      direct.invalidateControlConnection();
    },
    onReady: (id, resumed) => {
      connectionId = id;
      if (!resumed) direct.invalidateNetwork();
      void initialize();
    },
    onDirectMessage: (message) => direct.handle(message),
    onUnauthenticated: () => settle(false),
    onInvalidMessage: () => undefined
  });
  const connections = createWorkbenchNodeConnectionService({
    http,
    // Like the selected Workspace, this window owns its single target until close.
    isNodeActive: active,
    async connectDirect(nodeId, signal) {
      // Reuse a warm peer; on a cold start the bounded ICE probe races Relay.
      if (generation === undefined || !direct.isConnected(nodeId, generation)) await ready;
      signal.throwIfAborted();
      const nodeGeneration = generation;
      if (nodeGeneration === undefined) throw new Error('NODE_DIRECT_UNAVAILABLE');
      const transport = direct.acquireTerminalTransport(nodeId, nodeGeneration);
      if (transport === undefined) throw new Error('NODE_DIRECT_UNAVAILABLE');
      try {
        const path = transport.streamPath;
        if (path === undefined) throw new Error('NODE_DIRECT_UNAVAILABLE');
        return {
          get closed() {
            return path.closed;
          },
          close: transport.release,
          openStream: (request, opening) =>
            request.kind === 'file-upload' || request.kind === 'file-download'
              ? direct.openFileStream(nodeId, nodeGeneration, request.descriptor, opening)
              : request.kind === 'conversation-file-download' ||
                  request.kind === 'conversation-file-upload'
                ? openDirectFile(
                    http.request,
                    path,
                    nodeId,
                    transport.transportSessionId,
                    request,
                    opening,
                    connectionId
                  )
                : Promise.resolve(undefined)
        };
      } catch (error) {
        transport.release();
        throw error;
      }
    }
  });
  function updateConnection(connected: boolean) {
    if (connected) {
      if (connectionId !== undefined && active()) void initialize();
      return;
    }
    forgetGeneration();
    direct.invalidateNode(input.nodeId);
    connections.closeNode(input.nodeId);
  }

  function forgetGeneration() {
    initialization++;
    generation = undefined;
  }

  async function workspaceGeneration() {
    const response = await fetch(
      `/api/nodes/${encodeURIComponent(input.nodeId)}/workbench-capabilities`,
      { credentials: 'same-origin' }
    );
    if (!response.ok) return;
    const { manifest } = (await response.json()) as { manifest?: NodeWorkbenchManifest };
    if (
      manifest?.directTransfer?.apiVersion === 3 &&
      manifest.directTransfer.transport &&
      manifest.directTransfer.download
    )
      return manifest.nodeGeneration;
  }
  async function initialize(): Promise<void> {
    const requestId = ++initialization;
    try {
      const current = input.conversationId
        ? await conversationGeneration(http.request, input.nodeId, input.conversationId)
        : await workspaceGeneration();
      if (!active() || requestId !== initialization) return;
      if (!current) return settle(false);
      generation = current;
      const availability = await direct.ensureTransport(input.nodeId, generation);
      if (active() && requestId === initialization) settle(availability === 'DIRECT_AVAILABLE');
    } catch {
      if (active() && requestId === initialization) settle(false);
    }
  }

  function settle(available: boolean): void {
    clearTimeout(readyTimer);
    settleReady?.(available);
    settleReady = undefined;
  }

  function networkChanged(event: Event) {
    updateConnection(event.type === 'online');
  }

  function close(): void {
    lifetime.abort();
    settle(false);
    connections.reset();
    direct.invalidateNetwork();
    live.close();
  }

  if (!input.relayOnly) {
    window.addEventListener('online', networkChanged, { signal: lifetime.signal });
    window.addEventListener('offline', networkChanged, { signal: lifetime.signal });
    live.connect();
  }
  return { connections, close, signal: lifetime.signal };
}

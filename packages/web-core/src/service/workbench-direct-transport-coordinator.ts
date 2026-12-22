import { conversationGeneration } from './conversation-file-transport.js';
import { computed, ref, watch } from 'vue';
import { translate } from './locale-preference-service.js';
import type { NodeWorkbenchManifest } from '../model/workbench.js';
import type { DirectBrowserMessage, TerminalDirectBrowserMessage } from '@myagentroam/protocol';
import { createActiveNodeTransportService } from './active-node-transport-service.js';
import { createMaintainedDirectTransport } from './direct-transport-recovery.js';
import { createTerminalDirectClient } from './terminal-direct-client.js';
import type { WorkbenchHttpService } from './workbench-http-service.js';
import { openDirectFile } from './direct-file-stream.js';
import type { WorkbenchNodePath } from './workbench-node-connection-service.js';

interface TransportNode {
  readonly id: string;
  readonly connected: boolean;
  readonly disabled: boolean;
  readonly nodeAppVersion?: string;
}
interface Options {
  readonly http?: WorkbenchHttpService['request'];
  readonly nodes: () => readonly TransportNode[];
  readonly discover: (
    nodeId: string,
    fresh?: boolean
  ) => Promise<NodeWorkbenchManifest | undefined>;
  readonly sendDirect: (message: DirectBrowserMessage) => boolean;
  readonly sendTerminalDirect: (message: TerminalDirectBrowserMessage) => boolean;
  readonly conversation?: () => { nodeId: string; conversationId: string } | undefined;
  readonly selectedNode: () => string | undefined;
  readonly onLeaseExpired?: (nodeId: string) => void;
  readonly onDirectReady?: (nodeId: string) => void;
}

/** Owns page-local direct transport discovery and lifecycle, not the control connection. */
export function createWorkbenchDirectTransportCoordinator(options: Options) {
  const workspaceDirectProbeRevision = ref(0);
  const onChange = () => {
    workspaceDirectProbeRevision.value += 1;
  };
  // Keep the admission source for exactly the same retention period as its Node.
  const conversations = new Map<string, string>();
  const capabilities = new Map<string, { generation: string; terminalDirect: boolean }>();
  // Promise identity fences stale replies and cleanup, including across reset/re-login.
  const requests = new Map<string, Promise<void>>();
  let connectionId: { readonly id: string } | undefined;
  let disposed = false;
  const workspace = createMaintainedDirectTransport({
    send: (message) => connectionId !== undefined && !disposed && options.sendDirect(message),
    conversationId: (nodeId) => conversations.get(nodeId),
    onProbeResultChange: onChange,
    onTransportReady: (nodeId) => options.onDirectReady?.(nodeId),
    rediscover: (nodeId) => refresh(nodeId),
    shouldRetryProbe: (nodeId, generation) =>
      eligible(nodeId) && capabilities.get(nodeId)?.generation === generation
  });
  const terminal = createTerminalDirectClient({
    send: (message) =>
      connectionId !== undefined && !disposed && options.sendTerminalDirect(message)
  });
  const activeNodes = createActiveNodeTransportService({
    activate: (nodeId) => {
      void refresh(nodeId);
    },
    release: (nodeId) => {
      requests.delete(nodeId);
      capabilities.delete(nodeId);
      conversations.delete(nodeId);
      workspace.releaseTransport(nodeId);
      options.onLeaseExpired?.(nodeId);
      onChange();
    }
  });

  function reachable(nodeId: string) {
    const node = options.nodes().find((entry) => entry.id === nodeId);
    return node ? node.connected && !node.disabled : conversations.has(nodeId);
  }

  async function discover(nodeId: string) {
    const conversationId = conversations.get(nodeId);
    if (conversationId !== undefined) {
      if (!options.http) return;
      const generation = await conversationGeneration(options.http, nodeId, conversationId);
      if (!generation) return;
      const previous = capabilities.get(nodeId);
      return {
        generation,
        terminalDirect: previous?.generation === generation && previous.terminalDirect
      };
    }
    const recovering = capabilities.has(nodeId) && !isConnected(nodeId);
    const manifest = recovering
      ? await options.discover(nodeId, true)
      : await options.discover(nodeId);
    if (
      manifest?.directTransfer?.apiVersion === 3 &&
      manifest.directTransfer.transport &&
      typeof manifest.nodeGeneration === 'string'
    )
      return {
        generation: manifest.nodeGeneration,
        terminalDirect: manifest.terminalDirect?.apiVersion === 1
      };
  }

  function eligible(nodeId: string): boolean {
    return (
      !disposed && connectionId !== undefined && activeNodes.isActive(nodeId) && reachable(nodeId)
    );
  }

  function nodeInvalidated(nodeId: string): void {
    requests.delete(nodeId);
    capabilities.delete(nodeId);
    workspace.invalidateNode(nodeId);
    onChange();
  }

  function refresh(nodeId: string, force = false): Promise<void> {
    if (!eligible(nodeId)) return Promise.resolve();
    const existing = requests.get(nodeId);
    if (existing !== undefined && !force) return existing;
    const currentConnection = connectionId;
    const task = Promise.resolve()
      .then(async () => {
        if (
          requests.get(nodeId) !== task ||
          connectionId !== currentConnection ||
          !eligible(nodeId)
        )
          return;
        const capability = await discover(nodeId).catch(() => undefined);
        if (
          requests.get(nodeId) !== task ||
          connectionId !== currentConnection ||
          !eligible(nodeId)
        )
          return;
        if (!capability) {
          // A lookup failure neither closes a shared Chat carrier nor cancels pending backoff.
          if (capabilities.has(nodeId) && (conversations.has(nodeId) || !isConnected(nodeId)))
            return;
          nodeInvalidated(nodeId);
          return;
        }
        capabilities.set(nodeId, capability);
        void workspace.ensureTransport(nodeId, capability.generation);
        onChange();
      })
      .finally(() => {
        if (requests.get(nodeId) === task) requests.delete(nodeId);
      });
    requests.set(nodeId, task);
    return task;
  }

  async function reconcileNodes(): Promise<void> {
    if (disposed) return;
    for (const nodeId of new Set([
      ...capabilities.keys(),
      ...requests.keys(),
      // Expired Nodes may still own a transport retained by a file task or Terminal.
      ...workspace.transportNodeIds()
    ])) {
      if (!reachable(nodeId)) nodeInvalidated(nodeId);
    }
    const currentConnection = connectionId;
    if (currentConnection === undefined) return;
    const eligibleIds = activeNodes.activeNodeIds().filter(eligible);
    for (let index = 0; index < eligibleIds.length; index += 3) {
      if (disposed || connectionId !== currentConnection) return;
      await Promise.all(eligibleIds.slice(index, index + 3).map((nodeId) => refresh(nodeId)));
    }
  }

  function connectionLost(): void {
    if (connectionId === undefined) return;
    connectionId = undefined;
    requests.clear();
    capabilities.clear();
    terminal.invalidate();
    workspace.invalidateControlConnection();
    onChange();
  }

  function connectionReady(id: string, resumed: boolean): void {
    if (disposed) return;
    if (connectionId !== undefined && connectionId.id !== id) connectionLost();
    connectionId ??= { id };
    if (!resumed) {
      // A new logical connection fences all discovery, even if its public ID is reused.
      connectionId = { id };
      requests.clear();
      capabilities.clear();
      terminal.invalidate();
      workspace.invalidateNetwork();
      onChange();
    }
    void reconcileNodes();
  }

  function reset(): void {
    connectionLost();
    activeNodes.clear();
    workspace.close();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    stopNodeWatch();
    stopSelectionWatch();
    reset();
  }

  function isConnected(nodeId: string): boolean {
    const capability = capabilities.get(nodeId);
    return (
      connectionId !== undefined &&
      !disposed &&
      capability !== undefined &&
      workspace.isConnected(nodeId, capability.generation)
    );
  }

  function networkInfo(nodeId: string) {
    const capability = capabilities.get(nodeId);
    return capability === undefined || !isConnected(nodeId)
      ? undefined
      : workspace.networkInfo(nodeId, capability.generation);
  }
  const directTransportEligibilityKey = computed(() =>
    options
      .nodes()
      .map(
        (node) =>
          `${node.id}\0${node.connected ? '1' : '0'}\0${node.disabled ? '1' : '0'}\0${node.nodeAppVersion}`
      )
      .join('\n')
  );
  const stopNodeWatch = watch(directTransportEligibilityKey, () => void reconcileNodes());
  const stopSelectionWatch = watch(
    [options.selectedNode, () => options.conversation?.()] as const,
    ([workspaceNodeId, chat]) => {
      const nodeId = chat?.nodeId ?? workspaceNodeId;
      if (nodeId && conversations.get(nodeId) !== chat?.conversationId) {
        requests.delete(nodeId);
        if (chat) conversations.set(nodeId, chat.conversationId);
        else conversations.delete(nodeId);
      }
      activeNodes.select(nodeId);
    },
    { immediate: true, flush: 'sync' }
  );

  const workspaceDirectAvailable = (nodeId: string): boolean => {
    void workspaceDirectProbeRevision.value;
    return isConnected(nodeId);
  };

  const workspaceDirectDescription = (nodeId: string): string | undefined => {
    if (!workspaceDirectAvailable(nodeId)) return undefined;
    const info = networkInfo(nodeId);
    if (info === undefined) return translate('workspaceTabs.directAvailable');
    const scope = translate(
      `workspaceTabs.networkScope.${info.scope.toLowerCase()}` as
        | 'workspaceTabs.networkScope.loopback'
        | 'workspaceTabs.networkScope.private'
        | 'workspaceTabs.networkScope.public'
        | 'workspaceTabs.networkScope.vpn_tun'
        | 'workspaceTabs.networkScope.unknown'
    );
    const ipVersion =
      info.ipVersion === 'UNKNOWN'
        ? ''
        : translate(
            `workspaceTabs.ipVersion.${info.ipVersion.toLowerCase()}` as
              'workspaceTabs.ipVersion.ipv4' | 'workspaceTabs.ipVersion.ipv6'
          );
    const protocol = info.protocol === 'UNKNOWN' ? '' : info.protocol;
    const interfaceType =
      info.interfaceType === 'UNKNOWN' ||
      (info.scope === 'VPN_TUN' && info.interfaceType === 'VPN') ||
      (info.scope === 'LOOPBACK' && info.interfaceType === 'LOOPBACK')
        ? ''
        : translate(
            `workspaceTabs.interfaceType.${info.interfaceType.toLowerCase()}` as
              | 'workspaceTabs.interfaceType.ethernet'
              | 'workspaceTabs.interfaceType.wifi'
              | 'workspaceTabs.interfaceType.cellular'
              | 'workspaceTabs.interfaceType.vpn'
              | 'workspaceTabs.interfaceType.loopback'
          );
    return translate('workspaceTabs.directAvailableWithNetwork', {
      network: [scope, ipVersion, protocol, interfaceType].filter(Boolean).join(' ')
    });
  };

  const workspaceLocalFileManagerAvailable = computed(() => {
    void workspaceDirectProbeRevision.value;
    const nodeId = options.selectedNode();
    return nodeId !== undefined && networkInfo(nodeId)?.scope === 'LOOPBACK';
  });

  async function connectNodePath(nodeId: string, signal: AbortSignal): Promise<WorkbenchNodePath> {
    if (!capabilities.has(nodeId)) await refresh(nodeId);
    signal.throwIfAborted();
    const control = connectionId;
    const generation = capabilities.get(nodeId)?.generation;
    if (!eligible(nodeId) || generation === undefined) throw new Error('NODE_DIRECT_UNAVAILABLE');
    const result = await workspace.ensureTransport(nodeId, generation);
    signal.throwIfAborted();
    const capability = capabilities.get(nodeId);
    // A same-generation manifest refresh does not invalidate an in-flight ICE probe.
    if (
      result !== 'DIRECT_AVAILABLE' ||
      connectionId !== control ||
      capability?.generation !== generation ||
      !eligible(nodeId)
    )
      throw new Error('NODE_DIRECT_UNAVAILABLE');
    const transport = workspace.acquireTerminalTransport(nodeId, generation);
    if (transport === undefined) throw new Error('NODE_DIRECT_UNAVAILABLE');
    try {
      const path = transport.streamPath;
      if (path === undefined) throw new Error('NODE_DIRECT_UNAVAILABLE');
      const { nodeGeneration, transportSessionId } = transport;
      return {
        get closed() {
          return path.closed;
        },
        close: transport.release,
        async openStream(request, opening) {
          if (request.kind === 'file-upload' || request.kind === 'file-download')
            return workspace.openFileStream(nodeId, nodeGeneration, request.descriptor, opening);
          if (request.kind === 'browser-rfb') {
            const grant = await request.prepare(transportSessionId, opening);
            if (grant !== undefined) return path.openStream({ kind: request.kind, grant }, opening);
            return undefined;
          }
          if (
            request.kind === 'browser-file-upload' ||
            request.kind === 'browser-file-download' ||
            request.kind === 'conversation-file-upload' ||
            request.kind === 'conversation-file-download'
          ) {
            if (!options.http) return undefined;
            return openDirectFile(
              options.http,
              path,
              nodeId,
              transportSessionId,
              request,
              opening,
              control?.id
            );
          }
          if (request.kind !== 'terminal') return undefined;
          // A path first opened by Chat can be reused after selecting a Workspace.
          const current = capabilities.get(nodeId);
          if (current?.generation !== generation || !current.terminalDirect) return undefined;
          const { terminalId, workspaceId, afterSequence } = request;
          return terminal.openStream(
            nodeId,
            { terminalId, afterSequence, ...(workspaceId === undefined ? {} : { workspaceId }) },
            { nodeGeneration, transportSessionId },
            path,
            opening
          );
        }
      };
    } catch (error) {
      transport.release();
      throw error;
    }
  }

  return {
    workspace: { upload: workspace.upload, download: workspace.download },
    connectNodePath,
    isNodeActive: activeNodes.isActive,
    handleDirect: workspace.handle,
    handleTerminalDirect: terminal.handle,
    selectNode: (nodeId: string | undefined) => {
      if (!disposed) activeNodes.select(nodeId);
    },
    nodeInvalidated,
    refresh,
    reconcileNodes,
    connectionReady,
    connectionLost,
    reset,
    dispose,
    isConnected,
    networkInfo,
    workspaceDirectAvailable,
    workspaceDirectDescription,
    workspaceLocalFileManagerAvailable
  };
}

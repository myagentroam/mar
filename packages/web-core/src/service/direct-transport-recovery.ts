import {
  createWorkspaceDirectTransferService,
  type WorkspaceDirectTransferServiceOptions
} from './workspace-direct-transfer-service.js';

const RETRY_DELAYS_MS = [30000, 60000, 120000, 300000] as const;

/** Page policy for keeping selected Nodes warm. It never holds or replays a stream request. */
export function createMaintainedDirectTransport(
  options: Omit<WorkspaceDirectTransferServiceOptions, 'onTransportLost'> & {
    shouldRetryProbe(nodeId: string, generation: string): boolean;
    rediscover(nodeId: string): Promise<void>;
    probeRetryDelaysMs?: readonly number[];
  }
) {
  const delays = options.probeRetryDelaysMs ?? RETRY_DELAYS_MS;
  const retries = new Map<
    string,
    { generation: string; attempt: number; timer?: ReturnType<typeof setTimeout> }
  >();
  const direct = createWorkspaceDirectTransferService({
    ...options,
    onTransportLost: schedule,
    onTransportReady(nodeId) {
      forget(nodeId);
      options.onTransportReady?.(nodeId);
    }
  });
  function forget(nodeId: string) {
    clearTimeout(retries.get(nodeId)?.timer);
    retries.delete(nodeId);
  }
  function clear() {
    for (const nodeId of retries.keys()) forget(nodeId);
  }
  function schedule(nodeId: string, generation: string) {
    const previous = retries.get(nodeId);
    forget(nodeId);
    if (!options.shouldRetryProbe(nodeId, generation)) return;
    const attempt = previous?.generation === generation ? previous.attempt + 1 : 0;
    const delay = delays[Math.min(attempt, delays.length - 1)];
    if (delay === undefined) return;
    const timer = setTimeout(async () => {
      if (!options.shouldRetryProbe(nodeId, generation)) return forget(nodeId);
      await options.rediscover(nodeId);
      // Discovery that found a peer consumed this timer via ensureTransport.
      if (retries.get(nodeId)?.timer === timer) schedule(nodeId, generation);
    }, delay);
    retries.set(nodeId, { generation, attempt, timer });
  }
  return {
    ...direct,
    ensureTransport(nodeId: string, generation: string) {
      const current = retries.get(nodeId);
      if (current) {
        clearTimeout(current.timer);
        delete current.timer;
        if (current.generation !== generation) retries.delete(nodeId);
      }
      return direct.ensureTransport(nodeId, generation);
    },
    releaseTransport(nodeId: string) {
      forget(nodeId);
      direct.releaseTransport(nodeId);
    },
    invalidateNode(nodeId: string) {
      forget(nodeId);
      direct.invalidateNode(nodeId);
    },
    invalidateNetwork() {
      clear();
      direct.invalidateNetwork();
    },
    invalidateControlConnection() {
      clear();
      direct.invalidateControlConnection();
    },
    close() {
      clear();
      direct.close();
    }
  };
}

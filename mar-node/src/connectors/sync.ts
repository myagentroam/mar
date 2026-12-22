import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  connectorCatalogBatchSchema,
  connectorPackagesResponseSchema,
  type ConnectorCapability,
  type ConnectorPackage
} from '@myagentroam/protocol';
import { nodeLog } from '../operational.js';
import { nodeDataDirectory, type NodeConfig } from '../config.js';
import { ConnectorStore, type ConnectorVersionReference } from './store.js';

export type { ConnectorVersionReference } from './store.js';

const CONNECTOR_RUNTIME_API_VERSION = 1;
const DEFAULT_REFRESH_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 60_000;

interface ConnectorFailure {
  readonly id: string;
  readonly code: string;
}

export interface ConnectorSyncServiceOptions {
  readonly config: () => NodeConfig | undefined;
  readonly configPath?: string;
  readonly refreshMs?: number;
  readonly fetcher?: typeof fetch;
  readonly now?: () => number;
  readonly onCapabilityChange?: () => void;
}

/** Activates verified Server packages and resolves version labels to immutable local pins. */
export class ConnectorSyncService {
  private readonly refreshMs: number;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private store: ConnectorStore | undefined;
  private readonly previous = new Map<string, { pkg: ConnectorPackage; until: number }>();
  private active = new Map<string, ConnectorPackage>();
  private failures = new Map<string, string>();
  private interval: NodeJS.Timeout | undefined;
  private request: AbortController | undefined;
  private inFlight: Promise<void> | undefined;
  private generation = 0;
  private snapshotDirty = false;
  private started = false;
  private online = false;

  constructor(private readonly options: ConnectorSyncServiceOptions) {
    this.refreshMs = options.refreshMs ?? DEFAULT_REFRESH_MS;
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    // Include the last activation in the initial capability report, before network I/O.
    if (this.options.config()?.nodeId !== undefined) {
      await this.initialize().catch(() =>
        nodeLog('connector.sync.failed', { code: 'CONNECTOR_STORE_UNAVAILABLE' })
      );
    }
    if (!this.started) return;
    this.interval = setInterval(() => void this.syncNow(), this.refreshMs);
    this.interval.unref();
  }

  /** Called only after the control connection is authenticated and business-ready. */
  connected(): void {
    if (!this.started) return;
    this.online = true;
    this.generation += 1;
    this.request?.abort();
    void (async () => {
      await this.inFlight?.catch(() => undefined);
      if (this.online && this.started) await this.syncNow();
    })();
  }

  /** Invalidates any in-flight request so a late response cannot update current state. */
  disconnected(): void {
    this.online = false;
    this.generation += 1;
    this.request?.abort();
    this.request = undefined;
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.interval !== undefined) clearInterval(this.interval);
    this.interval = undefined;
    this.disconnected();
    await this.inFlight?.catch(() => undefined);
  }

  syncNow(): Promise<void> {
    if (!this.started || !this.online) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    const config = this.options.config();
    if (config?.nodeId === undefined || config.credential === undefined) return Promise.resolve();
    const generation = this.generation;
    const controller = new AbortController();
    this.request = controller;
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    timeout.unref();
    const work = (async () => {
      // Retry unavailable storage without blocking text runs.
      try {
        await this.initialize();
      } catch {
        if (this.isCurrent(generation, controller.signal))
          nodeLog('connector.sync.failed', { code: 'CONNECTOR_STORE_UNAVAILABLE' });
        return;
      }
      if (this.isCurrent(generation, controller.signal))
        await this.synchronize(config, generation, controller.signal);
    })().finally(() => {
      clearTimeout(timeout);
      if (this.request === controller) this.request = undefined;
      if (this.inFlight === work) this.inFlight = undefined;
    });
    this.inFlight = work;
    return work;
  }

  capability(): ConnectorCapability {
    const packages = [...this.active.values()].sort((left, right) =>
      left.id === right.id
        ? left.version.localeCompare(right.version)
        : left.id.localeCompare(right.id)
    );
    const failures: ConnectorFailure[] = [...this.failures]
      .map(([id, code]) => ({ id, code }))
      .sort((left, right) => left.id.localeCompare(right.id));
    return {
      apiVersion: CONNECTOR_RUNTIME_API_VERSION,
      packages,
      ...(failures.length === 0 ? {} : { failures })
    };
  }

  async acquire(packageId: string, version: string): Promise<ConnectorVersionReference> {
    await this.initialize();
    const current = this.active.get(packageId);
    if (current?.version === version) return this.requireStore().acquire(current);
    const previous = this.previous.get(packageId);
    if (previous?.pkg.version === version && previous.until > this.now())
      return this.requireStore().acquire(previous.pkg);
    throw new Error('CONNECTOR_VERSION_UNAVAILABLE');
  }

  private async initialize(): Promise<void> {
    if (this.store) return;
    const config = this.options.config();
    if (config?.nodeId === undefined) throw new Error('NODE_UNAUTHENTICATED');
    const store = new ConnectorStore(
      path.join(
        nodeDataDirectory(config, this.options.configPath),
        'connectors',
        serverKey(config.serverUrl, config.nodeId)
      )
    );
    await store.initialize();
    const restored = await store.readActive();
    if (this.store) return;
    this.store = store;
    this.snapshotDirty = restored === undefined;
    for (const pkg of restored ?? []) {
      if (pkg.runtimeApiVersion === CONNECTOR_RUNTIME_API_VERSION) this.active.set(pkg.id, pkg);
    }
    // Startup includes the snapshot in registration. A later storage recovery must
    // publish it independently of the next catalog request.
    if (this.online && this.active.size) this.options.onCapabilityChange?.();
  }

  private requireStore(): ConnectorStore {
    if (!this.store) throw new Error('CONNECTOR_STORE_NOT_INITIALIZED');
    return this.store;
  }

  private async synchronize(
    config: NodeConfig,
    generation: number,
    signal: AbortSignal
  ): Promise<void> {
    const before = JSON.stringify(this.capability());
    const store = this.requireStore();
    try {
      const response = await this.fetcher(`${baseUrl(config.serverUrl)}/api/connectors/packages`, {
        headers: { ...nodeHeaders(config), accept: 'application/x-ndjson' },
        redirect: 'error',
        signal
      });
      if (!response.ok) throw new Error('CONNECTOR_SYNC_FAILED');
      const catalog = await readCatalog(response);
      if (!this.isCurrent(generation, signal)) return;

      const nextActive = new Map<string, ConnectorPackage>();
      const nextFailures = new Map<string, string>();
      for (const descriptor of catalog) {
        if (!this.isCurrent(generation, signal)) return;
        if (descriptor.runtimeApiVersion !== CONNECTOR_RUNTIME_API_VERSION) {
          nextFailures.set(descriptor.id, 'RUNTIME_API_INCOMPATIBLE');
          continue;
        }
        try {
          let installed = await store.findInstalled(descriptor);
          if (!this.isCurrent(generation, signal)) return;
          if (installed && installed.package.id !== descriptor.id) {
            nextFailures.set(descriptor.id, 'CONNECTOR_MANIFEST_MISMATCH');
            continue;
          }
          if (!installed) {
            const packageUrl =
              `${baseUrl(config.serverUrl)}/api/connectors/packages/` +
              `${encodeURIComponent(descriptor.id)}/versions/${encodeURIComponent(descriptor.version)}`;
            const packageResponse = await this.fetcher(packageUrl, {
              headers: nodeHeaders(config),
              redirect: 'error',
              signal
            });
            if (!packageResponse.ok) throw new Error('SYNC_FAILED');
            const archive = await readBoundedBytes(packageResponse, descriptor.size);
            if (!this.isCurrent(generation, signal)) return;
            installed = await store.install(descriptor, archive);
          }
          // Only the distribution label can change independently of the verified bytes.
          nextActive.set(descriptor.id, { ...installed.package, version: descriptor.version });
        } catch (error) {
          if (signal.aborted || !this.isCurrent(generation, signal)) return;
          nextFailures.set(descriptor.id, errorCode(error));
        }
      }
      if (!this.isCurrent(generation, signal)) return;

      const now = this.now();
      // Only a complete catalog can retire a package. Failed replacements keep serving
      // the active digest, including when the publisher reused the version label.
      for (const [id, current] of this.active) {
        if (nextFailures.has(id)) nextActive.set(id, current);
        const next = nextActive.get(id);
        if (next?.contentHash === current.contentHash && next.version === current.version) continue;
        this.snapshotDirty = true;
        if (!next) this.previous.delete(id);
        else if (next.version !== current.version)
          this.previous.set(id, { pkg: current, until: now + this.refreshMs });
      }
      this.snapshotDirty ||= nextActive.size !== this.active.size;
      this.active = nextActive;
      this.failures = nextFailures;
      // A failed repair is not a withdrawal. Keep its target for the next sync, not for execution.
      const retained = new Set(catalog.map((pkg) => pkg.contentHash));
      for (const pkg of this.active.values()) retained.add(pkg.contentHash);
      for (const [id, { pkg, until }] of this.previous) {
        if (until > now) retained.add(pkg.contentHash);
        else this.previous.delete(id);
      }
      if (before !== JSON.stringify(this.capability())) this.options.onCapabilityChange?.();
      if (this.snapshotDirty) {
        try {
          await store.writeActive(this.active.values());
          this.snapshotDirty = false;
        } catch {
          // The index is only a startup cache. Never roll back live packages for it.
          nodeLog('connector.sync.failed', { code: 'CONNECTOR_SNAPSHOT_WRITE_FAILED' });
          await store
            .invalidateActive()
            .catch(() =>
              nodeLog('connector.sync.failed', { code: 'CONNECTOR_SNAPSHOT_INVALIDATION_FAILED' })
            );
        }
      }
      const failures = await store.removeExpired(retained);
      if (failures)
        nodeLog('connector.sync.failed', { code: 'CONNECTOR_CLEANUP_FAILED', failures });
    } catch {
      if (signal.aborted || !this.isCurrent(generation, signal)) return;
      // A network failure is not a removal signal and must preserve the last known good snapshot.
    }
  }

  private isCurrent(generation: number, signal: AbortSignal): boolean {
    return this.started && generation === this.generation && !signal.aborted;
  }
}

function nodeHeaders(config: NodeConfig): Record<string, string> {
  return {
    'x-mar-node-id': config.nodeId!,
    authorization: `Bearer ${config.credential!}`
  };
}

function baseUrl(serverUrl: string): string {
  return serverUrl.replace(/\/$/u, '');
}

function serverKey(serverUrl: string, nodeId: string): string {
  const url = new URL(serverUrl);
  const base = `${url.origin}${url.pathname.replace(/\/$/u, '')}`;
  return createHash('sha256').update(`${base}\0${nodeId}`).digest('hex');
}

function errorCode(error: unknown): string {
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{1,80}$/u.test(error.message)) return error.message;
  return 'SYNC_FAILED';
}

// A closed stream without a terminal frame is not a removal signal. Validate the
// complete set before the first archive request or any change to local state.
async function readCatalog(response: Response): Promise<ConnectorPackage[]> {
  if (response.headers.get('content-type')?.split(';')[0] !== 'application/x-ndjson') {
    return connectorPackagesResponseSchema.parse(
      JSON.parse(await readBoundedText(response, 256 * 1024))
    ).packages;
  }
  if (!response.body) throw new Error('CONNECTOR_SYNC_FAILED');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const packages: ConnectorPackage[] = [];
  const seen = new Set<string>();
  let pending = '',
    complete = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const lines = (pending + decoder.decode(value, { stream: true })).split('\n');
      pending = lines.pop()!;
      if (pending.length > 256 * 1024) throw new Error('CONNECTOR_SYNC_FAILED');
      for (const line of lines) {
        if (complete || line.length > 256 * 1024) throw new Error('CONNECTOR_SYNC_FAILED');
        const batch = connectorCatalogBatchSchema.parse(JSON.parse(line));
        for (const pkg of batch.packages) {
          if (seen.has(pkg.id)) throw new Error('CONNECTOR_SYNC_FAILED');
          seen.add(pkg.id);
          packages.push(pkg);
        }
        complete = batch.done;
      }
    }
    if (!complete || pending || decoder.decode()) throw new Error('CONNECTOR_SYNC_FAILED');
    return packages;
  } catch (error) {
    await reader.cancel();
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const bytes = await readBoundedBytes(response, maxBytes);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const length = response.headers.get('content-length');
  if (length !== null && Number.isFinite(Number(length)) && Number(length) > maxBytes) {
    await response.body?.cancel();
    throw new Error('CONNECTOR_ARCHIVE_INVALID');
  }
  if (response.body === null) throw new Error('CONNECTOR_ARCHIVE_INVALID');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error('CONNECTOR_ARCHIVE_INVALID');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

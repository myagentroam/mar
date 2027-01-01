import type { NodeCapabilities } from '@myagentroam/protocol';
import { saveNodeConfig, type NodeConfig } from '../config.js';
import type { NodeMetrics } from '../operational.js';
import type { NodeControlChannel } from './node-control-channel.js';

/** Pick once per instance so co-located Windows nodes do not poll in lockstep. */
export function capabilityRefreshInterval(platform = process.platform): number {
  return platform === 'win32' ? 4 * 60_000 + Math.floor(Math.random() * 60_000) : 60_000;
}

interface NodeConnectionLifecycleServiceOptions {
  readonly config: () => NodeConfig | undefined;
  readonly setConfig: (config: NodeConfig) => void;
  readonly configPath: string | undefined;
  readonly capabilities: () => NodeCapabilities;
  readonly detectCapabilities: (
    signal: AbortSignal
  ) => NodeCapabilities | Promise<NodeCapabilities>;
  readonly capabilitiesProvided: boolean;
  readonly stopped: () => boolean;
  readonly setCapabilities: (capabilities: NodeCapabilities) => void;
  /** Reconciles asynchronously detected facts with current state immediately before publish. */
  readonly mergeCapabilities?: (
    detected: NodeCapabilities,
    current: NodeCapabilities
  ) => NodeCapabilities;
  readonly control: NodeControlChannel;
  readonly metrics: NodeMetrics;
  readonly heartbeatMs: number;
  readonly refreshMs: number;
  readonly onRegistered?: () => Promise<void>;
  readonly onConnected?: () => void;
  readonly onHeartbeat?: () => void;
}

/** Owns registration completion, heartbeat and background capability refresh timers. */
export class NodeConnectionLifecycleService {
  private heartbeat: NodeJS.Timeout | undefined;
  private refreshTimer: NodeJS.Timeout | undefined;
  private refresh: AbortController | undefined;

  constructor(private readonly options: NodeConnectionLifecycleServiceOptions) {}

  start(): void {
    this.startCapabilityRefresh();
  }

  startCapabilityRefresh(): void {
    if (this.refreshTimer !== undefined) clearInterval(this.refreshTimer);
    if (!this.options.capabilitiesProvided) void this.refreshCapabilities();
    this.refreshTimer = setInterval(() => void this.refreshCapabilities(), this.options.refreshMs);
  }

  /** Freeze queued probes before shutdown drains sessions, without cutting off heartbeats. */
  stopCapabilityRefresh(): void {
    this.refresh?.abort();
    if (this.refreshTimer !== undefined) clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
  }

  stop(): void {
    this.stopCapabilityRefresh();
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  async register(
    nodeId: string,
    credential: string,
    onConnectionReady: () => void,
    connection = this.options.control.connection()
  ): Promise<void> {
    const config = this.options.config();
    if (config === undefined) return;
    const registered: NodeConfig = {
      serverUrl: config.serverUrl,
      allowedRoots: config.allowedRoots,
      ...(config.dataDirectory === undefined ? {} : { dataDirectory: config.dataDirectory }),
      ...(config.conversationHosting === undefined
        ? {}
        : { conversationHosting: config.conversationHosting }),
      ...(config.directTransfer === undefined ? {} : { directTransfer: config.directTransfer }),
      ...(config.computerUse === undefined ? {} : { computerUse: config.computerUse }),
      nodeId,
      credential
    };
    this.options.setConfig(registered);
    await saveNodeConfig(registered, this.options.configPath);
    await this.options.onRegistered?.();
    // Registration can outlive its socket; its features belong only to that connection.
    if (connection !== undefined) this.connected(connection, onConnectionReady);
  }

  connected(connection?: object, onConnectionReady?: () => void): void {
    if (!this.options.control.ready(this.options.capabilities(), connection)) return;
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
    this.options.control.send('heartbeat', {});
    this.options.onConnected?.();
    this.options.metrics.heartbeatSent();
    this.heartbeat = setInterval(() => {
      this.options.metrics.heartbeatSent();
      this.options.control.send('heartbeat', {});
      this.options.onHeartbeat?.();
    }, this.options.heartbeatMs);
    onConnectionReady?.();
  }

  /** Reconcile live local state without spawning CLI probes or waiting for an active round. */
  publishCapabilities(detected = this.options.capabilities()): void {
    if (this.options.stopped()) return;
    const current = this.options.capabilities();
    const next = this.options.mergeCapabilities?.(detected, current) ?? detected;
    if (JSON.stringify(next) === JSON.stringify(current)) return;
    this.options.setCapabilities(next);
    this.options.control.send('capabilities', next);
  }

  async refreshCapabilities(): Promise<void> {
    if (this.options.stopped() || this.refresh) return;
    const round = new AbortController();
    this.refresh = round;
    try {
      let next: NodeCapabilities;
      try {
        next = await this.options.detectCapabilities(round.signal);
      } catch {
        next = {
          ...this.options.capabilities(),
          codex: { available: false },
          claudeCode: { available: false },
          openCode: { available: false }
        };
      }
      if (!round.signal.aborted) this.publishCapabilities(next);
    } finally {
      // A rejected parallel probe can leave the other lane with queued commands.
      round.abort();
      this.refresh = undefined;
    }
  }
}

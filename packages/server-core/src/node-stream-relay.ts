import { StreamBudget, StreamCredit } from '@myagentroam/protocol/node-stream-flow';
import type { NodeStreamOpen } from '@myagentroam/protocol/node-stream-mux';
import {
  decodeNodeStreamFrame,
  NODE_RELAY_WINDOW_BYTES,
  NODE_STREAM_WINDOW_BYTES,
  nodeStreamCreditCost,
  type NodeStreamFrame
} from '@myagentroam/protocol/node-stream-wire';

type Send = (frame: NodeStreamFrame) => void;
export type NodeStreamAuthorizer = (
  request: NodeStreamOpen,
  signal: AbortSignal
) => Promise<NodeStreamAdmission | { code: string } | undefined>;
export interface NodeStreamAdmission {
  readonly grant: string;
  readonly revoked?: AbortSignal;
  /** Reports a clean duplex FIN or a reset/disconnect code; never carries business data. */
  readonly onEnd?: (code?: string) => void;
}
function direction() {
  return { credit: new StreamCredit(), pending: 0, fin: false };
}
type Direction = ReturnType<typeof direction>;
type Client = {
  send: Send;
  adaptive: boolean;
  expanded: number;
  pressured: boolean;
  uploadPaused: boolean;
  pauseUpload: ((active: boolean) => void) | undefined;
  authorize: NodeStreamAuthorizer;
  streams: Map<number, Route>;
  lastId: number;
};
type Route = {
  client: Client;
  clientId: number;
  nodeId?: number;
  scope: AbortController;
  removeRevocationListener?: () => void;
  onEnd?: NodeStreamAdmission['onEnd'];
  expanded: boolean;
  opened: boolean;
  upload: Direction;
  download: Direction;
};

/** Bridges authenticated client carriers onto one Node carrier. Owns routing and credit validation, not congestion estimates. */
export class NodeStreamRelay {
  readonly #clients = new Set<Client>();
  readonly #nodeStreams = new Map<number, Route>();
  readonly #uploads = new StreamBudget();
  readonly #downloads = new StreamBudget();
  #expanded = 0;
  #nodePressured = false;
  #lastNodeId = 0;
  #streamCount = 0;
  #closed = false;

  constructor(
    private readonly sendToNode: Send,
    private readonly limits: { perClient: number; perNode: number },
    private readonly expansionSlots = 0
  ) {}

  /** Upper bound for one flight across all mapped streams, including pending offers. */
  get flightBytes(): number {
    return (
      this.#nodeStreams.size * NODE_STREAM_WINDOW_BYTES +
      this.#expanded * (NODE_RELAY_WINDOW_BYTES - NODE_STREAM_WINDOW_BYTES)
    );
  }

  setNodePressure(active: boolean) {
    this.#nodePressured = active;
    // Waiting for one more DATA from every client can overflow the shared writer.
    for (const client of this.#clients) this.#syncUpload(client);
    if (!active)
      for (const route of this.#nodeStreams.values())
        flush(route.upload, route.client.send, route.clientId);
  }

  #syncUpload(client: Client) {
    const pause =
      this.#nodePressured &&
      Array.from(client.streams.values()).some((route) => route.opened && !route.upload.fin);
    if (client.uploadPaused === pause) return;
    client.uploadPaused = pause;
    client.pauseUpload?.(pause);
  }

  attachClient(
    send: Send,
    authorize: NodeStreamAuthorizer,
    adaptive = false,
    pauseUpload?: (active: boolean) => void
  ) {
    if (this.#closed) throw new Error('NODE_OFFLINE');
    const client: Client = {
      send,
      authorize,
      adaptive,
      expanded: 0,
      pressured: false,
      uploadPaused: false,
      pauseUpload,
      streams: new Map(),
      lastId: 0
    };
    this.#clients.add(client);
    return {
      setPressure: (active: boolean) => {
        client.pressured = active;
        if (!active)
          for (const route of client.streams.values())
            if (route.nodeId !== undefined) flush(route.download, this.sendToNode, route.nodeId);
      },
      receive: (wire: unknown) => {
        if (this.#clients.has(client)) this.#receiveClient(client, decodeNodeStreamFrame(wire));
      },
      close: () => {
        if (!this.#clients.delete(client)) return;
        for (const route of client.streams.values()) {
          this.#release(route, 'NODE_STREAM_DISCONNECTED');
          if (route.nodeId !== undefined)
            this.sendToNode({
              type: 'RESET',
              streamId: route.nodeId,
              code: 'NODE_STREAM_DISCONNECTED'
            });
        }
      }
    };
  }

  receiveNode(wire: unknown): void {
    if (this.#closed) return;
    const frame = decodeNodeStreamFrame(wire);
    if (frame.type === 'OPEN' || frame.streamId > this.#lastNodeId)
      throw new Error('NODE_STREAM_FRAME_INVALID');
    const route = this.#nodeStreams.get(frame.streamId);
    if (route !== undefined) this.#forward(route, frame, false);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const client of this.#clients) {
      for (const route of client.streams.values()) {
        this.#release(route, 'NODE_STREAM_DISCONNECTED');
        client.send({ type: 'RESET', streamId: route.clientId, code: 'NODE_STREAM_DISCONNECTED' });
      }
    }
    this.#clients.clear();
  }

  #receiveClient(client: Client, frame: NodeStreamFrame): void {
    if (frame.type === 'OPEN') {
      if (frame.relayWindow || frame.streamId <= client.lastId)
        throw new Error('NODE_STREAM_OPEN_INVALID');
      client.lastId = frame.streamId;
      if (
        client.streams.size >= this.limits.perClient ||
        this.#streamCount >= this.limits.perNode
      ) {
        client.send({ type: 'RESET', streamId: frame.streamId, code: 'NODE_STREAM_LIMIT' });
        return;
      }
      const route: Route = {
        client,
        clientId: frame.streamId,
        scope: new AbortController(),
        expanded: false,
        opened: false,
        upload: direction(),
        download: direction()
      };
      client.streams.set(frame.streamId, route);
      this.#streamCount++;
      void this.#open(route, frame);
      return;
    }
    if (frame.streamId > client.lastId) throw new Error('NODE_STREAM_FRAME_INVALID');
    const route = client.streams.get(frame.streamId);
    if (route !== undefined) this.#forward(route, frame, true);
  }

  async #open(route: Route, request: Extract<NodeStreamFrame, { type: 'OPEN' }>): Promise<void> {
    let admission: Awaited<ReturnType<NodeStreamAuthorizer>>;
    try {
      admission = await route.client.authorize(
        { kind: request.kind, grant: request.grant },
        route.scope.signal
      );
    } catch {
      // The client never receives authorizer internals.
      admission = { code: 'NODE_STREAM_UNAVAILABLE' };
    }
    if (route.scope.signal.aborted) return;
    if (admission !== undefined && 'code' in admission) return this.#reset(route, admission.code);
    if (admission === undefined || admission.revoked?.aborted)
      return this.#reset(route, 'RESOURCE_DENIED');
    if (this.#lastNodeId === 0xffffffff) return this.#reset(route, 'NODE_STREAM_LIMIT');
    route.nodeId = ++this.#lastNodeId;
    if (admission.onEnd !== undefined) route.onEnd = admission.onEnd;
    this.#nodeStreams.set(route.nodeId, route);
    const revoked = admission.revoked;
    if (revoked !== undefined) {
      const reset = () => this.#reset(route, 'RESOURCE_DENIED');
      revoked.addEventListener('abort', reset, { once: true });
      route.removeRevocationListener = () => revoked.removeEventListener('abort', reset);
    }
    // Reserve both directions before offering expansion: independent clients cannot see each other's usage.
    // One client can burst 24 base windows (6 MiB). Two upgrades leave 512 KiB for framing.
    route.expanded =
      route.client.adaptive && route.client.expanded < 2 && this.#expanded < this.expansionSlots;
    if (route.expanded) {
      this.#expanded++;
      route.client.expanded++;
    }
    this.sendToNode({
      type: 'OPEN',
      kind: request.kind,
      streamId: route.nodeId,
      grant: admission.grant,
      ...(route.expanded ? { relayWindow: NODE_RELAY_WINDOW_BYTES } : {})
    });
  }

  #forward(route: Route, frame: Exclude<NodeStreamFrame, { type: 'OPEN' }>, fromClient: boolean) {
    const invalid = () => this.#reset(route, 'NODE_STREAM_STATE_INVALID');
    if (frame.type === 'OPENED') {
      if (fromClient || route.opened || frame.adaptive || (frame.relayWindow && !route.expanded))
        return invalid();
      route.opened = true;
      if (this.#nodePressured) this.#syncUpload(route.client);
      if (frame.relayWindow) {
        route.upload.credit.enable(this.#uploads, 'receive', frame.relayWindow);
        route.download.credit.enable(this.#downloads, 'receive', frame.relayWindow);
      } else this.#releaseExpansion(route);
    } else if (frame.type !== 'RESET' && !route.opened) return invalid();

    if (frame.type === 'WINDOW') {
      const opposite = fromClient ? route.download : route.upload;
      const pressured = fromClient ? route.client.pressured : this.#nodePressured;
      if (pressured) {
        opposite.pending += frame.bytes;
        if (opposite.pending > opposite.credit.outstanding) return invalid();
        return;
      }
      if (!opposite.credit.refund(frame.bytes)) return invalid();
    }
    if (frame.type === 'DATA' || frame.type === 'FIN') {
      const flow = fromClient ? route.upload : route.download;
      if (flow.fin) return invalid();
      if (frame.type === 'FIN') {
        flow.fin = true;
        if (fromClient && this.#nodePressured) this.#syncUpload(route.client);
      } else if (!flow.credit.charge(nodeStreamCreditCost(frame.bytes.length))) return invalid();
    }
    if (frame.type === 'RESET')
      this.#release(route, fromClient ? 'NODE_STREAM_CANCELLED' : frame.code);
    else if (route.upload.fin && route.download.fin) this.#release(route);
    if (fromClient) {
      if (route.nodeId !== undefined) this.sendToNode({ ...frame, streamId: route.nodeId });
    } else {
      route.client.send({ ...frame, streamId: route.clientId });
    }
  }

  #reset(route: Route, code: string): void {
    this.#release(route, code);
    route.client.send({ type: 'RESET', streamId: route.clientId, code });
    if (route.nodeId !== undefined)
      this.sendToNode({ type: 'RESET', streamId: route.nodeId, code });
  }

  #releaseExpansion(route: Route) {
    if (!route.expanded) return;
    route.expanded = false;
    route.client.expanded--;
    this.#expanded--;
  }

  #release(route: Route, code?: string): void {
    route.client.streams.delete(route.clientId);
    if (this.#nodePressured) this.#syncUpload(route.client);
    if (route.nodeId !== undefined) this.#nodeStreams.delete(route.nodeId);
    this.#streamCount--;
    this.#releaseExpansion(route);
    route.upload.credit.release();
    route.download.credit.release();
    // Authorization owners can abort their own signal synchronously during stream cleanup.
    route.removeRevocationListener?.();
    route.scope.abort();
    route.onEnd?.(code);
  }
}

// Withhold only consumer feedback, never body frames or the reverse direction.
function flush(direction: Direction, send: Send, streamId: number) {
  while (direction.pending > 0) {
    const bytes = Math.min(direction.pending, NODE_STREAM_WINDOW_BYTES);
    direction.pending -= bytes;
    direction.credit.refund(bytes);
    send({ type: 'WINDOW', streamId, bytes });
  }
}

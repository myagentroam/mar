import type { NodeConnectionPath } from './node-connection.js';
import type { NodeStream } from './node-stream.js';
import { NodeStreamMux, type NodeStreamHandler, type NodeStreamOpen } from './node-stream-mux.js';

export const NODE_STREAM_CHANNEL_LABEL = 'mar-node-stream';

// The opener offers this via DCEP. Only a matching OPENED enables expanded credit.
export const NODE_STREAM_RTC_PROTOCOL = 'mar-window-v1';
const highWater = 512 * 1024;

export type NodeStreamCarrier = {
  readonly adaptive?: boolean | 'relay';
  send(bytes: Uint8Array<ArrayBuffer>, signal?: AbortSignal, submitted?: () => void): Promise<void>;
  close(): void;
  onMessage(receive: (bytes: unknown) => void): void;
  onClose(disconnect: () => void): void;
};

/** ICE detects silent peer loss even if signaling stays up. Retire all streams together. */
export function bindNodePeerState(
  peer: Pick<RTCPeerConnection, 'connectionState' | 'onconnectionstatechange'>,
  connected: () => void,
  disconnected: () => void
): void {
  peer.onconnectionstatechange = () => {
    switch (peer.connectionState) {
      case 'connected':
        connected();
        break;
      case 'disconnected':
      case 'failed':
      case 'closed':
        peer.onconnectionstatechange = null;
        disconnected();
    }
  };
}

/** WebRTC adapter shared by the browser and the Node's RTC implementation. */
export function rtcNodeStreamCarrier(channel: RTCDataChannel): NodeStreamCarrier {
  channel.binaryType = 'arraybuffer';
  channel.bufferedAmountLowThreshold = highWater / 4;
  const waiting = new Set<() => boolean>();
  // Local teardown is final even when the RTC close event arrives later.
  const lifetime = new AbortController();
  const wake = () => {
    // Submit in arrival order before a new OPEN can overtake a resumed one.
    for (const resume of waiting) if (!resume()) break;
  };
  const stop = () => {
    lifetime.abort();
    wake();
  };
  const close = () => {
    stop();
    channel.close();
  };
  channel.addEventListener('bufferedamountlow', wake);
  channel.addEventListener('close', stop, { once: true });
  channel.addEventListener('error', close, { once: true });
  return {
    adaptive: channel.protocol === NODE_STREAM_RTC_PROTOCOL,
    async send(bytes, signal, submitted) {
      signal?.throwIfAborted();
      if (lifetime.signal.aborted) throw new Error('NODE_STREAM_DISCONNECTED');
      const fits = () => channel.bufferedAmount + bytes.length <= highWater;
      const submit = () => {
        channel.send(bytes);
        submitted?.();
      };
      if (!waiting.size && fits()) return submit();
      return new Promise<void>((resolve, reject) => {
        const resume = () => {
          if (!lifetime.signal.aborted && !signal?.aborted && !fits()) return false;
          waiting.delete(resume);
          signal?.removeEventListener('abort', resume);
          try {
            signal?.throwIfAborted();
            if (lifetime.signal.aborted) throw new Error('NODE_STREAM_DISCONNECTED');
            submit();
            resolve();
          } catch (error) {
            reject(error);
          }
          return true;
        };
        waiting.add(resume);
        signal?.addEventListener('abort', resume, { once: true });
      });
    },
    close,
    onMessage: (receive) => channel.addEventListener('message', (event) => receive(event.data)),
    onClose: (disconnect) => lifetime.signal.addEventListener('abort', disconnect, { once: true })
  };
}

/** Bind one carrier to the common byte-stream protocol. Handshake and authorization stay outside. */
export function bindNodeStreamPath(input: {
  carrier: Pick<NodeStreamCarrier, 'send' | 'close' | 'adaptive'>;
  disconnectOnOpenTimeout?: boolean;
  maxStreams: number;
  accept?(request: NodeStreamOpen, signal: AbortSignal): Promise<NodeStreamHandler | undefined>;
}) {
  const { carrier, accept } = input;
  const mux = new NodeStreamMux({
    maxStreams: input.maxStreams,
    adaptive: carrier.adaptive ?? false,
    ...(input.disconnectOnOpenTimeout && { onOpenTimeout: () => close() }),
    send: async (bytes, signal, submitted) => {
      try {
        await carrier.send(bytes, signal, submitted);
      } catch (error) {
        if (!signal?.aborted) close();
        throw error;
      }
    },
    ...(accept === undefined ? {} : { accept })
  });
  const close = () => {
    if (mux.closed) return;
    mux.disconnect();
    carrier.close();
  };
  const path: NodeConnectionPath<NodeStreamOpen, NodeStream> = {
    get closed() {
      return mux.closed;
    },
    close,
    openStream: (request, signal) => mux.openStream(request, signal)
  };
  return {
    path,
    receive(bytes: unknown): void {
      try {
        mux.receive(bytes);
      } catch {
        close();
      }
    },
    disconnect: () => mux.disconnect()
  };
}

/** ICE is already admitted by its authenticated Peer; its ordered channel has no Relay handshake. */
export function bindNodeDirectPath(input: {
  carrier: NodeStreamCarrier;
  maxStreams: number;
  accept?(request: NodeStreamOpen, signal: AbortSignal): Promise<NodeStreamHandler | undefined>;
}): NodeConnectionPath<NodeStreamOpen, NodeStream> {
  const endpoint = bindNodeStreamPath({ ...input, disconnectOnOpenTimeout: true });
  input.carrier.onClose(endpoint.disconnect);
  input.carrier.onMessage(endpoint.receive);
  return endpoint.path;
}

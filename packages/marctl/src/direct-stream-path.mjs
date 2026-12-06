import {
  bindNodeDirectPath,
  NODE_STREAM_CHANNEL_LABEL
} from '@myagentroam/protocol/node-stream-path';
import { DirectFallbackError } from './direct-errors.mjs';

/** Owns the ordered native channel; the Direct connection owns its peer. */
export function bindDirectStreamPath(peer, closePeer) {
  const channel = peer.createDataChannel(NODE_STREAM_CHANNEL_LABEL, { unordered: false });
  const ready = Promise.withResolvers();
  let onClose;
  let closed = false;
  const disconnect = () => {
    if (closed) return false;
    closed = true;
    ready.reject(new DirectFallbackError('DIRECT_STREAM_CHANNEL_CLOSED'));
    onClose?.();
    return true;
  };
  const close = () => {
    if (!disconnect()) return;
    channel.close();
    closePeer();
  };
  const path = bindNodeDirectPath({
    maxStreams: 10,
    carrier: {
      async send(bytes) {
        if (!channel.isOpen()) throw new Error('NODE_STREAM_DISCONNECTED');
        // A false result may mean queued, not failed. Stream credits bound the queue.
        channel.sendMessageBinary(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      },
      close,
      onMessage: (receive) => channel.onMessage(receive),
      onClose: (receive) => {
        onClose = receive;
      }
    }
  });
  channel.onClosed(() => {
    if (disconnect()) closePeer();
  });
  channel.onError(close);
  channel.onOpen(ready.resolve);
  if (channel.isOpen()) ready.resolve();
  return { path, ready: ready.promise };
}

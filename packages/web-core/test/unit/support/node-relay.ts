import { vi } from 'vitest';
import {
  decodeNodeStreamFrame,
  encodeNodeStreamFrame
} from '@myagentroam/protocol/node-stream-wire';

// Leave streams open for lifecycle tests, or complete a download with the supplied bytes.
export function stubNodeRelay(payload?: Uint8Array) {
  const sockets: RelaySocket[] = [];
  class RelaySocket extends EventTarget {
    static readonly OPEN = 1;
    readyState = RelaySocket.OPEN;
    readonly opened: string[] = [];
    readonly kinds: string[] = [];

    constructor(readonly url: URL) {
      super();
      sockets.push(this);
    }

    inbound(bytes: Uint8Array) {
      this.dispatchEvent(new MessageEvent('message', { data: bytes }));
    }

    send(bytes: Uint8Array) {
      const frame = decodeNodeStreamFrame(bytes);
      if (frame.type !== 'OPEN') return;
      this.opened.push(frame.grant);
      this.kinds.push(frame.kind);
      const { streamId } = frame;
      this.inbound(encodeNodeStreamFrame({ type: 'OPENED', streamId }));
      if (payload) {
        this.inbound(encodeNodeStreamFrame({ type: 'DATA', streamId, bytes: payload }));
        this.inbound(encodeNodeStreamFrame({ type: 'FIN', streamId }));
      }
    }

    close(code = 1000) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code }));
    }
  }
  vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
  vi.stubGlobal('WebSocket', RelaySocket);
  return sockets;
}

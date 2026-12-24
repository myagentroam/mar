import {
  BROWSER_RFB_SCROLL_WINDOW,
  BrowserFrameReceiver,
  type BrowserFrame
} from '@myagentroam/protocol';
import { createVncClient, type VncClient } from './vnc-client.js';

export type BrowserDrawnView = {
  viewVersion: number;
  width: number;
  height: number;
  raster: { width: number; height: number };
};

// noVNC flushes SetEncodings as a single message. Older MAR peers ignore
// unknown encodings; never rewrite a partial or unrelated RFB message.
function advertiseWindow(bytes: Uint8Array): Uint8Array {
  if (bytes[0] !== 2 || bytes.length < 4) return bytes;
  const count = new DataView(bytes.buffer, bytes.byteOffset).getUint16(2);
  if (bytes.length !== 4 + 4 * count || count >= 64) return bytes;
  const result = new Uint8Array(bytes.length + 4);
  result.set(bytes);
  const header = new DataView(result.buffer);
  header.setUint16(2, count + 1);
  header.setInt32(bytes.length, BROWSER_RFB_SCROLL_WINDOW);
  return result;
}

/** Bridges only RFB display traffic. Browser input stays on the MAR control path. */
export class BrowserViewport {
  private readonly channel;
  private readonly decoder: VncClient;
  private readonly target = document.createElement('div');
  private readonly assembler = new BrowserFrameReceiver();
  private readonly context: CanvasRenderingContext2D;
  private version: number | undefined;
  private activeId: string | undefined;
  private pending: { remaining: number; complete: () => void } | undefined;
  private closed = false;
  private painting: Promise<unknown> | undefined;
  private depth = 0;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    send: (data: string) => void,
    ended: () => void
  ) {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Browser canvas unavailable');
    this.context = context;
    this.channel = {
      protocol: '',
      binaryType: 'arraybuffer' as const,
      readyState: 'open' as 'open' | 'closed',
      onopen: null as ((event: Event) => void) | null,
      onclose: null as ((event: Event) => void) | null,
      onerror: null as ((event: Event) => void) | null,
      onmessage: null as ((event: MessageEvent) => void) | null,
      send: (bytes: Uint8Array) => send(btoa(String.fromCharCode(...advertiseWindow(bytes)))),
      close() {
        this.readyState = 'closed';
        this.onclose?.(new Event('close'));
      }
    };
    this.decoder = createVncClient(this.target, this.channel, {
      allowedEncodings: [0, 1, 7, -223, -26]
    });
    this.decoder.onUpdate(() => {
      const pending = this.pending;
      if (pending && --pending.remaining === 0) pending.complete();
    });
    this.decoder.onDisconnect(ended);
  }

  handshake(data: string): void {
    this.channel.onmessage?.(
      new MessageEvent('message', {
        data: Uint8Array.from(atob(data), (c) => c.charCodeAt(0)).buffer
      })
    );
  }

  setView(version: number, activeId?: string): void {
    if (this.activeId !== activeId)
      this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.activeId = activeId;
    this.version = version;
  }

  async receive(
    bytes: Uint8Array
  ): Promise<{ sequence: number; viewport?: BrowserDrawnView } | undefined> {
    if (this.closed) return;
    const frame = this.assembler.push(bytes);
    if (!frame) return;
    if (this.depth >= 2) throw new Error('Browser frame exceeded credit');
    // Decode against the previous flip, never against a partially drawn frame.
    // Only pixels wait here; snapshots and controls still take effect immediately.
    this.depth++;
    const draw = this.painting ? this.painting.then(() => this.paint(frame)) : this.paint(frame);
    this.painting = draw;
    try {
      return await draw;
    } finally {
      this.depth--;
      if (this.painting === draw) this.painting = undefined;
    }
  }

  private async paint(frame: BrowserFrame & { data: Uint8Array<ArrayBuffer> }) {
    if (this.closed) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    // A resize is encoded as a DesktopSize-only update followed by pixels.
    // Wait for both flips so size changes cannot acknowledge blank pixels.
    this.pending = {
      remaining: frame.key ? 2 : 1,
      complete: resolve
    };
    try {
      this.channel.onmessage?.(new MessageEvent('message', { data: frame.data.buffer }));
      await promise;
      // A decoder update can finish before the attachment closes in the same turn.
      if (this.closed) return;
      if (frame.viewVersion !== this.version) return { sequence: frame.sequence };
      const image = this.target.querySelector('canvas');
      if (!image?.width || !image.height) throw new Error('Browser framebuffer missing');
      if (this.canvas.width !== image.width || this.canvas.height !== image.height) {
        this.canvas.width = image.width;
        this.canvas.height = image.height;
      }
      this.context.drawImage(image, 0, 0);
      return {
        sequence: frame.sequence,
        viewport: {
          viewVersion: frame.viewVersion,
          width: frame.width,
          height: frame.height,
          raster: { width: image.width, height: image.height }
        }
      };
    } finally {
      this.pending = undefined;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pending?.complete();
    this.decoder.disconnect();
    this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }
}

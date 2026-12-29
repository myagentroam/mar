import RFB from '@novnc/novnc';

/** Byte channel handed off by the feature; noVNC is its only reader and closer. */
export interface VncClientChannel {
  readonly protocol: string;
  readonly readyState: 'open' | 'closed';
  binaryType: BinaryType;
  onopen: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent<ArrayBuffer>) => void) | null;
  send(bytes: Uint8Array<ArrayBuffer>): void;
  close(): void;
}

export type VncKey = { readonly keysym: number; readonly code: string };

export type VncClient = ReturnType<typeof createVncClient>;

/** Owns the patched noVNC integration, not attachment, frame credit or input authorization. */
export function createVncClient(
  target: HTMLElement,
  channel: VncClientChannel,
  options: { readonly allowedEncodings: readonly number[]; readonly scaleViewport?: boolean }
) {
  const rfb = new RFB(target, channel, {
    manualClipboard: true,
    requestDrivenUpdates: true,
    allowedEncodings: options.allowedEncodings
  });
  // This is a local input switch, not an authorization boundary.
  rfb.viewOnly = true;
  if (options.scaleViewport !== undefined) rfb.scaleViewport = options.scaleViewport;

  function listenOnce(type: 'firstframe' | 'disconnect', listener: () => void): void {
    // noVNC's event mixin ignores DOM listener options such as `once`.
    const handle = () => {
      rfb.removeEventListener(type, handle);
      listener();
    };
    rfb.addEventListener(type, handle);
  }

  return {
    // An update can finish without new pixels, e.g. a DesktopSize-only update.
    onUpdate(listener: () => void): () => void {
      rfb.addEventListener('frame', listener);
      return () => rfb.removeEventListener('frame', listener);
    },
    // Neither the RFB handshake nor an update with only metadata establishes a first picture.
    onFirstPixels(listener: () => void): void {
      listenOnce('firstframe', listener);
    },
    onDisconnect(listener: () => void): void {
      listenOnce('disconnect', listener);
    },
    setViewOnly(viewOnly: boolean): void {
      rfb.viewOnly = viewOnly;
    },
    setQuality(level: number): void {
      rfb.qualityLevel = level;
    },
    pasteText(text: string): void {
      rfb.clipboardPasteFrom(text);
    },
    sendText(text: string): boolean {
      return rfb.sendText(text);
    },
    sendKeys(keys: readonly VncKey[]): void {
      // A failed key-up must not skip the remaining releases or mask the first failure.
      let pressed = 0;
      const failures: unknown[] = [];
      try {
        for (const key of keys) {
          rfb.sendKey(key.keysym, key.code, true);
          pressed++;
        }
      } catch (error) {
        failures.push(error);
      }
      while (pressed > 0) {
        const key = keys[--pressed]!;
        try {
          rfb.sendKey(key.keysym, key.code, false);
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length) throw failures[0];
    },
    disconnect(): void {
      rfb.disconnect();
    }
  };
}

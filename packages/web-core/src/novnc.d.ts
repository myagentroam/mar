declare module '@novnc/novnc' {
  export default class RFB {
    constructor(
      target: HTMLElement,
      channel: unknown,
      options: {
        manualClipboard: boolean;
        requestDrivenUpdates: boolean;
        allowedEncodings: readonly number[];
      }
    );
    viewOnly: boolean;
    qualityLevel: number;
    sendText(text: string): boolean;
    sendKey(keysym: number, code: string, down?: boolean): void;
    scaleViewport: boolean;
    addEventListener(type: string, listener: (event: Event) => void): void;
    removeEventListener(type: string, listener: (event: Event) => void): void;
    dispatchEvent(event: Event): boolean;
    disconnect(): void;
    clipboardPasteFrom(text: string): void;
  }
}

import { beforeEach, expect, it, vi } from 'vitest';
import { createVncClient, type VncClientChannel } from '../../src/service/vnc-client.js';

const constructor = vi.hoisted(() =>
  vi.fn<(target: HTMLElement, channel: unknown, options: unknown) => void>()
);
const sendKey = vi.fn<(keysym: number, code: string, down: boolean) => void>();
const backends: Array<EventTarget & { viewOnly: boolean; scaleViewport: boolean }> = [];

vi.mock('@novnc/novnc', () => ({
  default: class extends EventTarget {
    sendKey = sendKey;
    viewOnly = false;
    scaleViewport = false;

    constructor(target: HTMLElement, channel: unknown, options: unknown) {
      super();
      constructor(target, channel, options);
      backends.push(this);
    }

    // noVNC's event mixin does not forward DOM listener options.
    override addEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
      super.addEventListener(type, listener);
    }
  }
}));

const target = {} as HTMLElement;
const channel: VncClientChannel = {
  protocol: '',
  binaryType: 'arraybuffer',
  readyState: 'open',
  onopen: null,
  onclose: null,
  onerror: null,
  onmessage: null,
  send() {},
  close() {}
};

beforeEach(() => {
  constructor.mockClear();
  sendKey.mockReset();
  backends.length = 0;
});

it('starts in view-only mode with automatic clipboard and continuous updates disabled', () => {
  const client = createVncClient(target, channel, {
    allowedEncodings: [0, 7],
    scaleViewport: true
  });
  const backend = backends[0]!;
  expect(constructor).toHaveBeenCalledExactlyOnceWith(target, channel, {
    allowedEncodings: [0, 7],
    manualClipboard: true,
    requestDrivenUpdates: true
  });
  expect(backend.viewOnly).toBe(true);
  expect(backend.scaleViewport).toBe(true);
  client.setViewOnly(false);
  expect(backend.viewOnly).toBe(false);
});

it('distinguishes update completion, first painted pixels and disconnection', () => {
  const client = createVncClient(target, channel, { allowedEncodings: [0] });
  const backend = backends[0]!;
  const onUpdate = vi.fn();
  const onFirstPixels = vi.fn();
  const onDisconnect = vi.fn();
  const unsubscribe = client.onUpdate(onUpdate);
  client.onFirstPixels(onFirstPixels);
  client.onDisconnect(onDisconnect);

  backend.dispatchEvent(new Event('connect'));
  backend.dispatchEvent(new Event('frame'));
  expect(onUpdate).toHaveBeenCalledOnce();
  expect(onFirstPixels).not.toHaveBeenCalled();

  backend.dispatchEvent(new Event('firstframe'));
  backend.dispatchEvent(new Event('firstframe'));
  expect(onFirstPixels).toHaveBeenCalledOnce();
  unsubscribe();
  backend.dispatchEvent(new Event('frame'));
  expect(onUpdate).toHaveBeenCalledOnce();
  expect(onDisconnect).not.toHaveBeenCalled();
  backend.dispatchEvent(new Event('disconnect'));
  backend.dispatchEvent(new Event('disconnect'));
  expect(onDisconnect).toHaveBeenCalledOnce();
});

it.each([true, false])('still releases modifiers if the main key fails (down=%s)', (down) => {
  const client = createVncClient(target, channel, { allowedEncodings: [0] });
  client.setViewOnly(false);
  const failure = new Error('key write failed');
  sendKey.mockImplementation((_sym, code, pressed) => {
    if (code === 'Escape' && pressed === down) throw failure;
    if (code === 'ShiftLeft' && !pressed) throw new Error('secondary failure');
  });
  expect(() =>
    client.sendKeys([
      { keysym: 0xffe3, code: 'ControlLeft' },
      { keysym: 0xffe1, code: 'ShiftLeft' },
      { keysym: 0xff1b, code: 'Escape' }
    ])
  ).toThrow(failure);
  expect(sendKey.mock.calls.slice(-2)).toEqual([
    [0xffe1, 'ShiftLeft', false],
    [0xffe3, 'ControlLeft', false]
  ]);
});

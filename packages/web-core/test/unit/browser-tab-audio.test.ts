import { it, expect, vi, afterEach } from 'vitest';
import { createBrowserTabAudio } from '../../src/service/browser-tab-audio.js';

const { free, decodeFrame, ready } = vi.hoisted(() => ({
  free: vi.fn(),
  decodeFrame: vi.fn(() => ({
    samplesDecoded: 960,
    sampleRate: 48000,
    errors: [],
    channelData: [new Float32Array(960)]
  })),
  ready: vi.fn(async () => {})
}));
vi.mock('opus-decoder', () => ({
  OpusDecoder: class {
    ready = ready();
    free = free;
    decodeFrame = decodeFrame;
  }
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fixture(initialState = 'running') {
  let suspend!: () => void;
  vi.useFakeTimers();
  const onMuted = vi.fn();
  const start = vi.fn(),
    stop = vi.fn(),
    close = vi.fn(async () => {});
  vi.stubGlobal(
    'AudioContext',
    class {
      state = initialState;
      constructor() {
        suspend = () => {
          this.state = 'suspended';
          this.onstatechange?.();
        };
      }
      currentTime = 0;
      onstatechange?: () => void;
      async resume() {
        this.state = 'running';
        this.onstatechange?.();
      }
      createBuffer() {
        return { getChannelData: () => new Float32Array(960), duration: 960 / 48000 };
      }
      createBufferSource() {
        return { connect: vi.fn(), start, stop };
      }
      close = close;
    }
  );
  return {
    start,
    stop,
    close,
    suspend: () => suspend(),
    mixer: createBrowserTabAudio(onMuted),
    onMuted,
    packet: Uint8Array.of(248, 255, 254)
  };
}

it('waits for a gesture, bounds queued audio and stops only the muted or closed tab', async () => {
  const { start, stop, close, mixer, packet, onMuted } = fixture('suspended');
  mixer.receive('first', packet);
  expect(mixer.action('first')).toBe('playTab');
  expect(start).not.toHaveBeenCalled();
  mixer.toggle('first');
  expect(mixer.action('first')).toBe('muteTab');
  mixer.receive('first', packet);
  await vi.dynamicImportSettled();
  for (let i = 0; i < 50; i++) mixer.receive('first', packet);
  expect(decodeFrame).toHaveBeenCalledTimes(50);
  expect(start).toHaveBeenCalledTimes(8);
  mixer.receive('second', packet);
  await vi.dynamicImportSettled();
  mixer.receive('second', packet);
  mixer.toggle('first');
  mixer.receive('first', packet);
  expect(start).toHaveBeenCalledTimes(9);
  expect(stop).toHaveBeenCalledTimes(8);
  expect(onMuted).toHaveBeenCalledWith(['first']);
  expect(mixer.action('first')).toBe('unmuteTab');
  expect(mixer.action('second')).toBe('muteTab');
  mixer.retain([{ id: 'first' }]);
  expect(stop).toHaveBeenCalledTimes(9);
  expect(mixer.action('second')).toBeUndefined();
  mixer.toggle('first');
  mixer.receive('first', packet);
  await vi.dynamicImportSettled();
  mixer.receive('first', packet);
  expect(onMuted).toHaveBeenLastCalledWith([]);
  expect(start).toHaveBeenCalledTimes(10);
  vi.advanceTimersByTime(1500);
  expect(mixer.action('first')).toBeUndefined();
  mixer.close();
  expect(close).toHaveBeenCalledOnce();
  expect(free).toHaveBeenCalledTimes(3);
});

it('discards queued sound when playback is suspended and resumes from live audio', async () => {
  const { mixer, packet, stop, start, suspend } = fixture();
  mixer.receive('tab', packet);
  await vi.dynamicImportSettled();
  mixer.receive('tab', packet);
  suspend();
  expect(stop).toHaveBeenCalledOnce();
  expect(mixer.action('tab')).toBe('playTab');
  mixer.toggle('tab');
  mixer.receive('tab', packet);
  await vi.dynamicImportSettled();
  mixer.receive('tab', packet);
  expect(start.mock.calls[1]).toEqual(start.mock.calls[0]);
  mixer.close();
});

it('isolates a local playback failure and retries on the next block', async () => {
  const { mixer, packet, stop, start } = fixture();
  start.mockImplementationOnce(() => {
    throw new Error('audio output interrupted');
  });
  mixer.receive('tab', packet);
  await vi.dynamicImportSettled();
  expect(() => mixer.receive('tab', packet)).not.toThrow();
  mixer.receive('tab', packet);
  await vi.dynamicImportSettled();
  mixer.receive('tab', packet);
  expect(start).toHaveBeenCalledTimes(2);
  mixer.close();
  expect(stop).toHaveBeenCalledOnce();
});

it('frees a decoder that finishes loading after reconnect without playing stale packets', async () => {
  const { mixer, packet, start } = fixture();
  const pending = Promise.withResolvers<void>();
  ready.mockReturnValueOnce(pending.promise);
  mixer.receive('tab', packet);
  await vi.dynamicImportSettled();
  mixer.close();
  mixer.receive('tab', packet);
  await vi.dynamicImportSettled();
  pending.resolve();
  await pending.promise;
  expect(free).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  mixer.receive('tab', packet);
  expect(start).toHaveBeenCalledOnce();
  mixer.close();
  expect(free).toHaveBeenCalledTimes(2);
});

it('bounds initialization retries during continuous sound and recovers on live packets', async () => {
  const { mixer, packet, start } = fixture();
  ready.mockRejectedValueOnce(new Error('decoder unavailable'));
  mixer.receive('tab', packet);
  await vi.dynamicImportSettled();
  for (let i = 0; i < 4; i++) {
    vi.advanceTimersByTime(20);
    mixer.receive('tab', packet);
    await vi.dynamicImportSettled();
  }
  expect(ready).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1000);
  mixer.receive('tab', packet);
  await vi.dynamicImportSettled();
  expect(start).not.toHaveBeenCalled();
  mixer.receive('tab', packet);
  expect(start).toHaveBeenCalledOnce();
  mixer.close();
});

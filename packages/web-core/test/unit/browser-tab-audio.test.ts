import { it, expect, vi, afterEach } from 'vitest';
import { createBrowserTabAudio } from '../../src/service/browser-tab-audio.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fixture(initialState = 'running') {
  let suspend!: () => void;
  vi.useFakeTimers();
  const decodedClose = vi.fn(),
    onMuted = vi.fn();
  vi.stubGlobal('EncodedAudioChunk', class {});
  vi.stubGlobal(
    'AudioDecoder',
    class {
      state = 'configured';
      decodeQueueSize = 0;
      constructor(private callbacks: { output: (value: unknown) => void }) {}
      configure() {}
      close() {
        this.state = 'closed';
      }
      decode() {
        this.callbacks.output({
          sampleRate: 48000,
          numberOfFrames: 960,
          copyTo: vi.fn(),
          close: decodedClose
        });
      }
    }
  );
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
    decodedClose,
    packet: Uint8Array.of(248, 255, 254)
  };
}

it('waits for a gesture, bounds queued audio and stops only the muted or closed tab', () => {
  const { start, stop, close, mixer, packet, onMuted, decodedClose } = fixture('suspended');
  mixer.receive('first', packet);
  expect(mixer.action('first')).toBe('playTab');
  expect(start).not.toHaveBeenCalled();
  mixer.toggle('first');
  expect(mixer.action('first')).toBe('muteTab');
  for (let i = 0; i < 50; i++) mixer.receive('first', packet);
  expect(decodedClose).toHaveBeenCalledTimes(50);
  expect(start).toHaveBeenCalledTimes(8);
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
  expect(onMuted).toHaveBeenLastCalledWith([]);
  expect(start).toHaveBeenCalledTimes(10);
  vi.advanceTimersByTime(1500);
  expect(mixer.action('first')).toBeUndefined();
  mixer.close();
  expect(close).toHaveBeenCalledOnce();
});

it('discards queued sound when playback is suspended and resumes from live audio', () => {
  const { mixer, packet, stop, start, suspend } = fixture();
  mixer.receive('tab', packet);
  suspend();
  expect(stop).toHaveBeenCalledOnce();
  expect(mixer.action('tab')).toBe('playTab');
  mixer.toggle('tab');
  mixer.receive('tab', packet);
  expect(start.mock.calls[1]).toEqual(start.mock.calls[0]);
  mixer.close();
});

it('isolates a local playback failure and retries on the next block', () => {
  const { mixer, packet, stop, start } = fixture();
  start.mockImplementationOnce(() => {
    throw new Error('audio output interrupted');
  });
  expect(() => mixer.receive('tab', packet)).not.toThrow();
  mixer.receive('tab', packet);
  expect(start).toHaveBeenCalledTimes(2);
  mixer.close();
  expect(stop).toHaveBeenCalledOnce();
});

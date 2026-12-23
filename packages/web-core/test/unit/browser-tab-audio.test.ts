import { it, expect, vi, afterEach } from 'vitest';
import { createBrowserTabAudio } from '../../src/service/browser-tab-audio.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fixture(initialState = 'running') {
  let suspend!: () => void;
  vi.useFakeTimers();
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
        return { getChannelData: () => new Float32Array(1024), duration: 1024 / 24000 };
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
    mixer: createBrowserTabAudio(),
    pcm: Buffer.alloc(2048, 1).toString('base64')
  };
}

it('waits for a gesture, bounds queued audio and stops only the muted or closed tab', () => {
  const { start, stop, close, mixer, pcm } = fixture('suspended');
  mixer.receive('first', pcm);
  expect(mixer.action('first')).toBe('playTab');
  expect(start).not.toHaveBeenCalled();
  mixer.toggle('first');
  expect(mixer.action('first')).toBe('muteTab');
  for (let i = 0; i < 50; i++) mixer.receive('first', pcm);
  expect(start).toHaveBeenCalledTimes(4);
  mixer.receive('second', pcm);
  mixer.toggle('first');
  mixer.receive('first', pcm);
  expect(start).toHaveBeenCalledTimes(5);
  expect(stop).toHaveBeenCalledTimes(4);
  expect(mixer.action('first')).toBe('unmuteTab');
  expect(mixer.action('second')).toBe('muteTab');
  mixer.retain([{ id: 'first' }]);
  expect(stop).toHaveBeenCalledTimes(5);
  expect(mixer.action('second')).toBeUndefined();
  mixer.toggle('first');
  mixer.receive('first', pcm);
  expect(start).toHaveBeenCalledTimes(6);
  vi.advanceTimersByTime(1500);
  expect(mixer.action('first')).toBeUndefined();
  mixer.close();
  expect(close).toHaveBeenCalledOnce();
});

it('discards queued sound when playback is suspended and resumes from live audio', () => {
  const { mixer, pcm, stop, start, suspend } = fixture();
  mixer.receive('tab', pcm);
  suspend();
  expect(stop).toHaveBeenCalledOnce();
  expect(mixer.action('tab')).toBe('playTab');
  mixer.toggle('tab');
  mixer.receive('tab', pcm);
  expect(start.mock.calls[1]).toEqual(start.mock.calls[0]);
  mixer.close();
});

it('isolates a local playback failure and retries on the next block', () => {
  const { mixer, pcm, stop, start } = fixture();
  start.mockImplementationOnce(() => {
    throw new Error('audio output interrupted');
  });
  expect(() => mixer.receive('tab', pcm)).not.toThrow();
  mixer.receive('tab', pcm);
  expect(start).toHaveBeenCalledTimes(2);
  mixer.close();
  expect(stop).toHaveBeenCalledOnce();
});

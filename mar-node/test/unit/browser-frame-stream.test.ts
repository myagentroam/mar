import { constants, inflateSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import {
  BROWSER_FRAME_MAX_BYTES,
  BROWSER_RFB_SCROLL_WINDOW,
  BrowserFrameReceiver,
  type BrowserFrame
} from '@myagentroam/protocol';
import * as vnc from '@myagentroam/browser-vnc';
import { BrowserVncStream } from '../../src/browser/browser-vnc-stream.js';

const request = Buffer.of(3, 1, 0, 0, 0, 0, 0, 64, 0, 80);
const streams: BrowserVncStream[] = [];
const capture = async (value: number, viewVersion = 1, width = 64) => ({
  viewVersion,
  width,
  height: 80,
  png: await sharp({
    create: { width, height: 80, channels: 3, background: { r: value, g: 0, b: 0 } }
  })
    .png()
    .toBuffer()
});

function fixture(
  send?: (chunk: Uint8Array, signal: AbortSignal) => Promise<void>,
  tight = true,
  jpeg = false,
  copyRect = false,
  windowed = false
) {
  const receiver = new BrowserFrameReceiver();
  const frames: BrowserFrame[] = [];
  const failed = vi.fn();
  const stream = new BrowserVncStream({
    deadlineMs: 350,
    relay: false,
    failed,
    changed: vi.fn(),
    handshake: vi.fn(),
    send: async (chunk, signal) => {
      const frame = receiver.push(chunk);
      if (frame) frames.push(frame);
      await send?.(chunk, signal);
    }
  });
  streams.push(stream);
  stream.start();
  stream.receive(Buffer.from('RFB 003.008\n'));
  stream.receive(Buffer.of(1, 1));
  const encodings = [2, 0, 0, 1, 255, 255, 255, 33];
  if (tight) encodings.push(0, 0, 0, 7);
  if (copyRect) encodings.push(0, 0, 0, 1);
  if (windowed) {
    const marker = Buffer.alloc(4);
    marker.writeInt32BE(BROWSER_RFB_SCROLL_WINDOW);
    encodings.push(...marker);
  }
  if (jpeg) encodings.push(255, 255, 255, 233); // JPEG quality pseudo-encoding (-23).
  encodings[3] = (encodings.length - 4) / 4;
  stream.receive(Buffer.from(encodings));
  const next = () => stream.receive(request);
  stream.setView(1);
  next();
  return { stream, frames, failed, next };
}

afterEach(() => {
  for (const stream of streams.splice(0)) stream.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('admits one update until drawn and keeps only the final capture of a burst', async () => {
  const [first, middle, last] = await Promise.all([capture(1), capture(2), capture(3)]);
  const { stream, frames, next } = fixture();
  stream.offer(first);
  stream.offer(middle);
  stream.offer(last);
  await vi.waitFor(() => expect(frames).toHaveLength(1));
  next();
  expect(stream.acknowledge(2)).toBeUndefined();
  expect(stream.acknowledge(1)).toBe(1);
  expect(stream.acknowledge(1)).toBeUndefined();
  await vi.waitFor(() => expect(frames).toHaveLength(2));
  expect(frames[1]!.data[17]).toBe(3); // Tight Fill red channel.
});

it('repairs stationary JPEG pixels while an adjacent region keeps sending JPEG', async () => {
  const side = 128;
  const width = side * 2;
  let seed = 1;
  const texture = () =>
    Buffer.from(
      Uint8Array.from({ length: side * side * 3 }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed >>> 24;
      })
    );
  const still = texture();
  const pictures = await Promise.all(
    Array.from({ length: 7 }, async (_, index) => {
      const left = index === 0 ? texture() : still;
      const right = texture();
      const rgb = Buffer.alloc(width * side * 3);
      const stride = side * 3;
      for (let y = 0; y < side; y++) {
        left.copy(rgb, y * stride * 2, y * stride, (y + 1) * stride);
        right.copy(rgb, (y * 2 + 1) * stride, y * stride, (y + 1) * stride);
      }
      return {
        viewVersion: 1,
        width,
        height: side,
        png: await sharp(rgb, {
          raw: { width, height: side, channels: 3 }
        })
          .png()
          .toBuffer()
      };
    })
  );
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  const { stream, frames, next, failed } = fixture(undefined, true, true);
  for (const [index, picture] of pictures.entries()) {
    stream.offer(picture);
    await vi.waitFor(() => expect(frames).toHaveLength(index + 1), { interval: 5 });
    expect(stream.acknowledge(index + 1)).toBe(1);
    await Promise.resolve();
    clock += 100;
    if (index < pictures.length - 1) next();
  }

  expect(failed).not.toHaveBeenCalled();
  const updates = frames.map(({ data }) => Buffer.from(data));
  expect(updates[1]![16]).toBe(0x90); // Both halves initially lossy.
  expect(updates[2]!.readUInt16BE(4)).toBe(side); // Only the right changes.
  expect(updates[2]![16]).toBe(0x90);
  const mixed = updates.slice(3).find((data) => data.readUInt16BE(2) === 2);
  expect(mixed).toBeDefined();
  expect(mixed!.readUInt16BE(4)).toBe(0);
  expect(mixed!.readUInt16BE(8)).toBe(side);
  expect(mixed![16]).toBe(1); // Tight Basic, lossless RGB.
  let end = 17;
  let length = mixed![end++]!;
  if (length & 128) {
    const second = mixed![end++]!;
    length = (length & 127) | ((second & 127) << 7);
    if (second & 128) length |= mixed![end++]! << 14;
  }
  expect(
    inflateSync(mixed!.subarray(end, end + length), { finishFlush: constants.Z_SYNC_FLUSH })
  ).toEqual(still);
  expect(mixed!.readUInt16BE(end + length)).toBe(side);
  expect(mixed![end + length + 12]).toBe(0x90);
  expect(updates.at(-1)!.readUInt16BE(4)).toBe(side); // Don't repair the left again.

  next();
  clock += 500;
  // When captures stop, the timer must replay the last capture for the remaining tiles.
  await vi.waitFor(() => expect(frames).toHaveLength(updates.length + 1));
  const final = Buffer.from(frames.at(-1)!.data);
  expect(final.readUInt16BE(2)).toBe(1);
  expect(final.readUInt16BE(4)).toBe(side);
  expect(final[16]).toBe(1);
});

it.each([false, true, 'duplicate'] as const)(
  'counts newer captures, not a timed repair, as backpressure (%s)',
  async (newer) => {
    const [a, b, c] = await Promise.all([capture(1), capture(2), capture(3)]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const observe = vi.spyOn(vnc.BrowserVncRate.prototype, 'observe');
    const encode = vnc.encodeBrowserVncUpdate;
    vi.spyOn(vnc, 'encodeBrowserVncUpdate').mockImplementationOnce(async (...args) => {
      const update = (await encode(...args))!;
      return { ...update, lossyTiles: [0] };
    });
    const { stream, frames, next, failed } = fixture();
    stream.offer(a);
    await vi.waitFor(() => expect(frames).toHaveLength(1), { interval: 5 });
    expect(stream.acknowledge(1)).toBe(1);
    await vi.advanceTimersByTimeAsync(150);
    next();
    stream.offer(b);
    await vi.waitFor(() => expect(frames).toHaveLength(2), { interval: 5 });
    if (newer === 'duplicate') stream.offer({ ...b, png: Buffer.from(b.png) });
    else if (newer) stream.offer(c);
    // The previous lossy tile becomes due while the current capture awaits ACK.
    await vi.advanceTimersByTimeAsync(250);
    expect(stream.acknowledge(2)).toBe(1);
    await Promise.resolve();

    expect(failed).not.toHaveBeenCalled();
    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe.mock.calls[1]?.[1]).toBeGreaterThanOrEqual(200);
    expect(observe.mock.calls[1]?.[2]).toBe(newer === true);
  }
);

it('drops stale encodes and pending views, but finishes consuming a committed older view', async () => {
  const [a, b, c, d] = await Promise.all([
    capture(1),
    capture(2, 2),
    capture(3, 2),
    capture(4, 3, 80)
  ]);
  const { stream, frames, next } = fixture();
  stream.offer(a);
  stream.setView(2);
  stream.offer(b);
  await vi.waitFor(() => expect(frames.map(({ viewVersion }) => viewVersion)).toEqual([2]));
  stream.offer(c);
  stream.setView(3);
  stream.offer(c);
  stream.offer(d);
  expect(stream.acknowledge(1)).toBe(2);
  next();
  await vi.waitFor(() => expect(frames.map(({ viewVersion }) => viewVersion)).toEqual([2, 3]));
  expect(frames[1]!.key).toBe(true);
});

it('rejects credit before the last chunk starts and waits for its write even after credit', async () => {
  const [a, b] = await Promise.all([capture(1), capture(2)]);
  const first = Promise.withResolvers<void>();
  const last = Promise.withResolvers<void>();
  const send = vi
    .fn(async (_chunk: Uint8Array, _signal: AbortSignal) => {})
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(last.promise);
  const { stream, frames, next } = fixture(send, false);
  stream.offer(a);
  stream.offer(b);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(stream.acknowledge(1)).toBeUndefined();
  first.resolve();
  await vi.waitFor(() => expect(frames).toHaveLength(1));
  next();
  expect(stream.acknowledge(1)).toBe(1);
  expect(send).toHaveBeenCalledTimes(2);
  last.resolve();
  await vi.waitFor(() => expect(frames).toHaveLength(2));
});

it('times out once, aborting a blocked send and discarding pending work', async () => {
  const a = await capture(1);
  const send = vi.fn(
    (_chunk: Uint8Array, signal: AbortSignal) =>
      new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })
  );
  const { stream, next, failed } = fixture(send);
  stream.offer(a);
  stream.offer(a);
  await vi.waitFor(() => expect(failed).toHaveBeenCalledExactlyOnceWith('BROWSER_FRAME_TIMEOUT'));
  next();
  stream.offer(a);
  expect(stream.acknowledge(1)).toBeUndefined();
  expect(send).toHaveBeenCalledOnce();
});

it.each([
  { label: 'slow frame followed by draw credit', width: 64, timeout: undefined, framesSent: 1 },
  { label: 'slow frame without draw credit', width: 64, timeout: 850, framesSent: 1 },
  { label: 'transfer exceeding the hard deadline', width: 512, timeout: 1_400, framesSent: 0 }
])('bounds time for a $label', async ({ width, timeout, framesSent }) => {
  const a = await capture(1, 1, width);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const first = Promise.withResolvers<void>();
  const { stream, frames, failed } = fixture((_chunk, signal) => {
    first.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', aborted);
        resolve();
      }, 250);
      const aborted = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      signal.addEventListener('abort', aborted, { once: true });
    });
  }, false);
  stream.offer(a);
  await first.promise;
  await vi.advanceTimersByTimeAsync(500);
  expect(failed).not.toHaveBeenCalled();
  expect(frames).toHaveLength(framesSent);
  if (timeout === undefined) {
    expect(stream.acknowledge(1)).toBe(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(failed).not.toHaveBeenCalled();
  } else {
    await vi.advanceTimersByTimeAsync(timeout - 501);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toHaveBeenCalledExactlyOnceWith('BROWSER_FRAME_TIMEOUT');
  }
});

it('times out a later chunk after earlier write progress', async () => {
  const a = await capture(1, 1, 512);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const first = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  const send = vi
    .fn<(chunk: Uint8Array, signal: AbortSignal) => Promise<void>>()
    .mockImplementationOnce(() => {
      first.resolve();
      return written.promise;
    })
    .mockImplementation(
      (_chunk, signal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
    );
  const { stream, frames, failed } = fixture(send, false);
  stream.offer(a);
  await first.promise;
  await vi.advanceTimersByTimeAsync(250);
  written.resolve();
  await vi.advanceTimersByTimeAsync(349);
  expect(send).toHaveBeenCalledTimes(2);
  expect(frames).toHaveLength(0);
  expect(failed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(failed).toHaveBeenCalledExactlyOnceWith('BROWSER_FRAME_TIMEOUT');
});

it('times out a stalled encode on an established view and never sends its late result', async () => {
  const [first, second] = await Promise.all([capture(1), capture(2)]);
  const encode = vi.spyOn(vnc, 'encodeBrowserVncUpdate');
  const { stream, next, frames, failed } = fixture();
  stream.offer(first);
  await vi.waitFor(() => expect(frames).toHaveLength(1));
  expect(stream.acknowledge(1)).toBe(1);
  const late = Promise.withResolvers<vnc.BrowserVncUpdate | undefined>();
  const encoded = await encode.mock.results[0]!.value;
  encode.mockReturnValueOnce(late.promise);
  next();
  stream.offer(second);
  await vi.waitFor(() => expect(encode).toHaveBeenCalledTimes(2));
  try {
    await vi.waitFor(() => expect(failed).toHaveBeenCalledExactlyOnceWith('BROWSER_FRAME_TIMEOUT'));
  } finally {
    late.resolve(encoded);
  }
  await Promise.resolve();
  expect(frames).toHaveLength(1);
});

it.each([
  { label: 'expensive continuous motion', encodeMs: 250, ackMs: 20, pause: 0, expectedFps: 12 },
  { label: 'expensive isolated stills', encodeMs: 250, ackMs: 20, pause: 600, expectedFps: 24 },
  { label: 'continuous motion with steady RTT', encodeMs: 5, ackMs: 140, pause: 0, expectedFps: 24 }
] as const)('selects cadence for $label', async ({ encodeMs, ackMs, pause, expectedFps }) => {
  const pictures = await Promise.all([capture(1), capture(2), capture(3), capture(4)]);
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  const encode = vnc.encodeBrowserVncUpdate;
  vi.spyOn(vnc, 'encodeBrowserVncUpdate').mockImplementation(async (...args) => {
    const update = await encode(...args);
    clock += encodeMs;
    return update;
  });

  const { stream, frames, next } = fixture();
  for (const [index, picture] of pictures.entries()) {
    stream.offer(picture);
    await vi.waitFor(() => expect(frames).toHaveLength(index + 1));
    clock += ackMs;
    expect(stream.acknowledge(index + 1)).toBe(1);
    await Promise.resolve();
    clock += pause;
    next();
  }
  expect(stream.fps).toBe(expectedFps);
  expect(stream.scale).toBe(1);
});

it('closes on malformed capture or failed writes rather than draining queued updates', async () => {
  const a = await capture(1);
  const send = vi.fn(async () => {
    throw new Error('fixture transport failure');
  });
  const write = fixture(send);
  write.stream.offer(a);
  write.stream.offer(a);
  await vi.waitFor(() =>
    expect(write.failed).toHaveBeenCalledExactlyOnceWith('BROWSER_FRAME_TRANSPORT_FAILED')
  );
  expect(send).toHaveBeenCalledOnce();
  const bad = fixture(send);
  bad.stream.offer({ ...a, png: Buffer.of(1) });
  await vi.waitFor(() =>
    expect(bad.failed).toHaveBeenCalledExactlyOnceWith('BROWSER_FRAME_ENCODE_FAILED')
  );
  expect(send).toHaveBeenCalledOnce();
});

it('reports an oversized encoded update as an encode failure before sending any chunks', async () => {
  const picture = await capture(1);
  const real = vnc.encodeBrowserVncUpdate;
  const encode = vi.spyOn(vnc, 'encodeBrowserVncUpdate');
  const { stream, frames, failed } = fixture();
  // Leave the encoder's geometry unchanged while substituting an invalid payload size.
  encode.mockImplementationOnce(async (...args) => {
    const update = await real(...args);
    return update && { ...update, data: Buffer.alloc(BROWSER_FRAME_MAX_BYTES + 1) };
  });
  stream.offer(picture);
  await vi.waitFor(() =>
    expect(failed).toHaveBeenCalledExactlyOnceWith('BROWSER_FRAME_ENCODE_FAILED')
  );
  expect(frames).toHaveLength(0);
});

async function scrolling(i: number) {
  const rgb = Buffer.alloc(64 * 80 * 3);
  for (let y = 0; y < 80; y++) rgb.fill((y + i * 3) % 256, y * 64 * 3, (y + 1) * 64 * 3);
  const png = await sharp(rgb, { raw: { width: 64, height: 80, channels: 3 } })
    .png()
    .toBuffer();
  return { viewVersion: 1, width: 64, height: 80, png, scrollY: i * 3 };
}

it('pipelines at most two ordered scrolls and drains them before switching views', async () => {
  const { stream, frames, next } = fixture(undefined, true, false, true, true);
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  const offer = async (i: number) => {
    clock += 50;
    stream.offer(await scrolling(i));
    await vi.waitFor(() => expect(frames).toHaveLength(i + 1), { interval: 5, timeout: 200 });
  };
  for (let i = 0; i < 5; i++) {
    await offer(i);
    clock += 30;
    next();
    expect(stream.acknowledge(i + 1)).toBe(1);
    await Promise.resolve();
  }
  expect(stream.fps).toBe(48);
  await offer(5);
  await offer(6);
  expect(stream.acknowledge(7)).toBeUndefined();
  clock += 50;
  stream.offer(await scrolling(7));
  next();
  expect(stream.acknowledge(6)).toBe(1);
  await vi.waitFor(() => expect(frames).toHaveLength(8), { interval: 5, timeout: 200 });
  expect(Buffer.from(frames[7]!.data).readInt32BE(12)).toBe(vnc.RFB_COPY_RECT);
  stream.setView(2);
  stream.offer(await capture(55, 2));
  next();
  expect(stream.acknowledge(7)).toBe(1);
  expect(stream.acknowledge(8)).toBe(1);
  await vi.waitFor(() => expect(frames).toHaveLength(9));
  expect(frames[8]!.viewVersion).toBe(2);
  expect(frames[8]!.data[17]).toBe(55);
});

it('accelerates only confirmed lightweight scrolls and backs off on a slow draw or a new view', async () => {
  const { stream, frames, next } = fixture(undefined, true, false, true);
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  let lastPng!: Buffer;
  const send = async (i: number, latency: number) => {
    const { png } = await scrolling(i);
    clock += 50;
    lastPng = png;
    if (i) next();
    stream.offer({ viewVersion: 1, width: 64, height: 80, png, scrollY: i * 3 });
    await vi.waitFor(() => expect(frames).toHaveLength(i + 1), { interval: 5 });
    if (i) expect(Buffer.from(frames[i]!.data).readInt32BE(12)).toBe(vnc.RFB_COPY_RECT);
    clock += latency;
    expect(stream.acknowledge(i + 1)).toBe(1);
    await Promise.resolve();
  };
  for (let i = 0; i < 4; i++) await send(i, 10);
  expect(stream.fps).toBe(24);
  await send(4, 10);
  expect(stream.fps).toBe(48);
  await send(5, 80);
  expect(stream.fps).toBe(24);
  for (let i = 6; i < 10; i++) await send(i, 10);
  expect(stream.fps).toBe(48);
  for (let i = 0; i < 3; i++) {
    clock += 200;
    stream.offer({ viewVersion: 1, width: 64, height: 80, png: Buffer.from(lastPng), scrollY: 27 });
  }
  expect(stream.fps).toBe(24);
  for (let i = 10; i < 15; i++) await send(i, 10);
  expect(stream.fps).toBe(48);
  stream.setView(2);
  expect(stream.fps).toBe(24);
});

it('skips identical confirmed PNGs before decoding and still draws changed pixels', async () => {
  const [a, b] = await Promise.all([capture(1), capture(2)]);
  const { stream, frames, next } = fixture();
  const encode = vi.spyOn(vnc, 'encodeBrowserVncUpdate');
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  stream.offer(a);
  await vi.waitFor(() => expect(frames).toHaveLength(1), { interval: 5 });
  expect(stream.acknowledge(1)).toBe(1);
  await new Promise((resolve) => setImmediate(resolve));
  next();
  for (let i = 0; i < 3; i++) {
    clock += 200;
    stream.offer({ ...a, png: Buffer.from(a.png) });
    await new Promise((resolve) => setImmediate(resolve));
  }
  clock += 1;
  stream.offer(b);
  await vi.waitFor(() => expect(frames).toHaveLength(2), { interval: 5 });
  expect(encode).toHaveBeenCalledTimes(2);
  expect(encode.mock.calls[1]![2].motion).toBe(false);
  // Returning to the original pixels while B is in flight must not lose A.
  clock += 80;
  stream.offer({ ...a, png: Buffer.from(a.png) });
  next();
  expect(stream.acknowledge(2)).toBe(1);
  await vi.waitFor(() => expect(frames).toHaveLength(3), { interval: 5 });
  expect(frames[2]!.data[17]).toBe(1);
  expect(stream.acknowledge(3)).toBe(1);
});

it('expires the oldest scroll independently of a second write and refuses late credit', async () => {
  const { stream, frames, next, failed } = fixture(undefined, true, false, true, true);
  for (let i = 0; i < 4; i++) {
    stream.offer(await scrolling(i));
    await vi.waitFor(() => expect(frames).toHaveLength(i + 1), { interval: 5 });
    if (i < 2) {
      next();
      expect(stream.acknowledge(i + 1)).toBe(1);
    }
  }
  next();
  stream.offer(await scrolling(4));
  await vi.waitFor(() => expect(failed).toHaveBeenCalledExactlyOnceWith('BROWSER_FRAME_TIMEOUT'));
  expect(frames).toHaveLength(4);
  expect(stream.acknowledge(3)).toBeUndefined();
  expect(stream.acknowledge(4)).toBeUndefined();
});

it.each(['slow draw', 'slow encode', 'ack before request'])(
  'checks scroll credit before writing: %s',
  async (reason) => {
    const { stream, frames, next } = fixture(undefined, true, false, true, true);
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const waitFrames = (n: number) =>
      vi.waitFor(() => expect(frames).toHaveLength(n), { interval: 5, timeout: 200 });
    for (let i = 0; i < 3; i++) {
      clock += 50;
      stream.offer(await scrolling(i));
      await waitFrames(i + 1);
      if (i < 2) {
        next();
        expect(stream.acknowledge(i + 1)).toBe(1);
      }
    }
    const real = vnc.encodeBrowserVncUpdate;
    const finished = Promise.withResolvers<void>();
    vi.spyOn(vnc, 'encodeBrowserVncUpdate').mockImplementationOnce(async (...args) => {
      const update = await real(...args);
      if (reason === 'slow encode') clock += 60;
      if (reason === 'slow draw') clock += 175;
      if (reason === 'ack before request') stream.acknowledge(3);
      finished.resolve();
      return update;
    });
    clock += 50;
    stream.offer(await scrolling(3));
    await finished.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(frames).toHaveLength(3);
    if (reason !== 'ack before request') expect(stream.acknowledge(3)).toBe(1);
    clock += 50;
    next();
    await waitFrames(4);
    expect(stream.acknowledge(4)).toBe(1);
    next();
    clock += 50;
    stream.offer(await scrolling(4));
    await waitFrames(5);
    next();
    expect(stream.acknowledge(5)).toBe(1);
    clock += 50;
    stream.offer(await scrolling(5));
    await waitFrames(6);
    clock += 50;
    stream.offer(await scrolling(6));
    await waitFrames(7);
  }
);

it.each(['duplicate', 'newer'])(
  'finishes a speculative wide change with a %s capture while credit returns',
  async (replacement) => {
    const { stream, frames, next } = fixture(undefined, true, false, true, true);
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const samples = await Promise.all([
      scrolling(0),
      scrolling(1),
      scrolling(2),
      capture(77),
      capture(99)
    ]);
    for (let i = 0; i < 3; i++) {
      clock += 50;
      stream.offer(samples[i]!);
      await vi.waitFor(() => expect(frames).toHaveLength(i + 1), { interval: 5 });
      if (i < 2) {
        next();
        expect(stream.acknowledge(i + 1)).toBe(1);
      }
    }
    const real = vnc.encodeBrowserVncUpdate;
    const encode = vi.spyOn(vnc, 'encodeBrowserVncUpdate');
    const finished = Promise.withResolvers<void>();
    encode.mockImplementationOnce(async (...args) => {
      const update = await real(...args);
      if (replacement === 'newer') {
        stream.offer(samples[4]!);
        next();
        stream.acknowledge(3);
      }
      finished.resolve();
      return update;
    });
    clock += 50;
    stream.offer(samples[3]!);
    await finished.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    clock += 50;
    if (replacement === 'duplicate') {
      stream.offer({ ...samples[3]!, png: Buffer.from(samples[3]!.png) });
      next();
      expect(stream.acknowledge(3)).toBe(1);
    }
    await vi.waitFor(() => expect(frames).toHaveLength(4), { interval: 5, timeout: 200 });
    expect(frames[3]!.data[17]).toBe(replacement === 'duplicate' ? 77 : 99);
    expect(encode).toHaveBeenCalledTimes(replacement === 'duplicate' ? 1 : 2);
  }
);

it('keeps the ordered raster but drops stale video pressure and texture after a capture pause', async () => {
  const [a, b, c, d] = await Promise.all([capture(1), capture(2), capture(3), capture(4)]);
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  const real = vnc.encodeBrowserVncUpdate;
  const encode = vi.spyOn(vnc, 'encodeBrowserVncUpdate');
  const { stream, frames, next } = fixture();
  stream.offer(a!);
  await vi.waitFor(() => expect(frames).toHaveLength(1));
  stream.acknowledge(1);
  await new Promise((resolve) => setImmediate(resolve));
  encode.mockImplementationOnce(async (...args) => {
    const result = await real(...args);
    return (
      result && { ...result, data: Buffer.alloc(150_000), motion: true, texture: new Set(['old']) }
    );
  });
  clock = 80;
  next();
  stream.offer(b!);
  await vi.waitFor(() => expect(frames).toHaveLength(2));
  clock = 680;
  stream.offer(c!);
  clock += 40;
  stream.offer(d!);
  next();
  expect(stream.acknowledge(2)).toBe(1);
  await vi.waitFor(() => expect(frames).toHaveLength(3));
  const [, base, options] = encode.mock.calls[2]!;
  expect(base?.rgb[0]).toBe(2);
  expect(options.motion).toBe(true);
  expect(options.motionPressure).toBe(false);
  expect(options.texture?.size).toBe(0);
  stream.acknowledge(3);
});

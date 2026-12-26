import { inflateSync, constants } from 'node:zlib';
import { expect, test, vi } from 'vitest';
import {
  type Raster,
  BrowserRfbPeer,
  BrowserVncRate,
  encodeBrowserVncUpdate,
  RFB_COPY_RECT,
  RFB_TIGHT
} from '../../src/index.js';

const options = { resize: false, tight: true, copyRect: true, quality: 'high' } as const;
const raster = (width: number, height: number, data?: Buffer) => ({
  width,
  height,
  rgb: data ?? Buffer.alloc(width * height * 3)
});

test('writes MSB-first mono rows with padding and exact RGB palette entries', async () => {
  const width = 13,
    height = 16;
  const frame = raster(width, height);
  const color = [21, 43, 65];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if ((x + y) % 2) frame.rgb.set(color, (y * width + x) * 3);
    }
  }
  const data = (await encodeBrowserVncUpdate(frame, undefined, options))!.data.subarray(16);
  expect([...data.subarray(0, 9)]).toEqual([0x41, 1, 1, 0, 0, 0, ...color]);
  expect(data[9]).toBe(data.length - 10);
  const indices = inflateSync(data.subarray(10), { finishFlush: constants.Z_SYNC_FLUSH });
  expect([...indices]).toEqual(
    Array.from({ length: height }, (_, y) => (y % 2 ? [0xaa, 0xa8] : [0x55, 0x50])).flat()
  );
});

test('repairs the lossy tile even if the capture equals the source reference', async () => {
  const frame = raster(256, 128);
  const lossyTiles = new Map([
    [64, 350],
    [128, 450]
  ]);
  const update = (await encodeBrowserVncUpdate(frame, frame, {
    ...options,
    lossyTiles,
    repairThrough: 350,
    motion: true
  }))!;
  expect(update).toMatchObject({ lossy: false, motion: false, restoredTiles: [64] });
  expect(update.data.readUInt16BE(2)).toBe(1);
  expect([...update.data.subarray(4, 12)]).toEqual([0, 64, 0, 0, 0, 64, 0, 64]);
});

test('defers repairing a region that is still broadly changing', async () => {
  const base = raster(256, 128);
  const frame = raster(256, 128, Buffer.alloc(256 * 128 * 3, 5));
  const repair = { lossyTiles: new Map([[0, 350]]), repairThrough: 350, motion: true };
  const active = (await encodeBrowserVncUpdate(frame, base, { ...options, ...repair }))!;
  // A naturally lossless delta can also restore a fully overwritten tile.
  expect(active).toMatchObject({ motion: true, repairBytes: 0, restoredTiles: [0] });
  const stopped = (await encodeBrowserVncUpdate(frame, frame, {
    ...options,
    ...repair
  }))!;
  expect(stopped).toMatchObject({ lossy: false, motion: false, restoredTiles: [0] });
  expect(stopped.repairBytes).toBeGreaterThan(0);
});

test('a trimmed lossless delta does not mark an entire JPEG tile as restored', async () => {
  const base = raster(256, 128);
  const frame = raster(256, 128);
  frame.rgb[0] = 1;
  const delta = await encodeBrowserVncUpdate(frame, base, {
    ...options,
    lossyTiles: new Map([[0, 350]]),
    repairThrough: 100
  });
  expect(delta).toMatchObject({ restoredTiles: [], repairBytes: 0 });
  expect(delta?.data.readUInt16BE(8)).toBe(1);
});

test('a small moving caret does not postpone the rest of its JPEG tile repair', async () => {
  const base = raster(256, 128);
  const frame = raster(256, 128);
  for (let y = 8; y < 40; y++) frame.rgb[(y * frame.width + 28) * 3] = 255;
  const delta = await encodeBrowserVncUpdate(frame, base, {
    ...options,
    lossyTiles: new Map([[0, 350]]),
    repairThrough: 350,
    motion: true
  });
  expect(delta).toMatchObject({ restoredTiles: [0], motion: false });
  expect(delta!.repairBytes).toBeGreaterThan(0);
  expect([...delta!.data.subarray(4, 12)]).toEqual([0, 0, 0, 0, 0, 64, 0, 64]);
});

test('a static surface needs no update and a local change sends only its exact bounds', async () => {
  const base = raster(160, 128);
  const changed = raster(160, 128);
  expect(await encodeBrowserVncUpdate(base, base, options)).toBeUndefined();
  for (let x = 1; x <= 33; x++) changed.rgb[x * 3] = x;
  const frame = (await encodeBrowserVncUpdate(changed, base, options))!.data;
  expect(frame.readUInt16BE(2)).toBe(1);
  expect([...frame.subarray(4, 12)]).toEqual([0, 1, 0, 0, 0, 33, 0, 1]);
  expect(frame.readInt32BE(12)).toBe(7);
  expect(frame[16]).toBe(1);
  const offset = frame[17]! & 128 ? 19 : 18;
  expect(inflateSync(frame.subarray(offset), { finishFlush: constants.Z_SYNC_FLUSH })).toEqual(
    changed.rgb.subarray(3, 102)
  );
});

test('Tight JPEG is limited to expensive motion remaining after CopyRect', async () => {
  const width = 128,
    height = 192,
    stride = width * 3;
  let seed = 1;
  const texture = (length: number) =>
    Buffer.from(
      Uint8Array.from({ length }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed >>> 24;
      })
    );
  const base = raster(width, height, texture(stride * height));
  const frame = raster(width, height, texture(stride * height));
  const jpeg = vi.fn(async () => Buffer.of(0xff, 0xd8, 0xff, 0xd9));
  const moving = { ...options, motion: true, jpeg };

  expect((await encodeBrowserVncUpdate(frame, undefined, moving))?.lossy).toBe(false);
  expect(jpeg).not.toHaveBeenCalled();
  const update = await encodeBrowserVncUpdate(frame, base, moving);
  expect(update?.lossy).toBe(true);
  expect(update?.data[16]).toBe(0x90);
  expect(jpeg).toHaveBeenCalledOnce();

  jpeg.mockClear();
  base.rgb.copy(frame.rgb, 0, stride * 12);
  const scroll = await encodeBrowserVncUpdate(frame, base, { ...moving, scroll: 12 });
  expect(scroll?.data.readInt32BE(12)).toBe(1);
  expect(scroll?.lossy).toBe(false);
  expect(jpeg).not.toHaveBeenCalled();
});

test('scroll uses CopyRect only for identical source pixels and resize is its own update', async () => {
  const width = 32,
    height = 64;
  const base = raster(
    width,
    height,
    Buffer.from(Uint8Array.from({ length: width * height * 3 }, (_, i) => i % 251))
  );
  const frame = raster(width, height);
  base.rgb.copy(frame.rgb, 0, width * 3 * 4);
  const shifted = (await encodeBrowserVncUpdate(frame, base, { ...options, scroll: 4 }))!.data;
  expect(shifted.readInt32BE(12)).toBe(1);
  expect(shifted.readUInt16BE(18)).toBe(4);
  frame.rgb[0] ^= 1;
  const mixed = (await encodeBrowserVncUpdate(frame, base, { ...options, scroll: 4 }))!.data;
  expect(mixed.readInt32BE(12)).toBe(1);
  expect(mixed.readUInt16BE(6)).toBe(1);
  expect(mixed.readUInt16BE(10)).toBe(59);
  const resize = (await encodeBrowserVncUpdate(frame, undefined, { ...options, resize: true }))!
    .data;
  expect(resize.readInt32BE(12)).toBe(-223);
  expect(resize.readUInt16BE(18)).toBeGreaterThan(0);
});

test('scroll repairs a lossy reference before emitting any CopyRect', async () => {
  const width = 64;
  const height = 96;
  const stride = width * 3;
  const base = raster(width, height);
  for (let y = 0; y < height; y++) base.rgb.fill(y, y * stride, (y + 1) * stride);
  const shifted = raster(width, height);
  base.rgb.copy(shifted.rgb, 0, stride * 16);
  const update = await encodeBrowserVncUpdate(shifted, base, {
    ...options,
    lossyTiles: new Map([
      [0, Infinity],
      [64 * width, Infinity]
    ]),
    scroll: 16,
    motion: true
  });
  expect(update).toMatchObject({ restoredTiles: [0, 64 * width], lossy: false, motion: false });
  expect(update?.data.readInt32BE(12)).toBe(RFB_TIGHT);

  const next = raster(width, height);
  shifted.rgb.copy(next.rgb, 0, stride * 16);
  expect(
    (await encodeBrowserVncUpdate(next, shifted, { ...options, scroll: 16 }))?.data.readInt32BE(12)
  ).toBe(RFB_COPY_RECT);
});

test('Tight JPEG detects high texture when motion contains repeated pairs of pixels', async () => {
  const frame = raster(256, 128);
  let seed = 1;
  for (let offset = 0; offset < frame.rgb.length; offset += 6) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    frame.rgb.writeUIntBE(seed >>> 8, offset, 3);
    frame.rgb.copy(frame.rgb, offset + 3, offset, offset + 3);
  }
  const jpeg = vi.fn(async () => Buffer.alloc(256));
  const base = raster(frame.width, frame.height);
  const moving = await encodeBrowserVncUpdate(frame, base, { ...options, motion: true, jpeg });
  expect(moving).toMatchObject({ lossy: true, motion: true });
  expect(moving?.data[16]).toBe(0x90);
  expect(jpeg).toHaveBeenCalledOnce();

  const still = await encodeBrowserVncUpdate(frame, undefined, { ...options, jpeg });
  expect(still).toMatchObject({ lossy: false, motion: false });
  expect(jpeg).toHaveBeenCalledOnce();

  jpeg.mockResolvedValueOnce(frame.rgb);
  const larger = await encodeBrowserVncUpdate(frame, base, { ...options, motion: true, jpeg });
  expect(larger).toMatchObject({ lossy: false, motion: true });
  expect(jpeg).toHaveBeenCalledTimes(2);
});

test('RFB 3.8 accepts fragmented negotiation but never accepts keyboard input', () => {
  const replies: Uint8Array[] = [];
  let requests = 0;
  const peer = new BrowserRfbPeer(
    (data) => replies.push(data),
    () => requests++
  );
  peer.start();
  peer.receive(Buffer.from('RFB 003.'));
  peer.receive(Buffer.from('008\n'));
  peer.receive(Buffer.of(1, 1));
  expect(replies.map((data) => data.length)).toEqual([12, 2, 4, 39]);
  peer.receive(Buffer.of(2, 0, 0, 1, 255, 255, 255, 33));
  peer.receive(Buffer.of(3, 0, 0, 0, 0, 0, 0, 1, 0, 1));
  expect(peer.requested).toBe(true);
  peer.consume();
  expect(requests).toBe(1);
  expect(peer.requested).toBe(false);
  expect(() => peer.receive(Buffer.of(4))).toThrow(/Unsupported/u);
});

test('automatic quality first reduces cadence, then scale, and can recover within its limit', () => {
  const rate = new BrowserVncRate(false);
  const slow = () => {
    for (let i = 0; i < 3; i++) rate.observe(120, 220, true);
  };
  const fast = () => {
    for (let i = 0; i < 4; i++) rate.observe(4, 35, true);
  };
  expect(rate.profile).toEqual({ quality: 'high', fps: 24, scale: 1 });
  slow();
  expect(rate.profile).toEqual({ quality: 'high', fps: 12, scale: 1 });
  slow();
  expect(rate.profile).toEqual({ quality: 'medium', fps: 10, scale: 1 });
  slow();
  expect(rate.profile).toEqual({ quality: 'low', fps: 6, scale: 1 });
  slow();
  expect(rate.profile).toEqual({ quality: 'low', fps: 4, scale: 0.65 });
  fast();
  fast();
  expect(rate.profile.quality).toBe('medium');
  rate.limit('medium');
  fast();
  expect(rate.profile.quality).toBe('medium');
  rate.limit('auto');
  fast();
  expect(rate.profile.quality).toBe('high');
});

test('reacts after one confirmed motion frame that took a second to write, but not a still', () => {
  const rate = new BrowserVncRate(false);
  expect(rate.observe(1_100, 1_130, true)).toBe(false);
  expect(rate.profile.fps).toBe(24);
  expect(rate.observe(1_100, 1_130, true, 250_000)).toBe(true);
  expect(rate.profile).toEqual({ quality: 'high', fps: 12, scale: 1 });
  expect(rate.observe(1_100, 1_130, true, 250_000)).toBe(true);
  expect(rate.profile).toEqual({ quality: 'medium', fps: 10, scale: 1 });
});

test('severe sustained motion reduces cadence in two updates before reducing raster', () => {
  const rate = new BrowserVncRate(false);
  expect(rate.observe(4, 35, true, 400_000)).toBe(false);
  expect(rate.observe(4, 35, true, 400_000)).toBe(true);
  expect(rate.profile).toMatchObject({ fps: 12, scale: 1 });
});

test('fast direct motion has more headroom than relay but still adapts to delayed draws', () => {
  const direct = new BrowserVncRate(false);
  const relay = new BrowserVncRate(true);
  for (let i = 0; i < 9; i++) {
    direct.observe(4, 35, true, 90_000, 28);
    relay.observe(4, 35, true, 90_000, 28);
  }
  expect(direct.profile).toMatchObject({ fps: 24, quality: 'high' });
  expect(relay.profile).toMatchObject({ fps: 12, quality: 'high' });
  for (let i = 0; i < 9; i++) direct.observe(4, 230, true, 90_000, 28);
  expect(direct.profile).toMatchObject({ fps: 6, quality: 'low', scale: 1 });
  for (let i = 0; i < 12; i++) direct.observe(4, 35, true, 4_000, 15);
  expect(direct.profile).toMatchObject({ fps: 24, quality: 'high', scale: 1 });
});

test('raises motion cadence only after frame processing fits the faster profile', () => {
  const rate = new BrowserVncRate(false);
  const observe = (workMs: number) => rate.observe(4, 20, true, 4_000, workMs);

  expect(observe(254)).toBe(false);
  expect(observe(254)).toBe(false);
  expect(observe(254)).toBe(true);
  expect(rate.profile).toMatchObject({ fps: 12, scale: 1 });
  // 65 ms fits 12 fps, but even with a fast link it cannot sustain 24 fps.
  for (let i = 0; i < 12; i++) expect(observe(65)).toBe(false);
  for (let i = 0; i < 3; i++) expect(observe(28)).toBe(false);
  expect(observe(28)).toBe(true);
  expect(rate.profile).toMatchObject({ fps: 24, scale: 1 });
});

test('quality choices cap the adaptive profile without discarding measured congestion', () => {
  const rate = new BrowserVncRate(false);
  expect(rate.limit('medium')).toBe(true);
  expect(rate.profile.quality).toBe('medium');
  for (let i = 0; i < 3; i++) rate.observe(120, 250, true);
  expect(rate.profile.quality).toBe('low');
  expect(rate.limit('medium')).toBe(false);
  expect(rate.limit('high')).toBe(false);
  expect(rate.profile.quality).toBe('low');
  for (let i = 0; i < 4; i++) rate.observe(4, 35, true, 4000);
  expect(rate.profile.quality).toBe('medium');
  expect(rate.limit('low')).toBe(true);
  for (let i = 0; i < 8; i++) rate.observe(4, 35, true, 4000);
  expect(rate.profile.quality).toBe('low');
});

test('recovering sooner requires consecutive cheap updates and still respects the projected budget', () => {
  const rate = new BrowserVncRate(false);
  for (let i = 0; i < 3; i++) rate.observe(120, 220, true);
  expect(rate.profile.fps).toBe(12);
  for (let i = 0; i < 3; i++) expect(rate.observe(4, 35, true, 4_000)).toBe(false);
  // Fits the 75% threshold but interrupts the four-update cheap streak.
  expect(rate.observe(4, 35, true, 60_000)).toBe(false);
  for (let i = 0; i < 3; i++) expect(rate.observe(4, 35, true, 4_000)).toBe(false);
  expect(rate.observe(4, 35, true, 4_000)).toBe(true);
  expect(rate.profile.fps).toBe(24);
});

test('adapts costly motion on a fast link without interpreting steady RTT as congestion', () => {
  const rate = new BrowserVncRate(false);
  for (let i = 0; i < 9; i++) rate.observe(3, 250, false);
  expect(rate.profile.fps).toBe(24);
  for (let i = 0; i < 9; i++) rate.observe(3, 25, true, 750_000);
  expect(rate.profile.quality).toBe('low');
  for (let i = 0; i < 12; i++) rate.observe(3, 25, true, 550_000);
  expect(rate.profile.fps).toBe(4);
  for (let i = 0; i < 32; i++) rate.observe(3, 25, true, 8_000);
  expect(rate.profile.fps).toBe(24);
});

test('CopyRect ordering in both scroll directions preserves the confirmed pixels behind a fixed bar', async () => {
  const width = 24,
    height = 96,
    stride = width * 3;
  const base = raster(
    width,
    height,
    Buffer.from(Uint8Array.from({ length: stride * height }, (_, i) => i % 251))
  );
  for (const scroll of [4, -4]) {
    const frame = raster(width, height, Buffer.from(base.rgb));
    for (let y = 8; y < 88; y++) {
      if (y >= 45 && y < 50) continue;
      base.rgb.copy(frame.rgb, y * stride, (y + scroll) * stride, (y + scroll + 1) * stride);
    }
    const update = (await encodeBrowserVncUpdate(frame, base, {
      ...options,
      tight: false,
      scroll
    }))!.data;
    const actual = Buffer.from(base.rgb);
    let position = 4,
      copies = 0;
    for (let i = 0; i < update.readUInt16BE(2); i++) {
      const x = update.readUInt16BE(position),
        y = update.readUInt16BE(position + 2);
      const w = update.readUInt16BE(position + 4),
        h = update.readUInt16BE(position + 6);
      const encoding = update.readInt32BE(position + 8);
      position += 12;
      if (encoding === 1) {
        copies++;
        expect(x).toBe(0);
        expect(w).toBe(width);
        const source = update.readUInt16BE(position + 2);
        actual.copy(actual, y * stride, source * stride, (source + h) * stride);
        position += 4;
      } else {
        expect(encoding).toBe(0);
        for (let row = y; row < y + h; row++) {
          for (let col = x; col < x + w; col++) {
            update.copy(actual, row * stride + col * 3, position, position + 3);
            position += 4;
          }
        }
      }
    }
    expect(copies).toBe(2);
    expect(actual).toEqual(frame.rgb);
  }
});

function replayScroll(base: Raster, frame: Raster, data: Buffer, dy: number) {
  const stride = frame.width * 3;
  const actual = Buffer.from(base.rgb);
  let offset = 4,
    reused = 0;
  for (let n = data.readUInt16BE(2); n > 0; n--) {
    const x = data.readUInt16BE(offset),
      y = data.readUInt16BE(offset + 2),
      w = data.readUInt16BE(offset + 4),
      h = data.readUInt16BE(offset + 6),
      encoding = data.readInt32BE(offset + 8);
    offset += 12;
    if (encoding === RFB_COPY_RECT) {
      const sx = data.readUInt16BE(offset),
        sy = data.readUInt16BE(offset + 2);
      offset += 4;
      expect(sy - y).toBe(dy);
      expect(sx).toBe(x);
      reused += w * h;
      const source = Buffer.from(actual);
      for (let row = 0; row < h; row++)
        source.copy(
          actual,
          (y + row) * stride + x * 3,
          (sy + row) * stride + sx * 3,
          (sy + row) * stride + (sx + w) * 3
        );
    } else {
      expect(encoding).toBe(0);
      for (let row = y; row < y + h; row++)
        for (let col = x; col < x + w; col++) {
          data.copy(actual, row * stride + col * 3, offset, offset + 3);
          offset += 4;
        }
    }
  }
  expect(actual.equals(frame.rgb)).toBe(true);
  return reused;
}

test('reuses verified scrolling panes without a reliable wheel delta and preserves overlays', async () => {
  const width = 416,
    height = 320,
    stride = width * 3;
  let seed = 7;
  const base = raster(
    width,
    height,
    Buffer.from(
      Uint8Array.from({ length: stride * height }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed >>> 24;
      })
    )
  );
  for (const dy of [13, -17]) {
    const frame = raster(width, height, Buffer.from(base.rgb));
    for (let y = 40; y < 285; y++) {
      const start = y * stride + 73 * 3;
      base.rgb.copy(frame.rgb, start, start + dy * stride, start + dy * stride + 326 * 3);
    }
    frame.rgb[160 * stride + 123 * 3] ^= 1;
    frame.rgb[80 * stride + 5] ^= 1;
    const update = (await encodeBrowserVncUpdate(frame, base, {
      ...options,
      tight: false,
      scroll: dy > 0 ? 0 : 90,
      motion: true
    }))!;
    const reused = replayScroll(base, frame, update.data, dy);
    expect(reused).toBeGreaterThan(326 * 235);
    expect(update.data.length).toBeLessThan((326 * 245 * 4) / 10);
  }
});

test('infers a narrow scroller between stationary textured panels without a wheel hint', async () => {
  const width = 1280,
    height = 640,
    stride = width * 3;
  const base = raster(width, height);
  for (let i = 0; i < width * height; i++) base.rgb.writeUIntBE(i, i * 3, 3);
  for (const dy of [-40, 40]) {
    const frame = raster(width, height, Buffer.from(base.rgb));
    for (let y = Math.max(0, -dy); y < Math.min(height, height - dy); y++) {
      const at = y * stride + 630 * 3;
      base.rgb.copy(frame.rgb, at, at + dy * stride, at + dy * stride + 80 * 3);
    }
    const update = (await encodeBrowserVncUpdate(frame, base, { ...options, tight: false }))!;
    expect(update.copied).toBe(true);
    expect(replayScroll(base, frame, update.data, dy)).toBe(80 * 600);
  }
});

test('copies scrolling content between sparse stationary labels in both directions', async () => {
  const width = 800,
    height = 480,
    stride = width * 3;
  const base = raster(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 150; x < 700; x++) base.rgb.writeUIntBE(y * width + x, y * stride + x * 3, 3);
    if (y % 24 === 5) {
      base.rgb.fill(255, y * stride, y * stride + 130 * 3);
      base.rgb.fill(255, y * stride + 720 * 3, (y + 1) * stride);
    }
  }
  for (const dy of [-12, 12]) {
    const frame = raster(width, height, Buffer.from(base.rgb));
    for (let y = 12; y < height - 12; y++) {
      const at = y * stride + 150 * 3;
      base.rgb.copy(frame.rgb, at, at + dy * stride, at + dy * stride + 550 * 3);
    }
    const update = (await encodeBrowserVncUpdate(frame, base, {
      ...options,
      tight: false,
      scroll: dy > 0 ? dy : 0,
      motion: true
    }))!;
    expect(update.copied).toBe(true);
    expect(update.data.length).toBeLessThan((550 * 456 * 4) / 10);
    expect(replayScroll(base, frame, update.data, dy)).toBeGreaterThan(550 * 450);
  }
});

test('disambiguates repeated list rows after several skipped captures', async () => {
  const width = 960,
    height = 640,
    stride = width * 3,
    dy = 72;
  const base = raster(width, height);
  // Repeated labels share a baseline. Only the leading item number is unique.
  for (let y = 0; y < height; y++) {
    for (let x = 160; x < width; x++) {
      const line = x < 240 ? y : y % 29;
      base.rgb.writeUIntBE(line * width + x, y * stride + x * 3, 3);
    }
    if (y % 38 < 9) base.rgb.fill(255, y * stride, y * stride + 140 * 3);
  }
  const frame = raster(width, height, Buffer.from(base.rgb));
  for (let y = 0; y < height - dy; y++) {
    const at = y * stride + 160 * 3;
    base.rgb.copy(frame.rgb, at, at + dy * stride, (y + dy + 1) * stride);
  }
  const update = (await encodeBrowserVncUpdate(frame, base, {
    ...options,
    tight: false,
    motion: true,
    scroll: 14
  }))!;
  expect(replayScroll(base, frame, update.data, dy)).toBeGreaterThan(800 * 550);
});

test('reuses sustained fine texture evidence for embedded motion but not one-off popups', async () => {
  const width = 1024,
    height = 640;
  const base = raster(width, height);
  let seed = 1;
  const texture = (left: number) => {
    const frame = raster(width, height);
    for (let y = 64; y < 320; y++)
      for (let x = left; x < left + 384; x++)
        for (let i = 0; i < 3; i++) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          frame.rgb[(y * width + x) * 3 + i] = 128 + (seed >>> 28);
        }
    return frame;
  };
  const jpeg = vi.fn(async () => Buffer.alloc(1024));
  const anim = { ...options, motion: true, jpeg };
  const first = texture(64),
    second = texture(64);
  const popup = (await encodeBrowserVncUpdate(first, base, anim))!;
  expect(popup.lossy).toBe(false);
  expect(jpeg).not.toHaveBeenCalled();
  // A distinct popup can share the same coarse tiles without matching the
  // previous update's actual bounds. It is not a second video frame.
  const inset = texture(64);
  for (let y = 64; y < 320; y++) {
    const start = (y * width + 64) * 3;
    first.rgb.copy(inset.rgb, start, start, start + 49 * 3);
  }
  const local = (await encodeBrowserVncUpdate(inset, first, { ...anim, texture: popup.texture }))!;
  expect(local.data.readUInt16BE(4)).toBe(113);
  expect(local.lossy).toBe(false);
  expect(jpeg).not.toHaveBeenCalled();
  const video = (await encodeBrowserVncUpdate(second, first, { ...anim, texture: popup.texture }))!;
  expect(video).toMatchObject({ motion: true, lossy: true });
  expect(video.data.length).toBeLessThan(popup.data.length / 10);
  const elsewhere = (await encodeBrowserVncUpdate(texture(576), base, {
    ...anim,
    texture: popup.texture
  }))!;
  expect(elsewhere.lossy).toBe(false);
  const repair = await encodeBrowserVncUpdate(second, second, {
    ...anim,
    texture: video.texture,
    lossyTiles: new Map(video.lossyTiles.map((tile) => [tile, 1])),
    repairThrough: 1
  });
  expect(repair?.lossy).toBe(false);
  expect(repair?.restoredTiles).toEqual(video.lossyTiles);
});

test('reuses exact repeated columns in newly exposed rows after scrolling in either direction', async () => {
  const width = 384,
    height = 256,
    stride = width * 3;
  const base = raster(
    width,
    height,
    Buffer.from(
      Uint8Array.from(
        { length: stride * height },
        (_, i) => (Math.floor(i / stride) * 7 + (i % stride)) % 251
      )
    )
  );
  for (const scroll of [32, -32]) {
    const frame = raster(width, height, Buffer.from(base.rgb));
    const start = scroll > 0 ? 0 : 32;
    base.rgb.copy(
      frame.rgb,
      start * stride,
      (start + scroll) * stride,
      (start + scroll + 224) * stride
    );
    const exposed = scroll > 0 ? 224 : 0;
    frame.rgb.copy(frame.rgb, exposed * stride, 96 * stride, 128 * stride);
    frame.rgb[(exposed + 23) * stride + 13] ^= 1;
    const { data } = (await encodeBrowserVncUpdate(frame, base, {
      ...options,
      tight: false,
      scroll
    }))!;
    const actual = Buffer.from(base.rgb);
    let offset = 4,
      reused = 0;
    for (let n = data.readUInt16BE(2); n > 0; n--) {
      const x = data.readUInt16BE(offset),
        y = data.readUInt16BE(offset + 2),
        w = data.readUInt16BE(offset + 4),
        h = data.readUInt16BE(offset + 6);
      const encoding = data.readInt32BE(offset + 8);
      offset += 12;
      if (encoding === 1) {
        const srcX = data.readUInt16BE(offset),
          srcY = data.readUInt16BE(offset + 2);
        offset += 4;
        const snapshot = Buffer.from(actual);
        for (let i = 0; i < h; i++) {
          const from = (srcY + i) * stride + srcX * 3;
          snapshot.copy(actual, (y + i) * stride + x * 3, from, from + w * 3);
        }
        if (y === exposed) reused += w * h;
      } else {
        expect(encoding).toBe(0);
        for (let row = y; row < y + h; row++)
          for (let col = x; col < x + w; col++) {
            data.copy(actual, row * stride + col * 3, offset, offset + 3);
            offset += 4;
          }
      }
    }
    expect(actual.equals(frame.rgb)).toBe(true);
    expect(reused).toBeGreaterThanOrEqual(256 * 32);
  }
});

test('preserves all 256 gray levels in Tight and never rounds a colored pixel to gray', async () => {
  const frame = raster(128, 128);
  for (let i = 0; i < frame.rgb.length; i += 3) frame.rgb.fill(Math.floor(i / 24) % 256, i, i + 3);
  const data = (await encodeBrowserVncUpdate(frame, undefined, options))!.data.subarray(16);
  expect([...data.subarray(0, 3)]).toEqual([0x41, 1, 255]);
  let pos = 771;
  if (data[pos++]! & 128) if (data[pos++]! & 128) pos++;
  const indices = inflateSync(data.subarray(pos), { finishFlush: constants.Z_SYNC_FLUSH });
  const rgb = Buffer.alloc(frame.rgb.length);
  for (const [i, index] of indices.entries()) data.copy(rgb, i * 3, 3 + index * 3, 6 + index * 3);
  expect(rgb.equals(frame.rgb)).toBe(true);
  frame.rgb[frame.rgb.length - 1] = 254;
  expect((await encodeBrowserVncUpdate(frame, undefined, options))!.data[16]).toBe(1);
});

test('avoids a full gray palette when a gradient compresses below the header alone', async () => {
  const frame = raster(64, 64);
  for (let y = 0; y < 64; y++) frame.rgb.fill(y, y * 192, (y + 1) * 192);
  const data = (await encodeBrowserVncUpdate(frame, undefined, options))!.data;
  expect(data.length).toBeLessThan(768);
  expect(data[16]).toBe(1);
  const offset = data[17]! & 128 ? 19 : 18;
  expect(
    inflateSync(data.subarray(offset), { finishFlush: constants.Z_SYNC_FLUSH }).equals(frame.rgb)
  ).toBe(true);
});

test.each([0, 6])(
  'keeps scrolling exact beside video with a %i px static gutter and then repairs',
  async (gap) => {
    const width = 1280,
      height = 768,
      stride = width * 3;
    let seed = 17;
    const surface = (offset: number) => {
      const frame = raster(width, height);
      for (let y = 0; y < height; y++) {
        frame.rgb.fill((y + offset) % 251, y * stride, y * stride + 768 * 3);
        if (y >= 128 && y < 448)
          for (let i = y * stride + (768 + gap) * 3; i < (y + 1) * stride; i++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            frame.rgb[i] = 128 + (seed >>> 28);
          }
      }
      return frame;
    };
    const jpeg = vi.fn(
      async (_rgb: Buffer, _size: { width: number; height: number }, _quality: number) =>
        Buffer.alloc(1000)
    );
    const opts = { ...options, motion: true, jpeg, scroll: 24, motionPressure: true };
    let base = surface(0);
    let texture: ReadonlySet<string> = new Set();
    const lossyTiles = new Map<number, number>();
    for (let i = 1; i <= 4; i++) {
      const frame = surface(i * 24);
      const update = (await encodeBrowserVncUpdate(frame, base, {
        ...opts,
        texture,
        lossyTiles,
        repairThrough: i
      }))!;
      expect(update.copied).toBe(true);
      expect(update.data.readUInt16BE(8)).toBe(768);
      expect(update.lossy).toBe(i > 1);
      if (i > 1) {
        expect(update.data.length).toBeLessThan(12000);
        expect(update.lossyTiles.every((tile) => tile % width >= 768)).toBe(true);
        expect(update.restoredTiles).toHaveLength(0);
      }
      for (const tile of update.lossyTiles) lossyTiles.set(tile, i + 1);
      texture = update.texture;
      base = frame;
    }
    expect(
      jpeg.mock.calls.every(([, size, quality]) => quality < 65 && size.width === 512 - gap)
    ).toBe(true);
    const still = surface(120);
    for (let y = 128; y < 448; y++)
      base.rgb.copy(still.rgb, y * stride + 768 * 3, y * stride + 768 * 3, (y + 1) * stride);
    const repair = (await encodeBrowserVncUpdate(still, base, {
      ...opts,
      texture,
      lossyTiles,
      repairThrough: 10
    }))!;
    expect(repair).toMatchObject({ copied: true, lossy: false });
    expect(new Set(repair.restoredTiles)).toEqual(new Set(lossyTiles.keys()));
  }
);

test('repairs a stationary tile beside a non-aligned scroll without copying dirty pixels', async () => {
  const width = 800,
    height = 480,
    stride = width * 3;
  const base = raster(width, height);
  for (let y = 0; y < height; y++) base.rgb.fill(y % 251, y * stride, (y + 1) * stride);
  const frame = raster(width, height, Buffer.from(base.rgb));
  for (let y = 0; y < 456; y++)
    base.rgb.copy(frame.rgb, y * stride, (y + 24) * stride, (y + 24) * stride + 503 * 3);
  const dirty = 128 * width + 512;
  const opts = { ...options, motion: true, scroll: 24, repairThrough: 1 };
  const side = (await encodeBrowserVncUpdate(frame, base, {
    ...opts,
    lossyTiles: new Map([[dirty, 1]])
  }))!;
  expect(side.copied).toBe(true);
  expect(side.restoredTiles).toEqual([dirty]);
  const overlapping = (await encodeBrowserVncUpdate(frame, base, {
    ...opts,
    lossyTiles: new Map([[dirty - 64, 10]])
  }))!;
  expect(overlapping.copied).toBe(false);
  expect(overlapping.restoredTiles).toEqual([dirty - 64]);
});

test('uses local pressure before a global downgrade and recovers with headroom', () => {
  const rate = new BrowserVncRate(false);
  rate.observe(2, 300, true, 0);
  expect(rate.motionPressure).toBe(false);
  rate.observe(3, 60, false, 180000);
  expect(rate.motionPressure).toBe(true);
  expect(rate.profile).toMatchObject({ fps: 24, scale: 1 });
  for (let i = 0; i < 6; i++) rate.observe(4, 60, true, 80000);
  expect(rate.motionPressure).toBe(true);
  for (let i = 0; i < 4; i++) rate.observe(3, 55, false, 10000);
  expect(rate.motionPressure).toBe(false);
  rate.observe(5, 240, true, 46000);
  expect(rate.motionPressure).toBe(true);
  rate.resetMotionPressure();
  expect(rate.motionPressure).toBe(false);
});

test('uses the confirmed textured picture for the first video delta, not the first still or a popup', async () => {
  const width = 512,
    height = 256;
  const picture = (phase: number) => {
    const frame = raster(width, height);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const index = 3 * (y * width + x);
        frame.rgb[index] = 30 + (((x + phase) * 3 + y * 13) % 180);
        frame.rgb[index + 1] = 35 + (((x + phase) * 5 + y * 17) % 185);
        frame.rgb[index + 2] = 40 + (((x + phase) * 7 + y * 19) % 190);
      }
    return frame;
  };
  const jpeg = vi.fn(
    async (_rgb: Buffer, _size: { width: number; height: number }, _quality: number) =>
      Buffer.alloc(1024)
  );
  const moving = { ...options, motion: true, jpeg, copyRect: false };
  const a = picture(0),
    b = picture(9);
  expect((await encodeBrowserVncUpdate(a, undefined, moving))?.lossy).toBe(false);
  expect((await encodeBrowserVncUpdate(b, a, { ...moving, motion: false }))?.lossy).toBe(false);
  expect((await encodeBrowserVncUpdate(b, a, { ...moving, tight: false }))?.lossy).toBe(false);
  expect(jpeg).not.toHaveBeenCalled();
  const delta = await encodeBrowserVncUpdate(b, a, moving);
  expect(delta?.lossy).toBe(true);
  expect(jpeg.mock.calls[0]![2]).toBeGreaterThanOrEqual(78);
});

test('never includes the stationary border of a large video in a lower-quality rectangle', async () => {
  const width = 512,
    height = 256;
  let seed = 197;
  const picture = () => {
    const frame = raster(width, height);
    for (let y = 9; y < height - 9; y++)
      for (let i = (y * width + 17) * 3; i < ((y + 1) * width - 17) * 3; i++) {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        frame.rgb[i] = seed >>> 24;
      }
    return frame;
  };
  const a = picture(),
    b = picture();
  const jpeg = vi.fn(async (_rgb: Buffer, _size: { width: number; height: number }, _q: number) =>
    Buffer.alloc(512)
  );
  for (const [quality, motionPressure, q] of [
    ['high', true, 52],
    ['medium', false, 78],
    ['low', false, 65],
    ['high', false, 80]
  ] as const) {
    const delta = (await encodeBrowserVncUpdate(b, a, {
      ...options,
      quality,
      motion: true,
      motionPressure,
      jpeg
    }))!;
    expect(delta.lossy).toBe(true);
    expect(jpeg.mock.calls.at(-1)![1]).toMatchObject({ width: 478, height: 238 });
    expect(jpeg.mock.calls.at(-1)![2]).toBe(q);
    expect(delta.data.readUInt16BE(4)).toBe(17);
    expect(delta.data.readUInt16BE(6)).toBe(9);
  }
});

test('avoids a full resize for small motion updates but backs off on persistent stalls', () => {
  const rate = new BrowserVncRate(true);
  rate.observe(5, 275, true, 38_000, 18);
  for (let i = 0; i < 18; i++) rate.observe(4, 215, true, 23_000, 18);
  expect(rate.profile).toMatchObject({ fps: 6, scale: 1 });
  for (let i = 0; i < 3; i++) rate.observe(4, 400, true, 23_000, 18);
  expect(rate.profile).toMatchObject({ fps: 4, scale: 0.65 });
});

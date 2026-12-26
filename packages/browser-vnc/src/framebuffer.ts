import { promisify } from 'node:util';
import { deflate, constants } from 'node:zlib';
import { RFB_COPY_RECT, RFB_DESKTOP_SIZE, RFB_RAW, RFB_TIGHT } from './rfb.js';

const compress = promisify(deflate);
export type Raster = Readonly<{ width: number; height: number; rgb: Buffer }>;
type Area = { x: number; y: number; width: number; height: number };
type Delta = Area & { repair: boolean };
export type BrowserVncQuality = 'low' | 'medium' | 'high';
type Rectangle = Area & { encoding: number; payload: Buffer };
export interface BrowserVncUpdate {
  data: Buffer;
  lossy: boolean;
  lossyTiles: number[];
  restoredTiles: number[];
  motion: boolean;
  copied: boolean;
  texture: ReadonlySet<string>;
  repairBytes: number;
  updates: 1 | 2;
}

const TILE = 64;
const MAX_RECT_WIDTH = 512;
const MAX_RECT_HEIGHT = 256;

function identical(frame: Raster, previous: Raster, region: Area, x = region.x, y = region.y) {
  const bytes = region.width * 3;
  if (region.width === frame.width) {
    const start = region.y * bytes,
      source = y * bytes,
      size = region.height * bytes;
    return frame.rgb.compare(previous.rgb, source, source + size, start, start + size) === 0;
  }
  for (let row = 0; row < region.height; row++) {
    const a = ((region.y + row) * frame.width + region.x) * 3;
    const b = ((y + row) * previous.width + x) * 3;
    if (
      bytes === 3
        ? frame.rgb.readUIntBE(a, 3) !== previous.rgb.readUIntBE(b, 3)
        : frame.rgb.compare(previous.rgb, b, b + bytes, a, a + bytes) !== 0
    )
      return false;
  }
  return true;
}

function trim(frame: Raster, base: Raster, area: Area): Area {
  let { x, y, width, height } = area;
  while (height > 1 && identical(frame, base, { x, y, width, height: 1 })) {
    y++;
    height--;
  }
  while (height > 1 && identical(frame, base, { x, y: y + height - 1, width, height: 1 })) height--;
  while (width > 1 && identical(frame, base, { x, y, width: 1, height })) {
    x++;
    width--;
  }
  while (width > 1 && identical(frame, base, { x: x + width - 1, y, width: 1, height })) width--;
  return { x, y, width, height };
}

function changedAreas(
  frame: Raster,
  base?: Raster,
  copied: ReadonlyArray<Area> = [],
  repairTile?: (area: Area, changed: boolean) => boolean,
  leftEdge = 0,
  rightEdge = frame.width
) {
  const areas: Delta[] = [];
  let changedPixels = 0;
  for (let y = 0, index = 0; y < frame.height;) {
    const copy = copied[index];
    if (copy?.y === y && copy.width === rightEdge - leftEdge) {
      y += copy.height;
      index++;
      continue;
    }
    const band = copy && y >= copy.y ? copy : undefined;
    const height = Math.min(TILE, (band ? band.y + band.height : (copy?.y ?? frame.height)) - y);
    for (let x = leftEdge; x < rightEdge;) {
      if (band && x === band.x) {
        x += band.width;
        continue;
      }
      const right = band && x < band.x ? band.x : rightEdge;
      // Check quiet bands and stationary rails once, not once per tile.
      // Unchanged source pixels can still require a pending JPEG repair.
      if (
        base &&
        !repairTile &&
        (x === leftEdge || (band && x === band.x + band.width)) &&
        identical(frame, base, { x, y, width: right - x, height })
      ) {
        x = right;
        continue;
      }
      const area = { x, y, width: Math.min(TILE, right - x), height };
      x += area.width;
      const changed = !base || !identical(frame, base, area);
      const repair = repairTile?.(area, changed) ?? false;
      if (!repair && !changed) continue;
      if (changed) changedPixels += area.width * area.height;
      const left = areas.at(-1);
      if (
        left?.y === y &&
        left.repair === repair &&
        left.x + left.width === area.x &&
        left.width + area.width <= MAX_RECT_WIDTH
      )
        left.width += area.width;
      else areas.push({ ...area, repair });
    }
    y += height;
    if (band && y === band.y + band.height) index++;
  }
  const prior = new Map<string, Area>();
  const merged = areas.filter((area) => {
    const key = `${area.x}:${area.width}:${area.repair}`;
    const above = prior.get(key);
    if (
      above &&
      above.y + above.height === area.y &&
      above.height + area.height <= MAX_RECT_HEIGHT
    ) {
      above.height += area.height;
      return false;
    }
    prior.set(key, area);
    return true;
  });
  return { areas: merged, changedPixels };
}

function stillMoving(frame: Raster, base: Raster, area: Area): boolean {
  // Sample only changed, due tiles. A caret should not prevent an exact refresh.
  let changed = 0;
  for (let row = 0; row < 8; row++) {
    const y = area.y + Math.floor(((row + 0.5) * area.height) / 8);
    for (let column = 0; column < 8; column++) {
      const x = area.x + Math.floor(((column + 0.5) * area.width) / 8);
      if (!identical(frame, base, { x, y, width: 1, height: 1 }) && ++changed >= 8) return true;
    }
  }
  return false;
}

// Keep an unchanged gutter out of the copied pane when that lets the side
// panel start on a repair tile. Never round into columns that actually moved.
function scrollPane(
  frame: Raster,
  base: Raster,
  copy: Area,
  reference?: ReadonlyMap<number, number>
) {
  let left = copy.x,
    right = left + copy.width;
  const innerLeft = Math.ceil(left / TILE) * TILE;
  const innerRight = right - (right % TILE);
  const quiet = (x: number, end: number) =>
    x < end && identical(frame, base, { x, y: 0, width: end - x, height: frame.height });
  if (innerRight - innerLeft >= TILE) {
    if (quiet(left, innerLeft)) left = innerLeft;
    if (right < frame.width && quiet(innerRight, right)) right = innerRight;
  }
  // Vertical copies read and write the same columns. Any JPEG tile touching
  // them forces an exact refresh first, regardless of the sampled displacement.
  if (reference)
    for (const tile of reference.keys()) {
      const x = tile % frame.width;
      if (x < right && x + TILE > left) return;
    }
  return { ...copy, x: left, width: right - left };
}

function collectTileCoverage(
  frame: Raster,
  rect: Area & { lossy?: true },
  reference: ReadonlyMap<number, number> | undefined,
  lossyTiles: number[],
  restoredTiles: number[]
) {
  if (!rect.lossy && !reference?.size) return;
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  for (let y = Math.floor(rect.y / TILE) * TILE; y < bottom; y += TILE) {
    for (let x = Math.floor(rect.x / TILE) * TILE; x < right; x += TILE) {
      const tile = y * frame.width + x;
      if (rect.lossy) lossyTiles.push(tile);
      // A precise delta can overwrite only part of a tile. Don't mark it clean.
      else if (
        reference?.has(tile) &&
        x >= rect.x &&
        y >= rect.y &&
        Math.min(x + TILE, frame.width) <= right &&
        Math.min(y + TILE, frame.height) <= bottom
      )
        restoredTiles.push(tile);
    }
  }
}

// CDP reports the document offset, not the motion of nested scrollers. Vote with
// a bounded set of distinctive horizontal samples. A vote never authorizes a copy.
function inferScroll(frame: Raster, base: Raster, hint: number, sampleWidth: number) {
  const stride = frame.width * 3;
  const bytes = sampleWidth * 3;
  // Repeated list rows vote for multiple offsets. Finish voting across the
  // viewport rather than accepting the first repeated line to reach quorum.
  const votes = new Map<number, number>();
  let best = 0,
    score = 1;
  for (let i = 1; i <= 48; i++) {
    const y = Math.floor((frame.height * ((i * 17) % 49)) / 49);
    const x = Math.floor(((frame.width - sampleWidth) * ((i * 19) % 49)) / 49) * 3;
    const offset = y * stride + x;
    const sample = frame.rgb.subarray(offset, offset + bytes);
    if (sample.equals(base.rgb.subarray(offset, offset + bytes))) continue;
    // Flat samples cannot distinguish a scrolling row from a background fill.
    if (sample.subarray(3).equals(sample.subarray(0, bytes - 3))) continue;
    const firstWord = sample.readUInt32LE(0),
      lastWord = sample.readUInt32LE(bytes - 4);
    for (let row = 0; row < frame.height; row++) {
      const source = row * stride + x;
      if (
        base.rgb.readUInt32LE(source) !== firstWord ||
        base.rgb.readUInt32LE(source + bytes - 4) !== lastWord ||
        !sample.equals(base.rgb.subarray(source, source + bytes))
      )
        continue;
      const dy = row - y;
      const count = (votes.get(dy) ?? 0) + 1;
      votes.set(dy, count);
      if (count > score || (count === score && dy === hint)) {
        best = dy;
        score = count;
      }
    }
  }
  return best;
}

// Find the widest moving strip across several scanlines. Sticky rails and
// scrollbars usually remain fixed or move at a different speed than the page.
function movingStrip(frame: Raster, base: Raster, dy: number) {
  const { width, height } = frame;
  const first = Math.max(0, -dy),
    rows = height - Math.abs(dy);
  let firstChange = width,
    lastChange = -1;
  let left = 0,
    x = 0,
    span = 0;
  for (let col = 0; col < width; col++) {
    let misses = 0;
    for (let i = 1; i <= 12; i++) {
      const y = first + Math.floor((rows * i) / 13);
      const offset = (y * width + col) * 3;
      const pixel = frame.rgb.readUIntBE(offset, 3);
      if (pixel !== base.rgb.readUIntBE(offset, 3)) {
        firstChange = Math.min(firstChange, col);
        lastChange = col;
      }
      if (pixel !== base.rgb.readUIntBE(offset + dy * width * 3, 3) && ++misses >= 5) break;
    }
    if (misses >= 5) left = col + 1;
    else if (col - left + 1 > span) {
      x = left;
      span = col - left + 1;
    }
  }
  // Sparse fixed labels can survive the mismatch threshold and break every
  // copy run. Offer the sampled damage span too; neither guess proves a match.
  const start = Math.max(x, firstChange);
  return { x, width: span, start, end: Math.min(x + span, lastChange + 1) };
}
function scrollAreas(frame: Raster, base: Raster, dy: number, x = 0, width = frame.width): Area[] {
  const first = Math.max(0, -dy);
  const last = Math.min(frame.height, frame.height - dy);
  const runs: Area[] = [];
  const row = { x, width, y: first, height: 1 };
  for (; row.y < last; row.y++) {
    if (!identical(frame, base, row, x, row.y + dy)) continue;
    // Don't emit CopyRect for bands already identical in their current position.
    const above = runs.at(-1);
    if (above && above.y + above.height === row.y) above.height++;
    else if (!identical(frame, base, row)) runs.push({ ...row });
  }
  return runs.filter(({ height }) => height >= 16);
}

function findScroll(frame: Raster, base: Raster, hint: number) {
  let dy = Number.isInteger(hint) && Math.abs(hint) < frame.height ? hint : 0;
  let areas = dy ? scrollAreas(frame, base, dy) : [];
  // A native scrollbar thumb can invalidate full rows even when all text
  // moved exactly as reported. Verify a narrower band before inferring motion.
  if (dy && frame.width >= 256) {
    const rows = areas.reduce((sum, a) => sum + a.height, 0);
    if (rows * frame.width < (frame.height - Math.abs(dy)) * (frame.width - 16)) {
      const inner = scrollAreas(frame, base, dy, 0, frame.width - 16);
      if (inner.reduce((sum, a) => sum + a.height * a.width, 0) > rows * frame.width) areas = inner;
    }
  }
  if (
    frame.width >= 128 &&
    frame.height >= 96 &&
    !areas.some((area) => area.height >= frame.height / 2)
  ) {
    // A moving inset can split otherwise reliable full-width matches. Keep
    // their verified shift while searching for one taller scrolling pane.
    // Retry short samples only when long ones fail to identify narrow content.
    const width = Math.min(96, Math.floor(frame.width / 8));
    const shift =
      (areas.length > 1 &&
        areas.reduce((rows, a) => rows + a.height, 0) >= frame.height / 2 &&
        dy) ||
      inferScroll(frame, base, dy, width) ||
      (width > 16 && inferScroll(frame, base, dy, 16)) ||
      dy;
    if (shift) {
      const strip = movingStrip(frame, base, shift);
      // Wide matches fragmented by fixed labels can count more background
      // than moving pixels. Compare their coverage inside the active columns.
      const pixels = (list: Area[]) => list.reduce((sum, a) => sum + a.width * a.height, 0);
      const activePixels = (list: Area[]) =>
        list.reduce(
          (sum, a) =>
            sum +
            Math.max(0, Math.min(a.x + a.width, strip.end) - Math.max(a.x, strip.start)) * a.height,
          0
        );
      const consider = (x: number, width: number) => {
        if (width < 64) return;
        const candidate = scrollAreas(frame, base, shift, x, width);
        if (
          pixels(candidate) > pixels(areas) ||
          (areas.length > 4 &&
            candidate.length === 1 &&
            activePixels(candidate) > activePixels(areas))
        ) {
          areas = candidate;
          dy = shift;
        }
      };
      consider(strip.x, strip.width);
      const innerWidth = strip.end - strip.start;
      if (
        innerWidth < strip.width &&
        (areas.length > 4 || pixels(areas) < (frame.width * frame.height) / 2)
      )
        consider(strip.start, innerWidth);
      // Repeated rows may differ only in a leading counter and the scrollbar.
      // Copying alternating blank lines fragments the text into costly strips.
      if (frame.width >= 512 && areas.length > 4) consider(TILE, frame.width - 2 * TILE);
    }
  }
  // A fragmented minority of matches costs more than contiguous Tight data.
  if (areas.length > 4 && areas.reduce((n, a) => n + a.height, 0) < frame.height / 2) areas = [];
  return { dy, areas };
}

function pixels(frame: Raster, area: Area): Buffer {
  const result = Buffer.allocUnsafe(area.width * area.height * 3);
  const rowBytes = area.width * 3;
  for (let y = 0; y < area.height; y++) {
    const offset = ((area.y + y) * frame.width + area.x) * 3;
    frame.rgb.copy(result, y * rowBytes, offset, offset + rowBytes);
  }
  return result;
}

// Previously moved pixels already have their final values on the RFB backbuffer.
// Repeated list rows can reuse those pixels even in the newly exposed strip.
function reuseStrip(frame: Raster, band: Area, area: Area): Rectangle | undefined {
  if (
    area.height < 8 ||
    area.height > band.height ||
    area.x < band.x ||
    area.x + area.width > band.x + band.width
  )
    return;
  const stride = frame.width * 3;
  const start = area.y * stride + area.x * 3;
  const width = area.width * 3;
  let anchor = 0;
  for (let row = 0; row < area.height; row++) {
    const offset = start + row * stride;
    if (
      !frame.rgb
        .subarray(offset, offset + width - 3)
        .equals(frame.rgb.subarray(offset + 3, offset + width))
    ) {
      anchor = row;
      break;
    }
  }
  const at = start + anchor * stride;
  let matches = 0;
  for (let y = band.y; y <= band.y + band.height - area.height; y++) {
    const source = (y + anchor) * stride + area.x * 3;
    if (frame.rgb.compare(frame.rgb, source, source + width, at, at + width) !== 0) continue;
    if (identical(frame, frame, area, area.x, y)) {
      const payload = Buffer.alloc(4);
      payload.writeUInt16BE(area.x, 0);
      payload.writeUInt16BE(y, 2);
      return { ...area, encoding: RFB_COPY_RECT, payload };
    }
    if (++matches === 4) break;
  }
}

function tightLength(size: number): Buffer {
  if (size < 128) return Buffer.from([size]);
  if (size < 16384) return Buffer.from([(size & 127) | 128, size >> 7]);
  return Buffer.from([(size & 127) | 128, ((size >> 7) & 127) | 128, size >> 14]);
}

async function tightData(data: Buffer): Promise<Buffer> {
  if (data.length < 12) return data;
  // Small lossless UI updates benefit from a deeper search. Keep large blocks fast.
  const compressed = await compress(data, {
    level: data.length < 65536 ? 6 : 1,
    finishFlush: constants.Z_SYNC_FLUSH
  });
  return Buffer.concat([tightLength(compressed.length), compressed]);
}

function paletteOf(rgb: Buffer): Map<number, number> | undefined {
  const colors = new Map<number, number>();
  let last = -1;
  for (let offset = 0; offset < rgb.length; offset += 3) {
    const color = rgb.readUIntBE(offset, 3);
    if (color === last) continue;
    last = color;
    if (colors.has(color)) continue;
    // Prefer the indexed path only for low-color UI. Photographic content
    // exits early and goes to full-color Tight or JPEG.
    if (colors.size === 32) return undefined;
    colors.set(color, colors.size);
  }
  return colors;
}

async function tightPalette(
  rgb: Buffer,
  width: number,
  colors: Map<number, number>
): Promise<Buffer> {
  const header = Buffer.alloc(3 + colors.size * 3);
  header.set([0x41, 1, colors.size - 1]); // Explicit filter 1, reset stream 0.
  for (const [color, index] of colors) header.writeUIntBE(color, 3 + index * 3, 3);
  const height = rgb.length / (width * 3);
  const mono = colors.size === 2;
  const stride = mono ? Math.ceil(width / 8) : width;
  const data = Buffer.alloc(stride * height);
  for (let y = 0, offset = 0; y < height; y++) {
    for (let x = 0; x < width; x++, offset += 3) {
      const index = colors.get(rgb.readUIntBE(offset, 3))!;
      if (mono) {
        if (index) data[y * stride + (x >> 3)]! |= 0x80 >> (x & 7);
      } else data[y * stride + x] = index;
    }
  }
  return Buffer.concat([header, await tightData(data)]);
}

function hasTexture(rgb: Buffer, width: number): boolean {
  const stride = width * 3;
  const threshold = rgb.length / 100;
  let edges = 0;
  for (let row = 0, start = 0; start < rgb.length; row++, start += stride) {
    // Rotate the sampling phase so repeated columns (e.g. a 2× canvas) do
    // not hide every edge from a fixed eight-pixel stride.
    for (let i = start + 3 * (1 + (row % 8)); i < start + stride; i += 24) {
      if (
        Math.abs(rgb[i]! - rgb[i - 3]!) +
          Math.abs(rgb[i + 1]! - rgb[i - 2]!) +
          Math.abs(rgb[i + 2]! - rgb[i - 1]!) >
          48 &&
        ++edges >= threshold
      )
        return true;
    }
  }
  return false;
}

// The standard Tight palette supports all 256 antialiasing levels. Avoid
// building a per-pixel Map for text and reject any non-gray color exactly.
const grayHeader = Buffer.from([
  0x41,
  1,
  255,
  ...Array.from({ length: 768 }, (_, i) => Math.floor(i / 3))
]);
function grayText(rgb: Buffer) {
  if (rgb.length < 12 * 1024) return;
  if (rgb[0] !== rgb[1] || rgb[0] !== rgb[2]) return;
  const indices = Buffer.allocUnsafe(rgb.length / 3);
  let flat = 0;
  for (let i = 0; i < rgb.length; i += 3) {
    const value = rgb[i]!;
    if (value !== rgb[i + 1] || value !== rgb[i + 2]) return;
    indices[i / 3] = value;
    if (value === rgb[i - 3]) flat++;
  }
  // Let textured photographs keep the regular motion/JPEG decision.
  if (flat >= indices.length / 2) return indices;
}

// A video may already be playing in the initial lossless capture. Require
// texture in both pictures and widespread change before compressing its first
// delta. A new image on a flat surface still needs a second costly update.
function texturedTransition(frame: Raster, base: Raster, area: Area) {
  if (area.height < 16) return false;
  const offset = 8 * frame.width * 3;
  let samples = 0;
  for (let row = 0; row < 8; row++) {
    const y = area.y + Math.floor(((row + 0.5) * (area.height - 8)) / 8);
    for (let col = 0; col < 8; col++) {
      const x = area.x + Math.floor(((col + 0.5) * area.width) / 8);
      const at = (y * frame.width + x) * 3;
      if (base.rgb.readUIntBE(at, 3) === frame.rgb.readUIntBE(at, 3)) continue;
      if (contrast(base.rgb, at, at + offset) && contrast(frame.rgb, at, at + offset)) samples++;
    }
  }
  return samples >= 36;
}

function contrast(rgb: Buffer, a: number, b: number) {
  return (
    Math.abs(rgb[a]! - rgb[b]!) +
      Math.abs(rgb[a + 1]! - rgb[b + 1]!) +
      Math.abs(rgb[a + 2]! - rgb[b + 2]!) >
    36
  );
}

async function rectangle(
  frame: Raster,
  area: Area,
  options: Parameters<typeof encodeBrowserVncUpdate>[2],
  motion: boolean,
  track?: { key: string; next: Set<string>; base: Raster }
): Promise<Rectangle & { lossy?: true }> {
  const rgb = pixels(frame, area);
  if (!options.tight) {
    const payload = Buffer.alloc((rgb.length / 3) * 4);
    for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
      payload[j] = rgb[i]!;
      payload[j + 1] = rgb[i + 1]!;
      payload[j + 2] = rgb[i + 2]!;
    }
    return { ...area, encoding: RFB_RAW, payload };
  }
  const palette = paletteOf(rgb);
  if (palette?.size === 1)
    return { ...area, encoding: RFB_TIGHT, payload: Buffer.from([0x80, ...rgb.subarray(0, 3)]) };
  if (palette && rgb.length >= 96)
    return { ...area, encoding: RFB_TIGHT, payload: await tightPalette(rgb, area.width, palette) };
  const gray = !palette && grayText(rgb);
  if (gray) {
    const indices = await tightData(gray);
    // For flat gradients the palette can dwarf the compressed pixels. Only
    // pay for a second deflate when the header dominates the indexed payload.
    if (indices.length < grayHeader.length) {
      const direct = await tightData(rgb);
      if (1 + direct.length <= grayHeader.length + indices.length)
        return { ...area, encoding: RFB_TIGHT, payload: Buffer.concat([Buffer.of(1), direct]) };
    }
    return { ...area, encoding: RFB_TIGHT, payload: Buffer.concat([grayHeader, indices]) };
  }
  const jpeg = options.jpeg;
  if ((!motion && !track) || !jpeg || rgb.length < 48 * 1024)
    return {
      ...area,
      encoding: RFB_TIGHT,
      payload: Buffer.concat([Buffer.of(1), await tightData(rgb)])
    };

  const data = await compress(rgb, { level: 1, finishFlush: constants.Z_SYNC_FLUSH });
  // Fine texture can be expensive even when adjacent pixels have low contrast.
  // Without strong texture evidence in both frames, wait for a repeated costly update.
  const dense = data.length > rgb.length * 0.28;
  if (dense && track) track.next.add(track.key);
  const sustained =
    dense &&
    track &&
    (options.texture?.has(track.key) || texturedTransition(frame, track.base, area));
  if (sustained || (motion && data.length >= rgb.length / 8 && hasTexture(rgb, area.width))) {
    const normal = { high: 90, medium: 78, low: 65 }[options.quality];
    // Cap only confirmed texture. The cheaper tier trades detail for shorter
    // transfers; neither tier may exceed the selected profile or affect repairs.
    const quality = sustained ? Math.min(normal, options.motionPressure ? 52 : 80) : normal;
    const image = await jpeg(rgb, area, quality);
    if (image.length < data.length * 0.8)
      return {
        ...area,
        encoding: RFB_TIGHT,
        payload: Buffer.concat([Buffer.of(0x90), tightLength(image.length), image]),
        lossy: true
      };
  }
  return {
    ...area,
    encoding: RFB_TIGHT,
    payload: Buffer.concat([Buffer.of(1), tightLength(data.length), data])
  };
}

function update(rects: Rectangle[]): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt16BE(rects.length, 2);
  return Buffer.concat([
    header,
    ...rects.flatMap(({ x, y, width, height, encoding, payload }) => {
      const rect = Buffer.allocUnsafe(12);
      rect.writeUInt16BE(x, 0);
      rect.writeUInt16BE(y, 2);
      rect.writeUInt16BE(width, 4);
      rect.writeUInt16BE(height, 6);
      rect.writeInt32BE(encoding, 8);
      return [rect, payload];
    })
  ]);
}

/** Produce standard RFB framebuffer updates relative to the exact, ordered
 * raster. The caller owns pacing, acknowledgments and coverage of lossy pixels. */
export async function encodeBrowserVncUpdate(
  frame: Raster,
  previous: Raster | undefined,
  options: {
    resize: boolean;
    tight: boolean;
    copyRect: boolean;
    scroll?: number;
    motion?: boolean;
    motionResize?: boolean;
    motionPressure?: boolean;
    texture?: ReadonlySet<string>;
    // Keys are 64px tile origins as pixel offsets in the confirmed raster.
    lossyTiles?: ReadonlyMap<number, number>;
    repairThrough?: number;
    quality: BrowserVncQuality;
    jpeg?: (
      rgb: Buffer,
      size: { width: number; height: number },
      quality: number
    ) => Promise<Buffer>;
  }
): Promise<BrowserVncUpdate | undefined> {
  const base =
    previous?.width === frame.width && previous.height === frame.height ? previous : undefined;
  if (base && !options.lossyTiles?.size && frame.rgb.equals(base.rgb)) return undefined;
  const { dy, areas: scroll } =
    base && options.copyRect ? findScroll(frame, base, options.scroll ?? 0) : { dy: 0, areas: [] };
  const scrolling = scroll.reduce((rows, area) => rows + area.height, 0) >= frame.height / 2;
  const reference = base && options.lossyTiles?.size ? options.lossyTiles : undefined;
  // A full-height column partition keeps the side panels on a stable tile grid
  // even as the scroll offset changes. Never copy from or across a dirty column.
  const partition = reference || (options.motion && options.tight && options.jpeg);
  const candidate = partition && scrolling && scroll.length === 1 ? scroll[0] : undefined;
  const pane =
    base && candidate && candidate.width < frame.width
      ? scrollPane(frame, base, candidate, reference)
      : undefined;
  const repairScroll = scrolling && !!reference && !pane;
  const rects: Rectangle[] = [];
  const copied = pane ? [pane] : reference ? [] : scroll;
  if (copied.length) {
    // Move in source-safe order; an earlier rectangle must not overwrite the
    // source of a later one. Pixel rectangles follow all copies.
    for (const area of dy > 0 ? copied : [...copied].reverse()) {
      const payload = Buffer.alloc(4);
      payload.writeUInt16BE(area.x, 0);
      payload.writeUInt16BE(area.y + dy, 2);
      rects.push({ ...area, encoding: RFB_COPY_RECT, payload });
    }
  }
  const repairTile =
    base &&
    reference &&
    ((area: Area, changed: boolean) => {
      const due = reference.get(area.y * frame.width + area.x);
      return (
        due !== undefined &&
        (repairScroll ||
          (due <= (options.repairThrough ?? -Infinity) &&
            (!options.motion || !changed || !stillMoving(frame, base, area))))
      );
    });
  const { areas: deltas, changedPixels: changed } = pane
    ? changedAreas(frame, base, copied, undefined, pane.x, pane.x + pane.width)
    : changedAreas(frame, base, copied, repairTile);
  let changedPixels = changed;
  const leftGrid = pane ? pane.x - (pane.x % TILE) : 0;
  const rightGrid = pane
    ? Math.min(frame.width, Math.ceil((pane.x + pane.width) / TILE) * TILE)
    : 0;
  if (pane) {
    // Partial tiles sharing the pane boundary stay lossless. Start each outer
    // panel at a real tile origin so its pending repairs remain addressable.
    const end = pane.x + pane.width;
    for (const [left, right] of [
      [0, leftGrid],
      [leftGrid, pane.x],
      [end, rightGrid],
      [rightGrid, frame.width]
    ] as const) {
      if (left === right) continue;
      const side = changedAreas(frame, base, [], repairTile, left, right);
      deltas.push(...side.areas);
      changedPixels += side.changedPixels;
    }
  }
  const band = copied.find((r) => r.height >= frame.height / 2);
  const areas: Delta[] = [];
  for (const area of deltas) {
    if (!band || area.width < 128 || area.height < 8) {
      areas.push(area);
      continue;
    }
    for (let x = area.x; x < area.x + area.width; x += 128) {
      const strip = { ...area, x, width: Math.min(128, area.x + area.width - x) };
      const reuse = reuseStrip(frame, band, strip);
      if (reuse) {
        rects.push(reuse);
        changedPixels -= strip.width * strip.height;
        continue;
      }
      const last = areas.at(-1);
      if (
        last &&
        x > area.x &&
        last.x + last.width === x &&
        last.y === area.y &&
        last.height === area.height
      )
        last.width += strip.width;
      else areas.push(strip);
    }
  }
  if (!areas.length && !rects.length) return undefined;
  // Coarse tiles make discovery and merging cheap. Trim the merged delta
  // when it is local so a caret does not retransmit the text behind it.
  const broad = changedPixels > (frame.width * frame.height) / 4;
  const motion =
    !repairScroll && options.motion === true && (!!base || options.motionResize === true) && broad;
  const texture = new Set<string>();
  const trackTexture =
    options.motion &&
    options.jpeg &&
    !repairScroll &&
    (!copied.length || !!pane) &&
    changedPixels >= 65536;
  const lossyTiles: number[] = [];
  const restoredTiles: number[] = [];
  let repairBytes = 0;
  for (let i = 0; i < areas.length; i += 4) {
    const batch = await Promise.all(
      areas.slice(i, i + 4).map(async (area) => {
        // Trim broad video too: the tile border may contain static controls.
        const bounds =
          base && !area.repair && (!broad || trackTexture) ? trim(frame, base, area) : area;
        const outside = !pane || area.x >= rightGrid || area.x + area.width <= leftGrid;
        const allowLossy = outside && !area.repair;
        const track =
          base && trackTexture && allowLossy
            ? {
                key: `${bounds.x}:${bounds.y}:${bounds.width}:${bounds.height}`,
                next: texture,
                base
              }
            : undefined;
        const rect = await rectangle(frame, bounds, options, motion && allowLossy, track);
        return { rect, repair: area.repair };
      })
    );
    for (const { rect, repair } of batch) {
      rects.push(rect);
      if (repair) repairBytes += 12 + rect.payload.length;
      collectTileCoverage(frame, rect, reference, lossyTiles, restoredTiles);
    }
  }
  const pixels = update(rects);
  const result = {
    copied: copied.length > 0,
    texture,
    lossy: lossyTiles.length > 0,
    lossyTiles,
    restoredTiles,
    motion: motion || lossyTiles.length > 0,
    repairBytes
  };
  if (!options.resize) return { data: pixels, ...result, updates: 1 };
  // RFC 6143 requires DesktopSize to be the last rectangle in its update.
  const resize = update([
    {
      x: 0,
      y: 0,
      width: frame.width,
      height: frame.height,
      encoding: RFB_DESKTOP_SIZE,
      payload: Buffer.alloc(0)
    }
  ]);
  return { data: Buffer.concat([resize, pixels]), ...result, updates: 2 };
}

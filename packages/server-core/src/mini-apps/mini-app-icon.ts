import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const installationSizes = [32, 180, 192, 512];
/** Only bounded static shapes are eligible for host display. Other assets stay
 * in the original package and can still be used by the isolated app itself. */
const shapes = new Set([
  'svg',
  'g',
  'rect',
  'path',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon'
]);
const attrs = new Set(
  'xmlns viewBox width height x y x1 x2 y1 y2 rx ry cx cy r fill stroke stroke-width stroke-linejoin stroke-linecap fill-rule opacity fill-opacity stroke-opacity d points transform'.split(
    ' '
  )
);
export function miniAppIconType(path: string, bytes: Buffer) {
  if (bytes.length > 512 * 1024) return;
  if (/\.png$/iu.test(path)) {
    if (
      bytes.length < 33 ||
      bytes.readBigUInt64BE() !== 0x89504e470d0a1a0an ||
      bytes.toString('ascii', 12, 16) !== 'IHDR'
    )
      return;
    const w = bytes.readUInt32BE(16),
      h = bytes.readUInt32BE(20);
    if (!w || !h || w > 2048 || h > 2048 || bytes.includes('acTL')) return;
    return 'image/png';
  }
  if (!/\.svg$/iu.test(path) || bytes.length > 32768) return;
  const source = bytes.toString('utf8').trim();
  if (!source.startsWith('<svg ') || !source.endsWith('</svg>')) return;
  const tags = /<(\/?)([a-z]+)([^<>]*)>/gy;
  const attributes = /\s+([a-zA-Z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gy;
  let cursor = 0,
    count = 0;
  const stack: string[] = [];
  while (cursor < source.length) {
    tags.lastIndex = cursor;
    const tag = tags.exec(source);
    if (!tag || !shapes.has(tag[2]!) || ++count > 256 || stack.length > 16) return;
    cursor = tags.lastIndex;
    while (/\s/u.test(source[cursor] ?? '')) cursor++;
    const tail = tag[3]!.trimEnd();
    if (tag[1]) {
      if (tail || stack.pop() !== tag[2]) return;
      continue;
    }
    if (cursor > 0 && count !== 1 && (!stack.length || tag[2] === 'svg')) return;
    const values = tail.endsWith('/') ? tail.slice(0, -1).trimEnd() : tail;
    if (!tail.endsWith('/')) stack.push(tag[2]!);
    let offset = 0;
    while (offset < values.length) {
      attributes.lastIndex = offset;
      const attr = attributes.exec(values);
      if (!attr || !attrs.has(attr[1]!)) return;
      const value = attr[2] ?? attr[3]!;
      if (attr[1] === 'xmlns') {
        if (value !== 'http://www.w3.org/2000/svg') return;
      } else if (!/^[a-z0-9.,#%() +\s-]+$/iu.test(value) || /url\s*\(/iu.test(value)) return;
      if (
        tag[2] === 'svg' &&
        ['width', 'height'].includes(attr[1]!) &&
        !(Number(value) > 0 && Number(value) <= 2048)
      )
        return;
      offset = attributes.lastIndex;
    }
  }
  if (!stack.length) return 'image/svg+xml';
}
/** Bound both decoding work and the number of retained derived icons. Source
 * bytes are never served by these public routes. */
async function rasterize(bytes: Buffer, sizes: readonly number[]) {
  const sharp = require('sharp');
  const image = sharp(bytes, { limitInputPixels: 2048 * 2048, failOn: 'warning' });
  const icons = new Map<number, Buffer>();
  for (const size of sizes) {
    const png: Buffer = await image
      .clone()
      .resize(size, size, { fit: 'contain', background: '#00000000' })
      .png()
      .toBuffer();
    icons.set(size, png);
  }
  return icons;
}
export function createMiniAppIcons() {
  const cache = new Map<string, Promise<Map<number, Buffer>>>();
  return async (path: string | undefined, bytes: Buffer | null | undefined, size?: number) => {
    if (!path || !bytes || !miniAppIconType(path, bytes))
      return { digest: '', icons: new Map<number, Buffer>() };
    const digest = createHash('sha256').update(bytes).digest('hex');
    // Only installation metadata needs the complete set. A rail icon should
    // never trigger a 512px rasterization or change the public content digest.
    const key = digest + ':' + (size ?? 'install');
    let pending = cache.get(key);
    if (!pending) {
      if (cache.size >= 16) cache.delete(cache.keys().next().value!);
      pending = rasterize(bytes, size === undefined ? installationSizes : [size]).catch(
        () => new Map<number, Buffer>()
      );
      cache.set(key, pending);
    }
    return { digest, icons: await pending };
  };
}

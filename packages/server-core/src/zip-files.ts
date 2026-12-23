import { crc32, inflateRawSync } from 'node:zlib';
function invalid(): never {
  throw Error('ZIP_INVALID');
}
function limit(): never {
  throw Error('ZIP_LIMIT');
}
/** Reject ambiguous names before a map can overwrite an earlier file. */
export function createArchiveIndex(reserved?: string) {
  const names = new Map<string, string>(),
    explicit = new Set<string>();
  return (path: string, directory = false) => {
    // Include implicit parent directories: a/b and A/c or a/b and a must not alias on another OS.
    const parts = (directory ? path.slice(0, -1) : path).split('/');
    let prefix = '';
    for (const [i, part] of parts.entries()) {
      if (
        !part ||
        /[. ]$/u.test(part) ||
        /[<>:"\\|?*\p{Cc}]/u.test(part) ||
        Buffer.byteLength(part) > 255 ||
        /^(?:con|aux|nul|prn|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part)
      )
        invalid();
      prefix += part;
      const key = prefix.normalize('NFC').toLowerCase();
      if (key === reserved) invalid();
      if (directory || i < parts.length - 1) prefix += '/';
      if (names.has(key) && names.get(key) !== prefix) invalid();
      names.set(key, prefix);
    }
    if (explicit.has(path)) invalid();
    explicit.add(path);
  };
}
/** Read only ordinary ZIP32 files, in memory under a cumulative ceiling. Never extract client paths. */
export function readZipFiles(
  zip: Buffer,
  limits: {
    compressed: number;
    bytes: number;
    files: number;
    path: number;
    reserved?: string;
    fileBytes?: number;
  }
) {
  if (zip.length > limits.compressed) limit();
  const end = zip.lastIndexOf(Buffer.from([80, 75, 5, 6]));
  if (
    end < 0 ||
    end + 22 + zip.readUInt16LE(end + 20) !== zip.length ||
    zip.readUInt32LE(end + 4) !== 0
  )
    invalid();
  const count = zip.readUInt16LE(end + 10);
  let pos = zip.readUInt32LE(end + 16),
    remaining = limits.bytes;
  if (zip.readUInt16LE(end + 8) !== count || pos + zip.readUInt32LE(end + 12) !== end) invalid();
  if (count > 2 * limits.files) limit();
  const files = new Map<string, Buffer>();
  const register = createArchiveIndex(limits.reserved);
  const index = pos;
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(pos) !== 0x02014b50) invalid();
    const flags = zip.readUInt16LE(pos + 8),
      method = zip.readUInt16LE(pos + 10);
    const checksum = zip.readUInt32LE(pos + 16),
      length = zip.readUInt32LE(pos + 20),
      size = zip.readUInt32LE(pos + 24);
    const n = zip.readUInt16LE(pos + 28),
      local = zip.readUInt32LE(pos + 42),
      type = zip.readUInt16LE(pos + 40) & 0xf000;
    const raw = zip.subarray(pos + 46, pos + 46 + n),
      path = raw.toString('utf8');
    pos += 46 + n + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32);
    const directory = path.endsWith('/');
    if (size > remaining || size > (limits.fileBytes ?? limits.bytes) || path.length > limits.path)
      limit();
    if (
      pos > end ||
      !Buffer.from(path).equals(raw) ||
      flags & ~0x80e ||
      (method !== 0 && method !== 8) ||
      (type !== 0 && type !== (directory ? 0x4000 : 0x8000)) ||
      (directory && size !== 0) ||
      (directory && path.length === 1)
    )
      invalid();
    register(path, directory);
    if (
      zip.readUInt32LE(local) !== 0x04034b50 ||
      zip.readUInt16LE(local + 6) !== flags ||
      zip.readUInt16LE(local + 8) !== method ||
      zip.readUInt16LE(local + 26) !== n ||
      !zip.subarray(local + 30, local + 30 + n).equals(raw)
    )
      invalid();
    const start = local + 30 + n + zip.readUInt16LE(local + 28);
    if (start + length > index) invalid();
    const compressed = zip.subarray(start, start + length);
    const data =
      method === 0
        ? compressed
        : inflateRawSync(compressed, { maxOutputLength: Math.max(size, 1) });
    if (data.length !== size || crc32(data) !== checksum) invalid();
    remaining -= size;
    if (!directory) files.set(path, data);
  }
  if (pos !== end) invalid();
  if (files.size > limits.files) limit();
  return files;
}

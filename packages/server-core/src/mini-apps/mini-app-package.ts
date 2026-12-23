import { crc32, deflateRawSync } from 'node:zlib';
import {
  miniAppLimits as limits,
  miniAppApiRevision,
  miniAppManifestSchema,
  type MiniAppManifest
} from '@myagentroam/protocol';
import { createArchiveIndex, readZipFiles } from '../zip-files.js';

interface SourceFile {
  path: string;
  bytes: Buffer;
}
function invalid(): never {
  throw Error('APP_PACKAGE_INVALID');
}
function limit(): never {
  throw Error('APP_PACKAGE_LIMIT');
}
function collect(input: readonly SourceFile[]) {
  if (input.length > limits.files) limit();
  const register = createArchiveIndex();
  const files = new Map<string, Buffer>();
  let total = 0;
  for (const { path, bytes } of input) {
    if (!Buffer.isBuffer(bytes) || typeof path !== 'string') invalid();
    if (bytes.length > limits.fileBytes || (total += bytes.length) > limits.bytes) limit();
    register(path);
    files.set(path, bytes);
  }
  return files;
}
/** A single normalization boundary for imported ZIPs and Chat file sets. Never
 * execute uploaded files. Retain unknown revision numbers for explicit adaptation. */
export function prepareMiniAppPackage(
  input: Buffer | readonly SourceFile[],
  baseRevision: number | null = miniAppApiRevision,
  adaptToCurrent = false
) {
  try {
    const files = Buffer.isBuffer(input) ? readZipFiles(input, limits) : collect(input);
    let size = 0;
    for (const [path, data] of files) {
      if (Buffer.byteLength(path) > limits.path) limit();
      if (path !== 'app.json' && /^app\.json(?:\/|$)/iu.test(path)) invalid();
      size += data.length;
    }
    const raw = files.get('app.json');
    const source: unknown = raw
      ? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
      : {};
    if (!source || typeof source !== 'object' || Array.isArray(source)) invalid();
    const manifest = miniAppManifestSchema.parse({
      apiRevision: baseRevision,
      ...source,
      ...(adaptToCurrent ? { apiRevision: miniAppApiRevision } : {})
    }) as MiniAppManifest;
    for (const path of [manifest.entry, manifest.widget?.entry])
      if (path !== undefined && (!/\.html?$/iu.test(path) || !files.has(path))) invalid();
    if (manifest.apiRevision !== null)
      for (const path of new Set([manifest.entry, manifest.widget?.entry])) {
        if (!path) continue;
        const html = files.get(path)!.toString('utf8');
        for (const match of html.matchAll(
          /<script\b[^>]*\btype\s*=\s*(?:["']importmap["']|importmap)[^>]*>([\s\S]*?)<\/script\s*>/giu
        )) {
          const map = JSON.parse(match[1]!);
          for (const imports of [map.imports, ...Object.values(map.scopes ?? {})])
            if (imports && Object.hasOwn(imports, 'mar:ui')) invalid();
        }
      }
    for (const path of [manifest.icon, manifest.maskableIcon])
      if (path !== undefined && (!/\.(svg|png)$/iu.test(path) || !files.has(path))) invalid();
    const normalized = Buffer.from(JSON.stringify(manifest));
    size += normalized.length - (raw?.length ?? 0);
    files.set('app.json', normalized);
    if (files.size > limits.files || size > limits.bytes || normalized.length > limits.fileBytes)
      limit();
    return {
      files,
      manifest,
      size,
      needsAdaptation: manifest.apiRevision !== null && manifest.apiRevision !== miniAppApiRevision
    };
  } catch (error) {
    if (error instanceof Error && ['ZIP_LIMIT', 'APP_PACKAGE_LIMIT'].includes(error.message))
      limit();
    invalid();
  }
}

/** ZIP32 export of the normalized snapshot only. No account settings or runtime data. */
export function exportMiniAppPackage({ files }: { files: ReadonlyMap<string, Buffer> }) {
  const body: Buffer[] = [],
    index: Buffer[] = [];
  let offset = 0;
  for (const [path, data] of files) {
    const name = Buffer.from(path),
      compressed = deflateRawSync(data),
      header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(33, 12);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    header.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    body.push(header, name, compressed);
    index.push(record, name);
    offset += header.length + name.length + compressed.length;
  }
  const directory = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, directory, end]);
}

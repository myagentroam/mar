import { createHash } from 'node:crypto';
import { crc32, inflateRawSync } from 'node:zlib';
import {
  connectorManifestSchema,
  connectorUploadLimits,
  indexConnectorSkills,
  type ConnectorManifest
} from '@myagentroam/protocol';

export const maxZipBytes = connectorUploadLimits.bytes;
function invalid(): never {
  throw new Error('CONNECTOR_UPLOAD_INVALID');
}

/** Read only ordinary ZIP32 files, in memory under a cumulative ceiling. Never extract client paths. */
function filesFromZip(zip: Buffer) {
  if (!Buffer.isBuffer(zip) || zip.length > maxZipBytes) invalid();
  const end = zip.lastIndexOf(Buffer.from([80, 75, 5, 6]));
  if (
    end < 0 ||
    end + 22 + zip.readUInt16LE(end + 20) !== zip.length ||
    zip.readUInt32LE(end + 4) !== 0
  )
    invalid();
  const count = zip.readUInt16LE(end + 10);
  let pos = zip.readUInt32LE(end + 16),
    remaining = connectorUploadLimits.bytes;
  if (
    count > 2 * connectorUploadLimits.files ||
    zip.readUInt16LE(end + 8) !== count ||
    pos + zip.readUInt32LE(end + 12) !== end
  )
    invalid();
  const files = new Map<string, Buffer>(),
    names = new Map<string, string>();
  const explicit = new Set<string>();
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
    if (
      pos > end ||
      size > remaining ||
      path.length > connectorUploadLimits.path ||
      !Buffer.from(path).equals(raw) ||
      flags & ~0x80e ||
      (method !== 0 && method !== 8) ||
      (type !== 0 && type !== (directory ? 0x4000 : 0x8000)) ||
      (directory && size !== 0) ||
      (directory && path.length === 1)
    )
      invalid();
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
      if (key === '.connector-install.json') invalid();
      if (directory || i < parts.length - 1) prefix += '/';
      if (names.has(key) && names.get(key) !== prefix) invalid();
      names.set(key, prefix);
    }
    if (explicit.has(path)) invalid();
    explicit.add(path);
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
  if (pos !== end || files.size > connectorUploadLimits.files) invalid();
  return files;
}

// An upload may select one flat form via a public discriminator. Every branch must
// independently satisfy the same credential contract, including inactive branches.
function validateSettings({ configSchema: schema, credentials: bindings = {} }: ConnectorManifest) {
  if (schema?.oneOf && (schema.properties || schema.required)) invalid();
  let discriminator: string | undefined;
  const choices = new Set<string>();
  for (const branch of schema?.oneOf ?? [
    { properties: schema?.properties ?? {}, required: schema?.required ?? [] }
  ]) {
    const fields = branch.properties ?? {};
    if (schema?.oneOf) {
      const constants = Object.entries(fields).filter(([, field]) => field.const !== undefined);
      const [key, field] = constants[0] ?? [];
      if (
        constants.length !== 1 ||
        !key ||
        field?.type !== 'string' ||
        !field.const?.trim() ||
        field.writeOnly ||
        field.format ||
        field.enum ||
        field.default !== undefined ||
        !branch.required?.includes(key) ||
        (discriminator && discriminator !== key) ||
        choices.has(field.const)
      )
        invalid();
      discriminator = key;
      choices.add(field.const);
    }
    const reserved = (key: string) => Object.hasOwn(Object.prototype, key) || key === 'prototype';
    if (branch.required?.some((k) => !Object.hasOwn(fields, k))) invalid();
    for (const [key, field] of Object.entries(fields)) {
      if (
        reserved(key) ||
        (key !== discriminator && field.const !== undefined) ||
        (field.enum &&
          (field.writeOnly ||
            field.type !== 'string' ||
            !field.enum.length ||
            (field.default !== undefined && !field.enum.includes(String(field.default))))) ||
        field.format === 'codex-credential' ||
        (field.format === 'socks5-url' && !field.writeOnly) ||
        (field.default !== undefined && typeof field.default !== field.type) ||
        (field.writeOnly &&
          (field.default !== undefined || !Object.values(bindings).some((c) => c.field === key)))
      )
        invalid();
    }
    for (const [key, b] of Object.entries(bindings)) {
      const f = fields[b.field];
      if (
        reserved(key) ||
        (key !== b.field && fields[key]?.writeOnly) ||
        b.type === 'CODEX_OAUTH' ||
        !f?.writeOnly ||
        f.type !== 'string' ||
        (b.type === 'SOCKS5_URL') !== (f.format === 'socks5-url')
      )
        invalid();
    }
  }
}

/** User packages can supply scripts and instructions, never host modules or OAuth lookups. */
function validateUpload(m: ConnectorManifest, files: Map<string, Buffer>) {
  if (
    m.entry ||
    m.tools?.length ||
    m.runtimeApiVersion !== 1 ||
    m.sourceId !== undefined ||
    new Set(m.scenes).size !== m.scenes.length ||
    ['imagegen', 'media-tools', 'voice-tts', 'voice-asr'].includes(m.id) ||
    !/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/u.test(m.version) ||
    (!m.skills?.length && !m.setup)
  )
    invalid();
  validateSettings(m);
  const bindings = m.credentials ?? {};
  // Script names share the same environment key after case and hyphen normalization.
  const scriptNames = new Set<string>();
  for (const script of m.scripts ?? []) {
    const key = script.name.toLowerCase().replaceAll('-', '_');
    if (
      scriptNames.has(key) ||
      !files.get(script.file)?.length ||
      script.credentials.some((k) => !Object.hasOwn(bindings, k))
    )
      invalid();
    scriptNames.add(key);
  }
  for (const path of [
    ...(m.setup ? ['SKILL.md'] : []),
    ...(m.skills ?? []).map((skill) => `skills/${skill.name}/SKILL.md`)
  ]) {
    const body = files.get(path);
    if (!body || body.length > 65536 || !body.toString('utf8').trim()) invalid();
  }
}

export function prepareUpload(zip: Buffer, id: string) {
  try {
    const files = filesFromZip(zip);
    const json = files.get('connector.json');
    if (!json || json.length > 65536) invalid();
    const source = indexConnectorSkills(
      connectorManifestSchema.parse(JSON.parse(json.toString('utf8'))),
      files.keys()
    );
    validateUpload(source, files);
    const manifest = { ...source, sourceId: source.id, id };
    files.set('connector.json', Buffer.from(JSON.stringify(manifest)));
    const archive = Buffer.from(
      JSON.stringify({
        files: Array.from(files, ([path, bytes]) => ({ path, content: bytes.toString('base64') }))
      })
    );
    // The encoded archive, including names and base64, must fit connector_uploads.archive (MEDIUMBLOB).
    if (archive.length >= 2 ** 24) invalid();
    const descriptor = {
      id,
      version: manifest.version,
      configVersion: manifest.configVersion,
      runtimeApiVersion: manifest.runtimeApiVersion,
      contentHash: createHash('sha256').update(archive).digest('hex'),
      size: archive.length
    };
    return { sourceId: source.id, manifest, descriptor, archive };
  } catch {
    return invalid();
  }
}

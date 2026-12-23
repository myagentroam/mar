import { createHash } from 'node:crypto';
import { readZipFiles } from './zip-files.js';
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
    const files = readZipFiles(zip, {
      ...connectorUploadLimits,
      compressed: maxZipBytes,
      reserved: '.connector-install.json'
    });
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

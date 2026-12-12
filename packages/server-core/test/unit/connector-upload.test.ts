import { describe, it, expect } from 'vitest';
import { crc32, deflateRawSync } from 'node:zlib';
import { userApiKeyCreateSchema } from '@myagentroam/protocol';
import { prepareUpload } from '../../src/connector-upload.js';

function zip(files: [string, string][]) {
  const parts: Buffer[] = [],
    index: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text),
      compressed = deflateRawSync(data),
      path = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(path.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    local.copy(central, 6, 4);
    central.writeUInt32LE(offset, 42);
    parts.push(local, path, compressed);
    index.push(central, path);
    offset += local.length + path.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(Buffer.concat(index).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...index, end]);
}
const manifest = {
  id: 'demo',
  name: 'Demo',
  version: '1.0.0',
  manifestVersion: 1,
  configVersion: 1,
  runtimeApiVersion: 1,
  scenes: ['RUN'],
  scripts: [{ name: 'custom-hello', file: 'scripts/hello.sh' }]
};
const file: [string, string] = ['scripts/hello.sh', '#!/bin/sh\necho hello'];
function bundle(overrides: object = {}, extra: [string, string][] = []) {
  return zip([['connector.json', JSON.stringify({ ...manifest, ...overrides })], file, ...extra]);
}
describe('custom connector boundary', () => {
  it('uses one business switch, not a read-secret or package-specific operation', () => {
    const key = (connectors: string[]) =>
      userApiKeyCreateSchema.safeParse({ name: 'Agent', expiresAt: null, metadata: { connectors } })
        .success;
    expect(key(['manage'])).toBe(true);
    expect(key([])).toBe(true);
    for (const op of ['*', 'upload', 'view', 'update', 'credentials'])
      expect(key([op])).toBe(false);
  });
  it('converts ZIP to the exact Node archive under a Server-issued identity', () => {
    const pkg = prepareUpload(bundle(), 'custom-id');
    expect(pkg.manifest.id).toBe('custom-id');
    expect(pkg.sourceId).toBe('demo');
    expect(pkg.descriptor.size).toBe(pkg.archive.length);
    expect(JSON.parse(pkg.archive.toString()).files).toContainEqual({
      path: file[0],
      content: Buffer.from(file[1]).toString('base64')
    });
  });
  it('rejects public proxies, default secrets and ambiguous credential aliases at upload', () => {
    const relay = { type: 'string', format: 'socks5-url', 'x-labelKey': 'relay' };
    const hidden = { ...relay, writeOnly: true };
    const binding = { type: 'SOCKS5_URL', field: 'relay' };
    const parse = (properties: object, credentials: object) =>
      prepareUpload(
        bundle({
          configSchema: { type: 'object', additionalProperties: false, properties },
          credentials
        }),
        'custom-id'
      );
    expect(() => parse({ relay }, {})).toThrow('CONNECTOR_UPLOAD_INVALID');
    expect(() =>
      parse({ relay: { ...hidden, default: 'socks5://localhost:1080' } }, { proxy: binding })
    ).toThrow('CONNECTOR_UPLOAD_INVALID');
    expect(() => parse({ relay: hidden }, { proxy: { ...binding, type: 'API_KEY' } })).toThrow(
      'CONNECTOR_UPLOAD_INVALID'
    );
    expect(() =>
      parse(
        { relay: hidden, second: hidden },
        { second: binding, another: { ...binding, field: 'second' } }
      )
    ).toThrow('CONNECTOR_UPLOAD_INVALID');
    expect(parse({ relay: hidden }, { proxy: binding }).manifest.credentials).toEqual({
      proxy: binding
    });
  });
  it.each([
    { entry: 'scripts/hello.sh' },
    { tools: ['exec'] },
    { scenes: ['PLAN'] },
    { id: 'imagegen' },
    { scripts: [{ name: 'git', file: file[0] }] },
    { credentials: { x: { type: 'CODEX_OAUTH', field: 'x' } } }
  ])('rejects unsafe manifest %j', (input) => {
    expect(() => prepareUpload(bundle(input), 'custom-id')).toThrow('CONNECTOR_UPLOAD_INVALID');
  });
  it('rejects undeclared, duplicate, escaping, malformed and oversized members', () => {
    for (const path of ['scripts/extra.sh', '../evil', 'scripts/HELLO.sh', file[0]])
      expect(() => prepareUpload(bundle({}, [[path, 'bad']]), 'custom-id')).toThrow(
        'CONNECTOR_UPLOAD_INVALID'
      );
    expect(() => prepareUpload(bundle().subarray(1), 'custom-id')).toThrow(
      'CONNECTOR_UPLOAD_INVALID'
    );
    expect(() =>
      prepareUpload(bundle({}, [['huge', 'x'.repeat(4 * 1024 * 1024)]]), 'custom-id')
    ).toThrow('CONNECTOR_UPLOAD_INVALID');
  });
});

import { ConnectorUploadService } from '../../src/connector-upload-service.js';
import { describe, it, expect, vi } from 'vitest';
import { zip } from '../support/connector-zip.js';
import { userApiKeyCreateSchema } from '@myagentroam/protocol';
import { prepareUpload } from '../../src/connector-upload.js';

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
  return zip([
    ['connector.json', JSON.stringify({ ...manifest, ...overrides })],
    file,
    ...(extra.some(([path]) => path === 'SKILL.md')
      ? []
      : [['SKILL.md', 'Setup'] as [string, string]]),
    ...extra
  ]);
}
describe('custom connector boundary', () => {
  it('accepts v1 script descriptions without relaxing unknown script fields', () => {
    const script = { ...manifest.scripts[0], description: 'Legacy label' };
    expect(prepareUpload(bundle({ scripts: [script] }), 'custom-id').manifest.scripts).toEqual([
      expect.objectContaining(script)
    ]);
    expect(() =>
      prepareUpload(bundle({ scripts: [{ ...script, unknown: true }] }), 'custom-id')
    ).toThrow();
  });
  it('lists and replaces a stored v1 upload with script descriptions', async () => {
    const row = {
      id: 'instance',
      package_id: 'custom-id',
      source_id: 'demo',
      owner_type: 'PERSONAL',
      owner_user_id: 7,
      manifest: {
        ...manifest,
        id: 'custom-id',
        scripts: [{ ...manifest.scripts[0], description: 'Legacy' }]
      }
    };
    const connection = {
      beginTransaction: vi.fn(),
      commit: vi.fn(),
      rollback: vi.fn(),
      release: vi.fn(),
      execute: vi
        .fn()
        .mockResolvedValueOnce([[row]])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([[{ ...row, manifest: { ...row.manifest, version: '1.1.0' } }]])
    };
    const service = new ConnectorUploadService(
      { execute: async () => [[row]], getConnection: async () => connection } as never,
      { canManageInstance: async () => true } as never
    );
    expect(await service.managed(7)).toMatchObject([
      { item: { instanceId: 'instance', version: '1.0.0' } }
    ]);
    expect(await service.publish(7, bundle({ version: '1.1.0' }), 'instance')).toMatchObject({
      packageId: 'custom-id',
      version: '1.1.0'
    });
    expect(connection.commit).toHaveBeenCalledOnce();
  });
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
  it('accepts distinct schema branches and validates every option and secret in each', () => {
    const branch = (choice: string) => ({
      required: ['engine', 'mode'],
      properties: {
        engine: { type: 'string', const: choice, 'x-labelKey': 'Engine' },
        mode: { type: 'string', enum: [choice], default: choice, 'x-labelKey': 'Mode' },
        secret: { type: 'string', writeOnly: true, 'x-labelKey': 'Key' }
      }
    });
    const parse = (second: object) =>
      prepareUpload(
        bundle({
          id: 'speech-tools',
          credentials: { token: { type: 'API_KEY', field: 'secret' } },
          configSchema: {
            type: 'object',
            additionalProperties: false,
            oneOf: [branch('a'), second]
          }
        }),
        'custom-example'
      );
    expect(parse(branch('b')).manifest.sourceId).toBe('speech-tools');
    expect(() => parse(branch('a'))).toThrow('CONNECTOR_UPLOAD_INVALID');
    const b = branch('b');
    for (const properties of [
      { ...b.properties, secret: { ...b.properties.secret, enum: ['unsafe'] } },
      { ...b.properties, secret: { ...b.properties.secret, default: 'unsafe' } },
      { ...b.properties, secret: { ...b.properties.secret, writeOnly: false } },
      { ...b.properties, mode: { ...b.properties.mode, default: 'a' } },
      { ...b.properties, engine: { ...b.properties.engine, writeOnly: true } },
      { ...b.properties, mode: { ...b.properties.mode, format: 'codex-credential' } }
    ])
      expect(() => parse({ ...b, properties })).toThrow('CONNECTOR_UPLOAD_INVALID');
  });
  it.each([{ scenes: undefined }, { scenes: ['PLAN'] }, { scenes: ['RUN', 'HOSTED'] }])(
    'accepts script configuration independently of legacy scenes: %j',
    ({ scenes }) => {
      const pkg = prepareUpload(
        bundle({
          scenes,
          configSchema: {
            type: 'object',
            additionalProperties: false,
            properties: { label: { type: 'string', 'x-labelKey': 'label' } }
          }
        }),
        'custom-id'
      );
      expect(pkg.manifest.configSchema?.properties?.label).toBeDefined();
    }
  );
  it('indexes Skill resources without commands and validates explicit bindings', () => {
    const skill: [string, string] = ['skills/greet/SKILL.md', 'Use the greeting script.'];
    const upload = (fields: object) => prepareUpload(bundle(fields, [skill]), 'custom-id');
    expect(upload({ scripts: undefined }).manifest.skills?.[0]?.name).toBe('greet');
    expect(upload({}).manifest.scripts?.[0]?.name).toBe('custom-hello');
    expect(() => upload({ manifestVersion: 3 })).toThrow('CONNECTOR_UPLOAD_INVALID');
    expect(() => upload({ scripts: [{ name: 'oops', file: 'missing.sh' }] })).toThrow(
      'CONNECTOR_UPLOAD_INVALID'
    );
    expect(() =>
      upload({ scripts: [{ ...manifest.scripts[0], credentials: ['unknown'] }] })
    ).toThrow('CONNECTOR_UPLOAD_INVALID');
    expect(() =>
      prepareUpload(zip([['connector.json', JSON.stringify(manifest)], file]), 'custom-id')
    ).toThrow('CONNECTOR_UPLOAD_INVALID');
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
    { scenes: ['UNKNOWN'] },
    { sourceId: 'spoofed' },
    { scenes: ['RUN', 'RUN'] },
    { id: 'imagegen' },
    { id: 'media-tools' },
    { scripts: [{ name: 'git', file: 'scripts/missing' }] },
    {
      scripts: [
        { name: 'hello-world', file: file[0] },
        { name: 'hello_world', file: file[0] }
      ]
    },
    { skills: [{ name: 'missing' }] },
    { credentials: { x: { type: 'CODEX_OAUTH', field: 'x' } } }
  ])('rejects unsafe manifest %j', (input) => {
    expect(() => prepareUpload(bundle(input), 'custom-id')).toThrow('CONNECTOR_UPLOAD_INVALID');
  });
  it('discovers complete standard skills and preserves resources without registering commands', () => {
    const assets: [string, string][] = [
      ['SKILL.md', 'Setup'],
      ['README.md', 'Info'],
      ['requirements.txt', 'lib'],
      ['skills/pdf/SKILL.md', 'PDF'],
      ['skills/pdf/LICENSE', 'terms'],
      ['skills/pdf/FORMS.md', 'forms'],
      ['skills/pdf/scripts/helper.py', 'pass'],
      ['skills/pdf/references/表格 1 (2).md', 'example'],
      ['scripts/extra.sh', 'echo ok']
    ];
    for (let i = 0; i < 150; i++) assets.push([`skills/pdf/assets/${i}.txt`, '']);
    const result = prepareUpload(
      bundle({ description: 'Document tools', scripts: undefined }, assets),
      'custom-id'
    );
    expect(result.manifest.skills).toEqual([{ name: 'pdf', requiredTools: [] }]);
    expect(result.manifest.scripts).toBeUndefined();
    expect(JSON.parse(result.archive.toString()).files).toEqual(
      expect.arrayContaining(
        assets.map(([path, text]) => ({ path, content: Buffer.from(text).toString('base64') }))
      )
    );
    // Binding names and Skill names are independent.
    for (const path of [file[0], 'skills/pdf/scripts/helper.py']) {
      const command = { name: 'pdf', file: path };
      const registered = prepareUpload(
        bundle({ scripts: [command], skills: [{ name: 'pdf' }] }, assets),
        'custom-id'
      );
      expect(registered.manifest.scripts).toMatchObject([command]);
    }
  });
  it('indexes the source identity for hosted install copies and rejects undeclared replacements', () => {
    const files: [string, string][] = [['skills/pdf/SKILL.md', 'PDF']];
    const pkg = prepareUpload(bundle({ scenes: ['RUN', 'HOSTED'] }, files), 'custom-abc');
    expect(pkg.manifest.sourceId).toBe('demo');
    expect(() =>
      prepareUpload(bundle({ skills: [{ name: 'missing' }] }, files), 'custom-abc')
    ).toThrow();
  });
  it('rejects duplicate, escaping, malformed and oversized members', () => {
    for (const path of [
      'scripts/hello.sh/file',
      '../evil',
      'skills/pdf/../file',
      'scripts/HELLO.sh',
      '.connector-install.json',
      'scripts/CON.txt',
      '/abs',
      file[0]
    ])
      expect(() => prepareUpload(bundle({}, [[path, 'bad']]), 'custom-id')).toThrow(
        'CONNECTOR_UPLOAD_INVALID'
      );
    expect(() => prepareUpload(bundle().subarray(1), 'custom-id')).toThrow(
      'CONNECTOR_UPLOAD_INVALID'
    );
    expect(() =>
      prepareUpload(bundle({}, [['huge', 'x'.repeat(10 * 1024 * 1024)]]), 'custom-id')
    ).toThrow('CONNECTOR_UPLOAD_INVALID');
  });
});

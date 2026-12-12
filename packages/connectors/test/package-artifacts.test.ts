import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  connectorArchiveSchema,
  connectorManifestSchema,
  connectorPackageSchema
} from '@myagentroam/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getBuiltInConnectorPackage,
  listBuiltInConnectorManifests,
  listBuiltInConnectorPackages
} from '../dist/index.js';

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

describe('built-in connector artifacts', () => {
  it('publishes all trusted manifests without reading or loading archive entries', () => {
    const manifests = listBuiltInConnectorManifests().map((manifest) =>
      connectorManifestSchema.parse(manifest)
    );
    expect(manifests.map(({ id }) => id)).toEqual(['imagegen', 'voice-asr', 'voice-tts']);
    const imagegen = manifests.find(({ id }) => id === 'imagegen')!;
    expect(imagegen.entry).toBe('entry.mjs');
    for (const branch of imagegen.configSchema!.oneOf!) {
      expect(branch.properties.modelId?.maxLength).toBe(256);
    }
    expect(manifests.find(({ id }) => id === 'voice-asr')?.scripts?.[0]?.name).toBe(
      'mar-voice-asr'
    );
    expect(manifests.find(({ id }) => id === 'voice-tts')?.scripts?.[0]?.name).toBe(
      'mar-voice-tts'
    );
  });

  it('serves canonical, exact-version archives whose digest and package descriptor agree', async () => {
    const packages = listBuiltInConnectorPackages().map((item) =>
      connectorPackageSchema.parse(item)
    );
    expect(packages).toHaveLength(3);
    for (const descriptor of packages) {
      const result = getBuiltInConnectorPackage(descriptor.id, descriptor.version);
      expect(result).toBeDefined();
      const bytes = result!.archive;
      expect(bytes.byteLength).toBe(descriptor.size);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(descriptor.contentHash);
      const archive = connectorArchiveSchema.parse(JSON.parse(Buffer.from(bytes).toString('utf8')));
      expect(result!.manifest.description).toBeTruthy();
      expect(result!.manifest.setup).toBe(true);
      expect(archive.files.map((f) => f.path)).toEqual(
        expect.arrayContaining(['SKILL.md', `skills/${descriptor.id}/SKILL.md`])
      );
      expect(archive.files[0]?.path).toBe('connector.json');
      expect(JSON.parse(Buffer.from(archive.files[0]!.content, 'base64').toString('utf8'))).toEqual(
        result!.manifest
      );
    }
    expect(getBuiltInConnectorPackage('imagegen', '99.0.0')).toBeUndefined();
  });

  it('loads the actual bundled ImageGen entry without runtime Agent package imports', async () => {
    const packaged = getBuiltInConnectorPackage(
      'imagegen',
      listBuiltInConnectorManifests().find((m) => m.id === 'imagegen')!.version
    )!;
    const archive = connectorArchiveSchema.parse(
      JSON.parse(Buffer.from(packaged.archive).toString('utf8'))
    );
    const entry = archive.files.find(({ path }) => path === packaged.manifest.entry)!;
    const source = Buffer.from(entry.content, 'base64').toString('utf8');
    expect(source).not.toMatch(/from\s+['"]@myagentroam\//u);
    const directory = await mkdtemp(join(tmpdir(), 'mar-connector-entry-'));
    directories.push(directory);
    const entryPath = join(directory, 'entry.mjs');
    await writeFile(entryPath, source);
    const imported = await import(pathToFileURL(entryPath).href);
    const activated = await imported.default({
      config: { provider: 'OPENAI', authType: 'API_KEY', modelId: 'gpt-image-1' },
      credentials: { get: async () => ({ type: 'API_KEY', value: 'test-key' }) },
      host: {
        image: {
          sessionDirectory: '/tmp/session',
          readImage: async () => ({ mimeType: 'image/png', data: Buffer.from('x') })
        },
        network: {
          requestHttp: async () => new Response('{}'),
          acquireCredential: async () => {
            throw new Error('unexpected');
          },
          appendCredentialHeaders: () => new Headers()
        }
      }
    });
    expect(activated.tools?.map(({ name }: { name: string }) => name)).toEqual(['openai_imagegen']);
    expect(typeof activated.executeTool).toBe('function');
  });
});

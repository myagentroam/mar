import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  connectorArchiveSchema,
  connectorManifestSchema,
  connectorPackageSchema
} from '@myagentroam/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { PNG_BASE64 } from './support/png-fixture.js';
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
    expect(manifests.map(({ id }) => id)).toEqual(['imagegen', 'media-tools']);
    const imagegen = manifests.find(({ id }) => id === 'imagegen')!;
    expect(imagegen.entry).toBe('entry.mjs');
    for (const branch of imagegen.configSchema!.oneOf!) {
      expect(branch.properties.modelId?.maxLength).toBe(256);
    }
    const media = manifests.find(({ id }) => id === 'media-tools')!;
    expect(media.scenes).toEqual(['RUN', 'PLAN', 'HOSTED']);
    expect(media.tools ?? []).toEqual([]);
    expect(
      connectorManifestSchema.safeParse({
        ...media,
        scripts: [{ name: 'demo', file: 'scripts/demo.mjs', credentials: [], exposeCommand: true }]
      }).success
    ).toBe(false);
    expect(media.skills?.map(({ name }) => name).sort()).toEqual([
      'audio-processing',
      'video-processing'
    ]);
    expect(media.scripts ?? []).toEqual([]);
    expect(media.credentials ?? {}).toEqual({});
    expect(media.configSchema).toBeUndefined();
  });

  it('serves canonical, exact-version archives whose digest and package descriptor agree', async () => {
    const packages = listBuiltInConnectorPackages().map((item) =>
      connectorPackageSchema.parse(item)
    );
    expect(packages).toHaveLength(2);
    const lock = JSON.parse(
      await readFile(new URL('../archive-lock.json', import.meta.url), 'utf8')
    );
    expect(
      Object.fromEntries(
        packages.map(({ id, version, contentHash }) => [id, { version, contentHash }])
      )
    ).toEqual(lock);
    for (const descriptor of packages) {
      const result = getBuiltInConnectorPackage(descriptor.id, descriptor.version);
      expect(result).toBeDefined();
      const bytes = result!.archive;
      expect(bytes.byteLength).toBe(descriptor.size);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(descriptor.contentHash);
      const archive = connectorArchiveSchema.parse(JSON.parse(Buffer.from(bytes).toString('utf8')));
      expect(result!.manifest.description).toBeTruthy();
      expect(result!.manifest.setup).toBe(true);
      if (descriptor.id === 'media-tools') {
        expect(
          archive.files
            .filter(({ path }) => path.endsWith('.mjs'))
            .map(({ path }) => path)
            .sort()
        ).toEqual([]);
      }
      const guide = archive.files.find((f) => f.path === 'SKILL.md')!;
      const readme = Buffer.from(guide.content, 'base64').toString('utf8');
      expect(readme).toContain('No additional packages');
      for (const { name, requiredTools } of result!.manifest.skills!) {
        expect(readme).toContain(`cr-${descriptor.id}-${name}`);
        const skill = archive.files.find((f) => f.path === `skills/${name}/SKILL.md`)!;
        expect(skill).toBeDefined();
        if (descriptor.id === 'media-tools') {
          expect(requiredTools).toEqual(['run_command']);
          const body = Buffer.from(skill.content, 'base64').toString('utf8');
          expect(body.split(/\r?\n/u)).toContain(`name: ${name}`);
          expect(body + readme).not.toMatch(/\bffprobe\b/iu);
          expect(body).toContain('login: false');
          expect(readme).toContain('ffmpeg -version');
          expect([result!.manifest.description, readme, body].join('\n')).not.toMatch(
            /bundled [`]?ffmpeg|does not advertise [`]?ffmpeg|not listed in the execution/iu
          );
          expect(body).toContain('/workspace/files/');
          expect(body).toContain('-f null -');
          expect(body).toContain('ffmpeg -nostdin -n ');
        }
      }
      expect(archive.files[0]?.path).toBe('connector.json');
      expect(JSON.parse(Buffer.from(archive.files[0]!.content, 'base64').toString('utf8'))).toEqual(
        result!.manifest
      );
    }
    expect(getBuiltInConnectorPackage('imagegen', '99.0.0')).toBeUndefined();
  });

  it('loads and executes the bundled ImageGen entry without runtime Agent package imports', async () => {
    const packaged = getBuiltInConnectorPackage(
      'imagegen',
      listBuiltInConnectorManifests().find((m) => m.id === 'imagegen')!.version
    )!;
    const archive = connectorArchiveSchema.parse(
      JSON.parse(Buffer.from(packaged.archive).toString('utf8'))
    );
    // ImageGen is an in-process tool, not a command or a bundled CLI fallback.
    expect(packaged.manifest.scripts ?? []).toEqual([]);
    expect(archive.files.some(({ path }) => path.split('/').includes('scripts'))).toBe(false);
    const entry = archive.files.find(({ path }) => path === packaged.manifest.entry)!;
    const source = Buffer.from(entry.content, 'base64').toString('utf8');
    expect(source).not.toMatch(/from\s+['"]@myagentroam\//u);
    const directory = await mkdtemp(join(tmpdir(), 'mar-connector-entry-'));
    directories.push(directory);
    const entryPath = join(directory, 'entry.mjs');
    await writeFile(entryPath, source);
    const imported = await import(pathToFileURL(entryPath).href);
    const credentialNames: string[] = [];
    const requestedUrls: string[] = [];
    let authorization: string | null = null;
    let requestBody: string | undefined;
    const imageBytes = Buffer.from(PNG_BASE64, 'base64');
    const activated = await imported.default({
      config: { provider: 'OPENAI', authType: 'API_KEY', modelId: 'gpt-image-1' },
      credentials: {
        get: async (name: string) => {
          credentialNames.push(name);
          return { type: 'API_KEY', value: 'test-key' };
        }
      },
      host: {
        image: {
          sessionDirectory: directory,
          readImage: async () => ({ mimeType: 'image/png', data: imageBytes })
        },
        network: {
          requestHttp: async (
            url: string,
            createRequest: () => Promise<{ request: RequestInit }>
          ) => {
            requestedUrls.push(url);
            const prepared = await createRequest();
            authorization = new Headers(prepared.request.headers).get('authorization');
            requestBody = String(prepared.request.body);
            return Response.json({ data: [{ b64_json: PNG_BASE64 }] });
          },
          acquireCredential: async () => {
            throw new Error('unexpected');
          },
          appendCredentialHeaders: () => undefined
        }
      }
    });
    expect(activated.tools?.map(({ name }: { name: string }) => name)).toEqual(['openai_imagegen']);
    expect(credentialNames).toEqual([]);

    const result = await activated.executeTool(
      {
        name: 'openai_imagegen',
        callId: 'packaged-entry-call',
        arguments: {
          prompt: 'Render a packaged-entry fixture.',
          referenced_image_paths: null,
          num_last_images_to_include: null
        }
      },
      {
        mode: 'normal',
        signal: new AbortController().signal,
        sessionId: 'packaged-entry-session',
        executionId: 'packaged-entry-execution'
      }
    );
    expect(credentialNames).toEqual(['apiKey']);
    expect(requestedUrls).toEqual(['https://api.openai.com/v1/images/generations']);
    expect(authorization).toBe('Bearer test-key');
    expect(JSON.parse(requestBody!)).toMatchObject({
      model: 'gpt-image-1',
      prompt: 'Render a packaged-entry fixture.'
    });
    expect(result.artifacts).toMatchObject([
      { kind: 'image', mimeType: 'image/png', byteSize: imageBytes.byteLength }
    ]);
    await expect(
      readFile(join(directory, 'generated_images', result.artifacts[0].fileName))
    ).resolves.toEqual(imageBytes);
  });
});

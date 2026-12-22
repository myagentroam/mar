import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectorPackage } from '@myagentroam/protocol';
import { ConnectorStore } from '../../src/connectors/store.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('ConnectorStore', () => {
  it('installs exact archive bytes atomically, survives restart without rehashing, and pins versions through cleanup', async () => {
    const root = await temporaryRoot();
    const archive = makeArchive();
    const descriptor = packageFor(archive);
    const store = new ConnectorStore(path.join(root, 'server'));
    await store.initialize();
    const installed = await store.install(descriptor, archive);
    expect(await readFile(path.join(installed.directory, 'index.js'), 'utf8')).toBe(
      'export default 1;'
    );

    // Nodes upgrading from a version-keyed installation can reuse the verified bytes.
    await rename(
      installed.directory,
      path.join(path.dirname(installed.directory), descriptor.version)
    );
    const restarted = new ConnectorStore(path.join(root, 'server'));
    await restarted.initialize();
    expect(restarted.get(descriptor.contentHash)?.package.contentHash).toBe(descriptor.contentHash);
    const reference = restarted.acquire(descriptor.contentHash);
    expect(await restarted.remove(descriptor.contentHash)).toBe(false);
    await reference.release();
    await reference.release();
    expect(await restarted.remove(descriptor.contentHash)).toBe(true);
    expect(restarted.get(descriptor.contentHash)).toBeUndefined();
  });

  it.each(['normal', 'full', 'expanded'])(
    'qualifies installed business frontmatter only, preserving body and archive: %s',
    async (kind) => {
      const store = new ConnectorStore(await temporaryRoot());
      await store.initialize();
      const text =
        kind === 'normal'
          ? '---\nname: pdf\ndescription: Handle pdf\n---\nRead pdf/notes.md'
          : kind === 'full'
            ? 'x'.repeat(65532) + 'TAIL'
            : '---\ntags: [' + 'a,'.repeat(18000) + ']\n---\nBody';
      const files = {
        'connector.json': JSON.stringify({
          id: 'custom-example',
          sourceId: 'office',
          name: 'Office',
          version: '1.0.0',
          configVersion: 1,
          manifestVersion: 1,
          runtimeApiVersion: 1,
          scenes: ['RUN'],
          skills: [{ name: 'pdf' }],
          scripts: [
            { name: 'inspect', description: 'Legacy label', file: 'skills/pdf/scripts/read.mjs' }
          ],
          setup: true
        }),
        'SKILL.md': text,
        'skills/pdf/SKILL.md': text,
        'skills/pdf/scripts/read.mjs': 'console.log(42)'
      };
      const archive = Buffer.from(
        JSON.stringify({
          files: Object.entries(files).map(([path, content]) => ({
            path,
            content: Buffer.from(content).toString('base64')
          }))
        })
      );
      const descriptor = { ...packageFor(archive), id: 'custom-example' };
      if (kind === 'expanded') {
        await expect(store.install(descriptor, archive)).rejects.toThrow(
          'CONNECTOR_MANIFEST_INVALID'
        );
        expect(store.get(descriptor.contentHash)).toBeUndefined();
        return;
      }
      const installed = await store.install(descriptor, archive);
      const script = path.join(installed.directory, 'skills/pdf/scripts/read.mjs');
      expect(await readFile(script, 'utf8')).toBe('console.log(42)');
      if (process.platform !== 'win32') expect((await stat(script)).mode & 0o111).toBe(0);
      expect(await readFile(path.join(installed.directory, 'skills/pdf/SKILL.md'), 'utf8')).toBe(
        kind === 'normal'
          ? text.replace('name: pdf', 'name: cr-office-pdf')
          : '---\nname: cr-office-pdf\n---\n' + text
      );
      expect(await readFile(path.join(installed.directory, 'SKILL.md'), 'utf8')).toBe(text);
      expect(packageFor(archive).contentHash).toBe(installed.package.contentHash);
    }
  );

  it('rejects path traversal and malformed same-version updates without exposing a partial install', async () => {
    const root = await temporaryRoot();
    const store = new ConnectorStore(path.join(root, 'server'));
    await store.initialize();
    const valid = makeArchive();
    const descriptor = packageFor(valid);
    await store.install(descriptor, valid);

    const conflict = new TextEncoder().encode(
      JSON.stringify({
        files: [{ path: 'connector.json', content: Buffer.from('{}').toString('base64') }]
      })
    );
    const changed = packageFor(conflict);
    await expect(store.install(changed, conflict)).rejects.toThrow('CONNECTOR_MANIFEST_INVALID');

    const unsafe = makeArchive('../outside');
    const unsafeDescriptor = packageFor(unsafe, '2.0.0');
    await expect(store.install(unsafeDescriptor, unsafe)).rejects.toThrow(
      'CONNECTOR_ARCHIVE_PATH_INVALID'
    );
    expect(store.get(unsafeDescriptor.contentHash)).toBeUndefined();
  });
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'connector-store-test-'));
  roots.push(root);
  return root;
}

function makeArchive(entryPath = 'index.js'): Uint8Array {
  const manifest = {
    id: 'imagegen',
    name: 'ImageGen',
    version: entryPath === 'index.js' ? '1.0.0' : '2.0.0',
    configVersion: 1,
    scenes: ['RUN'],
    manifestVersion: 1,
    runtimeApiVersion: 1,
    entry: 'index.js',
    tools: ['imagegen']
  };
  return new TextEncoder().encode(
    JSON.stringify({
      files: [
        {
          path: 'connector.json',
          content: Buffer.from(JSON.stringify(manifest)).toString('base64')
        },
        { path: entryPath, content: Buffer.from('export default 1;').toString('base64') }
      ]
    })
  );
}

function packageFor(archive: Uint8Array, version = '1.0.0'): ConnectorPackage {
  return {
    id: 'imagegen',
    version,
    contentHash: createHash('sha256').update(archive).digest('hex'),
    size: archive.byteLength,
    configVersion: 1,
    runtimeApiVersion: 1
  };
}

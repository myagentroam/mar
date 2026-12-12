import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { connectorManifestSchema, indexConnectorSkills } from '@myagentroam/protocol';
import { build } from 'esbuild';
import { connectorScriptBytes } from './build-utils.mjs';

const packageRoot = resolve(import.meta.dirname, '..');
const sourceRoot = resolve(packageRoot, 'src');
const outputRoot = resolve(packageRoot, 'dist');
const artifactRoot = resolve(outputRoot, 'artifacts');
const packages = ['imagegen', 'voice-asr', 'voice-tts'];
await rm(artifactRoot, { recursive: true, force: true });
await mkdir(artifactRoot, { recursive: true });

const records = [];
const ids = new Set();
for (const directoryName of packages) {
  const sourceDirectory = resolve(sourceRoot, directoryName);
  const source = connectorManifestSchema.parse(
    JSON.parse(await readFile(resolve(sourceDirectory, 'connector.json'), 'utf8'))
  );
  const files = new Map();
  // Package whole resource trees, never the implementation sources of in-process modules.
  async function resources(prefix = '') {
    for (const entry of await readdir(resolve(sourceDirectory, prefix), { withFileTypes: true })) {
      if (
        !prefix &&
        !['SKILL.md', 'skills', 'references', 'assets', 'scripts'].includes(entry.name) &&
        !/^(?:README|LICENSE|NOTICE)(?:\.|$)/iu.test(entry.name)
      )
        continue;
      const path = prefix + entry.name;
      if (entry.isDirectory()) await resources(`${path}/`);
      else if (entry.isFile()) files.set(path, await readFile(resolve(sourceDirectory, path)));
      else throw new Error('CONNECTOR_RESOURCE_INVALID');
    }
  }
  await resources();
  const manifest = indexConnectorSkills(source, [...files.keys()].sort());
  if (ids.has(manifest.id) || manifest.id !== directoryName)
    throw new Error('CONNECTOR_PACKAGE_ID_DUPLICATE_OR_MISMATCH');
  ids.add(manifest.id);
  files.set('connector.json', Buffer.from(JSON.stringify(manifest)));
  if (manifest.entry !== undefined) {
    const entryOutput = resolve(sourceDirectory, manifest.entry);
    await mkdir(dirname(entryOutput), { recursive: true });
    const sourceEntry = resolve(sourceDirectory, 'index.ts');
    if (!within(sourceDirectory, sourceEntry)) throw new Error('CONNECTOR_ENTRY_PATH_INVALID');
    const result = await build({
      entryPoints: [sourceEntry],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      write: false,
      packages: 'bundle',
      sourcemap: false,
      legalComments: 'none',
      banner: {
        js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"
      },
      outfile: manifest.entry
    });
    files.set(manifest.entry, result.outputFiles[0].contents);
  }
  for (const script of manifest.scripts ?? []) {
    const scriptSource = resolve(sourceDirectory, script.file);
    if (!within(sourceDirectory, scriptSource)) throw new Error('CONNECTOR_SCRIPT_PATH_INVALID');
    files.set(
      script.file,
      await connectorScriptBytes({
        packageId: manifest.id,
        sourcePath: scriptSource,
        targetPath: script.file,
        cwd: sourceDirectory
      })
    );
  }

  const archive = Buffer.from(
    JSON.stringify({
      files: [...files]
        .sort(([left], [right]) => left.localeCompare(right, 'en'))
        .map(([path, contents]) => ({ path, content: Buffer.from(contents).toString('base64') }))
    })
  );
  const contentHash = createHash('sha256').update(archive).digest('hex');
  const descriptor = {
    id: manifest.id,
    version: manifest.version,
    contentHash,
    size: archive.byteLength,
    configVersion: manifest.configVersion,
    runtimeApiVersion: manifest.runtimeApiVersion
  };
  const packageOutput = resolve(artifactRoot, manifest.id);
  await mkdir(packageOutput, { recursive: true });
  await writeFile(resolve(packageOutput, `${manifest.version}.json`), archive);
  records.push({ manifest, descriptor });
}

await writeFile(resolve(artifactRoot, 'catalog.json'), `${JSON.stringify(records)}\n`);

function within(root, path) {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

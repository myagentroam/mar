import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// Parse the unexpanded deployment document using the Server workspace's YAML dependency.
const { load } = createRequire(resolve(root, 'packages/server-core/package.json'))('js-yaml');
const { services } = load(await readFile(resolve(root, 'compose.yaml'), 'utf8'));

test('unified Compose mounts Server SSH configuration read-only without creating host paths', async () => {
  const ssh = services.server.volumes.find((volume) => volume.target === '/home/node/.ssh');
  assert.equal(ssh.type, 'bind');
  assert.match(ssh.source, /^\$\{MAR_SERVER_SSH_DIR:\?[^}]*\}$/u);
  assert.equal(ssh.read_only, true);
  assert.equal(ssh.bind.create_host_path, false);
  const entrypoint = await readFile(resolve(root, 'docker/server-entrypoint.sh'), 'utf8');
  assert.match(entrypoint, /^export\s+HOME=["']?\/home\/node["']?$/mu);
});

test('unified Compose and Dockerfile pin upstream images while reusing internal build stages', async () => {
  const dockerfile = await readFile(resolve(root, 'Dockerfile'), 'utf8');
  const composeImages = Object.values(services)
    .map((service) => service.image)
    .filter(Boolean);
  const stages = new Set();
  const baseImages = [];
  for (const [, image, stage] of dockerfile.matchAll(
    /^[ \t]*FROM[ \t]+(?:--platform=\S+[ \t]+)?(\S+)(?:[ \t]+AS[ \t]+(\S+))?/gimu
  )) {
    if (!stages.has(image.toLowerCase())) baseImages.push(image);
    if (stage) stages.add(stage.toLowerCase());
  }
  const syntaxImage = dockerfile.match(/^# syntax=(\S+)/mu)?.[1];

  assert.ok(services.mysql.image && services.searxng.image);
  assert.ok(baseImages.length > 0);
  assert.ok(syntaxImage);
  for (const image of [...composeImages, ...baseImages, syntaxImage])
    assert.match(image, /^[^\s@]+@sha256:[0-9a-f]{64}$/u);
});

test('unified Server serves Web directly while preserving the site port', async () => {
  assert.equal(services.web, undefined);
  assert.deepEqual(services.server.ports, [
    '${MAR_SERVER_BIND_ADDRESS:-127.0.0.1}:${MAR_SERVER_PUBLIC_PORT:-5190}:5190'
  ]);
  assert.deepEqual(services.searxng.ports, ['127.0.0.1:5192:8080']);
  const manifest = JSON.parse(await readFile(resolve(root, 'mar-server/package.json'), 'utf8'));
  assert.ok(manifest.files.includes('web'));
  const dockerfile = await readFile(resolve(root, 'Dockerfile'), 'utf8');
  const runtime = dockerfile.split(/^FROM .* AS server$/mu)[1];
  assert.match(runtime, /^ENV\s+MAR_SERVER_PORT=5190$/mu);
  assert.match(runtime, /^EXPOSE\s+5190$/mu);
  assert.match(
    dockerfile,
    /^COPY\s+--from=web-build\s+\/workspace\/mar-web-console\/dist\s+mar-web-console\/dist$/mu
  );
});

test('Server Core uses the Agent SDK for memory without bundling the Node execution domain', async () => {
  for (const directory of [
    'mar-server',
    'ee/server',
    'packages/server-core',
    'packages/connectors',
    'packages/protocol'
  ]) {
    const manifest = JSON.parse(await readFile(resolve(root, directory, 'package.json'), 'utf8'));
    for (const name of ['@myagentroam/node', '@myagentroam/agent', '@myagentroam/marctl']) {
      const memorySdk = directory === 'packages/server-core' && name === '@myagentroam/agent';
      assert.equal(
        manifest.dependencies?.[name],
        memorySdk ? 'workspace:*' : undefined,
        `${directory}: ${name}`
      );
      assert.equal(
        manifest.optionalDependencies?.[name],
        undefined,
        `${directory} optionally installs ${name}`
      );
    }
  }
  const dockerfile = await readFile(resolve(root, 'Dockerfile'), 'utf8');
  assert.doesNotMatch(dockerfile, /bubblewrap|install-deps.*chromium|installWebBrowser/u);
  assert.doesNotMatch(dockerfile, /^[ \t]*COPY[ \t]+.*\b(?:mar-node|packages\/marctl)\b/imu);
  const runtime = dockerfile.split(/^FROM .* AS server$/mu)[1];
  assert.ok(runtime, 'The final Server runtime stage must exist');
  assert.doesNotMatch(runtime, /\bmar-agent\b|@myagentroam\/(?:agent|node|marctl)\b/u);
});

test('Server runtime image includes the Git clients required by Skill repositories', async () => {
  const dockerfile = await readFile(resolve(root, 'Dockerfile'), 'utf8');
  const runtime = dockerfile.split(/^FROM .* AS server$/mu)[1];
  assert.ok(runtime, 'The final Server runtime stage must exist');
  const packages = [...runtime.matchAll(/apt-get install\s+([^;&]+)/gu)].flatMap((match) =>
    match[1].replace(/\\\n/gu, ' ').trim().split(/\s+/u)
  );
  for (const name of ['git', 'openssh-client'])
    assert.ok(packages.includes(name), `The Server runtime must install ${name}`);
});

test('Server image reuses the pnpm store and trusts the copied lockfile', async () => {
  const dockerfile = await readFile(resolve(root, 'Dockerfile'), 'utf8');
  const storeMountedRuns = dockerfile
    .split(/\n(?=RUN )/u)
    .filter((block) => block.includes('id=myagentroam-pnpm-store-v11'));
  assert.equal(storeMountedRuns.length, 2);
  for (const run of storeMountedRuns) {
    assert.match(
      run,
      /--mount=type=cache,id=myagentroam-pnpm-cache,target=\/root\/\.cache\/pnpm,sharing=locked/u
    );
    assert.match(
      run,
      /id=myagentroam-pnpm-store-v11,target=\/root\/\.local\/share\/pnpm\/store,sharing=locked/u
    );
    assert.match(run, /\bpnpm --trust-lockfile\b/u);
  }
  assert.match(
    storeMountedRuns[0],
    /\bpnpm --trust-lockfile\b[\s\S]*\binstall --frozen-lockfile --prefer-offline/u
  );
  assert.match(
    storeMountedRuns[1],
    /\bpnpm --trust-lockfile\b[\s\S]*\bdeploy --prod \/runtime\/server/u
  );
});

test('Server image copies dependency patches before the frozen install', async () => {
  const dockerfile = await readFile(resolve(root, 'Dockerfile'), 'utf8');
  const dependencies = dockerfile.split('FROM dependencies AS web-build')[0];
  const copyIndex = dependencies.indexOf('COPY patches patches');
  const installIndex = dependencies.indexOf('install --frozen-lockfile');
  assert.ok(copyIndex >= 0 && installIndex > copyIndex);
});

test('Web image build includes product help without marketing-only screenshots', async () => {
  const dockerfile = await readFile(resolve(root, 'Dockerfile'), 'utf8');
  const webBuild = dockerfile.split('FROM dependencies AS web-build')[1]?.split('FROM ')[0] ?? '';
  assert.doesNotMatch(webBuild, /COPY docs\/assets docs\/assets/u);
  assert.match(webBuild, /COPY docs\/help docs\/help/u);
  const helpCopyIndex = webBuild.indexOf('COPY docs/help docs/help');
  const buildIndex = webBuild.search(/RUN pnpm --filter @myagentroam\/web-console\.\.\. build/u);
  assert.ok(helpCopyIndex >= 0 && buildIndex > helpCopyIndex);
  for (const script of ['scripts/validate-help-docs.mjs', 'scripts/help-anchors.mjs']) {
    const copy = webBuild
      .split('\n')
      .find((line) => line.startsWith('COPY ') && line.split(/\s+/u).slice(1, -1).includes(script));
    assert.ok(copy !== undefined, `Web build must copy ${script}`);
    assert.ok(webBuild.indexOf(copy) < buildIndex, `${script} must be copied before the Web build`);
  }
});

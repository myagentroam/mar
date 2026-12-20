import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, onTestFinished, vi } from 'vitest';
import { pruneNodeVersions } from '../../src/service/supervisor-version-retention.js';

const hooks = vi.hoisted(() => ({ beforeRead: vi.fn() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    readFile: async (path: string, encoding: 'utf8') => {
      await hooks.beforeRead(path);
      return fs.readFile(path, encoding);
    }
  };
});

async function fixture() {
  const data = await mkdtemp(join(tmpdir(), 'mar-versions-'));
  onTestFinished(() => rm(data, { recursive: true, force: true }));
  const root = join(data, 'node-versions');
  const install = async (version: string, id = '') => {
    const prefix = join(root, version, id);
    const dist = join(prefix, 'node_modules', '@myagentroam', 'node', 'dist');
    await mkdir(dist, { recursive: true });
    await writeFile(
      join(prefix, 'package.json'),
      JSON.stringify({ dependencies: { '@myagentroam/node': '^' + version } })
    );
    await writeFile(join(prefix, 'package-lock.json'), '{}');
    const entry = join(dist, 'main.js');
    await writeFile(entry, '');
    return entry;
  };
  return { data, root, install };
}
it('retains the actual source and active versions, protecting other owners and future installs', async () => {
  const { data, root, install } = await fixture();
  const old = await install('0.17.1');
  const oldAttempt = await install('0.17.2', randomUUID());
  const oldLocal = await install('0.17.2', 'local-' + randomUUID());
  const previous = await install('0.17.3');
  const active = await install('0.17.6', randomUUID());
  const newer = await install('0.17.7');
  const bootstrap = await install('0.17.0');
  const foreign = await install('0.17.4', 'mine');
  const mixed = await install('0.17.5');
  await writeFile(join(root, '0.17.5', 'personal.txt'), 'keep');
  await symlink(join(root, '0.17.3'), join(root, '0.17.8'), 'junction');
  await symlink(join(root, '0.17.3'), join(root, '0.16.8'), 'junction');
  await writeFile(join(data, 'node-active-entrypoint'), active + '\n');
  await pruneNodeVersions(data, active, previous, bootstrap);
  for (const entry of [old, oldAttempt, oldLocal])
    await expect(access(entry)).rejects.toMatchObject({ code: 'ENOENT' });
  for (const entry of [previous, active, newer, bootstrap, foreign, mixed, join(root, '0.16.8')])
    await access(entry);
});
it('does not prune after ownership changes or through a linked installation root', async () => {
  const { data, root, install } = await fixture();
  const old = await install('1.0.0');
  const active = await install('1.0.2', randomUUID());
  await writeFile(join(data, 'node-active-entrypoint'), old);
  await pruneNodeVersions(data, active, active, undefined);
  await access(old);
  const other = join(data, 'other');
  await mkdir(other);
  await symlink(root, join(other, 'node-versions'), 'junction');
  const alias = active.replace(root, join(other, 'node-versions'));
  await writeFile(join(other, 'node-active-entrypoint'), alias);
  await pruneNodeVersions(other, alias, alias, undefined);
  await access(old);
});

it.each(['active', 'source', 'bootstrap'])(
  'keeps the real %s prefix behind a linked entry',
  async (owner) => {
    const { data, root, install } = await fixture();
    const linked = await install('1.0.0');
    const old = await install('0.9.9');
    const source = await install('1.0.1');
    const active = await install('1.0.2', randomUUID());
    await symlink(join(root, '1.0.0'), join(root, '1.0.3'), 'junction');
    const alias = linked.replace('1.0.0', '1.0.3');
    const current = owner === 'active' ? alias : active;
    await writeFile(join(data, 'node-active-entrypoint'), current);
    await pruneNodeVersions(
      data,
      current,
      owner === 'source' ? alias : source,
      owner === 'bootstrap' ? alias : undefined
    );
    await access(linked);
    if (owner !== 'active') await expect(access(old)).rejects.toMatchObject({ code: 'ENOENT' });
  }
);
it('keeps unrecognized directories and sibling installations even under a version-like name', async () => {
  const { data, root, install } = await fixture();
  const source = await install('1.0.1');
  const active = await install('1.0.2', randomUUID());
  const personal = await install('0.9.1', 'a'.repeat(36));
  const project = await install('0.9.2');
  await writeFile(
    join(root, '0.9.2', 'package.json'),
    JSON.stringify({ name: 'my-project', dependencies: { '@myagentroam/node': '^0.9.2' } })
  );
  await writeFile(join(data, 'node-active-entrypoint'), active);
  await pruneNodeVersions(data, active, source, undefined);
  await access(personal);
  await access(project);
});

it('checks active ownership at deletion time, not just before walking a version', async () => {
  const { data, root, install } = await fixture();
  const old = await install('0.9.0');
  const active = await install('1.0.0', randomUUID());
  const pointer = join(data, 'node-active-entrypoint');
  await writeFile(pointer, active);
  hooks.beforeRead.mockImplementation(async (path) => {
    if (path === join(root, '0.9.0', 'package.json')) await writeFile(pointer, old);
  });
  onTestFinished(() => {
    hooks.beforeRead.mockReset();
  });
  await pruneNodeVersions(data, active, active, undefined);
  await access(old);
});
it('skips a corrupt attempt without abandoning its healthy siblings', async () => {
  const { data, root, install } = await fixture();
  const active = await install('1.0.0', randomUUID());
  const attempts = await Promise.all(
    [randomUUID(), randomUUID()].map((id) => install('0.9.0', id))
  );
  await writeFile(join(data, 'node-active-entrypoint'), active);
  let damaged: string | undefined;
  hooks.beforeRead.mockImplementation(async (path: string) => {
    if (!damaged && path.endsWith('package.json')) {
      damaged = path;
      await writeFile(path, '{');
    }
  });
  onTestFinished(() => {
    hooks.beforeRead.mockReset();
  });
  await pruneNodeVersions(data, active, active, undefined);
  expect(
    (await Promise.allSettled(attempts.map((path) => access(path)))).filter(
      (item) => item.status === 'fulfilled'
    )
  ).toHaveLength(1);
  await access(join(root, '0.9.0'));
});

it('never follows a parent directory replaced with a link while reading the manifest', async () => {
  const { data, root, install } = await fixture();
  const id = randomUUID();
  const old = await install('0.9.0', id);
  const active = await install('1.0.0', randomUUID());
  const original = join(root, '0.9.0');
  const moved = join(data, 'outside');
  await writeFile(join(data, 'node-active-entrypoint'), active);
  hooks.beforeRead.mockImplementationOnce(async () => {
    await rename(original, moved);
    await symlink(moved, original, 'junction');
  });
  onTestFinished(() => {
    hooks.beforeRead.mockReset();
  });
  await pruneNodeVersions(data, active, active, undefined);
  await access(old);
});
it('does not remove files added to an old prefix while its dependencies are being inspected', async () => {
  const { data, root, install } = await fixture();
  await install('0.9.0');
  const active = await install('1.0.0', randomUUID());
  const file = join(root, '0.9.0', 'personal.txt');
  await writeFile(join(data, 'node-active-entrypoint'), active);
  hooks.beforeRead.mockImplementationOnce(async () => writeFile(file, 'keep'));
  onTestFinished(() => {
    hooks.beforeRead.mockReset();
  });
  await pruneNodeVersions(data, active, active, undefined);
  await access(file);
});

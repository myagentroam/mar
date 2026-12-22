import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ConnectorPackage } from '@myagentroam/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NodeConfig } from '../../src/config.js';
import { ConnectorStore } from '../../src/connectors/store.js';
import { ConnectorSyncService } from '../../src/connectors/sync.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, stat: vi.fn(fs.stat), rm: vi.fn(fs.rm) };
});

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('ConnectorSyncService', () => {
  it('syncs more than 64 packages and only removes after a complete multi-batch snapshot', async () => {
    const artifacts = Array.from({ length: 131 }, (_, i) =>
      makePackage('1.0.0', 'source', `pkg-${i}`)
    );
    const frames = Array.from(
      { length: 3 },
      (_, i) =>
        JSON.stringify({
          packages: artifacts.slice(i * 64, i * 64 + 64).map((a) => a.descriptor),
          done: false
        }) + '\n'
    );
    const end = '{"packages":[],"done":true}\n';
    let snapshot = frames.join('') + end,
      downloads = 0;
    const service = await createService(await temporaryRoot(), async (url, init) => {
      if (String(url).endsWith('/packages')) {
        expect(new Headers(init?.headers).get('accept')).toBe('application/x-ndjson');
        return new Response(snapshot, { headers: { 'content-type': 'application/x-ndjson' } });
      }
      downloads++;
      return new Response(artifacts[Number(String(url).split('/pkg-')[1]!.split('/')[0])]!.archive);
    });
    try {
      await refresh(service);
      expect(service.capability()).toMatchObject({ apiVersion: 1 });
      expect(service.capability().packages).toHaveLength(131);
      for (const bad of [frames[0]!, frames[0]! + frames[0]! + end, frames[0]! + end + '{']) {
        snapshot = bad;
        await refresh(service);
        expect(service.capability().packages).toHaveLength(131);
        await (await service.acquire('pkg-130', '1.0.0')).release();
      }
      snapshot = frames[0]! + frames[1]! + end;
      await refresh(service);
      expect(service.capability().packages).toHaveLength(128);
      expect(downloads).toBe(131);
      await expect(service.acquire('pkg-130', '1.0.0')).rejects.toThrow(
        'CONNECTOR_VERSION_UNAVAILABLE'
      );
    } finally {
      await service.stop();
    }
  });
  it('keeps running after failed directory setup and recovers at the next regular sync', async () => {
    const root = await temporaryRoot();
    const file = path.join(root, 'connectors');
    await writeFile(file, 'not a directory');
    const fetcher = vi.fn(async () => json({ packages: [] }));
    const service = await createService(root, fetcher);
    try {
      await service.syncNow();
      expect(fetcher).not.toHaveBeenCalled();
      await expect(service.acquire('imagegen', '1.0.0')).rejects.toThrow();
      await rm(file);
      await service.syncNow();
      expect(fetcher).toHaveBeenCalledOnce();
    } finally {
      await service.stop();
    }
  });

  it('reports restored packages when storage recovers even if the catalog is unavailable', async () => {
    const root = await temporaryRoot();
    const artifact = makePackage('1.0.0');
    const first = await createService(root, async (url) =>
      String(url).endsWith('/packages')
        ? json({ packages: [artifact.descriptor] })
        : new Response(artifact.archive)
    );
    await refresh(first);
    await first.stop();

    const storage = path.join(root, 'connectors');
    const backup = path.join(root, 'backup');
    await rename(storage, backup);
    await writeFile(storage, 'not a directory');
    const changed = vi.fn();
    const restarted = await createService(
      root,
      async () => new Response(null, { status: 503 }),
      Date.now,
      changed
    );
    try {
      await refresh(restarted);
      expect(restarted.capability().packages).toEqual([]);
      expect(changed).not.toHaveBeenCalled();
      await rm(storage);
      await rename(backup, storage);
      await refresh(restarted);
      expect(restarted.capability().packages).toEqual([artifact.descriptor]);
      expect(changed).toHaveBeenCalledOnce();
      await refresh(restarted);
      expect(changed).toHaveBeenCalledOnce();
    } finally {
      await restarted.stop();
    }
  });

  it('fetches only missing versions, reports only the current version, and retains one old pin for the grace period', async () => {
    const root = await temporaryRoot();
    const v1 = makePackage('1.0.0');
    const v2 = makePackage('2.0.0');
    let catalog = [v1.descriptor];
    let now = 1_000_000;
    const requests: string[] = [];
    const service = await createService(
      root,
      async (url, init) => {
        const text = String(url);
        requests.push(text);
        expect(init?.redirect).toBe('error');
        if (text.endsWith('/api/connectors/packages')) return json({ packages: catalog });
        const requested = text.includes('/2.0.0') ? v2 : v1;
        return new Response(requested.archive);
      },
      () => now
    );

    await refresh(service);
    expect(service.capability().packages).toEqual([v1.descriptor]);
    const old = await service.acquire('imagegen', '1.0.0');

    catalog = [v2.descriptor];
    await refresh(service);
    expect(service.capability().packages).toEqual([v2.descriptor]);
    expect(requests.filter((url) => url.includes('/versions/'))).toHaveLength(2);
    const graceReference = await service.acquire('imagegen', '1.0.0');
    expect(graceReference).toMatchObject({
      package: v1.descriptor
    });
    await graceReference.release();

    now += 5 * 60_000 + 1;
    await refresh(service);
    await expect(service.acquire('imagegen', '1.0.0')).rejects.toThrow(
      'CONNECTOR_VERSION_UNAVAILABLE'
    );
    await old.release();
    await service.stop();
  });

  it('keeps serving the active package through failed updates until replacement or removal', async () => {
    const first = makePackage('1.0.0');
    const update = makePackage('2.0.0');
    let catalog = [first.descriptor];
    let archive: Response | undefined;
    let now = 0;
    const service = await createService(
      await temporaryRoot(),
      async (url) => {
        if (String(url).endsWith('/packages')) return json({ packages: catalog });
        return archive ?? new Response(first.archive);
      },
      () => now
    );
    await refresh(service);
    catalog = [update.descriptor];
    for (let attempt = 0; attempt < 2; attempt++) {
      now += 600_000;
      archive = new Response(null, { status: 503 });
      await refresh(service);
      expect(service.capability()).toMatchObject({
        packages: [first.descriptor],
        failures: [{ id: 'imagegen', code: 'SYNC_FAILED' }]
      });
      await (await service.acquire('imagegen', '1.0.0')).release();
    }
    archive = new Response(update.archive);
    await refresh(service);
    expect(service.capability()).toEqual({ apiVersion: 1, packages: [update.descriptor] });
    catalog = [{ ...update.descriptor, version: '3.0.0', runtimeApiVersion: 2 }];
    await refresh(service);
    expect(service.capability().packages).toEqual([update.descriptor]);
    catalog = [];
    await refresh(service);
    expect(service.capability().packages).toEqual([]);
    await expect(service.acquire('imagegen', '2.0.0')).rejects.toThrow(
      'CONNECTOR_VERSION_UNAVAILABLE'
    );
    await service.stop();
  });

  it('reuses the installed exact version after restart without fetching the archive again', async () => {
    const root = await temporaryRoot();
    const artifact = makePackage('1.0.0');
    let fetchArchive = true;
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const text = String(url);
      if (text.endsWith('/api/connectors/packages'))
        return json({ packages: [artifact.descriptor] });
      if (!fetchArchive) throw new Error('UNEXPECTED_ARCHIVE_DOWNLOAD');
      return new Response(artifact.archive);
    });
    const first = await createService(root, fetcher);
    await refresh(first);
    await first.stop();

    fetchArchive = false;
    const restarted = await createService(root, fetcher);
    await refresh(restarted);
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes('/versions/'))).toHaveLength(
      1
    );
    expect(restarted.capability().packages).toEqual([artifact.descriptor]);
    await restarted.stop();
  });

  it('recovers a temporarily unreadable install on the same service without downloading again', async () => {
    const root = await temporaryRoot();
    const artifact = makePackage('1.0.0');
    let downloads = 0;
    const fetcher: typeof fetch = async (url) => {
      if (String(url).endsWith('/packages')) return json({ packages: [artifact.descriptor] });
      downloads++;
      return new Response(artifact.archive);
    };
    const first = await createService(root, fetcher);
    await refresh(first);
    await first.stop();

    const unavailable = Object.assign(new Error('Temporary I/O failure'), { code: 'EIO' });
    vi.mocked(stat).mockRejectedValue(unavailable);
    const service = await createService(root, fetcher);
    try {
      expect(service.capability().packages).toEqual([]);
      await refresh(service);
      expect(service.capability()).toMatchObject({ packages: [], failures: [{ id: 'imagegen' }] });
      vi.mocked(stat).mockReset();
      await refresh(service);
      expect(service.capability()).toEqual({ apiVersion: 1, packages: [artifact.descriptor] });
      const pin = await service.acquire('imagegen', '1.0.0');
      await pin.release();
      expect(downloads).toBe(1);
    } finally {
      vi.mocked(stat).mockReset();
      await service.stop();
    }
  });

  it('preserves an install that recovers while the replacement downloads', async () => {
    const root = await temporaryRoot();
    const artifact = makePackage('1.0.0');
    let restore: (() => Promise<void>) | undefined;
    const fetcher: typeof fetch = async (url) => {
      if (String(url).endsWith('/packages')) return json({ packages: [artifact.descriptor] });
      await restore?.();
      return new Response(artifact.archive);
    };
    const first = await createService(root, fetcher);
    await refresh(first);
    const pin = await first.acquire('imagegen', '1.0.0');
    await pin.release();
    await first.stop();
    const entry = path.join(pin.directory, 'index.js');
    const record = path.join(pin.directory, '.connector-install.json');
    const original = (await readFile(record, 'utf8')) + '\n';
    await writeFile(record, original);
    const saved = path.join(root, 'saved.js');
    await rename(entry, saved);
    restore = () => rename(saved, entry);
    const service = await createService(root, fetcher);
    try {
      await refresh(service);
      expect(service.capability().packages).toEqual([artifact.descriptor]);
      expect(await readFile(record, 'utf8')).toBe(original);
    } finally {
      await service.stop();
    }
  });

  it('does not repair a digest through a redirected package directory', async () => {
    const root = await temporaryRoot();
    const artifact = makePackage('1.0.0');
    const fetcher: typeof fetch = async (url) =>
      String(url).endsWith('/packages')
        ? json({ packages: [artifact.descriptor] })
        : new Response(artifact.archive);
    const first = await createService(root, fetcher);
    await refresh(first);
    const pin = await first.acquire('imagegen', '1.0.0');
    await pin.release();
    await first.stop();
    const parent = path.dirname(pin.directory);
    const outside = path.join(root, 'outside');
    await rm(path.join(pin.directory, 'index.js'));
    await rename(parent, outside);
    await symlink(outside, parent, 'junction');
    const service = await createService(root, fetcher);
    try {
      await refresh(service);
      expect(service.capability().packages).toEqual([]);
      await expect(
        readFile(path.join(outside, path.basename(pin.directory), 'index.js'))
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(
        await readFile(path.join(outside, path.basename(pin.directory), 'connector.json'), 'utf8')
      ).toContain('imagegen');
    } finally {
      await service.stop();
    }
  });

  it.each(['.connector-install.json', 'connector.json', 'index.js'])(
    'repairs an incomplete install missing %s on the next successful sync',
    async (file) => {
      const root = await temporaryRoot();
      const artifact = makePackage('1.0.0');
      let downloads = 0;
      const fetcher: typeof fetch = async (url) => {
        if (String(url).endsWith('/packages')) return json({ packages: [artifact.descriptor] });
        downloads++;
        // The first repair attempt must not publish unverified bytes or delete the old directory.
        return new Response(
          downloads === 2 ? new Uint8Array(artifact.archive.length) : artifact.archive
        );
      };
      const first = await createService(root, fetcher);
      await refresh(first);
      const pin = await first.acquire('imagegen', '1.0.0');
      await pin.release();
      await first.stop();
      await rm(path.join(pin.directory, file));

      const restarted = await createService(root, fetcher);
      try {
        expect(restarted.capability().packages).toEqual([]);
        await refresh(restarted);
        expect(restarted.capability()).toMatchObject({
          packages: [],
          failures: [{ id: 'imagegen', code: 'CONNECTOR_CONTENT_HASH_MISMATCH' }]
        });
        const remaining = file === 'index.js' ? 'connector.json' : 'index.js';
        expect(await readFile(path.join(pin.directory, remaining), 'utf8')).toContain('1.0.0');
        await refresh(restarted);
        expect(restarted.capability()).toEqual({ apiVersion: 1, packages: [artifact.descriptor] });
        const repaired = await restarted.acquire('imagegen', '1.0.0');
        expect(await readFile(path.join(repaired.directory, 'index.js'), 'utf8')).toContain(
          '1.0.0'
        );
        await repaired.release();
        await refresh(restarted);
        expect(downloads).toBe(3);
      } finally {
        await restarted.stop();
      }
    }
  );

  it('persists the catalog version independently of the verified manifest on first download', async () => {
    const root = await temporaryRoot();
    const artifact = makePackage('1.0.0');
    const target = { ...artifact.descriptor, version: '2.0.0' };
    const downloads: string[] = [];
    const fetcher = async (url: string | URL | Request) => {
      if (String(url).endsWith('/packages')) return json({ packages: [target] });
      downloads.push(String(url));
      return new Response(artifact.archive);
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const service = await createService(root, fetcher);
      try {
        if (attempt) expect(service.capability().packages).toEqual([target]);
        await refresh(service);
        expect(service.capability()).toEqual({ apiVersion: 1, packages: [target] });
        const pin = await service.acquire('imagegen', target.version);
        expect(pin.package).toEqual(target);
        expect(pin.manifest.version).toBe(artifact.descriptor.version);
        await pin.release();
      } finally {
        await service.stop();
      }
    }
    expect(downloads).toEqual([
      'https://example.test/api/connectors/packages/imagegen/versions/2.0.0'
    ]);
  });

  it('updates and persists only metadata when the catalog version changes without new bytes', async () => {
    const artifact = makePackage('1.0.0');
    let descriptor = artifact.descriptor;
    let downloads = 0;
    const root = await temporaryRoot();
    const changed = vi.fn();
    const service = await createService(
      root,
      async (url) => {
        if (String(url).endsWith('/packages')) return json({ packages: [descriptor] });
        downloads++;
        return new Response(artifact.archive);
      },
      Date.now,
      changed
    );
    try {
      await refresh(service);
      const old = await service.acquire('imagegen', '1.0.0');
      changed.mockClear();
      descriptor = { ...descriptor, version: '2.0.0' };
      await refresh(service);
      expect(downloads).toBe(1);
      expect(service.capability()).toEqual({ apiVersion: 1, packages: [descriptor] });
      expect(changed).toHaveBeenCalledOnce();
      const pin = await service.acquire('imagegen', descriptor.version);
      expect(pin.package.version).toBe('2.0.0');
      expect(pin.directory).toBe(old.directory);
      expect(old.package.version).toBe('1.0.0');
      await old.release();
      await (await service.acquire('imagegen', '1.0.0')).release();
      expect(pin.manifest.version).toBe('1.0.0');
      await pin.release();
      await refresh(service);
      expect(changed).toHaveBeenCalledOnce();
      expect(downloads).toBe(1);
    } finally {
      await service.stop();
    }
    const restarted = await createService(root, async () => new Response(null, { status: 503 }));
    try {
      await refresh(restarted);
      expect(restarted.capability().packages).toEqual([descriptor]);
    } finally {
      await restarted.stop();
    }
  });

  it('keeps serving memory after a failed index write and retries without downloading again', async () => {
    const root = await temporaryRoot();
    const first = makePackage('1.0.0');
    const next = makePackage('1.0.0', 'replacement');
    let current = first;
    let downloads = 0;
    const service = await createService(root, async (url) => {
      if (String(url).endsWith('/packages')) return json({ packages: [current.descriptor] });
      downloads++;
      return new Response(current.archive);
    });
    await refresh(service);
    const write = vi
      .spyOn(ConnectorStore.prototype, 'writeActive')
      .mockRejectedValueOnce(new Error('Disk full'));
    try {
      current = next;
      await refresh(service);
      const pin = await service.acquire('imagegen', '1.0.0');
      expect(pin.package).toEqual(next.descriptor);
      await pin.release();
      await refresh(service);
      expect(write).toHaveBeenCalledTimes(2);
      expect(downloads).toBe(2);
    } finally {
      write.mockRestore();
      await service.stop();
    }
    const restarted = await createService(root, async () => new Response(null, { status: 503 }));
    try {
      await refresh(restarted);
      expect(restarted.capability().packages).toEqual([next.descriptor]);
    } finally {
      await restarted.stop();
    }
  });

  it.each([false, true])(
    'rebuilds from the catalog after simultaneous index read and write failures (cold start: %s)',
    async (cold) => {
      const root = await temporaryRoot();
      const first = makePackage('1.0.0', 'first');
      const next = makePackage('1.0.0', 'next');
      let current = first;
      const start = () =>
        createService(root, async (url) =>
          String(url).endsWith('/packages')
            ? json({ packages: [current.descriptor] })
            : new Response(current.archive)
        );
      let service = await start();
      await refresh(service);
      const pin = await service.acquire('imagegen', '1.0.0');
      const index = path.resolve(pin.directory, '../../active.json');
      await pin.release();
      if (cold) await service.stop();
      // A directory blocks both reading and atomically replacing the index, even as root.
      await rename(index, index + '.bak');
      await mkdir(index);
      try {
        current = next;
        if (cold) service = await start();
        await refresh(service);
        expect(service.capability().packages).toEqual([next.descriptor]);
      } finally {
        await service.stop();
        await rm(index, { recursive: true });
        await rename(index + '.bak', index);
      }
      let offline = true;
      const restarted = await createService(root, async (url) => {
        if (offline) return new Response(null, { status: 503 });
        return String(url).endsWith('/packages')
          ? json({ packages: [next.descriptor] })
          : new Response(next.archive);
      });
      try {
        await refresh(restarted);
        expect(restarted.capability().packages).toEqual([]);
        offline = false;
        await refresh(restarted);
        expect(restarted.capability().packages).toEqual([next.descriptor]);
        await expect(readFile(path.join(pin.directory, 'index.js'))).rejects.toMatchObject({
          code: 'ENOENT'
        });
      } finally {
        await restarted.stop();
      }
    }
  );

  it.each(['upgrade', 'withdrawal', 'republish', 'reuse', 'interrupted', 'cache loss'])(
    'discards a stale index and converges on the next catalog after %s',
    async (scenario) => {
      const root = await temporaryRoot();
      const first = makePackage('1.0.0', 'A');
      const next = makePackage('1.0.0', 'B');
      const other = makePackage('1.0.0', 'other', 'other');
      let catalog = [first.descriptor];
      let offline = false;
      let downloads = 0;
      const fetcher: typeof fetch = async (url) => {
        if (offline) return new Response(null, { status: 503 });
        if (String(url).endsWith('/packages')) return json({ packages: catalog });
        if (String(url).includes('/other/')) {
          service.disconnected();
          return new Response(null, { status: 503 });
        }
        downloads++;
        return new Response(catalog[0] === next.descriptor ? next.archive : first.archive);
      };
      const service = await createService(root, fetcher);
      await refresh(service);
      const old = await service.acquire('imagegen', '1.0.0');
      const write = vi
        .spyOn(ConnectorStore.prototype, 'writeActive')
        .mockRejectedValue(new Error('Disk full'));
      try {
        if (scenario !== 'upgrade') {
          catalog = [];
          await refresh(service);
          await expect(service.acquire('imagegen', '1.0.0')).rejects.toThrow(
            'CONNECTOR_VERSION_UNAVAILABLE'
          );
        }
        if (scenario === 'interrupted') {
          catalog = [first.descriptor, other.descriptor];
          await refresh(service);
          expect(service.capability().packages).toEqual([]);
          catalog = [first.descriptor];
        } else if (scenario !== 'withdrawal') {
          catalog = [
            scenario === 'reuse' || scenario === 'cache loss' ? first.descriptor : next.descriptor
          ];
          await refresh(service);
          expect(service.capability().packages).toEqual(catalog);
        }
        expect(await readFile(path.join(old.directory, 'index.js'), 'utf8')).toContain('"A"');
      } finally {
        write.mockRestore();
        await old.release();
        await service.stop();
      }
      if (scenario === 'cache loss') await rm(old.directory, { recursive: true });
      offline = true;
      const restarted = await createService(root, fetcher);
      try {
        await refresh(restarted);
        expect(restarted.capability().packages).toEqual([]);
        const before = downloads;
        offline = false;
        await refresh(restarted);
        expect(restarted.capability().packages).toEqual(catalog);
        expect(downloads - before).toBe(scenario === 'cache loss' ? 1 : 0);
        if (catalog[0] !== first.descriptor)
          await expect(readFile(path.join(old.directory, 'index.js'))).rejects.toMatchObject({
            code: 'ENOENT'
          });
      } finally {
        await restarted.stop();
      }
      offline = true;
      const recovered = await createService(root, fetcher);
      try {
        expect(recovered.capability().packages).toEqual(catalog);
      } finally {
        await recovered.stop();
      }
    }
  );

  it('does not delete an install record through a redirected digest directory', async () => {
    const root = await temporaryRoot();
    const artifact = makePackage('1.0.0');
    let published = true;
    const service = await createService(root, async (url) =>
      String(url).endsWith('/packages')
        ? json({ packages: published ? [artifact.descriptor] : [] })
        : new Response(artifact.archive)
    );
    try {
      await refresh(service);
      const pin = await service.acquire('imagegen', '1.0.0');
      await pin.release();
      const outside = path.join(root, 'outside');
      await rename(pin.directory, outside);
      await symlink(outside, pin.directory, 'junction');
      published = false;
      await refresh(service);
      expect(await readFile(path.join(outside, '.connector-install.json'), 'utf8')).toContain(
        artifact.descriptor.contentHash
      );
    } finally {
      await service.stop();
    }
  });

  it.each(['republish', 'missing dependency', 'withdraw', 'failed repair'])(
    'recovers from partial removal after the last pin releases (%s)',
    async (scenario) => {
      const root = await temporaryRoot();
      const dependency = scenario === 'missing dependency';
      const artifact = makePackage('1.0.0', '1.0.0', 'imagegen', dependency);
      let published = true;
      let downloads = 0;
      const service = await createService(root, async (url) => {
        if (String(url).endsWith('/packages'))
          return json({ packages: published ? [artifact.descriptor] : [] });
        downloads++;
        if (scenario === 'failed repair' && downloads > 1)
          return new Response(null, { status: 503 });
        return new Response(artifact.archive);
      });
      await refresh(service);
      const pin = await service.acquire('imagegen', '1.0.0');
      const removed = dependency ? 'helper.js' : 'index.js';
      const entry = path.join(pin.directory, removed);
      try {
        published = false;
        await refresh(service);
        expect(await readFile(entry, 'utf8')).toContain('1.0.0');
        await pin.release();
        const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
        vi.mocked(rm).mockImplementation(async (directory, options) => {
          if (directory !== pin.directory) return fs.rm(directory, options);
          await fs.rm(entry);
          throw Object.assign(new Error('Partial removal'), { code: 'EACCES' });
        });
        await refresh(service);
        vi.mocked(rm).mockReset();
        await expect(readFile(entry)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await readFile(path.join(pin.directory, 'connector.json'), 'utf8')).toContain(
          'imagegen'
        );
        published = scenario !== 'withdraw';
        await refresh(service);
        if (scenario === 'failed repair') {
          expect(service.capability().packages).toEqual([]);
          await expect(service.acquire('imagegen', '1.0.0')).rejects.toThrow(
            'CONNECTOR_VERSION_UNAVAILABLE'
          );
          expect((await stat(pin.directory)).isDirectory()).toBe(true);
          published = false;
          await refresh(service);
        }
        if (!published) {
          await expect(stat(pin.directory)).rejects.toMatchObject({ code: 'ENOENT' });
          return;
        }
        expect(service.capability().packages).toEqual([artifact.descriptor]);
        const repaired = await service.acquire('imagegen', '1.0.0');
        try {
          expect(await readFile(path.join(repaired.directory, removed), 'utf8')).toContain('1.0.0');
        } finally {
          await repaired.release();
        }
        await refresh(service);
        expect(downloads).toBe(2);
      } finally {
        vi.mocked(rm).mockReset();
        await pin.release();
        await service.stop();
      }
    }
  );

  it('isolates cleanup failures from other withdrawals and retries the failed removal', async () => {
    const root = await temporaryRoot();
    const packages = ['busy', 'pinned', 'idle'].map((id) => makePackage('1.0.0', id, id));
    let catalog = packages.map((item) => item.descriptor);
    const service = await createService(root, async (url) => {
      if (String(url).endsWith('/packages')) return json({ packages: catalog });
      const item = packages.find(({ descriptor }) =>
        String(url).includes('/' + descriptor.id + '/')
      )!;
      return new Response(item.archive);
    });
    await refresh(service);
    const busy = await service.acquire('busy', '1.0.0');
    const pinned = await service.acquire('pinned', '1.0.0');
    const idle = await service.acquire('idle', '1.0.0');
    await busy.release();
    await idle.release();
    const write = vi
      .spyOn(ConnectorStore.prototype, 'writeActive')
      .mockRejectedValueOnce(new Error('Disk full'));
    const remove = vi
      .spyOn(ConnectorStore.prototype, 'remove')
      .mockRejectedValueOnce(new Error('Busy'));
    try {
      catalog = [];
      await refresh(service);
      expect(service.capability().packages).toEqual([]);
      expect(remove).toHaveBeenNthCalledWith(1, busy.package.contentHash);
      expect(await readFile(path.join(busy.directory, 'index.js'), 'utf8')).toContain('busy');
      expect(await readFile(path.join(pinned.directory, 'index.js'), 'utf8')).toContain('pinned');
      await expect(readFile(path.join(idle.directory, 'index.js'))).rejects.toMatchObject({
        code: 'ENOENT'
      });
      await pinned.release();
      await refresh(service);
      for (const pin of [pinned, busy]) {
        await expect(readFile(path.join(pin.directory, 'index.js'))).rejects.toMatchObject({
          code: 'ENOENT'
        });
      }
    } finally {
      remove.mockRestore();
      write.mockRestore();
      await pinned.release();
      await service.stop();
    }
  });

  it('does not reuse a cached archive under another package ID', async () => {
    const artifact = makePackage('1.0.0');
    let descriptor = artifact.descriptor;
    const service = await createService(await temporaryRoot(), async (url) =>
      String(url).endsWith('/packages')
        ? json({ packages: [descriptor] })
        : new Response(artifact.archive)
    );
    try {
      await refresh(service);
      descriptor = { ...descriptor, id: 'another' };
      await refresh(service);
      expect(service.capability()).toMatchObject({
        packages: [],
        failures: [{ id: 'another', code: 'CONNECTOR_MANIFEST_MISMATCH' }]
      });
    } finally {
      await service.stop();
    }
  });

  it('restores only the last active version before the first successful sync after restart', async () => {
    const root = await temporaryRoot();
    const first = makePackage('1.0.0');
    const second = makePackage('2.0.0');
    let target = first;
    const service = await createService(root, async (url) =>
      String(url).endsWith('/packages')
        ? json({ packages: [target.descriptor] })
        : new Response(target.archive)
    );
    await refresh(service);
    target = second;
    await refresh(service);
    // A rollback leaves the most recently installed directory as a grace pin only.
    target = first;
    await refresh(service);
    await service.stop();

    let removed = false;
    const fetcher = async () =>
      removed ? json({ packages: [] }) : new Response(null, { status: 503 });
    const restarted = await createService(root, fetcher);
    expect(restarted.capability().packages).toEqual([first.descriptor]);
    await refresh(restarted);
    const pin = await restarted.acquire('imagegen', first.descriptor.version);
    removed = true;
    await refresh(restarted);
    await pin.release();
    await restarted.stop();
    removed = false;
    const afterRemoval = await createService(root, fetcher);
    expect(afterRemoval.capability().packages).toEqual([]);
    await afterRemoval.stop();
  });

  it('replaces same-version content atomically without changing pinned files', async () => {
    const root = await temporaryRoot();
    const original = makePackage('1.0.0', 'original');
    const upgraded = makePackage('2.0.0', 'upgraded');
    const changed = makePackage('2.0.0', 'changed');
    let catalog: ConnectorPackage[] = [original.descriptor];
    let archive = original.archive;
    const service = await createService(root, async (url) => {
      if (String(url).endsWith('/api/connectors/packages')) return json({ packages: catalog });
      return new Response(archive);
    });
    await refresh(service);
    catalog = [upgraded.descriptor];
    archive = upgraded.archive;
    await refresh(service);
    const old = await service.acquire('imagegen', '2.0.0');
    const originalPath = path.join(old.directory, 'index.js');
    expect(await readFile(originalPath, 'utf8')).toBe('export default "upgraded";');

    catalog = [changed.descriptor];
    await refresh(service);
    expect(service.capability().packages).toEqual([upgraded.descriptor]);
    expect(service.capability().failures?.[0]?.id).toBe('imagegen');
    archive = changed.archive;
    await refresh(service);
    expect(service.capability()).toEqual({ apiVersion: 1, packages: [changed.descriptor] });
    const active = await service.acquire('imagegen', '2.0.0');
    expect(active.package.contentHash).toBe(changed.descriptor.contentHash);
    expect(await readFile(path.join(active.directory, 'index.js'), 'utf8')).toBe(
      'export default "changed";'
    );
    expect(await readFile(originalPath, 'utf8')).toBe('export default "upgraded";');
    // A hotfix for v2 must not cut short the grace period for pending v1 requests.
    const pending = await service.acquire('imagegen', '1.0.0');
    expect(pending.package).toEqual(original.descriptor);
    await pending.release();
    await old.release();
    await refresh(service);
    await expect(readFile(originalPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await active.release();

    catalog = [];
    await refresh(service);
    await expect(service.acquire('imagegen', '1.0.0')).rejects.toThrow(
      'CONNECTOR_VERSION_UNAVAILABLE'
    );
    expect(service.capability().failures).toBeUndefined();
    await expect(service.acquire('imagegen', '2.0.0')).rejects.toThrow(
      'CONNECTOR_VERSION_UNAVAILABLE'
    );
    await service.stop();
  });

  it('bounds downloaded archive bytes and does not install an oversized response', async () => {
    const root = await temporaryRoot();
    const artifact = makePackage('1.0.0');
    const fetcher = async (url: string | URL | Request) =>
      String(url).endsWith('/api/connectors/packages')
        ? json({ packages: [artifact.descriptor] })
        : new Response(new Uint8Array(artifact.descriptor.size + 1));
    const service = await createService(root, fetcher);
    await refresh(service);
    expect(service.capability().packages).toEqual([]);
    expect(service.capability().failures?.[0]?.id).toBe('imagegen');
    await expect(service.acquire('imagegen', '1.0.0')).rejects.toThrow(
      'CONNECTOR_VERSION_UNAVAILABLE'
    );
    await service.stop();
  });
});

async function createService(
  root: string,
  fetcher: typeof fetch,
  now: () => number = Date.now,
  onCapabilityChange?: () => void
): Promise<ConnectorSyncService> {
  const config: NodeConfig = {
    serverUrl: 'https://example.test',
    nodeId: 'node-1',
    credential: 'test-token',
    allowedRoots: [],
    dataDirectory: root
  };
  const service = new ConnectorSyncService({
    config: () => config,
    fetcher,
    now,
    ...(onCapabilityChange ? { onCapabilityChange } : {})
  });
  await service.start();
  service.connected();
  return service;
}

async function refresh(service: ConnectorSyncService): Promise<void> {
  await service.syncNow();
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'connector-sync-test-'));
  roots.push(root);
  return root;
}

function makePackage(version: string, source = version, id = 'imagegen', dependency = false) {
  const manifest = {
    id,
    name: 'ImageGen',
    version,
    configVersion: 1,
    scenes: ['RUN'],
    manifestVersion: 1,
    runtimeApiVersion: 1,
    entry: 'index.js',
    tools: ['imagegen']
  };
  const archive = new TextEncoder().encode(
    JSON.stringify({
      files: [
        {
          path: 'connector.json',
          content: Buffer.from(JSON.stringify(manifest)).toString('base64')
        },
        {
          path: 'index.js',
          content: Buffer.from(
            dependency ? 'export { default } from "./helper.js";' : `export default "${source}";`
          ).toString('base64')
        },
        ...(dependency
          ? [
              {
                path: 'helper.js',
                content: Buffer.from(`export default "${version}";`).toString('base64')
              }
            ]
          : [])
      ]
    })
  );
  const descriptor: ConnectorPackage = {
    id,
    version,
    contentHash: createHash('sha256').update(archive).digest('hex'),
    size: archive.byteLength,
    configVersion: 1,
    runtimeApiVersion: 1
  };
  return { descriptor, archive };
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    headers: { 'content-type': 'application/json' }
  });
}

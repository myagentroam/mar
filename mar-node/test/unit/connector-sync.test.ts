import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ConnectorPackage } from '@myagentroam/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NodeConfig } from '../../src/config.js';
import { ConnectorSyncService } from '../../src/connectors/sync.js';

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
      expect(service.capability()).toMatchObject({ apiVersion: 1, unifiedExecution: true });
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

  it('keeps a same-version content conflict immutable and removes prior-version admission on conflict or package removal', async () => {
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
    const originalPath = path.join(
      root,
      'connectors',
      createHash('sha256').update('https://example.test\0node-1').digest('hex'),
      'imagegen',
      '2.0.0',
      'index.js'
    );
    expect(await readFile(originalPath, 'utf8')).toBe('export default "upgraded";');

    catalog = [changed.descriptor];
    archive = changed.archive;
    await refresh(service);
    await refresh(service);
    expect(service.capability().packages).toEqual([]);
    expect(service.capability().failures).toEqual([{ id: 'imagegen', code: 'CONTENT_CONFLICT' }]);
    expect(await readFile(originalPath, 'utf8')).toBe('export default "upgraded";');
    await expect(service.acquire('imagegen', '1.0.0')).rejects.toThrow(
      'CONNECTOR_VERSION_UNAVAILABLE'
    );
    await expect(service.acquire('imagegen', '2.0.0')).rejects.toThrow(
      'CONNECTOR_VERSION_UNAVAILABLE'
    );

    catalog = [];
    await refresh(service);
    expect(service.capability().failures).toBeUndefined();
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
  now: () => number = Date.now
): Promise<ConnectorSyncService> {
  const config: NodeConfig = {
    serverUrl: 'https://example.test',
    nodeId: 'node-1',
    credential: 'test-token',
    allowedRoots: [],
    dataDirectory: root
  };
  const service = new ConnectorSyncService({ config: () => config, fetcher, now });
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

function makePackage(version: string, source = version, id = 'imagegen') {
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
        { path: 'index.js', content: Buffer.from(`export default "${source}";`).toString('base64') }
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

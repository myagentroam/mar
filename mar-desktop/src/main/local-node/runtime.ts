import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Platform } from './manager.ts';
import { validVersion } from './manager.ts';
// Pinned Windows archive from the official distribution SHASUMS256.txt. No server-provided URLs.
export const runtime = 'node-v24.24.0-win-x64';
export const digest = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc';
export function selected(versions: string[], server: string) {
  const compare = (a: string, b: string) => {
    const x = a.split('.').map(Number),
      y = b.split('.').map(Number);
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  };
  const version = versions
    .filter(
      (v) =>
        validVersion(v) &&
        v.split('.')[0] === server.split('.')[0] &&
        compare(v, '0.17.0') >= 0 &&
        compare(v, server) <= 0
    )
    .sort(compare)
    .at(-1);
  if (!version) throw Error('NO_COMPATIBLE_VERSION');
  return version;
}
export async function published(server: string, signal: AbortSignal) {
  const rsp = await fetch('https://registry.npmjs.org/@myagentroam%2fnode', {
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    redirect: 'error',
    headers: { accept: 'application/vnd.npm.install-v1+json' }
  });
  if (!rsp.ok) throw Error('REGISTRY_UNAVAILABLE');
  return selected(Object.keys((await rsp.json()).versions), server);
}
export async function archive(
  cache: string,
  signal: AbortSignal,
  report: Parameters<Platform['prepare']>[2]
) {
  await mkdir(cache, { recursive: true });
  const file = join(cache, runtime + '.zip');
  async function verified(path: string) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
    return hash.digest('hex') === digest;
  }
  if (await verified(file).catch(() => false)) return file;
  const temp = file + '.part';
  const res = await fetch('https://nodejs.org/dist/v24.24.0/' + runtime + '.zip', {
    signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]),
    redirect: 'error'
  });
  if (!res.ok || !res.body) throw Error('DOWNLOAD_FAILED');
  const total = Number(res.headers.get('content-length')) || undefined;
  let bytes = 0,
    last = 0;
  const start = Date.now();
  try {
    const handle = await open(temp, 'w');
    try {
      for await (const chunk of res.body) {
        await handle.writeFile(chunk);
        bytes += chunk.length;
        const now = Date.now();
        if (now - last > 200 || bytes === total) {
          report('runtime', bytes, total, (bytes * 1000) / Math.max(1, now - start));
          last = now;
        }
      }
    } finally {
      await handle.close();
    }
    report('verify');
    if (!(await verified(temp))) throw Error('INVALID_ARCHIVE');
    await rename(temp, file);
    return file;
  } finally {
    await rm(temp, { force: true });
  }
}

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Platform } from './manager.ts';
export function validVersion(value: string) {
  return /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value);
}
// Earlier Supervisors rely on a system npm.cmd and cannot upgrade in isolation.
const minimum = '0.20.10';
export class NoCompatibleVersion extends Error {
  constructor() {
    super('NO_COMPATIBLE_VERSION');
  }
}
// Pinned Windows archive from the official distribution SHASUMS256.txt. No server-provided URLs.
export const runtime = 'node-v24.24.0-win-x64';
export const digest = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc';
const compare = (a: string, b: string) => {
  const x = a.split('.').map(Number),
    y = b.split('.').map(Number);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};
export function requirePrivateRuntime(version: string) {
  if (!validVersion(version) || compare(version, minimum) < 0) throw new NoCompatibleVersion();
}
export function compatible(version: string, server: string) {
  return (
    validVersion(server) &&
    validVersion(version) &&
    version.split('.')[0] === server.split('.')[0] &&
    compare(version, minimum) >= 0 &&
    compare(version, server) <= 0
  );
}
export function selected(versions: string[], server: string) {
  const version = versions
    .filter((v) => compatible(v, server))
    .sort(compare)
    .at(-1);
  if (!version) throw new NoCompatibleVersion();
  return version;
}
export async function published(server: string, signal: AbortSignal) {
  requirePrivateRuntime(server);
  const rsp = await fetch('https://registry.npmjs.org/@myagentroam%2fnode', {
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    redirect: 'error',
    headers: { accept: 'application/vnd.npm.install-v1+json' }
  });
  if (!rsp.ok) throw Object.assign(Error('REGISTRY_UNAVAILABLE'), { status: rsp.status });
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
  if (!res.ok || !res.body) throw Object.assign(Error('DOWNLOAD_FAILED'), { status: res.status });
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
    if (!(await verified(temp)))
      throw Object.assign(Error('INVALID_ARCHIVE'), { code: 'INVALID_ARCHIVE' });
    await rename(temp, file);
    return file;
  } finally {
    await rm(temp, { force: true });
  }
}

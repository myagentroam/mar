import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';

interface FixtureServer {
  listen(): Promise<unknown>;
  close(): Promise<void>;
  resolvedUrls: { local: readonly string[] } | null;
}

const cacheRoot = resolve(import.meta.dirname, '../../runs/vite-cache');

// Each fixture owns one cache, even when a worker serves multiple pages. The
// parent can be a shared mount; never remove it or another worker's directory.
export async function startViteFixture(
  create: (cacheDir: string) => Promise<FixtureServer>,
  suffix = '',
  root = cacheRoot
) {
  await mkdir(root, { recursive: true });
  const cacheDir = await mkdtemp(resolve(root, `${process.pid}-`));
  let server: FixtureServer | undefined;
  async function dispose() {
    const errors: unknown[] = [];
    try {
      await server?.close();
    } catch (error) {
      errors.push(error);
    }
    try {
      await rm(cacheDir, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'Vite fixture cleanup failed');
  }
  try {
    server = await create(cacheDir);
    await server.listen();
    const url = server.resolvedUrls?.local[0];
    if (!url) throw new Error('Vite fixture did not expose a local URL.');
    return { url: url + suffix, close: dispose };
  } catch (error) {
    await dispose().catch((cleanupError) => {
      throw new AggregateError([error, cleanupError], 'Vite fixture startup and cleanup failed');
    });
    throw error;
  }
}

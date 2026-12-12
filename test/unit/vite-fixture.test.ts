import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { startViteFixture } from '../e2e/support/vite-fixture.js';

async function temporaryRoot(onTestFinished: (cleanup: () => Promise<void>) => void) {
  const root = await mkdtemp(join(tmpdir(), 'vite-fixture-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

it('removes only the closing fixture cache after stopping its server', async ({
  onTestFinished
}) => {
  const root = await temporaryRoot(onTestFinished);
  const start = () =>
    startViteFixture(
      async (dir) => {
        await writeFile(join(dir, 'entry'), 'cached');
        return {
          listen: async () => {},
          resolvedUrls: { local: ['http://localhost/'] },
          close: async () => {
            expect(existsSync(dir)).toBe(true);
          }
        };
      },
      'page',
      root
    );
  const [first, second] = await Promise.all([start(), start()]);
  expect(first.url).toBe('http://localhost/page');
  expect(await readdir(root)).toHaveLength(2);
  await first.close();
  expect(await readdir(root)).toHaveLength(1);
  await second.close();
  expect(await readdir(root)).toEqual([]);
});

it('cleans up failed startup without losing the listen or shutdown error', async ({
  onTestFinished
}) => {
  const root = await temporaryRoot(onTestFinished);
  const listenError = new Error('listen failed');
  const closeError = new Error('close failed');
  const close = vi.fn().mockRejectedValue(closeError);
  await expect(
    startViteFixture(
      async () => ({
        listen: async () => {
          throw listenError;
        },
        close,
        resolvedUrls: null
      }),
      '',
      root
    )
  ).rejects.toMatchObject({ errors: [listenError, closeError] });
  expect(close).toHaveBeenCalledOnce();
  expect(await readdir(root)).toEqual([]);
});

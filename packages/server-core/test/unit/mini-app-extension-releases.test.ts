import Fastify from 'fastify';
import {
  createExtensionPreviews,
  registerExtensionRoutes
} from '../../src/mini-apps/mini-app-extension-routes.js';
import { expect, it } from 'vitest';
import { protectedExtensionSnapshots } from '../../src/mini-apps/mini-app-snapshot-repository.js';

it('protects the four newest superseded releases alongside the live pointer, excluding drafts', () => {
  const rows = [3, null, 7, 1, 4, null, 2, 5, 6].map((n, i) => ({
    id: String(n ?? `draft-${i}`),
    extension_generation: n
  }));
  expect([...protectedExtensionSnapshots(rows)]).toEqual(['7', '6', '5', '4']);
});

it('resumes only the same account and confirmed entry generation without caching admission', async () => {
  const app = Fastify();
  const current = '11111111-1111-4111-8111-111111111111';
  const previous = '22222222-2222-4222-8222-222222222222';
  const row = { published_id: current as string | null, release_generation: 5 };
  const ctx = {
    previews: createExtensionPreviews(),
    read: () => ({ userId: 1, sessionHash: 'current' }),
    access: { require: async () => row },
    snapshots: {
      hasExtension: async (_app: string, _snapshot: string, entry?: string) =>
        !entry || entry === 'index.js',
      retainedExtension: async () => ({ entry: 'theme.css', releaseGeneration: 4 }),
      file: async () => Buffer.from('ok')
    }
  };
  registerExtensionRoutes(
    app,
    '/apps/:appId',
    ctx as unknown as Parameters<typeof registerExtensionRoutes>[2]
  );
  const get = (path: string, account = 1) =>
    app.inject({ method: 'GET', url: `/apps/${current}/extensions/${account}/${path}` });
  try {
    const start = `${current}/published/index.js?resume=5`;
    const response = await get(start);
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    expect((await get(`${current}/published/image.webp`)).headers['cache-control']).toContain(
      'immutable'
    );
    expect((await get(start, 2)).statusCode).toBe(404);
    expect((await get(`${current}/published/other.js?resume=5`)).statusCode).toBe(403);
    expect((await get(`${previous}/published/theme.css?resume=4`)).statusCode).toBe(200);
    expect((await get(`${previous}/published/theme.css?resume=3`)).statusCode).toBe(403);
    row.published_id = null;
    expect((await get(start)).statusCode).toBe(403);
    row.published_id = current;
    row.release_generation++;
    expect((await get(start)).statusCode).toBe(403);
  } finally {
    await app.close();
  }
});

import { localizedMiniApp } from '@myagentroam/protocol';
import type { FastifyInstance } from 'fastify';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { createMiniAppIcons } from './mini-app-icon.js';
import type { MiniAppSnapshotRepository } from './mini-app-snapshot-repository.js';

const params = z.object({ appId: z.string().uuid() });
function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function registerMiniAppInstallation(
  app: FastifyInstance,
  read: MiniAppSnapshotRepository['installation'],
  webRoot?: string,
  render = createMiniAppIcons()
) {
  async function identity(id: string, languages = 'en-US') {
    // Browser preferences may be weighted. Preserve list order for equal weights.
    let language = 'en-US',
      best = 0;
    for (const preference of languages.split(',')) {
      const [tag, weight = '1'] = preference.trim().split(/\s*;\s*q\s*=\s*/iu);
      const quality = Number(weight);
      if (tag && /^(zh|en)(?:-|$)/iu.test(tag) && quality > best && quality <= 1) {
        language = tag;
        best = quality;
      }
    }
    const original = await read(id);
    const released = original && localizedMiniApp(original, language);
    const path = '/apps/' + id + '/';
    const name = released?.name ?? released?.shortName ?? 'MAR Mini App';
    const { icons, digest } = await render(released?.icon, released?.bytes);
    const src = (size: number) =>
      icons.has(size)
        ? path + 'icons/' + size + '.png?v=' + digest
        : '/icons/mini-app-' + size + '.png';
    const manifest = {
      id: path,
      start_url: path,
      scope: path,
      name,
      short_name: released?.shortName ?? name,
      display: 'standalone',
      theme_color: released?.themeColor ?? '#1a1a1a',
      background_color: released?.backgroundColor ?? '#1a1a1a',
      icons: [192, 512].map((size) => ({
        src: src(size),
        sizes: size + 'x' + size,
        type: 'image/png'
      }))
    };
    return { manifest, src, icons };
  }
  app.get('/apps/:appId/manifest.webmanifest', async (request, reply) => {
    const { manifest } = await identity(
      params.parse(request.params).appId,
      request.headers['accept-language']
    );
    return reply
      .header('Cache-Control', 'no-store')
      .type('application/manifest+json')
      .send(manifest);
  });
  app.get('/apps/:appId/icons/:file', async (request, reply) => {
    const { appId, file } = params.extend({ file: z.string() }).parse(request.params);
    if (!/^(32|180|192|512)\.png$/u.test(file)) return reply.code(404).send();
    const size = Number(file.split('.')[0]);
    const { icons, src } = await identity(appId);
    const png = icons.get(size);
    if (!png || src(size) !== request.url) return reply.code(404).send();
    return reply
      .header('Cache-Control', 'public, max-age=86400')
      .header('X-Content-Type-Options', 'nosniff')
      .type('image/png')
      .send(png);
  });
  if (webRoot) {
    app.get('/apps/:appId/', async (request, reply) => {
      const { manifest, src } = await identity(
        params.parse(request.params).appId,
        request.headers['accept-language']
      );
      const html = (await readFile(resolve(webRoot, 'mini-app.html'), 'utf8'))
        .replace(
          '<title>MAR Mini App</title>',
          () => '<title>' + escapeHtml(manifest.name) + '</title>'
        )
        .replace(
          'name="apple-mobile-web-app-title" content="MAR Mini App"',
          () =>
            'name="apple-mobile-web-app-title" content="' + escapeHtml(manifest.short_name) + '"'
        )
        .replace(
          'name="theme-color" content="#1a1a1a"',
          () => 'name="theme-color" content="' + manifest.theme_color + '"'
        )
        .replace('/icons/mini-app-32.png', src(32))
        .replace('/icons/mini-app-180.png', src(180));
      return reply.header('cache-control', 'no-store').type('text/html; charset=utf-8').send(html);
    });
  }
}

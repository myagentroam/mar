import type { Plugin } from 'vite';

/** The build emits a neutral template. Only released metadata fills the install head. */
function shell(html: string, installable: boolean) {
  return html
    .replace(/<title>[^<]*<\/title>/u, '<title>MAR Mini App</title>')
    .replace(
      'name="apple-mobile-web-app-title" content="MyAgentRoam"',
      'name="apple-mobile-web-app-title" content="MAR Mini App"'
    )
    .replace(
      /<link rel="manifest"[^>]*>/u,
      installable ? '<link rel="manifest" href="./manifest.webmanifest" />' : ''
    )
    .replace(
      /<link rel="apple-touch-icon"[^>]*>/u,
      '<link rel="apple-touch-icon" href="/icons/mini-app-180.png" />'
    )
    .replace(
      /<link rel="icon"[^>]*>/u,
      '<link rel="icon" sizes="32x32" href="/icons/mini-app-32.png" />'
    );
}
export function miniAppShellPlugin(serverTarget: string): Plugin {
  return {
    name: 'mar-mini-app-shell',
    enforce: 'post',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split('?')[0];
        if (path && /^\/apps\/[a-f0-9-]{36}$/u.test(path)) {
          res.writeHead(308, { location: path + '/' });
          res.end();
          return;
        }
        next();
      });
    },
    async transformIndexHtml(html, ctx) {
      const path = ctx.originalUrl?.split('?')[0];
      if (!path?.startsWith('/apps/')) return html;
      if (!/^\/apps\/[a-f0-9-]{36}\/$/u.test(path)) return shell(html, false);
      const template = shell(html, true);
      const response = await fetch(new URL(path + 'manifest.webmanifest', serverTarget), {
        redirect: 'error'
      });
      if (!response.ok) return template;
      const manifest = (await response.json()) as {
        name: string;
        short_name: string;
        theme_color: string;
        icons: { src: string }[];
      };
      const safe = (s: string) =>
        s
          .replaceAll('&', '&amp;')
          .replaceAll('<', '&lt;')
          .replaceAll('>', '&gt;')
          .replaceAll('"', '&quot;');
      const icon = (size: number) => safe(manifest.icons[0]!.src.replace('192.png', size + '.png'));
      return template
        .replace('/icons/mini-app-32.png', () => icon(32))
        .replace('/icons/mini-app-180.png', () => icon(180))
        .replace(
          'name="theme-color" content="#1a1a1a"',
          () => 'name="theme-color" content="' + safe(manifest.theme_color) + '"'
        )
        .replace(
          'name="apple-mobile-web-app-title" content="MAR Mini App"',
          () => 'name="apple-mobile-web-app-title" content="' + safe(manifest.short_name) + '"'
        )
        .replace('<title>MAR Mini App</title>', () => '<title>' + safe(manifest.name) + '</title>');
    },
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const index = bundle['index.html'];
        if (index?.type !== 'asset') throw Error('MINI_APP_SHELL_MISSING');
        for (const installable of [true, false])
          this.emitFile({
            type: 'asset',
            fileName: installable ? 'mini-app.html' : 'mini-app-preview.html',
            source: shell(index.source.toString(), installable)
          });
      }
    }
  };
}

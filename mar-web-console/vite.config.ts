import { miniAppShellPlugin } from '@myagentroam/web-core/build/mini-app-shell';
import { miniAppUiBundlePlugin } from '@myagentroam/web-core/build/mini-app-ui';
import { thirdPartyNoticesPlugin } from '@myagentroam/web-core/build/third-party-notices';
import { markdownPreviewRuntimePlugin } from '@myagentroam/web-core/build/preview-runtime';
import { directDownloadServiceWorkerPlugin } from '@myagentroam/web-core/build/direct-download-service-worker';
import vue from '@vitejs/plugin-vue';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { defineConfig, type Plugin, type ProxyOptions } from 'vite';
import { SUPPORTED_LOCALES, localeFromLanguages } from '@myagentroam/web-core/locale-config';
import { pwaBuildMetadata } from './scripts/pwa-build-metadata.js';

const webPackage = JSON.parse(
  readFileSync(resolve(import.meta.dirname, 'package.json'), 'utf8')
) as { readonly version?: unknown };
const webVersion = typeof webPackage.version === 'string' ? webPackage.version : 'unknown';
const webBuildHash = randomBytes(12).toString('hex');

function webVersionManifestPlugin(): Plugin {
  return {
    name: 'myagentroam-web-version-manifest',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'web-version.json',
        source: JSON.stringify({ version: webVersion, hash: webBuildHash })
      });
    }
  };
}

function firstDocumentPath(acceptLanguage = ''): string {
  const languages = acceptLanguage
    .split(',')
    .map((value) => value.split(';')[0]!.trim().toLowerCase())
    .filter(Boolean);
  const preferredLocale = localeFromLanguages(languages);
  const locale = SUPPORTED_LOCALES.find((candidate) => candidate.value === preferredLocale)!;
  return `${locale.docsPrefix}/getting-started/overview`;
}

function docsRootRedirectPlugin(): Plugin {
  const redirectRoot: Plugin['configureServer'] = (server) => {
    server.middlewares.use((request, response, next) => {
      const pathname = request.url?.split('?')[0] ?? '';
      if (pathname !== '/docs' && pathname !== '/docs/' && pathname !== '/docs/index.html') {
        next();
        return;
      }
      response.writeHead(302, {
        Location: firstDocumentPath(String(request.headers['accept-language'] ?? ''))
      });
      response.end();
    });
  };
  return {
    name: 'myagentroam-docs-root-redirect',
    configureServer: redirectRoot,
    configurePreviewServer(server) {
      const outputRoot = resolve(server.config.root, server.config.build.outDir);
      const docsOutputRoot = resolve(outputRoot, 'docs');
      server.middlewares.use((request, response, next) => {
        const pathname = request.url?.split('?')[0] ?? '';
        if (pathname === '/docs' || pathname === '/docs/' || pathname === '/docs/index.html') {
          response.writeHead(302, {
            Location: firstDocumentPath(String(request.headers['accept-language'] ?? ''))
          });
          response.end();
          return;
        }
        if (!pathname.startsWith('/docs/') || extname(pathname) !== '') {
          next();
          return;
        }
        const documentPath = resolve(outputRoot, `.${pathname}.html`);
        if (!documentPath.startsWith(`${docsOutputRoot}${sep}`) || !existsSync(documentPath)) {
          response.statusCode = 404;
          response.end('Not Found');
          return;
        }
        request.url = `${pathname}.html${request.url?.slice(pathname.length) ?? ''}`;
        next();
      });
    }
  };
}

const proxy = (target: string, allowedOrigin: string): Record<string, string | ProxyOptions> => {
  const origin = new URL(target).origin;
  const configure: NonNullable<ProxyOptions['configure']> = (proxyServer) => {
    proxyServer.on('proxyReq', (request, source) => {
      // Sandbox module and fetch requests must keep their opaque Origin for CORS.
      const preview =
        source.headers.origin === 'null' &&
        source.url?.startsWith('/api/html-preview/') &&
        (source.method === 'GET' || source.method === 'HEAD');
      request.setHeader('origin', preview ? 'null' : allowedOrigin);
    });
    proxyServer.on('proxyReqWs', (request) => request.setHeader('origin', allowedOrigin));
  };
  return {
    '^/apps/[a-f0-9-]{36}/(?:manifest[.]webmanifest|icons/)': {
      target,
      changeOrigin: false,
      configure
    },
    '/api/node/connect': { target, changeOrigin: false, ws: true, headers: { origin }, configure },
    '/api': { target, changeOrigin: false, ws: true, headers: { origin }, configure }
  };
};

const serverTarget = process.env.MAR_WEB_CONSOLE_SERVER_URL ?? 'http://127.0.0.1:5090';
const allowedOrigin = process.env.MAR_DEV_WEB_EXTERNAL_ORIGIN ?? new URL(serverTarget).origin;

export default defineConfig(({ mode }) => ({
  appType: mode === 'docs-preview' ? 'mpa' : 'spa',
  ...(process.env.MAR_WEB_DEV_CACHE_DIR ? { cacheDir: process.env.MAR_WEB_DEV_CACHE_DIR } : {}),
  plugins: [
    vue(),
    markdownPreviewRuntimePlugin(),
    miniAppUiBundlePlugin(),
    miniAppShellPlugin(serverTarget),
    directDownloadServiceWorkerPlugin(),
    docsRootRedirectPlugin(),
    webVersionManifestPlugin(),
    pwaBuildMetadata('/'),
    thirdPartyNoticesPlugin({ outputDirectory: resolve(import.meta.dirname, 'dist') })
  ],
  build: { sourcemap: false },
  optimizeDeps: {
    // These lazy imports are outside the initial module graph. Discover them before
    // the first preview opens so re-optimization cannot invalidate its imports.
    include: [
      '@myagentroam/web-core > @myagentroam/file-preview > pdfjs-dist',
      '@myagentroam/web-core > @myagentroam/file-preview > docx-preview',
      '@myagentroam/web-core > @myagentroam/file-preview > @file-viewer/pptx',
      '@myagentroam/web-core > @myagentroam/file-preview > @file-viewer/renderer-spreadsheet',
      '@myagentroam/web-core > @myagentroam/file-preview > @file-viewer/renderer-spreadsheet > e-virt-table/dist/index.es.js'
    ]
  },
  define: {
    'import.meta.env.MAR_WEB_VERSION': JSON.stringify(webVersion),
    __MAR_WEB_VERSION__: JSON.stringify(webVersion),
    __MAR_WEB_BUILD_HASH__: JSON.stringify(webBuildHash)
  },
  resolve: {
    alias: { '@': new URL('../ee/web/src/', import.meta.url).pathname }
  },
  server: {
    host: '127.0.0.1',
    port: 5093,
    allowedHosts: (process.env.MAR_DEV_ALLOWED_HOSTS ?? '').split(',').filter(Boolean),
    proxy: {
      // Only the launcher supplies a static preview port; never proxy VitePress HMR.
      ...(process.env.MAR_DOCS_PREVIEW_PORT && {
        '/docs/': {
          target: `http://127.0.0.1:${process.env.MAR_DOCS_PREVIEW_PORT}`,
          changeOrigin: true
        }
      }),
      ...proxy(serverTarget, allowedOrigin)
    }
  },
  preview: {
    port: 5193,
    proxy:
      mode === 'docs-preview'
        ? {}
        : proxy(
            process.env.MAR_WEB_CONSOLE_SERVER_URL ?? 'http://127.0.0.1:5190',
            process.env.MAR_DEV_WEB_EXTERNAL_ORIGIN ?? 'http://127.0.0.1:5190'
          )
  }
}));

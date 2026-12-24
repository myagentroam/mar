import { webBuildQuery } from '../web-static-routes.js';
import type { FastifyInstance } from 'fastify';
import { htmlPreviewResourcePath, resourceContentType } from '../html-preview-resource.js';

interface MiniAppResource {
  readonly bytes: Buffer;
  readonly entry: boolean;
  readonly etag?: string;
  /** Only populated for the admitted HTML entry of this run. */
  readonly bridgeId?: string;
}

/** The issuer owns lease validation and snapshot selection. This endpoint only
 * serves files from that snapshot; it never falls through to the console SPA. */
export function registerMiniAppResourceRoutes(
  app: FastifyInstance,
  read: (
    id: string,
    path: string,
    validator?: string
  ) => Promise<MiniAppResource | { notModified: true; etag: string } | null | undefined>
) {
  app.get<{ Params: { lease: string; '*': string }; Querystring: { lease?: string } }>(
    '/api/experimental/app-resources/:lease/*',
    { logLevel: 'silent' },
    async (request, reply) => {
      reply.headers({
        'cache-control': 'private, no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'content-security-policy': 'sandbox'
      });
      const path = htmlPreviewResourcePath(request.params['*']);
      if (!path) return reply.code(404).send();
      const resource = await read(request.params.lease, path, request.headers['if-none-match']);
      if (!resource) return reply.code(resource === null ? 403 : 404).send();
      if (!('notModified' in resource) && resource.entry && request.query.lease !== undefined)
        return reply.code(403).send();
      reply.header('access-control-allow-origin', '*');
      if (resource.etag)
        reply
          .header('cache-control', 'private, no-cache, must-revalidate')
          .header('etag', resource.etag);
      if ('notModified' in resource) return reply.code(304).send();
      const mime = resourceContentType(path);
      reply.type(mime);
      if (!mime.startsWith('text/html') || !resource.entry) return reply.send(resource.bytes);
      if (!resource.bridgeId || !/^[a-zA-Z0-9_-]+$/.test(resource.bridgeId))
        return reply.code(403).send();
      reply.header(
        'content-security-policy',
        "sandbox allow-scripts; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline' 'unsafe-eval' https: http: blob: data:"
      );
      const html = resource.bytes.toString('utf8');
      const start = /^\s*<!doctype\s+html\s*>/i.exec(html)?.[0].length ?? 0;
      const version = webBuildQuery(app);
      const boot = `<script type="importmap">{"imports":{"mar:ui":"/mini-app-ui.js${version}"}}</script><script src="/mini-app-sdk.js${version}" data-bridge="${resource.bridgeId}"></script>`;
      return reply.send(html.slice(0, start) + boot + html.slice(start));
    }
  );
}

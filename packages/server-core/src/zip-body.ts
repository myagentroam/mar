import type { FastifyInstance } from 'fastify';

/** Plugins inherit parsers. The upload route supplies its own byte limit. */
export function registerZipBody(app: FastifyInstance) {
  if (!app.hasContentTypeParser('application/zip'))
    app.addContentTypeParser('application/zip', { parseAs: 'buffer' }, (_request, body, done) =>
      done(null, body)
    );
}

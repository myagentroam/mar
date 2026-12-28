import { SearchCatalogUnavailable, type SearxngPreferences } from './searxng-preferences.js';
import type { FastifyInstance } from 'fastify';
import { sendError } from './http-errors.js';

export { SearxngPreferences } from './searxng-preferences.js';

export function registerWebSearchRoutes(input: {
  app: FastifyInstance;
  database: { authenticateNode(nodeId: string, credential: string): unknown | Promise<unknown> };
  endpoint: string | null;
  canRequest?: () => boolean;
  request?: typeof fetch;
  preferences?: Pick<SearxngPreferences, 'apply'>;
}): void {
  input.app.post<{ Body: { query?: unknown; maxResults?: unknown } }>(
    '/api/node-tools/web-search',
    async (request, reply) => {
      const nodeId = request.headers['x-mar-node-id'];
      const authorization = request.headers.authorization;
      if (
        typeof nodeId !== 'string' ||
        !authorization?.startsWith('Bearer ') ||
        (await input.database.authenticateNode(nodeId, authorization.slice(7))) === undefined
      )
        return sendError(reply, 401, 'NODE_UNAUTHENTICATED');
      const query = request.body?.query;
      if (typeof query !== 'string' || query.trim().length === 0 || query.length > 500)
        return sendError(reply, 400, 'WEB_SEARCH_INVALID');
      const maxResults =
        typeof request.body.maxResults === 'number'
          ? Math.min(10, Math.max(1, Math.trunc(request.body.maxResults)))
          : 8;
      if (input.endpoint === null)
        return sendError(reply, 503, 'WEB_SEARCH_UPSTREAM_FAILED', {
          message: 'Web search is not configured.'
        });
      const unavailable = () =>
        sendError(reply, 503, 'WEB_SEARCH_UPSTREAM_FAILED', {
          message: 'The managed web search process is not running.'
        });
      if (input.canRequest?.() === false) return unavailable();
      const signal = AbortSignal.timeout(25_000);
      const params = new URLSearchParams({ q: query.trim(), format: 'json' });
      try {
        await input.preferences?.apply(params);
      } catch (error) {
        if (error instanceof SearchCatalogUnavailable)
          return sendError(reply, 502, 'WEB_SEARCH_UPSTREAM_FAILED', {
            message: 'The configured search engines could not be verified.'
          });
        return sendError(reply, 500, 'INTERNAL_ERROR');
      }
      // The managed process may exit while reading settings or fetching the catalog.
      if (input.canRequest?.() === false) return unavailable();
      try {
        const url = new URL('/search', input.endpoint);
        url.search = params.toString();
        const upstream = await (input.request ?? fetch)(url, {
          redirect: 'error',
          signal
        });
        if (!upstream.ok)
          return sendError(reply, 502, 'WEB_SEARCH_UPSTREAM_FAILED', {
            parameters: { upstreamStatus: upstream.status }
          });
        const body = (await upstream.json().catch((error: unknown) => {
          // A JSON parser error may quote the raw upstream body.
          if (error instanceof SyntaxError) return null;
          throw error;
        })) as { results?: unknown; unresponsive_engines?: unknown } | null;
        if (!Array.isArray(body?.results))
          return sendError(reply, 502, 'WEB_SEARCH_UPSTREAM_FAILED', {
            details: 'The upstream response is not a JSON search result.'
          });
        const results = body.results
          .filter(isSearchResult)
          .slice(0, maxResults)
          .map((item) => ({
            title: typeof item.title === 'string' ? item.title : '',
            url: item.url,
            snippet: typeof item.content === 'string' ? item.content.slice(0, 2_000) : ''
          }));
        // SearXNG can return HTTP 200 during engine outages. Keep partial hits, but
        // do not report an incomplete empty search as evidence of no matches.
        if (results.length === 0) {
          if (Array.isArray(body.unresponsive_engines) && body.unresponsive_engines.length > 0)
            return sendError(reply, 502, 'WEB_SEARCH_UPSTREAM_FAILED', {
              details:
                'No usable results were returned and one or more search engines failed. Try again later.'
            });
          if (body.results.length > 0)
            return sendError(reply, 502, 'WEB_SEARCH_UPSTREAM_FAILED', {
              details: 'The upstream response contained no usable search results.'
            });
        }
        return reply.send({ query: query.trim(), results });
      } catch (error) {
        const details = upstreamFailureDetails(error);
        return sendError(reply, 502, 'WEB_SEARCH_UPSTREAM_FAILED', {
          ...(details === undefined ? {} : { details })
        });
      }
    }
  );
}

function isSearchResult(
  item: unknown
): item is { url: string; title?: unknown; content?: unknown } {
  // Filter before applying the limit: one oversized URL would invalidate the entire Node response.
  return (
    typeof item === 'object' &&
    item !== null &&
    'url' in item &&
    typeof item.url === 'string' &&
    item.url.length <= 8192 &&
    URL.canParse(item.url)
  );
}

function upstreamFailureDetails(error: unknown): string | undefined {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current) && messages.length < 3) {
    seen.add(current);
    if (current instanceof Error && current.message.trim().length > 0)
      messages.push(current.message.trim());
    current =
      current !== null && typeof current === 'object' && 'cause' in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return messages.length === 0 ? undefined : messages.join(' Caused by: ');
}

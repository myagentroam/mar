import Fastify from 'fastify';
import { describe, expect, it, onTestFinished } from 'vitest';
import { registerWebSearchRoutes } from '../../src/web-search-routes.js';

describe('Server web search proxy', () => {
  it('authenticates but does not contact an upstream when search is disabled', async () => {
    const app = Fastify();
    onTestFinished(() => app.close());
    let requested = false;
    registerWebSearchRoutes({
      app,
      database: { authenticateNode: async () => ({ id: 'node-1' }) },
      endpoint: null,
      request: async () => {
        requested = true;
        return new Response('{}');
      }
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/node-tools/web-search',
      headers: { 'x-mar-node-id': 'node-1', authorization: 'Bearer secret' },
      payload: { query: 'example' }
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: { code: 'WEB_SEARCH_UPSTREAM_FAILED' } });
    expect(requested).toBe(false);
  });
  it('authenticates Nodes and normalizes SearXNG results', async () => {
    const app = Fastify();
    onTestFinished(() => app.close());
    registerWebSearchRoutes({
      app,
      database: {
        authenticateNode: async (id: string, credential: string) =>
          id === 'node-1' && credential === 'secret' ? ({ id } as never) : undefined
      } as never,
      endpoint: 'http://searxng:8080',
      request: async (url) => {
        expect(String(url)).toContain('/search?q=MAR+Agent&format=json');
        return new Response(
          JSON.stringify({
            results: [
              null,
              { url: 42 },
              { title: 'MAR', url: 'https://example.test/page', content: 'summary' }
            ]
          }),
          { status: 200 }
        );
      }
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/node-tools/web-search',
          payload: { query: 'MAR Agent' }
        })
      ).statusCode
    ).toBe(401);
    const response = await app.inject({
      method: 'POST',
      url: '/api/node-tools/web-search',
      headers: { 'x-mar-node-id': 'node-1', authorization: 'Bearer secret' },
      payload: { query: 'MAR Agent', maxResults: 1 }
    });
    expect(response.json()).toEqual({
      query: 'MAR Agent',
      results: [{ title: 'MAR', url: 'https://example.test/page', snippet: 'summary' }]
    });
  });

  it('rejects a missing request body without calling SearXNG', async () => {
    const app = Fastify();
    onTestFinished(() => app.close());
    let requested = false;
    registerWebSearchRoutes({
      app,
      database: { authenticateNode: async () => ({ id: 'node-1' }) } as never,
      endpoint: 'http://searxng:8080',
      request: async () => {
        requested = true;
        return new Response('{}');
      }
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/node-tools/web-search',
      headers: { 'x-mar-node-id': 'node-1', authorization: 'Bearer secret' }
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'WEB_SEARCH_INVALID' } });
    expect(requested).toBe(false);
  });

  it('preserves upstream status when SearXNG returns a failure', async () => {
    const app = Fastify();
    onTestFinished(() => app.close());
    registerWebSearchRoutes({
      app,
      database: { authenticateNode: async () => ({ id: 'node-1' }) } as never,
      endpoint: 'http://searxng:8080',
      request: async () => new Response('unavailable', { status: 503 })
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/node-tools/web-search',
      headers: { 'x-mar-node-id': 'node-1', authorization: 'Bearer secret' },
      payload: { query: 'MAR Agent' }
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      error: { code: 'WEB_SEARCH_UPSTREAM_FAILED', parameters: { upstreamStatus: 503 } }
    });
  });

  it('preserves bounded upstream network failure details', async () => {
    const app = Fastify();
    onTestFinished(() => app.close());
    registerWebSearchRoutes({
      app,
      database: { authenticateNode: async () => ({ id: 'node-1' }) } as never,
      endpoint: 'http://searxng:8080',
      request: async () =>
        Promise.reject(
          Object.assign(new Error('fetch failed'), {
            cause: new Error('getaddrinfo ENOTFOUND searxng')
          })
        )
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/node-tools/web-search',
      headers: { 'x-mar-node-id': 'node-1', authorization: 'Bearer secret' },
      payload: { query: 'MAR Agent' }
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      error: {
        code: 'WEB_SEARCH_UPSTREAM_FAILED',
        details: 'fetch failed Caused by: getaddrinfo ENOTFOUND searxng'
      }
    });
  });

  it.each(['{}', '<html>upstream service page</html>'])(
    'rejects an invalid success response (%s) and accepts empty search results on retry',
    async (body) => {
      const app = Fastify();
      let attempts = 0;
      registerWebSearchRoutes({
        app,
        database: { authenticateNode: async () => ({ id: 'node-1' }) },
        endpoint: 'http://searxng:8080',
        request: async () => new Response(attempts++ === 0 ? body : '{"results":[]}')
      });
      const search = () =>
        app.inject({
          method: 'POST',
          url: '/api/node-tools/web-search',
          headers: { 'x-mar-node-id': 'node-1', authorization: 'Bearer secret' },
          payload: { query: 'MAR Agent' }
        });
      try {
        const invalid = await search();
        expect(invalid.statusCode).toBe(502);
        expect(invalid.json()).toMatchObject({
          error: {
            code: 'WEB_SEARCH_UPSTREAM_FAILED',
            details: 'The upstream response is not a JSON search result.'
          }
        });
        const valid = await search();
        expect(valid.statusCode).toBe(200);
        expect(valid.json()).toEqual({ query: 'MAR Agent', results: [] });
      } finally {
        await app.close();
      }
    }
  );
});

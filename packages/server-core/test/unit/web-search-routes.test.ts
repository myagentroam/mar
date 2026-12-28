import { hashOpaque } from '../../src/session-token.js';
import { registerSystemSettingsRoutes } from '../../src/system-settings-routes.js';
import Fastify from 'fastify';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { registerWebSearchRoutes, SearxngPreferences } from '../../src/web-search-routes.js';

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
            unresponsive_engines: [['secondary', 'timeout']],
            results: [
              null,
              { url: 42 },
              { url: 'https://example.test/' + 'x'.repeat(8192) },
              { url: '  ' },
              { url: 'not a URL' },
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

  it.each([
    ['{}', 'The upstream response is not a JSON search result.'],
    ['{"results":[{"url":"  "}]}', 'The upstream response contained no usable search results.'],
    ['<html>upstream service page</html>', 'The upstream response is not a JSON search result.'],
    [
      '{"results":[{"url":""}],"unresponsive_engines":[["primary","timeout"]]}',
      'No usable results were returned and one or more search engines failed. Try again later.'
    ],
    [
      '{"results":[],"unresponsive_engines":[["primary","CAPTCHA"],["secondary","suspended"]]}',
      'No usable results were returned and one or more search engines failed. Try again later.'
    ]
  ])(
    'rejects an invalid or incomplete search response (%s) and accepts empty search results on retry',
    async (body, details) => {
      const app = Fastify();
      let attempts = 0;
      registerWebSearchRoutes({
        app,
        database: { authenticateNode: async () => ({ id: 'node-1' }) },
        endpoint: 'http://searxng:8080',
        request: async () =>
          new Response(attempts++ === 0 ? body : '{"results":[],"unresponsive_engines":[]}')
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
            details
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

describe('Deployment-wide SearXNG preferences', () => {
  it('keeps usable engines and languages when individual catalog entries are incomplete', async () => {
    const preferences = new SearxngPreferences(
      { raw: { execute: vi.fn() } },
      {
        endpoint: 'http://fixture.test',
        request: async () =>
          Response.json({
            engines: [{ name: 'working', languages: ['en', null, 'zh'] }, { languages: [] }, null]
          })
      }
    );
    expect(await preferences.options()).toEqual({
      engines: ['working'],
      languages: ['all', 'auto', 'en', 'zh']
    });
  });

  it('limits configuration to admins, validates the catalog and applies persisted defaults across Nodes', async () => {
    const app = Fastify();
    onTestFinished(() => app.close());
    const session = {
      userId: 1,
      username: 'admin',
      sessionHash: 'hash',
      mustChangePassword: false,
      isAdmin: true,
      csrfTokenHash: hashOpaque('csrf')
    };
    const database = {
      findCurrentUserSession: () => session,
      authenticateNode: async () => ({}),
      raw: {
        execute: vi.fn(async (stmt: string, params: unknown[]) => {
          if (stmt.startsWith('SELECT')) return [stored ? [{ setting_value: stored }] : []];
          stored = String(params[1]);
          return [{}];
        })
      }
    };
    let engineName = 'example',
      running = true;
    let stored = '',
      offline = false;
    let stopDuringDiscovery = false;
    let incomplete = false;
    const urls: URL[] = [];
    const request: typeof fetch = async (url, init) => {
      const target = new URL(String(url));
      urls.push(target);
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).has('cookie')).toBe(false);
      if (stopDuringDiscovery) running = false;
      if (target.pathname === '/config')
        return offline
          ? new Response(null, { status: 503 })
          : Response.json({
              engines: [
                { name: engineName, languages: ['en', 'zh-CN'] },
                ...(incomplete ? [{ name: 'other', languages: null }] : [])
              ],
              brand: { secret: 'not public' }
            });
      return Response.json({ results: [] });
    };
    const target = { endpoint: 'http://private:8080', request, canRequest: () => running };
    const search = new SearxngPreferences(database as never, target);
    registerSystemSettingsRoutes({
      app,
      database,
      publicOrigin: 'https://console.test',
      htmlPreviewOrigin: { read: async () => '', write: async () => {} },
      search
    });
    registerWebSearchRoutes({ app, database, ...target, preferences: search });
    const headers = {
      cookie: 'mar_user_session=test',
      'x-csrf-token': 'csrf',
      origin: 'https://console.test'
    };
    const config = () => app.inject({ url: '/api/system-settings/searxng/options', headers });
    const save = (prefs: unknown, h = headers) =>
      app.inject({
        url: '/api/system-settings/searxng',
        method: 'PATCH',
        headers: h,
        payload: { config: JSON.stringify(prefs) }
      });
    const prefs = { language: 'zh-CN', safesearch: 2, engines: ['example'] };
    session.isAdmin = false;
    expect((await config()).statusCode).toBe(403);
    expect((await save(prefs)).statusCode).toBe(403);
    session.isAdmin = true;
    expect((await save(prefs, { ...headers, 'x-csrf-token': 'wrong' })).statusCode).toBe(403);
    expect(urls).toHaveLength(0);
    const choices = await config();
    expect(choices.json().engines).toEqual(['example']);
    expect(choices.body).not.toContain('not public');
    for (const invalid of [
      { ...prefs, endpoint: 'http://other' },
      { ...prefs, engines: ['missing'] },
      { ...prefs, safesearch: 9 }
    ])
      expect((await save(invalid)).statusCode).toBe(400);
    expect(stored).toBe('');
    expect((await save(prefs)).statusCode).toBe(200);
    expect(JSON.parse(stored)).toEqual(prefs);
    const run = (node: string, query = 'text') =>
      app.inject({
        url: '/api/node-tools/web-search',
        method: 'POST',
        headers: { 'x-mar-node-id': node, authorization: 'Bearer token' },
        payload: { query, engines: ['other'] }
      });
    for (const node of ['one', 'two']) {
      expect((await run(node)).statusCode).toBe(200);
      expect(Object.fromEntries(urls.at(-1)!.searchParams)).toMatchObject({
        engines: 'example',
        language: 'zh-CN',
        safesearch: '2'
      });
    }
    incomplete = true;
    expect((await run('one')).statusCode).toBe(200);
    incomplete = false;
    for (const query of ['news !g today', '!images architecture', 'CSS !important']) {
      expect((await run('one', query)).statusCode).toBe(200);
      expect(Object.fromEntries(urls.at(-1)!.searchParams)).toMatchObject({
        q: query,
        engines: 'example'
      });
    }
    stopDuringDiscovery = true;
    expect((await run('one')).statusCode).toBe(503);
    expect(urls.at(-1)!.pathname).toBe('/config');
    stopDuringDiscovery = false;
    const requests = urls.length;
    running = false;
    expect((await run('one')).statusCode).toBe(503);
    expect(urls).toHaveLength(requests);
    running = true;
    stored = JSON.stringify({ ...prefs, engines: ['retired', 'example'] });
    expect((await run('one')).statusCode).toBe(200);
    expect(urls.at(-1)!.searchParams.get('engines')).toBe('example');
    expect(JSON.parse(stored).engines).toEqual(['retired', 'example']);
    stored = JSON.stringify(prefs);
    engineName = 'new-provider';
    const before = urls.length;
    const failed = await run('one');
    expect(failed.statusCode).toBe(502);
    expect(failed.json().error.code).toBe('WEB_SEARCH_UPSTREAM_FAILED');
    expect(urls.slice(before).map((url) => url.pathname + url.search)).toEqual(['/config']);
    engineName = 'example';
    expect((await run('one')).statusCode).toBe(200);
    expect(urls.at(-1)!.searchParams.get('engines')).toBe('example');
    offline = true;
    expect((await run('one')).statusCode).toBe(502);
    expect(urls.at(-1)!.pathname).toBe('/config');
    expect((await config()).statusCode).toBe(502);
    expect((await save({ ...prefs, language: 'en' })).statusCode).toBe(502);
    expect(JSON.parse(stored)).toEqual(prefs);
    stored = JSON.stringify({ engines: 'retired' });
    const snapshot = await app.inject({ url: '/api/system-settings', headers });
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.json()).toMatchObject({ htmlPreviewOrigin: '', searxngConfiguration: 'null' });
    const count = urls.length;
    expect((await run('one')).statusCode).toBe(502);
    expect(urls).toHaveLength(count);
    expect((await save({})).statusCode).toBe(200);
    await run('one');
    expect(urls.at(-1)!.search).toBe('?q=text&format=json');
  });
});

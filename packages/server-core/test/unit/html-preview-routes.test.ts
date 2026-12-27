import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { hashOpaque } from '../../src/session-token.js';
import { databaseError } from '../../src/domain-errors.js';
import { sendError } from '../../src/http-errors.js';
import {
  registerHtmlPreviewRoutes,
  htmlPreviewResourcePath
} from '../../src/html-preview-routes.js';
import { HtmlPreviewOrigin, parseHtmlPreviewOrigin } from '../../src/html-preview-origin.js';
import { SessionShares } from '../../src/session-shares.js';
import { SESSION_SHARE_COOKIE } from '../../src/session-share-routes.js';
import { sessionShareStore } from './support/session-share-store.js';

describe('Executable HTML preview', () => {
  it('requires a clean relative path and a valid configured origin', () => {
    expect(htmlPreviewResourcePath('pages/demo/scripts/app.js')).toBe('pages/demo/scripts/app.js');
    for (const invalid of [
      '../secret.txt',
      '/absolute',
      'sub//file.js',
      'sub\\file.js',
      'sub/./file.js'
    ])
      expect(htmlPreviewResourcePath(invalid)).toBeUndefined();
    expect(parseHtmlPreviewOrigin('')).toBe('');
    expect(parseHtmlPreviewOrigin('https://preview.example.test')).toBe(
      'https://preview.example.test'
    );
    expect(parseHtmlPreviewOrigin('http://preview.example.test')).toBe(
      'http://preview.example.test'
    );
    for (const invalidOrigin of [
      'https://example.test/path',
      'https://user:password@example.test',
      'https://example.test?token=hidden',
      'https://example.test#fragment',
      'ftp://example.test'
    ])
      expect(parseHtmlPreviewOrigin(invalidOrigin)).toBeUndefined();
  });

  it('reads persisted origin values and validates writes', async () => {
    let stored: unknown;
    const execute = vi.fn(async (statement: string, values: unknown[]) => {
      if (statement.startsWith('SELECT'))
        return [[stored === undefined ? {} : { setting_value: stored }]];
      stored = values[1];
      return [[]];
    });
    const settings = new HtmlPreviewOrigin({ raw: { execute } as never });
    expect(await settings.read()).toBe('');
    await settings.write('http://preview.example.test');
    expect(await settings.read()).toBe('http://preview.example.test');
    await settings.write('https://preview.example.test');
    expect(await settings.read()).toBe('https://preview.example.test');
    stored = 'https://preview.example.test';
    expect(await settings.read()).toBe('https://preview.example.test');
    await expect(settings.write('javascript:alert(1)')).rejects.toThrow(
      'SYSTEM_SETTING_INPUT_INVALID'
    );
  });

  it('authorizes each resource, preserves executable MIME and rejects revoked sessions and escapes', async () => {
    const app = Fastify();
    let active = true;
    let configured = '';

    let relayBusy = false;
    const seen: string[] = [];
    const content: Record<string, string> = {
      'pages/demo/index.html':
        '<script type="module" src="./js/app.mjs"></script><p>from "logo.png"</p><area href="next.html?view=1#start"><a href="plain.txt">Plain</a><a href="notes.txt?return=next.html">Download</a><video poster="cover.png" src="demo.mp4"></video>',
      'pages/demo/js/app.mjs': "import '../css/style.css';",
      'pages/demo/readme.md': '# Hello\n![logo](logo.png)',
      'pages/demo/logo.png': 'picture',
      'pages/demo/notes.txt': 'notes',
      'pages/demo/plain.txt': 'plain',
      'pages/demo/next.html': 'Next',
      'pages/demo/cover.png': 'cover',
      'pages/demo/demo.mp4': 'media',
      'shared/style.css': 'body { color: blue; }',
      'pages/demo/css/style.css': 'body { color: red; }'
    };
    const nodeControl = {
      requestNode: vi.fn(async (_nodeId: string, _op: string, data: unknown) => {
        const input = data as {
          path: string;
          previewDirectory?: string;
          offset: number;
          limit: number;
        };
        seen.push(input.path);
        expect(_op).toBe('workspace.html.read');
        const bytes = Buffer.from(content[input.path] ?? '');
        if (!Object.hasOwn(content, input.path)) throw new Error('FILE_NOT_FOUND');
        if (relayBusy && input.limit > 1) throw new Error('FILE_RELAY_BUSY');
        return {
          revision: 1,
          size: bytes.length,
          offset: input.offset,
          bytes: bytes.subarray(input.offset, input.offset + input.limit)
        };
      })
    };
    registerHtmlPreviewRoutes({
      app,
      database: {
        findCurrentUserSession: (sessionId) =>
          active && sessionId === 'session'
            ? {
                userId: 1,
                username: 'admin',
                isAdmin: true,
                sessionHash: 'session-hash',
                mustChangePassword: false,
                csrfTokenHash: hashOpaque('csrf')
              }
            : undefined
      },
      nodeControl: nodeControl as never,
      originSetting: { read: async () => configured },
      publicOrigin: 'http://localhost',
      databaseError
    });
    app.get('/api/auth/me', async () => ({ userId: 1 }));
    try {
      const address = '/api/nodes/node/workspaces/workspace/html-preview/pages/demo/index.html';
      const navigate = () =>
        app.inject({ url: address, headers: { cookie: 'mar_user_session=session' } });
      expect((await app.inject({ url: address })).statusCode).toBe(401);
      const clock = vi.spyOn(Date, 'now');
      const now = Date.now();
      clock.mockReturnValue(now);
      const issue = (path: string, csrf = 'csrf') =>
        app.inject({
          method: 'POST',
          url: '/api/nodes/node/workspaces/workspace/preview-links',
          headers: { cookie: 'mar_user_session=session', 'x-csrf-token': csrf },
          payload: { path }
        });
      expect((await issue('pages/demo/index.html', 'wrong')).statusCode).toBe(403);
      expect((await issue('.mar/temp-files/demo.html')).statusCode).toBe(400);
      const link = await issue('pages/demo/index.html');
      expect(link.statusCode).toBe(200);
      const urlWithTicket = address + '?view=demo&__mar_preview=' + link.json().ticket;
      const md = await issue('pages/demo/readme.md');
      const mdUrl =
        '/api/nodes/node/workspaces/workspace/markdown-preview/pages/demo/readme.md?__mar_preview=' +
        md.json().ticket;
      clock.mockReturnValue(now + 3599999);
      expect((await app.inject({ url: mdUrl })).body).toBe(content['pages/demo/readme.md']);
      expect((await app.inject({ url: mdUrl.replace('readme.md', 'logo.png') })).body).toBe(
        'picture'
      );
      expect((await app.inject({ url: mdUrl.replace('readme.md', 'index.html') })).statusCode).toBe(
        403
      );
      expect((await app.inject({ url: mdUrl.replace('/workspace/', '/other/') })).statusCode).toBe(
        403
      );
      expect(
        nodeControl.requestNode.mock.calls.map(
          ([, , data]) => (data as { previewId: string }).previewId
        )
      ).not.toContain(md.json().ticket);
      const copied = await app.inject({ url: urlWithTicket });
      expect(copied.statusCode).toBe(200);
      const inner = new URL(copied.body.match(/src="([^"]+)"/u)![1]!);
      expect(inner.search).toBe('?view=demo');
      expect(
        (await app.inject({ headers: { host: inner.host }, url: inner.pathname })).statusCode
      ).toBe(200);
      expect(
        (
          await app.inject({
            headers: { host: inner.host },
            url: inner.pathname.replace('index.html', 'js/app.mjs')
          })
        ).statusCode
      ).toBe(200);
      expect(
        (
          await app.inject({
            headers: { host: inner.host },
            url: inner.pathname.replace('index.html', 'readme.md')
          })
        ).statusCode
      ).toBe(403);
      expect(
        (await app.inject({ url: urlWithTicket.replace('index.html', 'other.html') })).statusCode
      ).toBe(403);
      expect(
        (
          await app.inject({
            headers: { host: inner.host },
            url: inner.pathname.replace('index.html', 'logo.png')
          })
        ).statusCode
      ).toBe(403);
      const innerResource = (name: string) =>
        app.inject({
          headers: { host: inner.host },
          url: inner.pathname.replace('index.html', name)
        });
      expect((await innerResource('plain.txt')).statusCode).toBe(403);
      expect((await innerResource('notes.txt')).statusCode).toBe(403);
      expect((await innerResource('cover.png')).statusCode).toBe(200);
      expect((await innerResource('demo.mp4')).statusCode).toBe(200);
      expect(
        (await app.inject({ url: urlWithTicket.replace('index.html', 'next.html') })).statusCode
      ).toBe(200);
      const another = await app.inject({ url: urlWithTicket });
      expect(another.statusCode).toBe(200);
      expect(another.body).not.toContain(inner.pathname);
      expect(another.body).not.toContain(link.json().ticket);
      active = false;
      expect((await app.inject({ url: urlWithTicket })).statusCode).toBe(403);
      active = true;
      clock.mockReturnValue(now + 3600000);
      for (const url of [mdUrl, urlWithTicket, inner.pathname])
        expect(
          (
            await app.inject({
              url,
              headers: {
                ...(url === inner.pathname ? { host: inner.host } : {}),
                cookie: 'mar_user_session=session'
              }
            })
          ).statusCode
        ).toBe(403);
      clock.mockRestore();
      const granted = await navigate();
      expect(granted.statusCode).toBe(200);
      const url = new URL(granted.body.match(/src="([^"]+)"/u)![1]!);
      const html = await app.inject({
        headers: { host: url.host },
        method: 'GET',
        url: url.pathname
      });
      expect(html.statusCode).toBe(200);
      expect(html.headers['content-type']).toContain('text/html');
      expect(html.headers['content-security-policy']).toContain('sandbox allow-scripts');
      expect(html.headers['content-security-policy']).not.toContain('allow-same-origin');
      expect(html.body).toContain('type="module"');
      relayBusy = true;
      const busy = await app.inject({ headers: { host: url.host }, url: url.pathname });
      expect(busy.statusCode).toBe(429);
      expect(busy.json()).toMatchObject({ error: { code: 'FILE_RELAY_BUSY' } });
      expect(busy.headers['content-type']).toContain('application/json');
      relayBusy = false;
      const script = await app.inject({
        headers: { host: url.host },
        method: 'GET',
        url: url.pathname.replace('index.html', 'js/app.mjs')
      });
      expect(script.statusCode).toBe(200);
      expect(script.headers['content-type']).toContain('text/javascript');
      expect(script.body).toContain('import');
      for (const relative of ['../../shared/style.css', '..\\..\\shared\\style.css?v=1']) {
        const style = await app.inject({
          headers: { host: url.host },
          url: new URL(relative, url).pathname
        });
        expect(style.headers['content-type']).toContain('text/css');
        expect(style.body).toBe(content['shared/style.css']);
      }
      const forbidden = await app.inject({
        headers: { host: url.host },
        method: 'GET',
        url: url.pathname.replace('index.html', '%2e%2e%2fsecret.txt')
      });
      expect(forbidden.statusCode).not.toBe(200);
      configured = 'https://preview.example.test';
      expect((await app.inject({ method: 'GET', url: url.pathname })).statusCode).toBe(403);
      expect(
        (
          await app.inject({
            url: '/api/auth/me',
            headers: { host: 'preview.example.test' }
          })
        ).statusCode
      ).toBe(403);
      expect((await app.inject({ url: '/api/auth/me' })).statusCode).toBe(200);
      const separate = await navigate();
      expect(separate.statusCode).toBe(200);
      const resource = new URL(separate.body.match(/src="([^"]+)"/u)![1]!).pathname;
      const cors = async (origin: string, url = resource) =>
        (await app.inject({ url, headers: { host: 'preview.example.test', origin } })).headers[
          'access-control-allow-origin'
        ];
      expect(await cors('http://localhost')).toBeUndefined();
      expect(await cors('https://other.invalid')).toBeUndefined();
      expect(await cors('null')).toBe('null');
      expect(await cors('null', resource.replace('index.html', 'js/app.mjs'))).toBe('null');
      expect(
        (
          await app.inject({
            url: resource,
            headers: { host: 'preview.example.test' }
          })
        ).statusCode
      ).toBe(200);
      configured = '';
      active = false;
      expect((await app.inject({ method: 'GET', url: url.pathname })).statusCode).toBe(403);
      expect(seen).toContain('pages/demo/js/app.mjs');
    } finally {
      vi.restoreAllMocks();
      await app.close();
    }
  });

  it('rechecks share grants for every Range chunk and invalidates them on share deletion without account fallback', async () => {
    const app = Fastify();
    const { store, rows } = sessionShareStore();
    const target = { nodeId: 'node-one', workspaceId: 'workspace-one', sessionId: 'session-one' };
    const authorize = vi.fn(async () => true);
    const bytes = Buffer.alloc(512 * 1024 + 4, 0x61);
    const nodeControl = {
      requestNode: vi.fn(async (_nodeId: string, operation: string, raw: unknown) => {
        if (operation === 'session.get')
          return { session: { id: target.sessionId, workspaceId: target.workspaceId } };
        const input = raw as { path: string; offset: number; limit: number };
        return {
          previewBoundaryVerified: true,
          file: {
            size: bytes.length,
            sourceRevision: 'a'.repeat(64),
            offset: input.offset,
            bytes: bytes.subarray(input.offset, input.offset + input.limit)
          }
        };
      })
    };
    const shares = new SessionShares({
      store,
      nodeControl: nodeControl as never,
      authorize,
      invalidate: vi.fn()
    });
    const created = await shares.create(
      { userId: 7, username: 'owner', sessionHash: 'owner-session' },
      target,
      null
    );
    const credential = rows.get(created.share.id)!.credential;
    const findCurrentUserSession = vi.fn((sessionId: string) =>
      sessionId === 'account'
        ? {
            userId: 7,
            username: 'owner',
            isAdmin: true,
            sessionHash: 'account-session',
            mustChangePassword: false,
            csrfTokenHash: hashOpaque('csrf')
          }
        : undefined
    );
    registerHtmlPreviewRoutes({
      app,
      database: { findCurrentUserSession },
      nodeControl: nodeControl as never,
      originSetting: { read: async () => '' },
      publicOrigin: 'http://localhost',
      shares,
      databaseError: (reply, error) =>
        sendError(reply, 404, error instanceof Error ? error.message : 'FILE_NOT_FOUND')
    });
    try {
      const start = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
      const grant = await app.inject({
        method: 'POST',
        url: '/api/session-shares/' + created.share.id + '/html-preview/grants',
        headers: {
          origin: 'http://localhost',
          cookie: SESSION_SHARE_COOKIE + '=' + credential
        },
        payload: { path: 'pages/a #/index.html' }
      });
      expect(grant.statusCode).toBe(200);
      const grantPath = new URL(grant.json().url as string).pathname;
      expect(grantPath).toMatch(/\/files\/pages\/a%20%23\/index\.html$/u);
      clock.mockReturnValue(start + 3599999);
      const beforeRead = authorize.mock.calls.length;
      const range = await app.inject({
        url: grantPath,
        headers: { range: 'bytes=0-524288' }
      });
      expect(range.statusCode).toBe(206);
      expect(range.headers['content-range']).toBe('bytes 0-524288/524292');
      expect(range.rawPayload).toEqual(bytes.subarray(0, 524289));
      expect(authorize.mock.calls.length - beforeRead).toBe(4);

      const renewed = await app.inject({
        method: 'POST',
        url: '/api/session-shares/' + created.share.id + '/html-preview/grants',
        headers: { origin: 'http://localhost', cookie: SESSION_SHARE_COOKIE + '=' + credential },
        payload: { path: 'pages/a #/index.html' }
      });
      expect(renewed.statusCode).toBe(200);
      clock.mockReturnValue(start + 3600000);
      expect((await app.inject({ url: grantPath })).statusCode).toBe(403);
      clock.mockRestore();
      await shares.delete(7, target, created.share.id);
      const afterDelete = await app.inject({
        url: new URL(renewed.json().url).pathname,
        headers: { cookie: 'mar_user_session=account' }
      });
      expect(afterDelete.statusCode).toBe(404);
      expect(afterDelete.json().error.code).toBe('SESSION_SHARE_NOT_FOUND');
      expect(findCurrentUserSession).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await app.close();
    }
  });
});

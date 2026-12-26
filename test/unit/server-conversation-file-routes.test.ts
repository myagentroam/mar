import { marAgentRuntimeModelConfigurationSchema } from '../../packages/protocol/src/index.js';
import { directoryFixture } from './support/conversation-directory.js';
import Fastify from '../../ee/server/node_modules/fastify/fastify.js';
import { describe, expect, it, vi } from 'vitest';
import type {
  ConversationTemplateSummary,
  MarAgentRuntimeModelConfiguration
} from '../../packages/protocol/src/index.js';
import { hashOpaque } from '../../ee/server/src/database.js';
import type { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import type { NodeControl } from '../../ee/server/src/node-control.js';
import { registerConversationRoutes } from '../../ee/server/src/route/conversation-routes.js';
import type { ConversationTemplateService } from '../../ee/server/src/service/conversation-template-service.js';
import type { MarAgentModelService } from '../../ee/server/src/service/mar-agent-model-service.js';

const csrfToken = 'csrf-token';
const headers = {
  cookie: 'mar_user_session=session-id',
  'x-csrf-token': csrfToken
};

describe('Server hosted conversation routes', () => {
  it('isolates a conversation site from Workspace, rejects stale grants and relays byte ranges', async () => {
    const fixture = routeFixture();
    const app = Fastify();
    let origin = 'https://preview.example.test';
    registerConversationRoutes({
      app,
      directory: directoryFixture(),
      ...fixture,
      htmlPreviewOrigin: { read: async () => origin },
      publicOrigin: 'https://console.example.test'
    });
    const url = '/api/nodes/node-1/conversations/conversation-1/html-preview';
    const content = Buffer.from('hello');
    fixture.nodeControl.requestConversationNode.mockImplementation(
      async (_: string, operation: string, data: { offset: number; limit: number }) => {
        if (operation === 'conversation.runtime.get') return conversationSnapshot();
        if (operation === 'conversation.runtime.html.preview') return { changed: true };
        if (operation === 'conversation.runtime.html.read')
          return {
            revision: 1,
            offset: data.offset,
            size: content.length,
            bytes: content.subarray(data.offset, data.offset + data.limit)
          };
        throw new Error('UNEXPECTED_OPERATION');
      }
    );
    try {
      const address = url + '/reports/a%20b.html?q=one&lang=zh';
      expect((await app.inject({ url: address })).statusCode).toBe(401);
      const navigate = () => app.inject({ url: address, headers: { cookie: headers.cookie } });
      expect(
        (await app.inject({ url: url + '/reports/a.js', headers: { cookie: headers.cookie } }))
          .statusCode
      ).toBe(400);
      fixture.templates.assertCanUse.mockRejectedValueOnce(
        new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED')
      );
      expect((await navigate()).statusCode).toBe(403);
      fixture.nodeControl.ownsWorkbenchConnection.mockReturnValue(false);
      const shell = await navigate();
      expect(shell.statusCode).toBe(200);
      expect(shell.body).not.toContain('srcdoc');
      expect(shell.body).toContain('files/reports/a%20b.html?q=one&amp;lang=zh');
      const source = new URL(shell.body.match(/src="([^"]+)"/u)![1]!);
      expect(source.origin).toBe(origin);
      const frame = new URL('../../', source);
      const load = (path: string, host = frame.host) =>
        app.inject({
          url: new URL(path, frame).pathname,
          headers: { host, origin: 'null', range: 'bytes=1-3' }
        });
      const subscription = { 'x-mar-preview': frame.pathname.split('/').at(-2)! };
      expect((await app.inject({ url: address, headers: subscription })).statusCode).toBe(401);
      expect(
        (
          await app.inject({ url: address, headers: { ...subscription, cookie: headers.cookie } })
        ).json()
      ).toEqual({ changed: true });
      const resource = await load('files/reports/main.mjs');
      expect(resource.statusCode).toBe(206);
      expect(resource.body).toBe('ell');
      expect(resource.headers['content-type']).toContain('text/javascript');
      expect(resource.headers['access-control-allow-origin']).toBe('null');
      expect(resource.headers['access-control-allow-credentials']).toBeUndefined();
      expect((await load('files/index.html')).headers['content-security-policy']).toContain(
        'sandbox allow-scripts;'
      );
      expect((await load('files/main.js', 'console.example.test')).statusCode).toBe(403);
      origin = 'https://different.example.test';
      expect((await load('files/main.js')).statusCode).toBe(403);
      origin = frame.origin;
      const asset = new URL('../main.js', source);
      expect((await load(asset.pathname)).statusCode).toBe(206);
      expect(fixture.nodeControl.requestConversationNode).toHaveBeenLastCalledWith(
        'node-1',
        'conversation.runtime.html.read',
        expect.objectContaining({
          previewId: expect.any(String),
          conversationId: 'conversation-1',
          path: 'main.js'
        }),
        expect.objectContaining({ userId: 7 }),
        undefined
      );
      fixture.templates.assertCanUse.mockRejectedValueOnce(
        new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED')
      );
      expect((await load(asset.pathname)).statusCode).toBe(403);
      const observe = (extra: Record<string, string>) =>
        app.inject({
          url: address,
          headers: { ...subscription, cookie: headers.cookie, ...extra }
        });
      fixture.templates.assertCanUse.mockRejectedValueOnce(
        new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED')
      );
      expect((await observe({})).statusCode).toBe(403);
      expect((await observe({ 'x-mar-preview-close': '1' })).statusCode).toBe(200);
      expect((await load(asset.pathname)).statusCode).toBe(403);
      expect((await observe({})).json()).toEqual({ changed: true });
      const recovered = await navigate();
      expect(recovered.statusCode).toBe(200);
      const fresh = new URL(recovered.body.match(/src="([^"]+)"/u)![1]!);
      fixture.findCurrentUserSession.mockReturnValueOnce(undefined as never);
      expect((await load(fresh.pathname)).statusCode).toBe(403);
      expect(fixture.nodeControl.requestNode).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('authorizes each immutable resource page through the hosted boundary', async () => {
    const fixture = routeFixture();
    const resourceRef = 'c10a59dd-680f-46f6-9b75-31bfbd520506';
    const resource = {
      type: 'file_changes',
      version: 1,
      format: 'unified-diff',
      resourceRef,
      byteSize: 2,
      sha256: 'a'.repeat(64),
      content: '+a'
    };
    fixture.nodeControl.requestConversationNode.mockImplementation(
      async (_nodeId: string, operation: string) => {
        if (operation === 'conversation.runtime.get') return conversationSnapshot();
        if (operation === 'conversation.runtime.tool-resource.read') return resource;
        throw new Error('UNEXPECTED_OPERATION');
      }
    );
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });
    try {
      const url = `/api/nodes/node-1/conversations/conversation-1/tool-resources/${resourceRef}`;
      const response = await app.inject({ url, headers });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.json()).toEqual(resource);
      expect(fixture.nodeControl.requestNode).not.toHaveBeenCalled();
      fixture.nodeControl.requestConversationNode.mockClear();
      fixture.templates.assertCanUse.mockRejectedValueOnce(
        new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED')
      );
      expect((await app.inject({ url, headers })).statusCode).toBe(403);
      expect(
        fixture.nodeControl.requestConversationNode.mock.calls.some(
          (call) => call[1] === 'conversation.runtime.tool-resource.read'
        )
      ).toBe(false);
      fixture.nodeControl.requestConversationNode.mockClear();
      expect((await app.inject({ url: `${url}?maxBytes=262145`, headers })).statusCode).toBe(400);
      expect((await app.inject({ url })).statusCode).toBe(401);
      expect(fixture.nodeControl.requestConversationNode).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('issues upload stream tickets only for the authorized Hosted owner and retires HTTP body uploads', async () => {
    const fixture = routeFixture();
    const app = Fastify();
    const issueFileStreamTicket = vi.fn(
      async (_ticket: { allowed(): Promise<boolean> }) => 'ticket-1'
    );
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      ...fixture,
      publicOrigin: undefined,
      issueFileStreamTicket
    });
    const url = '/api/nodes/node-1/conversations/conversation-1/uploads/upload-1';
    const method = 'POST' as const;
    try {
      expect(
        (
          await app.inject({
            method,
            url: `${url}/chunks?offset=7`,
            headers,
            payload: {}
          })
        ).statusCode
      ).toBe(404);
      expect(fixture.nodeControl.requestConversationNode).not.toHaveBeenCalled();
      const request = { method, url: `${url}/stream-ticket`, headers, payload: {} };
      fixture.templates.assertCanUse.mockRejectedValueOnce(
        new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED')
      );
      expect((await app.inject(request)).statusCode).toBe(403);
      expect(issueFileStreamTicket).not.toHaveBeenCalled();
      const response = await app.inject(request);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ticket: 'ticket-1' });
      const [ticket] = issueFileStreamTicket.mock.lastCall!;
      expect(ticket).toMatchObject({
        kind: 'conversation-file-upload',
        nodeId: 'node-1',
        conversationId: 'conversation-1',
        uploadId: 'upload-1',
        templateId: 'template-1',
        user: { userId: 7, sessionHash: 'session-hash' }
      });
      fixture.templates.assertCanUse.mockResolvedValueOnce({ ...template, nodeId: 'node-2' });
      await expect(ticket.allowed()).resolves.toBe(false);
    } finally {
      await app.close();
    }
  });

  it('reads a logical path without listing files and keeps ID and path requests exclusive', async () => {
    const fixture = routeFixture();
    const app = Fastify();
    const issueFileStreamTicket = vi.fn(async () => 'path-ticket');
    registerConversationRoutes({
      app,
      directory: directoryFixture(),
      ...fixture,
      issueFileStreamTicket,
      publicOrigin: undefined
    });
    const path = '/tmp/a b.png';
    const file = {
      id: 'linked',
      logicalPath: path,
      conversationId: 'conversation-1',
      category: 'FILE',
      relativePath: 'a b.png',
      displayName: 'a b.png',
      mimeType: 'image/png',
      size: 3,
      createdAt: 1,
      updatedAt: 1
    };
    const base = '/api/nodes/node-1/conversations/conversation-1/files/';
    const get = (url: string) => app.inject({ method: 'GET', url: base + url, headers });
    fixture.nodeControl.requestConversationNode.mockImplementation(
      async (_nodeId: string, op: string, payload: unknown) => {
        if (op === 'conversation.runtime.get') return conversationSnapshot();
        const query = payload as { path: string; offset: number; limit: number };
        expect(query.path).toBe(path);
        if (op === 'conversation.runtime.file.describe') return file;
        expect(op).toBe('conversation.runtime.file.read');
        const bytes = Buffer.from('png').subarray(query.offset, query.offset + query.limit);
        const end = query.offset + bytes.length;
        return {
          file,
          bytes,
          offset: query.offset,
          eof: end === 3,
          nextOffset: end === 3 ? null : end
        };
      }
    );
    try {
      expect((await get('content?path=..%2Ftmp')).statusCode).toBe(400);
      expect((await get('file-id/content?path=x')).statusCode).toBe(400);
      const suffix = '?path=' + encodeURIComponent(path);
      expect((await get('metadata' + suffix)).json()).toEqual(file);
      expect((await get('content' + suffix)).body).toBe('png');
      expect((await get('content' + suffix + '&path=other')).statusCode).toBe(400);
      expect((await get('metadata' + suffix + '&path=other')).statusCode).toBe(400);
      const post = (payload: Record<string, unknown>) =>
        app.inject({ method: 'POST', url: base + 'stream-ticket', headers, payload });
      expect((await post({ path, revision: '1-3' })).statusCode).toBe(400);
      expect((await post({ fileId: 'id' })).statusCode).toBe(400);
      expect((await post({ path, fileId: 'id' })).statusCode).toBe(400);
      expect(issueFileStreamTicket).not.toHaveBeenCalled();
      expect((await post({ path })).json()).toEqual({ ticket: 'path-ticket' });
      expect(issueFileStreamTicket).toHaveBeenCalledWith(
        expect.objectContaining({
          descriptor: { conversationId: 'conversation-1', path },
          templateId: 'template-1'
        })
      );
      fixture.templates.assertCanUse.mockRejectedValueOnce(
        new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED')
      );
      expect((await get('content' + suffix)).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('streams native Hosted previews with Range and SVG safety without pinning timestamps', async () => {
    const fixture = routeFixture();
    const imageContent = Buffer.alloc(1_980_000, 0xab);
    const svgContent = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const imageFile = {
      id: 'file-image',
      conversationId: 'conversation-1',
      category: 'OUTPUT',
      relativePath: 'artifacts/large-preview.png',
      displayName: 'large-preview.png',
      mimeType: 'image/png',
      size: imageContent.length,
      source: 'AGENT',
      createdAt: 1_000,
      updatedAt: 1_000
    } as const;
    const svgFile = {
      id: 'file-svg',
      conversationId: 'conversation-1',
      category: 'OUTPUT',
      relativePath: 'artifacts/diagram.svg',
      displayName: 'diagram.svg',
      mimeType: 'image/svg+xml',
      size: svgContent.length,
      source: 'AGENT',
      createdAt: 1_000,
      updatedAt: 1_000
    } as const;
    const emptyFile = {
      ...svgFile,
      id: 'file-empty',
      relativePath: 'empty.mp4',
      displayName: 'empty.mp4',
      mimeType: 'video/mp4',
      size: 0
    } as const;
    fixture.nodeControl.requestConversationNode.mockImplementation(
      async (_nodeId: string, operation: string, payload: unknown) => {
        if (operation === 'conversation.runtime.get') return conversationSnapshot();
        if (operation !== 'conversation.runtime.file.read')
          throw new Error(`UNEXPECTED_OPERATION_${operation}`);
        const input = payload as {
          readonly fileId: string;
          readonly offset: number;
          readonly limit: number;
        };
        const [file, content] =
          input.fileId === imageFile.id
            ? [imageFile, imageContent]
            : input.fileId === svgFile.id
              ? [svgFile, svgContent]
              : input.fileId === emptyFile.id
                ? [emptyFile, Buffer.alloc(0)]
                : (() => {
                    throw new Error('CONVERSATION_FILE_NOT_FOUND');
                  })();
        const chunk = content.subarray(input.offset, input.offset + input.limit);
        const nextOffset = input.offset + chunk.length;
        return {
          file: { ...file, updatedAt: file.updatedAt + input.offset },
          bytes: chunk,
          offset: input.offset,
          nextOffset: nextOffset === content.length ? null : nextOffset,
          eof: nextOffset === content.length
        };
      }
    );
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });
    const imageUrl = '/api/nodes/node-1/conversations/conversation-1/files/file-image/content';

    const preview = await app.inject({
      method: 'GET',
      url: imageUrl,
      headers: { cookie: headers.cookie }
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.rawPayload).toEqual(imageContent);
    expect(preview.headers['content-type']).toContain('image/png');
    expect(preview.headers['content-length']).toBe(String(imageContent.length));
    expect(preview.headers['content-disposition']).toBe(
      "inline; filename*=UTF-8''large-preview.png"
    );
    expect(preview.headers['accept-ranges']).toBe('bytes');
    expect(preview.headers['cache-control']).toBe('private, no-store');
    expect(preview.headers['x-content-type-options']).toBe('nosniff');

    const ranged = await app.inject({
      method: 'GET',
      url: imageUrl,
      headers: { cookie: headers.cookie, range: 'bytes=524288-524415' }
    });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.headers['content-range']).toBe(`bytes 524288-524415/${imageContent.length}`);
    expect(ranged.rawPayload).toEqual(imageContent.subarray(524288, 524416));

    const download = await app.inject({
      method: 'GET',
      url: `${imageUrl}?download=1`,
      headers: { cookie: headers.cookie, range: 'bytes=0-1' }
    });
    expect(download.statusCode).toBe(400);

    const svg = await app.inject({
      method: 'GET',
      url: '/api/nodes/node-1/conversations/conversation-1/files/file-svg/content',
      headers: { cookie: headers.cookie, range: 'bytes=0-3' }
    });
    expect(svg.statusCode).toBe(206);
    expect(svg.headers['content-type']).toContain('image/svg+xml');
    expect(svg.headers['content-security-policy']).toBe('sandbox');
    expect(svg.headers['x-content-type-options']).toBe('nosniff');

    const head = await app.inject({
      method: 'HEAD',
      url: imageUrl,
      headers: { cookie: headers.cookie }
    });
    expect(head.statusCode).toBe(200);
    expect(head.rawPayload).toEqual(Buffer.alloc(0));
    expect(head.headers['content-length']).toBe(String(imageContent.length));

    const emptyUrl = '/api/nodes/node-1/conversations/conversation-1/files/file-empty/content';
    const emptyHead = await app.inject({
      method: 'HEAD',
      url: emptyUrl,
      headers: { cookie: headers.cookie }
    });
    expect(emptyHead.statusCode).toBe(200);
    expect(emptyHead.headers['content-length']).toBe('0');
    expect(emptyHead.rawPayload).toEqual(Buffer.alloc(0));
    const emptyRange = await app.inject({
      method: 'GET',
      url: emptyUrl,
      headers: { cookie: headers.cookie, range: 'bytes=0-524287' }
    });
    expect(emptyRange.statusCode).toBe(416);
    expect(emptyRange.json().error.code).toBe('FILE_RANGE_INVALID');

    const fileReads = fixture.nodeControl.requestConversationNode.mock.calls.filter(
      (call) => call[1] === 'conversation.runtime.file.read'
    );
    expect(fileReads.length).toBeGreaterThan(6);
    expect(fileReads.every((call) => !('path' in (call[2] as Record<string, unknown>)))).toBe(true);
    expect(fixture.nodeControl.requestNode).not.toHaveBeenCalled();
    await app.close();
  }, 10_000);

  it('rechecks hosted ownership before each content stream and does not read a removed file', async () => {
    const fixture = routeFixture();
    fixture.templates.assertCanUse.mockRejectedValueOnce(
      new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED')
    );
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });
    const url = '/api/nodes/node-1/conversations/conversation-1/files/file-missing/content';

    const forbidden = await app.inject({
      method: 'GET',
      url,
      headers: { cookie: headers.cookie }
    });
    expect(forbidden.statusCode).toBe(403);
    expect(
      fixture.nodeControl.requestConversationNode.mock.calls.some(
        (call) => call[1] === 'conversation.runtime.file.read'
      )
    ).toBe(false);

    fixture.nodeControl.requestConversationNode.mockClear();
    fixture.nodeControl.requestConversationNode.mockImplementation(
      async (_nodeId: string, operation: string) => {
        if (operation === 'conversation.runtime.get') return conversationSnapshot();
        if (operation === 'conversation.runtime.file.read')
          throw new Error('CONVERSATION_FILE_NOT_FOUND');
        throw new Error(`UNEXPECTED_OPERATION_${operation}`);
      }
    );
    const missing = await app.inject({
      method: 'GET',
      url,
      headers: { cookie: headers.cookie }
    });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });

  it('rejects a content stream if its advertised metadata no longer matches', async () => {
    const fixture = routeFixture();
    const content = Buffer.from('stable');
    const file = {
      id: 'file-changing',
      conversationId: 'conversation-1',
      category: 'OUTPUT',
      relativePath: 'report.mp4',
      displayName: 'report.mp4',
      mimeType: 'video/mp4',
      size: content.length,
      source: 'AGENT',
      createdAt: 1_000,
      updatedAt: 1_000
    } as const;
    fixture.nodeControl.requestConversationNode.mockImplementation(
      async (_nodeId: string, operation: string, payload: unknown) => {
        if (operation === 'conversation.runtime.get') return conversationSnapshot();
        if (operation !== 'conversation.runtime.file.read')
          throw new Error(`UNEXPECTED_OPERATION_${operation}`);
        const input = payload as { readonly offset: number; readonly limit: number };
        const chunk = content.subarray(input.offset, input.offset + input.limit);
        const nextOffset = input.offset + chunk.length;
        return {
          file:
            input.limit === 1
              ? file
              : {
                  ...file,
                  mimeType: 'text/plain'
                },
          bytes: chunk,
          offset: input.offset,
          nextOffset: nextOffset === content.length ? null : nextOffset,
          eof: nextOffset === content.length
        };
      }
    );
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'GET',
      url: '/api/nodes/node-1/conversations/conversation-1/files/file-changing/content',
      headers: { cookie: headers.cookie }
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      error: { code: 'NODE_RESPONSE_INVALID' }
    });
    await app.close();
  });

  it('rejects mismatched file chunks, including empty chunks before EOF', async () => {
    const fixture = routeFixture();
    const file = {
      id: 'file-1',
      conversationId: 'conversation-1',
      category: 'OUTPUT',
      relativePath: 'report.mp4',
      displayName: 'report.mp4',
      mimeType: 'video/mp4',
      size: 4,
      source: 'AGENT',
      createdAt: 1_000,
      updatedAt: 1_000
    } as const;
    const valid = { file, offset: 1, bytes: Buffer.of(0xff), nextOffset: 2, eof: false };
    let chunk: unknown = valid;
    fixture.nodeControl.requestConversationNode.mockImplementation(
      async (_nodeId, operation, payload) => {
        if (operation === 'conversation.runtime.get') return conversationSnapshot();
        if (operation === 'conversation.runtime.file.read')
          return (payload as { offset: number }).offset === 0
            ? { ...valid, offset: 0, nextOffset: 1 }
            : chunk;
        throw new Error(`UNEXPECTED_OPERATION_${operation}`);
      }
    );
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      ...fixture,
      publicOrigin: undefined
    });
    const read = () =>
      app.inject({
        url: '/api/nodes/node-1/conversations/conversation-1/files/file-1/content',
        headers: { cookie: headers.cookie, range: 'bytes=1-1' }
      });
    try {
      expect((await read()).statusCode).toBe(206);
      for (const invalid of [
        { ...valid, file: { ...file, id: 'another-file' } },
        { ...valid, file: { ...file, conversationId: 'another-conversation' } },
        { ...valid, offset: 0, nextOffset: 1 },
        { ...valid, bytes: Buffer.of(1, 2), nextOffset: 3 },
        { ...valid, bytes: Buffer.alloc(0), nextOffset: valid.offset },
        { ...valid, eof: true, nextOffset: null },
        { ...valid, file: { ...file, size: 2 } }
      ]) {
        chunk = invalid;
        const response = await read();
        expect(response.statusCode).toBe(502);
        expect(response.json()).toMatchObject({ error: { code: 'NODE_RESPONSE_INVALID' } });
      }
    } finally {
      await app.close();
    }
  });

  it('validates and forwards logical hosted file deletion without accepting paths', async () => {
    const fixture = routeFixture();
    const remainingFile = {
      id: 'file-remaining',
      conversationId: 'conversation-1',
      category: 'UPLOAD',
      relativePath: 'input.txt',
      displayName: 'input.txt',
      mimeType: 'text/plain',
      size: 5,
      source: 'USER',
      createdAt: 1_000,
      updatedAt: 1_000
    } as const;
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce({
        deletedFileId: 'file-output',
        files: [remainingFile]
      });
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'DELETE',
      url: '/api/nodes/node-1/conversations/conversation-1/files/file-output',
      headers,
      payload: { expectedRevision: 'rev-1' }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      deletedFileId: 'file-output',
      files: [remainingFile]
    });
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      3,
      'node-1',
      'conversation.runtime.file.delete',
      {
        conversationId: 'conversation-1',
        fileId: 'file-output',
        expectedRevision: 'rev-1'
      },
      expect.objectContaining({ userId: 7 }),
      undefined
    );

    fixture.nodeControl.requestConversationNode.mockClear();
    const invalid = await app.inject({
      method: 'DELETE',
      url: '/api/nodes/node-1/conversations/conversation-1/files/file-output',
      headers,
      payload: { expectedRevision: 'rev-1', relativePath: '../../outside.txt' }
    });
    expect(invalid.statusCode).toBe(400);
    expect(fixture.nodeControl.requestConversationNode).not.toHaveBeenCalled();
  });

  it('forwards irreversible conversation deletion and does not expose a restore route', async () => {
    const fixture = routeFixture();
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce({ deletedConversationId: 'conversation-1' });
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const deleted = await app.inject({
      method: 'DELETE',
      url: '/api/nodes/node-1/conversations/conversation-1',
      headers,
      payload: {}
    });

    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ deletedConversationId: 'conversation-1' });
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      3,
      'node-1',
      'conversation.runtime.delete',
      { conversationId: 'conversation-1' },
      expect.objectContaining({ userId: 7 }),
      undefined
    );

    fixture.nodeControl.requestConversationNode.mockClear();
    const restore = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations/conversation-1/restore',
      headers,
      payload: {}
    });
    expect(restore.statusCode).toBe(404);
    expect(fixture.nodeControl.requestConversationNode).not.toHaveBeenCalled();
  });

  it('synchronizes deleted template retention before returning an existing conversation', async () => {
    const fixture = routeFixture();
    fixture.templates.assertCanUse.mockResolvedValue({
      ...template,
      status: 'DELETED',
      available: false
    });
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce(
        conversationSnapshot({
          conversation: {
            status: 'ACTIVE'
          },
          template: {
            status: 'DELETED',
            available: false
          }
        })
      );
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'GET',
      url: '/api/nodes/node-1/conversations/conversation-1',
      headers: { cookie: headers.cookie }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      conversation: { status: 'ACTIVE' },
      template: { status: 'DELETED', available: false }
    });
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      2,
      'node-1',
      'conversation.runtime.get',
      {
        conversationId: 'conversation-1',
        __sourceTemplateId: 'template-1',
        __templateDeleted: true
      },
      expect.objectContaining({ preparedExecution: { model: { catalog: [model] } }, userId: 7 }),
      undefined
    );
  });

  it.each(['template', 'session'] as const)(
    'rejects a changed %s identity in the deleted-template refresh',
    async (changed) => {
      const fixture = routeFixture();
      fixture.templates.assertCanUse.mockResolvedValue({
        ...template,
        status: 'DELETED',
        available: false
      });
      const base = conversationSnapshot();
      const refreshed = {
        ...base,
        conversation: {
          ...base.conversation,
          ...(changed === 'template'
            ? { templateId: 'other-template' }
            : { sessionId: 'other-session' })
        },
        template: {
          ...base.template,
          status: 'DELETED',
          available: false,
          ...(changed === 'template' ? { id: 'other-template' } : {})
        }
      };
      fixture.nodeControl.requestConversationNode
        .mockResolvedValueOnce(base)
        .mockResolvedValueOnce(base)
        .mockResolvedValueOnce(refreshed);
      const app = Fastify();
      registerConversationRoutes({
        directory: directoryFixture(),
        app,
        database: fixture.database,
        templates: fixture.templates,
        models: fixture.models,
        nodeControl: fixture.nodeControl,
        publicOrigin: undefined
      });
      const response = await app.inject({
        method: 'GET',
        url: '/api/nodes/node-1/conversations/conversation-1',
        headers: { cookie: headers.cookie }
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({
        error: {
          code:
            changed === 'template'
              ? 'CONVERSATION_TEMPLATE_NOT_AUTHORIZED'
              : 'CONVERSATION_NOT_AUTHORIZED'
        }
      });
      expect(fixture.nodeControl.requestConversationNode).toHaveBeenCalledTimes(3);
      await app.close();
    }
  );

  it('rejects a different Session between the probe and authorized snapshot', async () => {
    const fixture = routeFixture();
    const base = conversationSnapshot();
    fixture.nodeControl.requestConversationNode.mockResolvedValueOnce(base).mockResolvedValueOnce({
      ...base,
      conversation: { ...base.conversation, sessionId: 'other-session' }
    });
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });
    const response = await app.inject({
      method: 'GET',
      url: '/api/nodes/node-1/conversations/conversation-1',
      headers: { cookie: headers.cookie }
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      error: { code: 'CONVERSATION_NOT_AUTHORIZED' }
    });
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenCalledTimes(2);
    await app.close();
  });
});

const template: ConversationTemplateSummary = {
  id: 'template-1',
  nodeId: 'node-1',
  name: 'Research',
  description: 'Research template',
  status: 'ACTIVE',
  currentVersionId: 'version-1',
  available: true,
  createdAt: 1_000,
  updatedAt: 2_000
};

const model: MarAgentRuntimeModelConfiguration = marAgentRuntimeModelConfigurationSchema.parse({
  id: 'model-1',
  name: 'Model One',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://models.example.test/v1',
  credential: { type: 'INLINE_API_KEY', value: 'secret' },
  modelId: 'model-one',
  contextWindowTokens: 100_000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['high'],
  contextGcMode: 'auto',
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true
});

function conversationSnapshot(
  overrides: {
    readonly conversation?: {
      readonly status?: 'ACTIVE';
      readonly modelId?: string;
    };
    readonly template?: {
      readonly status?: 'ACTIVE' | 'DELETED';
      readonly available?: boolean;
    };
  } = {}
) {
  return {
    conversation: {
      id: 'conversation-1',
      nodeId: 'node-1',
      sessionId: 'session-1',
      templateId: 'template-1',
      templateName: 'Research',
      activeVersionId: 'version-1',
      status: 'ACTIVE',
      modelId: 'model-1',
      createdAt: 1_000,
      updatedAt: 2_000,
      lastActivityAt: 2_000,
      activity: { status: 'IDLE', version: 0, updatedAt: 0 },
      ...overrides.conversation
    },
    template: {
      ...template,
      ...overrides.template
    },
    run: null,
    turns: [],
    historyNextCursor: null,
    files: [],
    models: [],
    error: null,
    snapshotSequence: 0
  };
}

function routeFixture() {
  const findCurrentUserSession = vi.fn(() => ({
    userId: 7,
    username: 'member',
    isAdmin: false,
    sessionHash: 'session-hash',
    mustChangePassword: false,
    csrfTokenHash: hashOpaque(csrfToken)
  }));
  const database = {
    findCurrentUserSession,
    audit: vi.fn(async () => undefined)
  } as unknown as MysqlServerDatabase;
  const nodeControl = {
    requestConversationNode: vi.fn(async (_nodeId: string, operation: string) => {
      if (operation === 'conversation.runtime.get') return conversationSnapshot();
      if (operation === 'conversation.runtime.create') return conversationSnapshot();
      return { run: { id: 'run-1' } };
    }),
    requestNode: vi.fn(async () => {
      throw new Error('NODE_ACCESS_DENIED');
    }),
    listNodes: vi.fn(async () => []),
    ownsWorkbenchConnection: vi.fn(() => true)
  } as unknown as NodeControl & {
    requestConversationNode: ReturnType<typeof vi.fn>;
    requestNode: ReturnType<typeof vi.fn>;
    listNodes: ReturnType<typeof vi.fn>;
    ownsWorkbenchConnection: ReturnType<typeof vi.fn>;
  };
  const templates = {
    requireForCreate: vi.fn(async () => ({
      template,
      nodeId: template.nodeId,
      workspaceId: 'workspace-source'
    })),
    assertCanUse: vi.fn(async (_userId: number, templateId: string) => ({
      ...template,
      id: templateId,
      nodeId: templateId.startsWith('template-node-')
        ? templateId.slice('template-'.length)
        : 'node-1'
    })),
    runtimeContext: vi.fn(async () => ({
      template,
      nodeId: 'node-1',
      workspaceId: 'workspace-source'
    }))
  } as unknown as ConversationTemplateService & {
    requireForCreate: ReturnType<typeof vi.fn>;
    assertCanUse: ReturnType<typeof vi.fn>;
    runtimeContext: ReturnType<typeof vi.fn>;
  };
  const models = {
    runtimeForUser: vi.fn(async () => model),
    runtimeConfigurationsForUser: vi.fn(async () => [model])
  } as unknown as MarAgentModelService & {
    runtimeForUser: ReturnType<typeof vi.fn>;
    runtimeConfigurationsForUser: ReturnType<typeof vi.fn>;
  };
  return { database, findCurrentUserSession, nodeControl, templates, models };
}

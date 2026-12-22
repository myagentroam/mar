import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isAllowedOrigin, parseCookies, SESSION_COOKIE_NAME } from './auth.js';
import { protectedAdmin, validCsrf, type SessionLookup } from './session.js';
import { sendError, safeErrorCode } from './http-errors.js';
import type { WorkspaceNodeControl } from './workspace-route-contracts.js';
import {
  openFileContentStream,
  parseHttpByteRange,
  readWorkspaceFileResponse,
  sendFileContentHead,
  type FileContentChunk
} from './file-content-stream.js';
import { isSafeResourceText } from './workspace-http-support.js';
import type { HtmlPreviewOrigin } from './html-preview-origin.js';
import type { SessionShares } from './session-shares.js';
import type { UserNodeAuthorization } from './node-access-contracts.js';
import { SESSION_SHARE_COOKIE } from './session-share-routes.js';

import { htmlPreviewResourcePath, resourceContentType } from './html-preview-resource.js';
export { htmlPreviewResourcePath, resourceContentType } from './html-preview-resource.js';
import { registerHtmlPreviewSite } from './html-preview-site.js';
import { workspacePreviewSchema, workspacePreviewIdentitySchema } from '@myagentroam/protocol';
const GRANT_LIFETIME_MS = 30 * 60 * 1000;
const CHUNK_BYTES = 512 * 1024;

interface Grant {
  readonly authorization:
    | { readonly kind: 'ACCOUNT'; readonly sessionId: string }
    | { readonly kind: 'SHARE'; readonly shareId: string };
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly origin: string;
  readonly expiresAt: number;
}

// An explicit empty directory asks Node to enforce the physical Workspace root.
// Omitting it would select ordinary file reads without preview boundary verification.
const PREVIEW_DIRECTORY = '';

export function registerHtmlPreviewRoutes(input: {
  readonly app: FastifyInstance;
  readonly database: SessionLookup;
  readonly nodeControl: WorkspaceNodeControl;
  readonly originSetting: Pick<HtmlPreviewOrigin, 'read'>;
  readonly publicOrigin: string | undefined;
  readonly databaseError: (reply: FastifyReply, error: unknown) => FastifyReply;
  readonly shares?: SessionShares;
}): void {
  const { app, database, nodeControl, originSetting, publicOrigin, databaseError } = input;
  registerHtmlPreviewSite(
    { app, database, publicOrigin, htmlPreviewOrigin: originSetting, nodeControl },
    {
      collection: 'workspaces',
      id: 'workspaceId',
      parse(body, id) {
        if (!body || typeof body !== 'object' || 'workspaceId' in body)
          throw new Error('FILE_RANGE_INVALID');
        const data = workspacePreviewSchema.safeParse({ ...body, workspaceId: id });
        if (!data.success) throw new Error('FILE_RANGE_INVALID');
        return data.data;
      },
      identity: (data) => workspacePreviewIdentitySchema.parse(data),
      send: (actor, nodeId, operation, data) =>
        nodeControl.requestNode(nodeId, `workspace.html.${operation}`, data, {
          userId: actor.userId,
          sessionHash: actor.sessionHash,
          workspaceId: data.workspaceId
        })
    }
  );
  const grants = new Map<string, Grant>();
  async function grantActor(grant: Grant): Promise<UserNodeAuthorization> {
    if (grant.authorization.kind === 'SHARE') {
      if (input.shares === undefined) throw new Error('SESSION_SHARE_NOT_FOUND');
      return (await input.shares.resolvePreview(grant.authorization.shareId)).context.user;
    }
    const actor = database.findCurrentUserSession(grant.authorization.sessionId);
    if (actor === undefined || actor.mustChangePassword) throw new Error('UNAUTHENTICATED');
    return { userId: actor.userId, sessionHash: actor.sessionHash };
  }
  async function createGrant(
    request: FastifyRequest,
    reply: FastifyReply,
    actor: UserNodeAuthorization,
    authorization: Grant['authorization'],
    nodeId: string,
    workspaceId: string,
    requestedPath: unknown
  ) {
    const path = htmlPreviewResourcePath(requestedPath);
    if (path === undefined || !/\.html?$/iu.test(path))
      return sendError(reply, 400, 'FILE_RANGE_INVALID');
    const authorized = (await nodeControl.requestNode(
      nodeId,
      'workspace.file.content.read',
      { workspaceId, path, previewDirectory: PREVIEW_DIRECTORY, offset: 0, limit: 1 },
      { userId: actor.userId, sessionHash: actor.sessionHash, workspaceId }
    )) as { previewBoundaryVerified?: unknown };
    if (authorized.previewBoundaryVerified !== true) throw new Error('FILE_PREVIEW_UNAVAILABLE');
    const configured = await originSetting.read();
    if (configured !== '' && publicOrigin === undefined)
      throw new Error('HTML_PREVIEW_ORIGIN_INVALID');
    const origin = configured || publicOrigin || `${request.protocol}://${request.headers.host}`;
    for (const [key, grant] of grants) if (grant.expiresAt <= Date.now()) grants.delete(key);
    const ticket = randomBytes(32).toString('hex');
    grants.set(ticket, {
      authorization,
      nodeId,
      workspaceId,
      origin,
      expiresAt: Date.now() + GRANT_LIFETIME_MS
    });
    return reply.header('cache-control', 'private, no-store').send({
      url: `${origin}/api/html-preview/grants/${ticket}/files/${path.split('/').map(encodeURIComponent).join('/')}`
    });
  }
  if (input.shares !== undefined)
    app.post<{ Params: { shareId: string }; Body: { path?: unknown } }>(
      '/api/session-shares/:shareId/html-preview/grants',
      async (request, reply) => {
        reply.header('cache-control', 'private, no-store');
        if (!isAllowedOrigin(request, publicOrigin))
          return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
        try {
          const { context } = await input.shares!.resolve(
            request.params.shareId,
            parseCookies(request)[SESSION_SHARE_COOKIE]
          );
          return await createGrant(
            request,
            reply,
            context.user,
            { kind: 'SHARE', shareId: request.params.shareId },
            context.nodeId,
            context.workspaceId,
            request.body?.path
          );
        } catch (error) {
          return databaseError(reply, error);
        }
      }
    );
  app.addHook('onRequest', async (request, reply) => {
    let configured: string;
    try {
      configured = await originSetting.read();
    } catch {
      // Keep the management route reachable so an invalid stored value can be corrected.
      return;
    }
    if (configured === '' || publicOrigin === undefined) return;
    if (new URL(configured).hostname === new URL(publicOrigin).hostname) return;
    const previewHost = new URL(configured).host;
    const requestedHost = request.headers.host;
    if (
      requestedHost === undefined ||
      new URL(`${new URL(configured).protocol}//${requestedHost}`).host !== previewHost
    )
      return;
    if (
      !['GET', 'HEAD'].includes(request.method) ||
      !/^\/api\/html-preview\/(?:grants\/[a-f0-9]{64}\/files\/[^?]+|(?:conversations|workspaces)\/[a-f0-9]{64}\/(?:frame|files\/[^?]+))(?:\?|$)/u.test(
        request.url
      )
    )
      return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
  });
  app.post<{ Body: { nodeId?: unknown; workspaceId?: unknown; path?: unknown } }>(
    '/api/html-preview/grants',
    async (request, reply) => {
      if (!isAllowedOrigin(request, publicOrigin))
        return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
      const actor = protectedAdmin(database, request, reply);
      if (actor === undefined) return;
      if (!validCsrf(request, actor)) return sendError(reply, 403, 'CSRF_INVALID');
      const { nodeId, workspaceId, path } = request.body ?? {};
      if (!isSafeResourceText(nodeId) || !isSafeResourceText(workspaceId))
        return sendError(reply, 400, 'FILE_RANGE_INVALID');
      try {
        const sessionId = parseCookies(request)[SESSION_COOKIE_NAME];
        if (sessionId === undefined) return sendError(reply, 401, 'UNAUTHENTICATED');
        return await createGrant(
          request,
          reply,
          actor,
          { kind: 'ACCOUNT', sessionId },
          nodeId,
          workspaceId,
          path
        );
      } catch (error) {
        return databaseError(reply, error);
      }
    }
  );

  app.get<{ Params: { ticket: string; '*': string } }>(
    '/api/html-preview/grants/:ticket/files/*',
    async (request, reply) => {
      const grant = grants.get(request.params.ticket);
      if (grant === undefined || grant.expiresAt <= Date.now()) {
        grants.delete(request.params.ticket);
        return sendError(reply, 403, 'FILE_PREVIEW_UNAVAILABLE');
      }
      try {
        await grantActor(grant);
        const currentOrigin = await originSetting.read();
        if (
          grant.origin !==
            (currentOrigin || publicOrigin || `${request.protocol}://${request.headers.host}`) ||
          new URL(grant.origin).host !==
            new URL(`${new URL(grant.origin).protocol}//${request.headers.host}`).host
        )
          return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
        const path = htmlPreviewResourcePath(request.params['*']);
        if (path === undefined) return sendError(reply, 400, 'FILE_RANGE_INVALID');
        const { size, read } = await readWorkspaceFileResponse(async (offset, limit) => {
          const current = await grantActor(grant);
          const response = (await nodeControl.requestNode(
            grant.nodeId,
            'workspace.file.content.read',
            {
              workspaceId: grant.workspaceId,
              path,
              previewDirectory: PREVIEW_DIRECTORY,
              offset,
              limit
            },
            { ...current, workspaceId: grant.workspaceId }
          )) as {
            previewBoundaryVerified?: unknown;
            file?: FileContentChunk;
          };
          if (
            response.previewBoundaryVerified !== true ||
            !Number.isSafeInteger(response.file?.size) ||
            !Number.isSafeInteger(response.file?.offset) ||
            !(response.file?.bytes instanceof Uint8Array)
          )
            throw new Error('NODE_RESPONSE_INVALID');
          return response.file!;
        });
        const range = parseHttpByteRange(request.headers.range, size);
        if (range === null) return sendError(reply, 416, 'FILE_RANGE_INVALID');
        const start = range?.start ?? 0;
        const end = range?.end ?? size - 1;
        const length = size === 0 ? 0 : end - start + 1;
        const stream =
          request.method === 'HEAD'
            ? undefined
            : await openFileContentStream(read, start, end, CHUNK_BYTES);
        const contentType = resourceContentType(path);
        reply
          .header('content-type', contentType)
          .header('cache-control', 'private, no-store')
          .header('referrer-policy', 'no-referrer')
          .header('x-content-type-options', 'nosniff')
          .header('accept-ranges', 'bytes')
          .header('content-disposition', 'inline');
        // The Console reads the granted document; its sandbox has an opaque
        // origin for module, font and fetch requests. No cookies or API CORS.
        const origin = request.headers.origin;
        if (
          origin &&
          (origin === publicOrigin || (origin === 'null' && !contentType.startsWith('text/html')))
        )
          reply.header('access-control-allow-origin', origin).header('vary', 'Origin');
        if (contentType.startsWith('text/html'))
          reply.header(
            'content-security-policy',
            "sandbox; base-uri 'none'; worker-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'"
          );
        else if (contentType === 'image/svg+xml')
          reply.header('content-security-policy', 'sandbox');
        if (range !== undefined && size > 0)
          reply.code(206).header('content-range', `bytes ${start}-${end}/${size}`);
        if (stream === undefined) return sendFileContentHead(reply, length);
        return reply.header('content-length', String(length)).send(stream);
      } catch (error) {
        if (safeErrorCode(error) === 'UNAUTHENTICATED')
          return sendError(reply, 401, 'UNAUTHENTICATED');
        return databaseError(reply, error);
      }
    }
  );
}

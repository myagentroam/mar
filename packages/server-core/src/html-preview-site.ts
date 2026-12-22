import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { FILE_RELAY_CHUNK_BYTES } from '@myagentroam/protocol';
import { writableActor } from './conversation-http-support.js';
import { databaseError } from './domain-errors.js';
import { sendError } from './http-errors.js';
import { parseCookies, SESSION_COOKIE_NAME } from './auth.js';
import type { SessionLookup, CurrentUserSession } from './session.js';
import { htmlPreviewResourcePath, resourceContentType } from './html-preview-resource.js';
import {
  openFileContentStream,
  parseHttpByteRange,
  sendFileContentHead,
  type FileContentChunk
} from './file-content-stream.js';

type Identity = { workbenchConnectionId: string; watchId: string; previewId: string };
type Command = Identity & ({ action: 'open'; path: string } | { action: 'close' });
type Grant<I extends Identity> = {
  owner: string;
  identity: I;
  nodeId: string;
  session: string;
  origin: string;
  expires: number;
  path: string;
};
/** Both domains share the ticket lifecycle and opaque frame policy. Only their
 * adapters can authorize and address resources in the corresponding Node root. */
export function registerHtmlPreviewSite<I extends Identity, C extends I & Command>(
  input: {
    app: FastifyInstance;
    database: SessionLookup;
    publicOrigin: string | undefined;
    htmlPreviewOrigin: { read(): Promise<string> };
    nodeControl: { ownsWorkbenchConnection(sessionHash: string, connectionId: string): boolean };
  },
  adapter: {
    collection: 'workspaces' | 'conversations';
    id: 'workspaceId' | 'conversationId';
    parse: (body: unknown, id: string) => C;
    identity: (data: C) => I;
    authorize?: (
      actor: CurrentUserSession,
      nodeId: string,
      id: string
    ) => Promise<Record<string, unknown>>;
    send: (
      actor: CurrentUserSession,
      nodeId: string,
      op: 'preview' | 'read',
      data: I & (Command | { path: string; offset: number; limit: number })
    ) => Promise<unknown>;
  }
) {
  const prefix = `/api/html-preview/${adapter.collection}/`;
  const { app, database, nodeControl, publicOrigin } = input;
  const grants = new Map<string, Grant<I>>();
  // A slower authorization must not replace a newer document on the same Watch.
  const opening = new Map<string, string>();
  async function origin(request: FastifyRequest) {
    const configured = await input.htmlPreviewOrigin.read();
    if (configured && !publicOrigin) throw new Error('HTML_PREVIEW_ORIGIN_INVALID');
    return (
      configured || publicOrigin || new URL(`${request.protocol}://${request.headers.host}`).origin
    );
  }
  app.post<{ Params: Record<string, string> }>(
    `/api/nodes/:nodeId/${adapter.collection}/:${adapter.id}/html-preview`,
    async (request, reply) => {
      const actor = writableActor(database, request, reply, publicOrigin);
      if (!actor) return;
      try {
        const nodeId = request.params.nodeId!,
          id = request.params[adapter.id]!;
        const data = adapter.parse(request.body, id);
        const session = parseCookies(request)[SESSION_COOKIE_NAME]!;
        if (!nodeControl.ownsWorkbenchConnection(actor.sessionHash, data.workbenchConnectionId))
          throw new Error('SESSION_WATCH_NOT_FOUND');
        const owner = JSON.stringify([
          actor.sessionHash,
          nodeId,
          id,
          data.workbenchConnectionId,
          data.watchId
        ]);
        if (data.action === 'close') {
          for (const [ticket, grant] of grants) {
            if (grant.owner === owner && grant.identity.previewId === data.previewId)
              grants.delete(ticket);
          }
          if (opening.get(owner) === data.previewId) opening.delete(owner);
          await adapter.send(actor, nodeId, 'preview', { ...data });
          return reply.code(204).send();
        }
        opening.set(owner, data.previewId);
        try {
          const site = await origin(request);
          const authorization = await adapter.authorize?.(actor, nodeId, id);
          if (opening.get(owner) !== data.previewId) throw new Error('FILE_PREVIEW_UNAVAILABLE');
          const result = (await adapter.send(actor, nodeId, 'preview', {
            ...data,
            ...authorization
          })) as { previewId?: string };
          if (opening.get(owner) !== data.previewId) throw new Error('FILE_PREVIEW_UNAVAILABLE');
          if (result?.previewId !== data.previewId) throw new Error('NODE_RESPONSE_INVALID');
          // Replace the previous grant only once Node has accepted this Watch and document.
          for (const [key, grant] of grants) {
            if (grant.expires <= Date.now() || grant.owner === owner) grants.delete(key);
          }
          const ticket = randomBytes(32).toString('hex');
          grants.set(ticket, {
            owner,
            identity: adapter.identity(data),
            session,
            nodeId,
            path: data.path,
            origin: site,
            expires: Date.now() + 30 * 60_000
          });
          return reply
            .header('cache-control', 'private, no-store')
            .send({ url: site + prefix + ticket + '/frame' });
        } finally {
          if (opening.get(owner) === data.previewId) opening.delete(owner);
        }
      } catch (error) {
        return databaseError(reply, error);
      }
    }
  );
  app.get<{ Params: { ticket: string; '*': string } }>(
    prefix + ':ticket/*',
    async (request, reply) => {
      const { ticket, '*': resource } = request.params;
      const grant = grants.get(ticket);
      reply
        .header('cache-control', 'private, no-store')
        .header('referrer-policy', 'no-referrer')
        .header('x-content-type-options', 'nosniff');
      if (!grant || grant.expires <= Date.now())
        return sendError(reply, 403, 'FILE_PREVIEW_UNAVAILABLE');
      try {
        const actor = database.findCurrentUserSession(grant.session);
        if (
          !actor ||
          actor.mustChangePassword ||
          !nodeControl.ownsWorkbenchConnection(
            actor.sessionHash,
            grant.identity.workbenchConnectionId
          )
        )
          return sendError(reply, 403, 'FILE_PREVIEW_UNAVAILABLE');
        if (
          grant.origin !== (await origin(request)) ||
          new URL(grant.origin).host !== request.headers.host
        )
          return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
        const root = grant.origin + prefix + ticket + '/files/';
        if (resource === 'frame') {
          // A separate, script-free frame restricts navigations initiated by the document itself.
          const path = grant.path.split('/').map(encodeURIComponent).join('/');
          // Keep page parameters separate from the path used for Node lookups.
          const search = new URL(request.url, grant.origin).search
            .replaceAll('&', '&amp;')
            .replaceAll('"', '&quot;');
          return reply
            .type('text/html; charset=utf-8')
            .header(
              'content-security-policy',
              `sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; frame-src ${root}; base-uri 'none'`
            )
            .send(
              `<!doctype html><meta name="color-scheme" content="light dark"><style>:root{color-scheme:light dark}body{margin:0}iframe{display:block;border:none;width:100vw;height:100vh}</style><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src="files/${path}${search}"></iframe>`
            );
        }
        const path = resource.startsWith('files/') && htmlPreviewResourcePath(resource.slice(6));
        if (!path) return sendError(reply, 400, 'FILE_RANGE_INVALID');
        const type = resourceContentType(path);
        const read = async (offset: number, limit: number) => {
          const chunk = (await adapter.send(actor, grant.nodeId, 'read', {
            ...grant.identity,
            path,
            offset,
            limit
          })) as FileContentChunk & { revision: number };
          if (
            !Number.isSafeInteger(chunk?.size) ||
            chunk.offset !== offset ||
            !Number.isSafeInteger(chunk.revision) ||
            !(chunk.bytes instanceof Uint8Array) ||
            chunk.bytes.length !== Math.min(limit, chunk.size - offset)
          )
            throw new Error('NODE_RESPONSE_INVALID');
          return chunk;
        };
        const first = await read(
          0,
          request.method === 'HEAD' || request.headers.range ? 1 : FILE_RELAY_CHUNK_BYTES
        );
        const { size } = first;
        const range = parseHttpByteRange(request.headers.range, size);
        if (range === null) return sendError(reply, 416, 'FILE_RANGE_INVALID');
        const start = range?.start ?? 0,
          end = range?.end ?? size - 1;
        const stream =
          request.method === 'HEAD'
            ? undefined
            : await openFileContentStream(
                async (offset, limit) => {
                  if (!offset && limit === first.bytes.length) return first;
                  const next = await read(offset, limit);
                  if (next.size !== size || next.revision !== first.revision)
                    throw new Error('FILE_PREVIEW_UNAVAILABLE');
                  return next;
                },
                start,
                end,
                FILE_RELAY_CHUNK_BYTES
              );
        reply.type(type).header('accept-ranges', 'bytes');
        if (request.headers.origin === 'null')
          reply.header('access-control-allow-origin', 'null').header('vary', 'Origin');
        reply.header(
          'content-security-policy',
          type.startsWith('text/html')
            ? `sandbox allow-scripts; default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline' data: ${root}; style-src 'unsafe-inline' data: ${root}; img-src data: blob: ${root}; media-src data: blob: ${root}; font-src data: ${root}; connect-src ${root}`
            : 'sandbox'
        );
        if (range) reply.code(206).header('content-range', `bytes ${start}-${end}/${size}`);
        if (!stream) return sendFileContentHead(reply, end - start + 1);
        return reply.header('content-length', String(end - start + 1)).send(stream);
      } catch (error) {
        return databaseError(reply, error);
      }
    }
  );
}

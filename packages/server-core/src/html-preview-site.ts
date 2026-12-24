import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { FILE_RELAY_CHUNK_BYTES } from '@myagentroam/protocol';
import { databaseError } from './domain-errors.js';
import { sendError } from './http-errors.js';
import { parseCookies, SESSION_COOKIE_NAME } from './auth.js';
import { protectedAdmin, type SessionLookup, type CurrentUserSession } from './session.js';
import { htmlPreviewResourcePath, resourceContentType } from './html-preview-resource.js';
import {
  openFileContentStream,
  parseHttpByteRange,
  sendFileContentHead,
  type FileContentChunk
} from './file-content-stream.js';

type PageContext = {
  nodeId: string;
  session: string;
  origin: string;
  path: string;
  target: string;
  templateId: string | undefined;
};

// Only the server-generated shell subscribes. Untrusted HTML remains in an
// opaque child, with no access to the login cookie or application APIs.
const live = `
const frame = document.querySelector('iframe');
let visible=false,dirty=false;
function refresh(){if(visible && !document.hidden && dirty) location.reload()}
new IntersectionObserver(([entry])=>{visible=entry.isIntersecting;refresh()}).observe(frame);
document.addEventListener('visibilitychange',refresh);
async function subscribe(){
  while(!dirty){
    try {
      const response=await fetch(location.href,{cache:'no-store',headers:{'X-Mar-Preview':frame.dataset.page}});
      if(response.status===401 || response.status===403) return;
      if(!response.ok) throw Error();
      dirty=(await response.json()).changed;
      refresh();
    } catch {await new Promise(resolve=>setTimeout(resolve,3000))}
  }
}
// Embedded pages get their navigation channel from the workbench. The top-level
// shell can only follow relative HTML links under its original target.
if(window===window.top){
  frame.addEventListener('load',()=>{
    const channel=new MessageChannel();
    channel.port1.onmessage=({data})=>{
      if(data?.type==='title' && typeof data.value==='string')document.title=data.value;
      if(data?.type!=='navigate'||typeof data.value!=='string')return;
      const link=data.value.trim().replaceAll('\\\\','/');
      if(!link || /^(?:\\/|[a-z][a-z0-9+.-]*:)/i.test(link))return;
      const next=new URL(link,location.href);
      const root=location.pathname.split('/').slice(0,7).join('/')+'/';
      if(next.origin!==location.origin || !next.pathname.startsWith(root) || !/\\.html?$/i.test(next.pathname))return;
      location.assign(next.href);
    };
    frame.contentWindow.postMessage('mar-html-preview','*',[channel.port2]);
    function scroll(){channel.port1.postMessage({type:'scroll',value:decodeURIComponent(location.hash.slice(1))})}
    window.addEventListener('hashchange',scroll);
    if(location.hash)scroll();
  },{once:true});
}
frame.addEventListener('load',subscribe,{once:true});
window.addEventListener('pagehide',event=>{
  if(!event.persisted) fetch(location.href,{keepalive:true,cache:'no-store',headers:{'X-Mar-Preview':frame.dataset.page,'X-Mar-Preview-Close':'1'}}).catch(()=>{});
});
`;

function frame(
  reply: FastifyReply,
  root: string,
  path: string,
  request: FastifyRequest,
  pageId: string
) {
  const nonce = randomBytes(16).toString('base64');

  const search = new URL(request.url, root).search
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;');
  const src = root + path.split('/').map(encodeURIComponent).join('/') + search;
  return reply
    .type('text/html; charset=utf-8')
    .header(
      'content-security-policy',
      `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; style-src 'unsafe-inline'; frame-src ${root}; base-uri 'none'`
    )
    .send(
      `<!doctype html><meta name="color-scheme" content="light dark"><style>:root{color-scheme:light dark}body{margin:0}iframe{display:block;border:none;width:100vw;height:100vh}</style><iframe title="HTML" sandbox="allow-scripts" referrerpolicy="no-referrer" data-page="${pageId}" src="${src}"></iframe><script nonce="${nonce}">${live}</script>`
    );
}

/** The Console path is the only entry point, embedded or in a new tab.
 * A sandbox page id maps relative requests back to the authenticated scope. */
export function registerHtmlPreviewSite<T extends object>(
  input: {
    app: FastifyInstance;
    database: SessionLookup;
    publicOrigin: string | undefined;
    htmlPreviewOrigin: { read(): Promise<string> };
  },
  adapter: {
    collection: 'workspaces' | 'conversations';
    id: 'workspaceId' | 'conversationId';
    target: (id: string) => T;
    authorize?: (
      actor: CurrentUserSession,
      nodeId: string,
      id: string,
      templateId?: string
    ) => Promise<string>;
    send: (
      actor: CurrentUserSession,
      nodeId: string,
      op: 'preview' | 'read',
      data: T & Record<string, unknown>
    ) => Promise<unknown>;
  }
) {
  const prefix = `/api/html-preview/${adapter.collection}/`;
  const { app, database, publicOrigin } = input;
  const pages = new Map<string, PageContext>();
  // The initial request establishes ownership. Reuse that identity on later
  // requests, but check current template access once per operation, not per chunk.
  async function scope(
    actor: CurrentUserSession,
    page: PageContext,
    previewId: string,
    close = false
  ) {
    if (!close && adapter.authorize)
      page.templateId = await adapter.authorize(actor, page.nodeId, page.target, page.templateId);
    return {
      ...adapter.target(page.target),
      previewId,
      ...(page.templateId !== undefined ? { __sourceTemplateId: page.templateId } : {})
    };
  }
  async function origin(request: FastifyRequest) {
    const configured = await input.htmlPreviewOrigin.read();
    if (configured && !publicOrigin) throw new Error('HTML_PREVIEW_ORIGIN_INVALID');
    return (
      configured || publicOrigin || new URL(`${request.protocol}://${request.headers.host}`).origin
    );
  }
  app.get<{ Params: Record<string, string> }>(
    `/api/nodes/:nodeId/${adapter.collection}/:${adapter.id}/html-preview/*`,
    async (request, reply) => {
      reply
        .header('cache-control', 'private, no-store')
        .header('referrer-policy', 'no-referrer')
        .header('x-content-type-options', 'nosniff');
      const actor = protectedAdmin(database, request, reply);
      if (!actor) return;
      const nodeId = request.params.nodeId!,
        id = request.params[adapter.id]!;
      const path = htmlPreviewResourcePath(request.params['*']);
      if (!path || !/\.html?$/iu.test(path)) return sendError(reply, 400, 'FILE_RANGE_INVALID');
      try {
        const session = parseCookies(request)[SESSION_COOKIE_NAME]!;
        const subscription = request.headers['x-mar-preview'];
        if (typeof subscription === 'string') {
          const page = pages.get(subscription);
          // If a server restart discarded the rendering context, reload through
          // the authenticated path. Never treat a permission denial as a restart.
          if (!page) return { changed: true };
          if (
            page.session !== session ||
            page.target !== id ||
            page.nodeId !== nodeId ||
            page.path !== path
          )
            return sendError(reply, 403, 'FILE_PREVIEW_UNAVAILABLE');
          const close = request.headers['x-mar-preview-close'] === '1';
          if (close) pages.delete(subscription);
          return await adapter.send(actor, nodeId, 'preview', {
            ...(await scope(actor, page, subscription, close)),
            ...(close ? { close: true } : {})
          });
        }
        const site = await origin(request);
        const ticket = randomBytes(32).toString('hex');
        const context = {
          nodeId,
          target: id,
          origin: site,
          session,
          path,
          templateId: undefined
        };
        // Check the entry once before showing a frame so errors still expose Retry.
        await adapter.send(actor, nodeId, 'read', {
          ...(await scope(actor, context, ticket)),
          path,
          offset: 0,
          limit: 1
        });
        if (pages.size >= 1024) pages.delete(pages.keys().next().value!);
        pages.set(ticket, context);
        return frame(reply, site + prefix + ticket + '/files/', path, request, ticket);
      } catch (error) {
        return databaseError(reply, error);
      }
    }
  );
  app.get<{ Params: { ticket: string; '*': string } }>(
    prefix + ':ticket/*',
    async (request, reply) => {
      const { ticket, '*': resource } = request.params;
      const page = pages.get(ticket);
      reply
        .header('cache-control', 'private, no-store')
        .header('referrer-policy', 'no-referrer')
        .header('x-content-type-options', 'nosniff');
      if (!page) return sendError(reply, 403, 'FILE_PREVIEW_UNAVAILABLE');
      try {
        const actor = database.findCurrentUserSession(page.session);
        if (!actor || actor.mustChangePassword)
          return sendError(reply, 403, 'FILE_PREVIEW_UNAVAILABLE');
        if (
          page.origin !== (await origin(request)) ||
          new URL(page.origin).host !== request.headers.host
        )
          return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
        const root = page.origin + prefix + ticket + '/files/';
        if (request.headers.origin === 'null')
          reply.header('access-control-allow-origin', 'null').header('vary', 'Origin');
        const path = resource.startsWith('files/') && htmlPreviewResourcePath(resource.slice(6));
        if (!path) return sendError(reply, 400, 'FILE_RANGE_INVALID');
        const resourceScope = await scope(actor, page, ticket);
        const type = resourceContentType(path);
        const read = async (offset: number, limit: number) => {
          const chunk = (await adapter.send(actor, page.nodeId, 'read', {
            ...resourceScope,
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

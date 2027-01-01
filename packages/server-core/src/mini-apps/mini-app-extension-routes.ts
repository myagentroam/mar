import { registerMiniAppStoreRoutes, type MiniAppDataStore } from './mini-app-data-store.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { z } from 'zod';
import { htmlPreviewResourcePath, resourceContentType } from '../html-preview-resource.js';
import { type MiniAppAccess } from './mini-app-access.js';
import type { MiniAppSnapshotRepository } from './mini-app-snapshot-repository.js';

type Actor = { userId: number; sessionHash: string };
type Preview = Actor & {
  appId: string;
  snapshotId: string;
  connectionId: string;
};
const uuid = z.guid();
/** Pins belong to a live page, never to a conversation card or an HTTP response. */
export function createExtensionPreviews() {
  const refs = new Map<string, Preview>();
  function drop(match: (value: Preview) => boolean) {
    for (const [id, value] of refs) if (match(value)) refs.delete(id);
  }
  return {
    refs,
    drop,
    pins: (snapshot: string) => Array.from(refs.values()).some((t) => t.snapshotId === snapshot)
  };
}
export function registerExtensionRoutes(
  app: FastifyInstance,
  item: string,
  ctx: {
    pool: Pool;
    store: MiniAppDataStore;
    access: MiniAppAccess;
    snapshots: MiniAppSnapshotRepository;
    previews: ReturnType<typeof createExtensionPreviews>;
    read: (req: FastifyRequest, reply: FastifyReply) => Actor | undefined | null;
    write: (req: FastifyRequest, reply: FastifyReply) => Actor | undefined | null;
    ownsOperator: ((id: string, connection: string) => boolean) | undefined;
    active: (actor: Actor, connectionId: string) => boolean;
  }
) {
  const {
    snapshots,
    previews: { refs }
  } = ctx;
  const path = item + '/extension-preview/:instance';
  const params = z.object({ appId: uuid, instance: uuid });
  app.post(path, async (req, reply) => {
    const actor = ctx.write(req, reply);
    if (!actor) return;
    const { appId, instance } = params.parse(req.params);
    const { connectionId, snapshotId, bindingId } = z
      .strictObject({
        bindingId: uuid.optional(),
        connectionId: z.string().min(1).max(128),
        snapshotId: uuid
      })
      .parse(req.body);
    const target = {
      userId: actor.userId,
      sessionHash: actor.sessionHash,
      connectionId,
      snapshotId,
      appId
    };
    try {
      const result = await snapshots.admit(actor.userId, appId, snapshotId, (_, m) => {
        if (!m.extension) throw Error('APP_ENTRY_UNAVAILABLE');
        if (
          (bindingId && !ctx.ownsOperator?.(bindingId, connectionId)) ||
          refs.has(instance) ||
          !ctx.active(actor, connectionId)
        )
          throw Error('APP_PREVIEW_INVALID');
        refs.set(instance, target);
        return { entry: m.extension.entry, name: m.name };
      });
      if (refs.get(instance) !== target) throw Error('APP_PREVIEW_INVALID');
      return result;
    } catch (error) {
      if (refs.get(instance) === target) refs.delete(instance);
      throw error;
    }
  });
  app.delete(path, async (req, reply) => {
    const actor = ctx.write(req, reply);
    if (!actor) return;
    const { appId, instance } = params.parse(req.params);
    const t = refs.get(instance);
    if (t?.sessionHash === actor.sessionHash && t.appId === appId) refs.delete(instance);
    return reply.code(204).send();
  });
  // Resolve only the browser's selected release, never enumerate an application's history.
  app.get(item + '/extension-releases/:snapshot', async (req, reply) => {
    const actor = ctx.read(req, reply);
    if (!actor) return;
    const { appId, snapshot } = z.object({ appId: uuid, snapshot: uuid }).parse(req.params);
    const row = await ctx.access.require(ctx.pool, actor.userId, appId, 'use');
    return {
      release: row.published_id ? await snapshots.retainedExtension(appId, snapshot) : null
    };
  });
  const identity = z.object({
    account: z.string(),
    appId: uuid,
    snapshot: uuid,
    instance: z.union([uuid, z.literal('published')])
  });
  async function authorize(
    actor: Actor,
    { account, appId, snapshot, instance }: z.infer<typeof identity>,
    resume?: { generation: string; entry: string }
  ) {
    if (account !== String(actor.userId)) return false;
    if (instance === 'published') {
      const row = await ctx.access.require(ctx.pool, actor.userId, appId, 'use');
      if (!row.published_id) return false;
      if (row.published_id === snapshot) {
        if (resume && resume.generation !== String(row.release_generation)) return false;
        return snapshots.hasExtension(appId, snapshot, resume?.entry);
      }
      const retained = await snapshots.retainedExtension(appId, snapshot);
      return (
        !!retained &&
        (!resume ||
          (resume.generation === String(retained.releaseGeneration) &&
            resume.entry === retained.entry))
      );
    }
    const t = refs.get(instance);
    if (
      !t ||
      t.sessionHash !== actor.sessionHash ||
      t.userId !== actor.userId ||
      t.appId !== appId ||
      t.snapshotId !== snapshot ||
      !ctx.active(actor, t.connectionId)
    )
      return false;
    await ctx.access.require(ctx.pool, actor.userId, appId, 'manage');
    return true;
  }
  registerMiniAppStoreRoutes(
    app,
    item + '/extension-data/:account/:snapshot/:instance',
    ctx.store,
    async (req, reply) => {
      const actor = req.method === 'GET' ? ctx.read(req, reply) : ctx.write(req, reply);
      if (!actor) return;
      const target = identity.parse(req.params);
      if (!(await authorize(actor, target))) throw Error('APP_PREVIEW_INVALID');
      return {
        userId: actor.userId,
        appId: target.appId,
        source: target.instance === 'published' ? 'published' : 'preview',
        snapshotId: target.snapshot
      };
    }
  );
  // Relative imports, fonts and images resolve inside one immutable snapshot directory.
  app.get(
    item + '/extensions/:account/:snapshot/:instance/*',
    { logLevel: 'silent' },
    async (req, reply) => {
      reply.headers({
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': 'sandbox',
        'referrer-policy': 'no-referrer'
      });
      const actor = ctx.read(req, reply);
      if (!actor) return;
      const target = identity.extend({ '*': z.string() }).parse(req.params);
      const { snapshot, instance } = target;
      const file = htmlPreviewResourcePath(target['*']);
      if (!file || target.account !== String(actor.userId)) return reply.code(404).send();
      // A resumed entry doubles as the normal resource request. Never let a cached
      // response from an earlier login authorize execution in a different one.
      const { resume } = z.object({ resume: z.string().optional() }).parse(req.query);
      if (
        !(await authorize(
          actor,
          target,
          resume === undefined ? undefined : { generation: resume, entry: file }
        ))
      )
        return reply.code(403).send();
      const data = await snapshots.file(snapshot, file);
      if (!data) return reply.code(404).send();
      if (instance === 'published' && resume === undefined)
        reply.header('cache-control', 'private, max-age=31536000, immutable');
      return reply.type(resourceContentType(file)).send(data);
    }
  );
}

import { createExtensionPreviews, registerExtensionRoutes } from './mini-app-extension-routes.js';
import type { WorkbenchRelayService } from '../workbench-relay-service.js';
import { registerMiniAppInstallation } from './mini-app-installation.js';
import { createMiniAppIcons } from './mini-app-icon.js';
export type { MiniAppAccessChanges } from './mini-app-membership.js';
import { createMiniAppAccessChanges, createMiniAppMembership } from './mini-app-membership.js';
import { MiniAppAccess, readMiniAppManifest } from './mini-app-access.js';
import type { MiniAppOrganizations } from './mini-app-organization-policy.js';
import { requestIp } from '../auth.js';
import { MiniAppShares } from './mini-app-shares.js';
import { createMiniAppChat } from './mini-app-chat.js';
import { miniAppChatSchema, miniAppSendSchema, miniAppRequestId } from './mini-app-deliveries.js';
import type { ConversationContextDependencies } from '../conversation-context.js';
import { createMiniAppCommands } from './mini-app-commands.js';
import { exportMiniAppPackage } from './mini-app-package.js';
import { MiniAppSnapshotConflict, MiniAppRevisionConflict } from './mini-app-access.js';
import { MiniAppSettingsRepository } from './mini-app-settings-repository.js';
import { createMiniAppEventHub } from './mini-app-event-hub.js';
import {
  MiniAppDataStore,
  miniAppDataKey,
  registerMiniAppStoreRoutes
} from './mini-app-data-store.js';
import { registerZipBody } from '../zip-body.js';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { z } from 'zod';
import {
  marappRequestSchema,
  marappEndpoint,
  type MarappRequest,
  miniAppLimits,
  miniAppSurface,
  type MiniAppManifest
} from '@myagentroam/protocol';
import { protectedAdmin, type SessionLookup } from '../session.js';
import { writableActor } from '../conversation-http-support.js';
import { sendError } from '../http-errors.js';
import { MiniAppSnapshotRepository } from './mini-app-snapshot-repository.js';
import {
  createMiniAppRuntimeLeases,
  type MiniAppRuntimeTarget
} from './mini-app-runtime-leases.js';
import { registerMiniAppResourceRoutes } from './mini-app-resource-routes.js';

/** Both transports expose only the identifiers needed to re-read a conflicting write. */
export function miniAppConflict(
  error: unknown
): { code: string; parameters: Record<string, string> } | undefined {
  if (error instanceof MiniAppRevisionConflict)
    return {
      code: 'REVISION_CONFLICT',
      parameters: { currentRevision: String(error.currentRevision) }
    };
  if (error instanceof MiniAppSnapshotConflict)
    return {
      code: 'APP_CONFLICT',
      parameters: {
        draftSnapshotId: error.current.draftSnapshotId,
        publishedSnapshotId: error.current.publishedSnapshotId ?? ''
      }
    };
}

const root = '/api/experimental/apps',
  item = root + '/:appId',
  runtime = '/api/experimental/app-runtime/:runtimeId';
const uuid = z.guid();
const surface = z.enum(['standalone', 'widget']).default('standalone');
const errors: Record<string, number> = {
  APP_CALLBACK_INVALID: 409,
  APP_SHARE_RATE_LIMITED: 429,
  APP_SHARE_INVALID: 403,
  APP_CHAT_REQUIRED: 409,
  APP_REQUEST_NOT_FOUND: 404,
  APP_RECEIPT_EXPIRED: 410,
  APP_PAYLOAD_LIMIT: 413,
  REQUEST_ID_CONFLICT: 409,
  ACCEPTANCE_UNCONFIRMED: 503,
  ACCEPTANCE_REJECTED: 409,
  ACCEPTANCE_UNRECOVERABLE: 410,
  CONFIG_INVALID: 400,
  CONFIG_UNDECLARED: 400,
  CONFIG_REQUIRED: 409,
  CONFIG_INCOMPATIBLE: 409,
  APP_REQUEST_INVALID: 400,
  APP_DATA_LIMIT: 413,
  RESOURCE_ACCESS_DENIED: 403,
  APP_COLLECTION_INVALID: 400,
  APP_INDEX_PENDING: 409,
  APP_CURSOR_INVALID: 400,
  APP_FORMAT_REQUIRED: 409,
  APP_NOT_FOUND: 404,
  APP_SNAPSHOT_NOT_FOUND: 404,
  APP_PACKAGE_INVALID: 400,
  APP_PACKAGE_LIMIT: 413,
  APP_CONFLICT: 409,
  APP_CREATION_CONFLICT: 409,
  APP_NOT_PUBLISHED: 409,
  ADAPTATION_REQUIRED: 409,
  APP_DISABLED: 403,
  APP_ENTRY_UNAVAILABLE: 409,
  APP_RUNTIME_EXPIRED: 403,
  APP_PREVIEW_INVALID: 403
};
type MiniAppPreviewTicket = {
  sessionHash: string | undefined;
  user: number;
  app: string;
  snapshot: string;
  surface: z.infer<typeof surface>;
  expiresAt: number;
  exchanging?: boolean;
};
function entry(m: MiniAppManifest, surface: string) {
  const path = surface === 'widget' ? m.widget?.entry : m.app?.entry;
  if (!path) throw Error('APP_ENTRY_UNAVAILABLE');
  return path;
}
function id(request: FastifyRequest) {
  return uuid.parse((request.params as { appId: string }).appId);
}

/** The HTTP composition binds account and guest-free preview admission to one
 * snapshot repository. Resource and SDK calls consume the resulting fixed run, not caller IDs. */
export function registerMiniAppRoutes(
  server: FastifyInstance,
  options: {
    pool: Pool;
    webRoot?: string | undefined;
    organizations: MiniAppOrganizations;
    entitlements: Parameters<typeof createMiniAppAccessChanges>[0];
    membersInSubtree: Parameters<typeof createMiniAppAccessChanges>[2];
    removeGrants: NonNullable<MiniAppAccess['removeGrants']>;
    organizationDirectory: (
      ids: readonly number[]
    ) => Promise<readonly { id: number; name: string; parentOrganizationId: number | null }[]>;
    lockOrganizationTree: NonNullable<MiniAppAccess['lockOrganizationTree']>;
    conversationRuntime: () => ConversationContextDependencies;
    supportsDelivery: (nodeId: string) => boolean;
    canBind: (user: number, nodeId: string, conversationId: string) => Promise<boolean>;
    settingsKey: Buffer;
    now: () => number;
    authorizeCommand: (nodeId: string, input: MarappRequest) => Promise<boolean>;
    database: SessionLookup & {
      authenticateNode(id: string, credential: string): Promise<unknown>;
      isSessionHashActive(user: number, hash: string): boolean;
    };
    publicOrigin: string | undefined;
    ownsOperator?: (id: string, connection: string) => boolean;
    pages: Pick<WorkbenchRelayService, 'ownsActiveConnection' | 'onPageClosed' | 'pageUsers'>;
    push: (user: number, event: object) => void;
  }
) {
  const { pool, now, database, publicOrigin } = options;
  const access = new MiniAppAccess(
    options.organizations,
    options.lockOrganizationTree,
    options.removeGrants
  );
  const events = createMiniAppEventHub(options.push);
  const chat = createMiniAppChat(
    pool,
    now,
    options.conversationRuntime,
    events.changed,
    options.supportsDelivery,
    access
  );
  const shares = new MiniAppShares(pool, options.settingsKey, now, access);
  const previews = createExtensionPreviews();
  const detach = options.pages.onPageClosed((id) => previews.drop((t) => t.connectionId === id));
  function changed(userId: number, appId: string) {
    events.changed({ userId, appId }, { type: 'resync' });
  }
  async function audience(user: number, appId: string) {
    const [row] = await pool.execute<import('mysql2/promise').RowDataPacket[]>(
      'SELECT organization_id FROM mini_apps WHERE id=?',
      [appId]
    );
    const org = row[0]?.organization_id;
    if (org == null) return [user];
    const users = new Set([user]);
    for (const id of options.pages.pageUsers()) {
      const scope = await options.organizations(id);
      if (scope.granted?.includes(appId) || scope.managed.includes(org)) users.add(id);
    }
    return [...users];
  }
  const tickets = new Map<string, MiniAppPreviewTicket>();
  const settings = new MiniAppSettingsRepository(pool, options.settingsKey, access);
  const membership = createMiniAppMembership(pool, settings, now);
  const snapshots = new MiniAppSnapshotRepository(
    pool,
    now,
    (snapshot): boolean =>
      previews.pins(snapshot) ||
      runs.pins(snapshot) ||
      Array.from(tickets.values()).some((t) => t.snapshot === snapshot && t.expiresAt > now()),
    access
  );
  const runs = createMiniAppRuntimeLeases({
    now,
    onDrop: events.end,
    authorize: async (t) =>
      (t.source !== 'share' || (await shares.active(t.shareId))) &&
      (t.source === 'share' ||
        t.sessionHash === undefined ||
        database.isSessionHashActive(t.userId, t.sessionHash)) &&
      (await snapshots.available(t.userId, t.appId, t.source)),
    read: (t, path): Promise<Buffer | undefined> => snapshots.file(t.snapshotId, path)
  });
  const store = new MiniAppDataStore(pool, now, events.changed);
  function preview(
    user: number,
    appId: string,
    snapshotId: string,
    requested?: z.infer<typeof surface>,
    sessionHash?: string
  ) {
    return snapshots.admit(user, appId, snapshotId, (snapshot, m) => {
      const mode = miniAppSurface(m, requested);
      if (!mode) throw Error('APP_ENTRY_UNAVAILABLE');
      const token = randomBytes(32).toString('base64url');
      const expiresAt = now() + 60000;
      tickets.set(token, {
        sessionHash,
        user: user,
        app: appId,
        snapshot,
        surface: mode,
        expiresAt
      });
      return {
        snapshotId: snapshot,
        surface: mode,
        expiresAt,
        url: `/apps/${appId}/snapshots/${snapshot}/#preview=${token}`
      };
    });
  }
  function write(request: FastifyRequest, reply: FastifyReply) {
    return writableActor(database, request, reply, publicOrigin);
  }
  function invalidate(user: number | null, appId?: string, previewOnly = false) {
    const matches = (id: number, app: string) =>
      (user === null || user === id) && (appId === undefined || appId === app);
    previews.drop((t) => matches(t.userId, t.appId));
    runs.revoke((t) => (!previewOnly || t.source === 'preview') && matches(t.userId, t.appId));
    for (const [key, ticket] of tickets) if (matches(ticket.user, ticket.app)) tickets.delete(key);
  }
  server.register(async (app) => {
    const timer = setInterval(() => {
      runs.sweep();
      void Promise.all([membership.sweep(), chat.ledger.prune(), store.sweep()]).catch(() =>
        app.log.warn('Mini App retention cleanup failed')
      );
      for (const [key, ticket] of tickets) if (ticket.expiresAt <= now()) tickets.delete(key);
    }, 60000);
    timer.unref();
    app.addHook('onReady', async () => chat.start());
    app.addHook('preClose', async () => {
      chat.close();
      clearInterval(timer);
      detach();
      previews.refs.clear();
      tickets.clear();
      runs.revoke(() => true);
    });
    app.addHook('onRequest', async (_req, reply) => {
      reply.header('cache-control', 'no-store');
    });
    app.setErrorHandler((error, request, reply) => {
      if (error instanceof Error && 'code' in error && error.code === 'FST_ERR_CTP_BODY_TOO_LARGE')
        return sendError(reply, 413, 'APP_PAYLOAD_LIMIT');
      if (error instanceof z.ZodError) return sendError(reply, 400, 'APP_REQUEST_INVALID');
      const conflict = miniAppConflict(error);
      if (conflict)
        return sendError(reply, 409, conflict.code, { parameters: conflict.parameters });
      if (error instanceof Error && Object.hasOwn(errors, error.message))
        return sendError(reply, errors[error.message]!, error.message);
      throw error;
    });
    registerMiniAppResourceRoutes(app, runs.resource);
    registerExtensionRoutes(app, item, {
      store,
      access,
      pool,
      snapshots,
      previews,
      write,
      ownsOperator: options.ownsOperator,
      read: (req, reply) => protectedAdmin(database, req, reply),
      active: (actor, id) => options.pages.ownsActiveConnection(actor, id)
    });

    registerZipBody(app);
    // One authenticated Node entry. ZIP metadata is bounded independently of the binary body;
    // ordinary commands (including Store JSON) never travel in headers or request URLs.
    app.post(
      marappEndpoint,
      {
        bodyLimit: miniAppLimits.compressed,
        onRequest: async (req, reply) => {
          const nodeId = req.headers['x-mar-node-id'],
            auth = req.headers.authorization;
          if (
            typeof nodeId !== 'string' ||
            !auth?.startsWith('Bearer ') ||
            !(await database.authenticateNode(nodeId, auth.slice(7)))
          )
            return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
        }
      },
      async (req, reply) => {
        const nodeId = String(req.headers['x-mar-node-id']);
        const zip = Buffer.isBuffer(req.body) ? req.body : undefined;
        let metadata = req.body;
        if (zip) {
          try {
            metadata = JSON.parse(decodeURIComponent(String(req.headers['x-mar-command'])));
          } catch {
            return sendError(reply, 400, 'APP_REQUEST_INVALID');
          }
        }
        const request = marappRequestSchema.parse(metadata);
        const c = request.command;
        if ((c.action === 'upload') !== !!zip) return sendError(reply, 400, 'APP_REQUEST_INVALID');
        if (!(await options.authorizeCommand(nodeId, request)))
          return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
        if (c.action === 'callback') return chat.callback(nodeId, request);
        const result = await invoke(request, zip);
        if ('zip' in result) {
          return reply
            .type('application/zip')
            .header('x-mar-result', encodeURIComponent(JSON.stringify(result.metadata)))
            .send(result.zip);
        }
        if (c.action === 'upload' || c.action === 'publish') {
          if (result && typeof result === 'object' && 'appId' in result)
            events.changed(
              { userId: request.userId, appId: String(result.appId) },
              { type: 'resync' }
            );
        }
        return result;
      }
    );
    for (const path of [root, item])
      app.get(path, async (request, reply) => {
        const actor = protectedAdmin(database, request, reply);
        if (!actor) return;
        const list = await snapshots.list(actor.userId, path === root ? undefined : id(request));
        return path === root ? { items: list } : list[0];
      });
    const renderIcon = createMiniAppIcons();
    async function snapshotIcon(snapshot: string, manifest: MiniAppManifest, size = 180) {
      if (!manifest.icon) return;
      const data = await snapshots.file(snapshot, manifest.icon);
      return (await renderIcon(manifest.icon, data, size)).icons.get(size);
    }
    app.get(item + '/icon', async (request, reply) => {
      const actor = protectedAdmin(database, request, reply);
      if (!actor) return;
      const row = await access.require(pool, actor.userId, id(request), 'use');
      const { v, size } = z
        .strictObject({ v: uuid, size: z.enum(['32', '48', '64', '96', '180']).default('180') })
        .parse(request.query);
      if (!row.canManage && row.published_id !== v) return reply.code(404).send();
      const manifest = await readMiniAppManifest(pool, row.id, v);
      const png = await snapshotIcon(v, manifest, Number(size));
      if (!png) return reply.code(404).send();
      return reply.header('X-Content-Type-Options', 'nosniff').type('image/png').send(png);
    });
    registerMiniAppInstallation(
      app,
      (id) => snapshots.installation(id),
      options.webRoot,
      renderIcon
    );
    app.get(root + '/organizations', async (request, reply) => {
      const actor = protectedAdmin(database, request, reply);
      if (!actor) return;
      const scope = await access.organizations(actor.userId);
      const ids = new Set(scope.managed);
      if (scope.member !== null) ids.add(scope.member);
      const { managed, member } = scope;
      if (scope.granted?.length) {
        const [owners] = await pool.query<import('mysql2/promise').RowDataPacket[]>(
          'SELECT DISTINCT organization_id FROM mini_apps WHERE id IN (?) AND published_id IS NOT NULL AND deleted_at IS NULL',
          [scope.granted]
        );
        for (const owner of owners) ids.add(Number(owner.organization_id));
      }
      return {
        managed,
        member,
        directory: ids.size ? await options.organizationDirectory([...ids]) : []
      };
    });
    app.post(root, { bodyLimit: miniAppLimits.compressed }, async (request, reply) => {
      const actor = write(request, reply);
      if (!actor) return;
      const { creationId, organizationId } = z
        .strictObject({
          creationId: uuid,
          organizationId: z.coerce.number().refine(Number.isInteger).positive().optional()
        })
        .parse(request.query);
      if (!Buffer.isBuffer(request.body)) return sendError(reply, 400, 'APP_PACKAGE_INVALID');
      return snapshots.create(actor.userId, creationId, request.body, organizationId);
    });
    app.post(
      item + '/snapshots',
      { bodyLimit: miniAppLimits.compressed },
      async (request, reply) => {
        const actor = write(request, reply);
        if (!actor) return;
        const { expectedDraftSnapshotId } = z
          .strictObject({ expectedDraftSnapshotId: uuid })
          .parse(request.query);
        if (!Buffer.isBuffer(request.body)) return sendError(reply, 400, 'APP_PACKAGE_INVALID');
        return snapshots.save(actor.userId, id(request), expectedDraftSnapshotId, request.body);
      }
    );
    for (const scope of ['snapshots', 'published'] as const)
      app.get(item + '/' + scope + '/:snapshotId/source', async (request, reply) => {
        const actor = protectedAdmin(database, request, reply);
        if (!actor) return;
        const { snapshotId } = z.object({ snapshotId: uuid }).parse(request.params);
        const pack =
          scope === 'published'
            ? await snapshots.readPublished(actor.userId, id(request), snapshotId)
            : await snapshots.read(actor.userId, id(request), snapshotId);
        return reply
          .type('application/zip')
          .header('cache-control', 'private, no-store')
          .header('content-disposition', 'attachment; filename="mini-app.zip"')
          .send(exportMiniAppPackage(pack));
      });
    for (const action of ['publish', 'unpublish', 'discard'] as const)
      app.post(
        item + (action === 'discard' ? '/discard-draft' : '/' + action),
        async (request, reply) => {
          const actor = write(request, reply);
          if (!actor) return;
          const body = z
            .strictObject({
              snapshotId: uuid,
              expectedPublishedSnapshotId: uuid.nullable()
            })
            .parse(request.body);
          const recipients = await audience(actor.userId, id(request));
          const result = await snapshots.changeRelease(
            actor.userId,
            id(request),
            action,
            body.snapshotId,
            body.expectedPublishedSnapshotId
          );
          for (const user of recipients) changed(user, id(request));
          if (action === 'unpublish') {
            const appId = id(request);
            runs.revoke((target) => target.appId === appId && target.source !== 'preview');
          }
          return result;
        }
      );
    app.route({
      method: ['GET', 'PATCH'],
      url: item + '/settings',
      handler: async (request, reply) => {
        const editing = request.method === 'PATCH';
        const actor = editing ? write(request, reply) : protectedAdmin(database, request, reply);
        if (!actor) return;
        const { draft } = z
          .strictObject({ draft: z.literal('true').optional() })
          .parse(request.query);
        const patch = editing
          ? z
              .strictObject({
                snapshotId: uuid,
                revision: z.number().int().safe().nonnegative(),
                chat: miniAppChatSchema.nullable().optional(),
                changes: z.record(z.string(), z.unknown())
              })
              .parse(request.body)
          : undefined;
        if (patch?.chat && !options.supportsDelivery(patch.chat.nodeId))
          throw Error('APP_CHAT_REQUIRED');
        if (
          patch?.chat &&
          !(await options.canBind(actor.userId, patch.chat.nodeId, patch.chat.conversationId))
        )
          throw Error('APP_CHAT_REQUIRED');
        return settings.settings(actor.userId, id(request), !!draft, patch);
      }
    });
    app.route({
      method: ['GET', 'PATCH'],
      url: item + '/defaults',
      handler: async (request, reply) => {
        const editing = request.method === 'PATCH';
        const actor = editing ? write(request, reply) : protectedAdmin(database, request, reply);
        if (!actor) return;
        const patch = editing
          ? z
              .strictObject({
                revision: z.number().refine(Number.isInteger).nonnegative(),
                snapshotId: uuid,
                changes: z.record(z.string(), z.unknown()),
                defaultEnabled: z.boolean(),
                externalSharing: z.boolean()
              })
              .parse(request.body)
          : undefined;
        const appId = id(request),
          result = await settings.defaults(actor.userId, appId, patch);
        if (patch) {
          for (const user of await audience(actor.userId, appId)) changed(user, appId);
          await runs.recheck(appId);
        }
        return result;
      }
    });
    app.patch(item + '/preferences', async (request, reply) => {
      const actor = write(request, reply);
      if (!actor) return;
      const patch = z
        .strictObject({
          enabled: z.boolean().nullable().optional(),
          pinOrder: z.number().int().min(0).max(100000).nullable().optional()
        })
        .parse(request.body);
      const appId = id(request);
      const result = await settings.preferences(actor.userId, appId, patch);
      changed(actor.userId, appId);
      if (!result.enabled)
        runs.revoke(
          (t) => t.userId === actor.userId && t.appId === appId && t.source !== 'preview'
        );
      return result;
    });
    app.delete(item, async (request, reply) => {
      const actor = write(request, reply);
      if (!actor) return;
      const appId = id(request);
      const recipients = await audience(actor.userId, appId);
      await snapshots.remove(actor.userId, appId);
      for (const user of recipients) changed(user, appId);
      invalidate(null, appId);
      return reply.code(204).send();
    });
    app.post(item + '/preview', async (request, reply) => {
      const actor = write(request, reply);
      if (!actor) return;
      const appId = id(request);
      const body = z
        .strictObject({ snapshotId: uuid, surface: surface.optional() })
        .parse(request.body);
      return preview(actor.userId, appId, body.snapshotId, body.surface, actor.sessionHash);
    });
    app.get(item + '/shares', async (request, reply) => {
      const actor = protectedAdmin(database, request, reply);
      if (actor) return { items: await shares.list(actor.userId, id(request)) };
    });
    app.post(item + '/shares', async (request, reply) => {
      const actor = write(request, reply);
      if (!actor) return;
      const { snapshotId, days, publicAccess } = z
        .strictObject({
          snapshotId: uuid,
          days: z.number().int().min(1).max(30),
          publicAccess: z.boolean().default(false)
        })
        .parse(request.body);
      return shares.create(actor.userId, id(request), snapshotId, days, publicAccess);
    });
    app.delete(item + '/shares/:shareId', async (request, reply) => {
      const actor = write(request, reply);
      if (!actor) return;
      const { appId, shareId } = z.object({ appId: uuid, shareId: uuid }).parse(request.params);
      if (await shares.revoke(actor.userId, appId, shareId))
        runs.revoke((t) => t.source === 'share' && t.shareId === shareId);
      return reply.code(204).send();
    });
    app.post(item + '/runtime', async (request, reply) => {
      const appId = id(request);
      const body = z
        .union([
          z.strictObject({ token: z.string().min(1).max(128) }),
          z.strictObject({ surface }),
          z.strictObject({
            shareId: uuid,
            password: z
              .string()
              .regex(/^[0-9]{6}$/u)
              .optional()
          })
        ])
        .parse(request.body);
      let userId: number,
        snapshotId: string | undefined,
        mode: z.infer<typeof surface>,
        source: Pick<MiniAppRuntimeTarget, 'source'> &
          (
            | { source: 'preview'; sessionHash: string | undefined }
            | { source: 'published'; sessionHash: string }
            | { source: 'share'; shareId: string; shareExpiresAt: number }
          );
      if ('shareId' in body) {
        const access = await shares.authenticate(
          appId,
          body.shareId,
          body.password,
          requestIp(request)
        );
        userId = access.userId;
        mode = 'standalone';
        source = { source: 'share', shareId: body.shareId, shareExpiresAt: access.shareExpiresAt };
      } else if ('token' in body) {
        const ticket = tickets.get(body.token);
        if (!ticket || ticket.exchanging || ticket.app !== appId || ticket.expiresAt <= now())
          throw Error('APP_PREVIEW_INVALID');
        ticket.exchanging = true;
        userId = ticket.user;
        snapshotId = ticket.snapshot;
        mode = ticket.surface;
        source = { source: 'preview', sessionHash: ticket.sessionHash };
      } else {
        const actor = write(request, reply);
        if (!actor) return;
        userId = actor.userId;
        mode = body.surface;
        source = { source: 'published', sessionHash: actor.sessionHash };
      }
      const admission = await snapshots
        .admit(userId, appId, snapshotId, (snapshot, m) => {
          if (
            source.source !== 'share' &&
            source.sessionHash !== undefined &&
            !database.isSessionHashActive(userId, source.sessionHash)
          )
            throw Error('APP_RUNTIME_EXPIRED');
          if ('token' in body && (tickets.get(body.token)?.expiresAt ?? 0) <= now())
            throw Error('APP_PREVIEW_INVALID');
          const file = entry(m, mode);
          const run = runs.open(
            {
              ...source,
              appId,
              userId,
              snapshotId: snapshot,
              entry: file,
              chat: m.chat === true
            },
            mode
          );
          const path = file.split('/').map(encodeURIComponent).join('/');
          return {
            ...run,
            entry: `/api/experimental/app-resources/${run.resourceId}/${path}`,
            appId,
            userId: String(userId),
            manifest: m,
            snapshotId: snapshot,
            surface: mode,
            storeRevision: 2,
            mode: source.source
          };
        })
        .finally(() => {
          if ('token' in body) tickets.delete(body.token);
        });
      // Preview and guest pages have no authenticated catalog URL. Bind the
      // image to this admission rather than publishing a draft or a lease URL.
      if (source.source !== 'published') {
        const png = await snapshotIcon(admission.snapshotId, admission.manifest);
        if (png) return { ...admission, icon: 'data:image/png;base64,' + png.toString('base64') };
      }
      return admission;
    });

    async function operation(request: FastifyRequest) {
      const { runtimeId } = z.object({ runtimeId: z.string() }).parse(request.params);
      const target = await runs.resolve(
        runtimeId,
        String(request.headers['x-mar-app-runtime'] ?? '')
      );
      if (!target) throw Error('APP_RUNTIME_EXPIRED');
      return target;
    }
    async function chatOperation(request: FastifyRequest) {
      const target = await operation(request);
      if (!target.chat) throw Error('CONFIG_UNDECLARED');
      return target;
    }
    app.post(runtime + '/agent', async (request) =>
      chat.ledger.send(await chatOperation(request), miniAppSendSchema.parse(request.body))
    );
    app.get(runtime + '/agent', async (request) =>
      chat.ledger.get(
        await chatOperation(request),
        z.strictObject({ requestId: miniAppRequestId }).parse(request.query).requestId
      )
    );
    app.get(runtime + '/config', async (request) => {
      const target = await operation(request);
      const { key } = z.strictObject({ key: miniAppDataKey }).parse(request.query);
      return settings.config(target, key);
    });
    registerMiniAppStoreRoutes(app, runtime + '/data', store, operation);
    app.post(runtime + '/renew', async (request, reply) => {
      const { runtimeId } = z.object({ runtimeId: z.string() }).parse(request.params);
      const expiresAt = await runs.renew(
        runtimeId,
        String(request.headers['x-mar-app-runtime'] ?? '')
      );
      return expiresAt ? { expiresAt } : sendError(reply, 403, 'APP_RUNTIME_EXPIRED');
    });
    app.delete(runtime, async (request, reply) => {
      const { runtimeId } = z.object({ runtimeId: z.string() }).parse(request.params);
      runs.close(runtimeId, String(request.headers['x-mar-app-runtime'] ?? ''));
      return reply.code(204).send();
    });
  });
  const invoke = createMiniAppCommands(snapshots, store, preview);
  return {
    chat,
    // Suspension retires even independent share leases, not the underlying share links.
    invalidateUser(userId: number) {
      invalidate(userId);
    },
    invalidateLogin(hash: string) {
      previews.drop((t) => t.sessionHash === hash);
      runs.revoke((t) => t.source !== 'share' && t.sessionHash === hash);
      for (const [key, ticket] of tickets) if (ticket.sessionHash === hash) tickets.delete(key);
    },
    membership: createMiniAppAccessChanges(
      options.entitlements,
      membership,
      options.membersInSubtree,
      (appId) => {
        const users = runs.activeUsers(appId);
        for (const preview of previews.refs.values())
          if (!appId || preview.appId === appId) users.add(preview.userId);
        for (const ticket of tickets.values())
          if (!appId || ticket.app === appId) users.add(ticket.user);
        for (const user of options.pages.pageUsers()) users.add(user);
        return users;
      },
      (user, id, loss) => {
        if (loss) invalidate(user, id, loss === 'management');
        changed(user, id);
      }
    ),
    registerLive: (routes: FastifyInstance) => events.register(routes, runs, publicOrigin)
  };
}

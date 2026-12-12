import { Readable } from 'node:stream';
import { resourceAuditEvent, emitAudit, type AuditObserver } from './audit.js';
import { maxZipBytes } from './connector-upload.js';
import type { ConnectorUploadService } from './connector-upload-service.js';
import type { UserApiKeyService } from './user-api-key-service.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import {
  connectorCatalogBatchSize,
  type ResourceOwnership,
  connectorCreateSchema,
  connectorPatchSchema,
  connectorDeleteSchema,
  connectorOverrideInputSchema,
  type ConnectorTarget,
  type ConnectorPackage,
  type ConnectorCredentialResponse
} from '@myagentroam/protocol';
import { isAllowedOrigin } from './auth.js';
import { protectedAdmin, validCsrf, type SessionLookup } from './session.js';
import { sendError } from './http-errors.js';
import { databaseError } from './domain-errors.js';
import type { ConnectorConfigurationService } from './connector-configuration-service.js';

interface ConnectorRoutes {
  app: FastifyInstance;
  publicOrigin?: string;
  keys?: Pick<UserApiKeyService, 'authenticate'>;
  uploads?: ConnectorUploadService;
  keyAccess?: () => Promise<{ fixedAdminOnly: boolean; writable: boolean }>;
  database: SessionLookup &
    Partial<AuditObserver> & {
      authenticateNode(nodeId: string, credential: string): Promise<{ id: string } | undefined>;
    };
  configuration: Pick<
    ConnectorConfigurationService,
    | 'getCatalog'
    | 'getInstances'
    | 'getInstance'
    | 'connectionDetails'
    | 'create'
    | 'update'
    | 'delete'
    | 'getOverrides'
    | 'putOverride'
  >;
  packages: readonly ConnectorPackage[];
  archive: (packageId: string, version: string) => Uint8Array | undefined;
  admitted: (nodeId: string) => boolean;
  resolveConnector: (nodeId: string, raw: unknown) => Promise<ConnectorCredentialResponse>;
}

/** Separate session management from Node-only distribution and runtime reads. Resource decisions stay with the configuration and ticket services. */
export function registerConnectorRoutes(input: ConnectorRoutes) {
  const { app, database, configuration } = input;
  const root = '/api/connectors';
  type Action<P, A> = (
    actor: A,
    params: P,
    body: unknown,
    reply: FastifyReply,
    request: FastifyRequest
  ) => Promise<unknown> | unknown;
  function management<P = unknown>(action: Action<P, number>, sessionOnly = false) {
    return async (request: FastifyRequest<{ Params: P }>, reply: FastifyReply) => {
      reply.header('Cache-Control', 'private, no-store');
      try {
        const authorization = request.headers.authorization;
        const write = request.method !== 'GET' && request.method !== 'HEAD';
        let userId: number;
        if (authorization !== undefined) {
          const key = await input.keys?.authenticate(authorization);
          if (!key) return sendError(reply, 401, 'UNAUTHENTICATED');
          const policy = await input.keyAccess?.();
          if (!policy || (policy.fixedAdminOnly && !key.isFixedAdmin))
            return sendError(reply, 401, 'UNAUTHENTICATED');
          if (sessionOnly || !key.metadata.connectors?.includes('manage'))
            return sendError(reply, 403, 'USER_API_KEY_FORBIDDEN');
          if (write && !policy.writable) return sendError(reply, 403, 'LICENSE_MANAGEMENT_FROZEN');
          userId = key.userId;
        } else {
          const actor = protectedAdmin(database, request, reply);
          if (!actor) return;
          if (write) {
            if (!isAllowedOrigin(request, input.publicOrigin))
              return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
            if (!validCsrf(request, actor)) return sendError(reply, 403, 'CSRF_INVALID');
          }
          userId = actor.userId;
        }
        return await action(userId, request.params as P, request.body, reply, request);
      } catch (error) {
        return databaseError(reply, error);
      }
    };
  }
  function node<P = unknown>(action: Action<P, string>) {
    return async (request: FastifyRequest<{ Params: P }>, reply: FastifyReply) => {
      reply.header('Cache-Control', 'private, no-store');
      const nodeId = request.headers['x-mar-node-id'];
      const bearer = request.headers.authorization;
      if (typeof nodeId !== 'string' || !bearer?.startsWith('Bearer '))
        return sendError(reply, 401, 'NODE_UNAUTHENTICATED');
      try {
        const identity = await database.authenticateNode(nodeId, bearer.slice(7));
        if (!identity) return sendError(reply, 401, 'NODE_UNAUTHENTICATED');
        if (!input.admitted(identity.id)) return sendError(reply, 403, 'NODE_NOT_AUTHORIZED');
        return await action(identity.id, request.params as P, request.body, reply, request);
      } catch (error) {
        return databaseError(reply, error);
      }
    };
  }
  function audit(
    actorUserId: number,
    targetId: string,
    operation: string,
    snapshot: { ownership: ResourceOwnership; enabled: boolean; name?: string | undefined },
    target?: ConnectorTarget,
    mode?: string
  ) {
    emitAudit(
      database,
      resourceAuditEvent(
        {
          eventType: `connector.${operation}`,
          actorUserId,
          targetType: 'CONNECTOR',
          targetId,
          ...(target ? { nodeId: target.nodeId } : {}),
          ...(target?.workspaceId ? { workspaceId: target.workspaceId } : {})
        },
        { ownership: snapshot.ownership, name: snapshot.name },
        { enabled: snapshot.enabled, ...(mode ? { state: mode } : {}) }
      )
    );
  }
  const uploads = input.uploads;
  if (uploads) {
    app.addContentTypeParser(
      'application/zip',
      { parseAs: 'buffer', bodyLimit: maxZipBytes },
      (_request, body, done) => done(null, body)
    );
    app.get(
      `${root}/uploads`,
      management(async (actor) => ({
        uploads: (await uploads.managed(actor)).map((entry) => entry.item)
      }))
    );
    const publish = management<{ id?: string }>(async (actor, { id }, body, reply, request) => {
      if (
        !Buffer.isBuffer(body) ||
        request.headers['content-type']?.split(';')[0] !== 'application/zip'
      )
        return sendError(reply, 400, 'CONNECTOR_UPLOAD_INVALID');
      const query = request.query as Record<string, string>;
      const org = query['organizationId'];
      if (
        Object.keys(query).some((k) => k !== 'organizationId') ||
        (org !== undefined &&
          (id ||
            typeof org !== 'string' ||
            !/^[1-9]\d*$/u.test(org) ||
            !Number.isSafeInteger(Number(org))))
      )
        return sendError(reply, 400, 'CONNECTOR_CONFIG_INVALID');
      const upload = await uploads.publish(
        actor,
        body,
        id ??
          (org === undefined
            ? { ownerType: 'PERSONAL', ownerUserId: actor }
            : { ownerType: 'ORGANIZATION', ownerOrganizationId: Number(org) })
      );
      audit(actor, upload.instanceId, id ? 'published' : 'uploaded', upload);
      return reply.code(id ? 200 : 201).send({ upload });
    });
    app.post(`${root}/uploads`, { bodyLimit: maxZipBytes }, publish);
    app.put(`${root}/uploads/:id`, { bodyLimit: maxZipBytes }, publish);
  }
  app.get(
    `${root}/catalog`,
    management(async (actor) => ({
      catalog: [
        ...configuration.getCatalog(),
        ...((await uploads?.managed(actor)) ?? []).map((entry) => entry.template)
      ]
    }))
  );
  app.get(
    `${root}/instances`,
    management(async (actor) => ({ instances: await configuration.getInstances(actor) }))
  );
  app.post(
    `${root}/instances`,
    management(async (actor, _, body, reply) => {
      const parsed = connectorCreateSchema.safeParse(body);
      if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_CONFIG_INVALID');
      const ownership = parsed.data.ownership ?? { ownerType: 'PERSONAL', ownerUserId: actor };
      const instance = await configuration.create(actor, { ...parsed.data, ownership });
      audit(actor, instance.id, 'created', instance);
      return reply.code(201).send({ instance });
    })
  );
  type Instance = { id: string };
  app.patch(
    `${root}/instances/:id`,
    management<Instance>(async (actor, { id }, body, reply, request) => {
      const parsed = connectorPatchSchema.safeParse(body);
      if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_CONFIG_INVALID');
      if (parsed.data.trustVersion && request.headers.authorization !== undefined)
        return sendError(reply, 403, 'USER_API_KEY_FORBIDDEN');
      const instance = await configuration.update(actor, id, parsed.data);
      audit(actor, id, parsed.data.trustVersion ? 'trusted' : 'updated', instance);
      return { instance };
    })
  );
  app.delete(
    `${root}/instances/:id`,
    management<Instance>(async (actor, { id }, body, reply) => {
      const parsed = connectorDeleteSchema.safeParse(body);
      if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_CONFIG_INVALID');
      const deleted = await configuration.delete(actor, id, parsed.data.expectedRevision);
      audit(actor, id, 'deleted', deleted);
      return { ok: true };
    })
  );
  app.get(
    `${root}/instances/:id`,
    management<Instance>(async (actor, { id }) => ({
      instance: await configuration.getInstance(actor, id)
    }))
  );
  app.get(
    `${root}/instances/:id/connection`,
    management<Instance>((actor, { id }) => configuration.connectionDetails(actor, id), true)
  );
  for (const path of ['nodes/:nodeId', 'nodes/:nodeId/workspaces/:workspaceId']) {
    const overrides = `${root}/${path}/overrides`;
    app.get(
      overrides,
      management<ConnectorTarget>(
        async (actor, target) => ({
          overrides: await configuration.getOverrides(actor, target)
        }),
        true
      )
    );
    app.put(
      `${overrides}/:instanceId`,
      management<ConnectorTarget & { instanceId: string }>(
        async (actor, { instanceId, ...target }, body, reply) => {
          const parsed = connectorOverrideInputSchema.safeParse(body);
          if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_OVERRIDE_INVALID');
          const override = await configuration.putOverride(actor, instanceId, target, parsed.data);
          audit(actor, instanceId, 'override', override, target, override.mode);
          return { override };
        },
        true
      )
    );
  }
  app.get(
    `${root}/packages`,
    node(async (id, _params, _body, reply, request) => {
      // One SQL snapshot across all workspaces, never a sequence of independently paged reads.
      const packages = [...input.packages, ...((await uploads?.packages(id)) ?? [])];
      if (request.headers.accept !== 'application/x-ndjson') return { packages };
      function* batches() {
        for (let start = 0; start < packages.length; start += connectorCatalogBatchSize) {
          yield JSON.stringify({
            packages: packages.slice(start, start + connectorCatalogBatchSize),
            done: false
          }) + '\n';
        }
        yield '{"packages":[],"done":true}\n';
      }
      return reply
        .type('application/x-ndjson')
        .send(Readable.from(batches(), { objectMode: false }));
    })
  );
  app.get(
    `${root}/packages/:packageId/versions/:version`,
    node<{ packageId: string; version: string }>(
      async (id, { packageId, version }, _body, reply) => {
        const archive = packageId.startsWith('custom-')
          ? await uploads?.archive(id, packageId, version)
          : input.archive(packageId, version);
        return archive === undefined
          ? sendError(reply, 404, 'CONNECTOR_PACKAGE_NOT_FOUND')
          : reply.type('application/octet-stream').send(archive);
      }
    )
  );
  app.post(
    `${root}/runtime/credentials/resolve`,
    node((id, _, body) => input.resolveConnector(id, body))
  );
}

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  networkProxyIdSchema,
  networkProxyCreateSchema as create,
  networkProxyUpdateSchema as update,
  networkProxyDeleteSchema as remove,
  networkProxyTestSchema as probe
} from '@myagentroam/protocol';
import { isAllowedOrigin } from './auth.js';
import { protectedAdmin, validCsrf, type SessionLookup } from './session.js';
import { sendError } from './http-errors.js';
import { databaseError } from './domain-errors.js';
import type { NetworkProxyService } from './network-proxy-service.js';

const owner = z.union([
  z
    .object({
      ownerType: z.literal('PERSONAL'),
      ownerUserId: z.coerce.number().refine(Number.isInteger).positive()
    })
    .strict(),
  z
    .object({
      ownerType: z.literal('ORGANIZATION'),
      ownerOrganizationId: z.coerce.number().refine(Number.isInteger).positive()
    })
    .strict(),
  z
    .object({})
    .strict()
    .transform(() => undefined)
]);
function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw new Error('NETWORK_PROXY_INVALID');
  return result.data;
}
/** Session-only API. Reference visibility comes from the referenced resource's owner. */
export function registerNetworkProxyRoutes(input: {
  app: FastifyInstance;
  database: SessionLookup;
  publicOrigin: string | undefined;
  service: NetworkProxyService;
}) {
  const { app, database, service } = input;
  const root = '/api/network-proxies';
  function handle(
    action: (userId: number, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>
  ) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header('Cache-Control', 'private, no-store');
      const session = protectedAdmin(database, request, reply);
      if (!session) return;
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        if (!isAllowedOrigin(request, input.publicOrigin))
          return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
        if (!validCsrf(request, session)) return sendError(reply, 403, 'CSRF_INVALID');
      }
      try {
        return await action(session.userId, request, reply);
      } catch (error) {
        return databaseError(reply, error);
      }
    };
  }
  const id = (request: FastifyRequest) =>
    parse(z.object({ id: networkProxyIdSchema }), request.params).id;
  app.get(
    root,
    handle(async (userId) => ({ items: await service.list(userId) }))
  );
  app.get(
    root + '/options',
    handle(async (userId, request) => {
      const query = parse(owner, request.query);
      return {
        items: await service.options(
          userId,
          query ?? { ownerType: 'PERSONAL', ownerUserId: userId }
        )
      };
    })
  );
  app.post(
    root + '/test',
    handle((userId, request) => service.test(userId, parse(probe, request.body)))
  );
  app.post(
    root,
    handle((userId, request) => service.create(userId, parse(create, request.body)))
  );
  app.patch(
    root + '/:id',
    handle((userId, request) => service.update(userId, id(request), parse(update, request.body)))
  );
  app.get(
    root + '/:id/references',
    handle((userId, request) => service.references(userId, id(request)))
  );
  app.delete(
    root + '/:id',
    handle(async (userId, request, reply) => {
      await service.remove(userId, id(request), parse(remove, request.body));
      return reply.code(204).send();
    })
  );
}

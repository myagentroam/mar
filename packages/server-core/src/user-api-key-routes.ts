import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { userApiKeyCreateSchema } from '@myagentroam/protocol';
import { protectedAdmin, validCsrf, type SessionLookup } from './session.js';
import { isAllowedOrigin } from './auth.js';
import { sendError } from './http-errors.js';
import { databaseError } from './domain-errors.js';
import { emitAudit, type AuditObserver } from './audit.js';
import type { UserApiKeyService } from './user-api-key-service.js';

/** Only interactive sessions can manage personal API keys, including rotation and revocation. */
export function registerUserApiKeyRoutes(
  app: FastifyInstance,
  database: SessionLookup & Partial<AuditObserver>,
  keys: UserApiKeyService,
  publicOrigin?: string
) {
  const root = '/api/user-api-keys';
  function session(action: (user: number, request: FastifyRequest) => Promise<unknown>) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header('Cache-Control', 'private, no-store');
      if (request.headers.authorization !== undefined)
        return sendError(reply, 403, 'USER_API_KEY_FORBIDDEN');
      const actor = protectedAdmin(database, request, reply);
      if (!actor) return;
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        if (!isAllowedOrigin(request, publicOrigin))
          return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
        if (!validCsrf(request, actor)) return sendError(reply, 403, 'CSRF_INVALID');
      }
      try {
        return await action(actor.userId, request);
      } catch (error) {
        return databaseError(reply, error);
      }
    };
  }
  function audit(actorUserId: number, targetId: string, operation: string) {
    emitAudit(database, {
      eventType: `user.api_key.${operation}`,
      actorUserId,
      targetType: 'USER_API_KEY',
      targetId
    });
  }
  app.get(
    root,
    session(async (user) => ({ keys: await keys.list(user) }))
  );
  app.post(
    root,
    session(async (user, request) => {
      const input = userApiKeyCreateSchema.safeParse(request.body);
      if (!input.success) throw new Error('USER_API_KEY_INVALID');
      const issued = await keys.create(user, input.data);
      audit(user, issued.key.id, 'created');
      return issued;
    })
  );
  app.post(
    `${root}/:id/rotate`,
    session(async (user, request) => {
      const { id } = request.params as { id: string };
      const issued = await keys.rotate(user, id);
      audit(user, id, 'rotated');
      return issued;
    })
  );
  app.delete(
    `${root}/:id`,
    session(async (user, request) => {
      const { id } = request.params as { id: string };
      await keys.revoke(user, id);
      audit(user, id, 'revoked');
      return { revoked: true };
    })
  );
}

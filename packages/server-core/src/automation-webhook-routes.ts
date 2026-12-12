import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  automationWebhookChannelSchema,
  type AutomationWebhookDelivery
} from '@myagentroam/protocol';
import { z } from 'zod';
import { isAllowedOrigin } from './auth.js';
import { emitAudit, type AuditObserver } from './audit.js';
import { sendError } from './http-errors.js';
import {
  protectedAdmin,
  validCsrf,
  type CurrentUserSession,
  type SessionLookup
} from './session.js';
import { automationWebhookSignature } from './automation-webhook-signature.js';
import type { AutomationWebhookScope, AutomationWebhookStore } from './automation-webhook-store.js';

const uuid = z.string().uuid();
const scopeSchema = z.object({
  nodeId: z.string().min(1).max(128),
  workspaceId: z.string().min(1).max(128)
});
const paramsSchema = z.object({ taskId: uuid, secretId: uuid.optional() });
const resultSchema = z.object({ accepted: z.literal(true) });
const BODY_LIMIT = 2 * 1024 * 1024;
const WINDOW_MS = 60_000;
const WINDOW_LIMIT = 120;
const IN_FLIGHT_LIMIT = 32;

interface Options {
  app: FastifyInstance;
  database: SessionLookup;
  publicOrigin: string | undefined;
  store: AutomationWebhookStore;
  ownerScope(
    actor: CurrentUserSession,
    nodeId: string,
    workspaceId: string,
    taskId: string
  ): Promise<AutomationWebhookScope | undefined>;
  deliver(scope: AutomationWebhookScope, delivery: AutomationWebhookDelivery): Promise<unknown>;
  audits?: AuditObserver;
  databaseError(reply: FastifyReply, error: unknown): FastifyReply;
  now?: () => number;
}

/** External events never become user-authenticated relay requests or supply execution inputs. */
export function registerAutomationWebhookRoutes(options: Options): void {
  const { app, database, publicOrigin, store, now = Date.now } = options;
  const collection = '/api/automations/:taskId/webhook/secrets';
  for (const [method, url, operation] of [
    ['GET', collection, 'list'],
    ['POST', collection, 'create'],
    ['POST', `${collection}/:secretId/reveal`, 'reveal'],
    ['DELETE', `${collection}/:secretId`, 'revoke']
  ] as const) {
    app.route({
      method,
      url,
      async handler(request, reply) {
        if (!isAllowedOrigin(request, publicOrigin)) return sendError(reply, 403, 'ORIGIN_INVALID');
        const actor = protectedAdmin(database, request, reply);
        if (actor === undefined) return;
        if (method !== 'GET' && !validCsrf(request, actor))
          return sendError(reply, 403, 'CSRF_INVALID');
        reply.header('cache-control', 'private, no-store');
        const params = paramsSchema.safeParse(request.params);
        const address = scopeSchema.safeParse(request.query);
        if (!params.success || !address.success)
          return sendError(reply, 400, 'AUTOMATION_WEBHOOK_INVALID');
        const { taskId, secretId } = params.data;
        const { nodeId, workspaceId } = address.data;
        try {
          const scope = await options.ownerScope(actor, nodeId, workspaceId, taskId);
          if (scope === undefined) return sendError(reply, 404, 'SCHEDULE_NOT_FOUND');
          if (operation === 'list') return reply.send({ secrets: await store.list(scope) });
          // Audit identifiers only, never the Secret or the response that contains it.
          const audit = (action: 'create' | 'revoke' | 'reveal', id: string) => {
            if (options.audits === undefined) return;
            emitAudit(options.audits, {
              eventType: `automation.webhook.secret.${action}`,
              actorUserId: actor.userId,
              nodeId,
              workspaceId,
              targetType: 'automation_webhook_secret',
              targetId: id,
              requestId: request.id,
              result: 'SUCCESS'
            });
          };
          if (operation === 'create') {
            const input = z
              .strictObject({ name: z.string().trim().max(160).optional() })
              .safeParse(request.body);
            if (!input.success) return sendError(reply, 400, 'AUTOMATION_WEBHOOK_INVALID');
            const created = await store.create(scope, input.data.name || null);
            audit('create', created.id);
            return reply.code(201).send(created);
          }
          if (secretId === undefined) return sendError(reply, 400, 'AUTOMATION_WEBHOOK_INVALID');
          if (operation === 'revoke') {
            if (await store.revoke(scope, secretId)) audit('revoke', secretId);
            return reply.code(204).send();
          }
          const secret = await store.reveal(scope, secretId);
          if (secret === undefined) return sendError(reply, 404, 'SCHEDULE_NOT_FOUND');
          audit('reveal', secretId);
          return reply.send({ secret });
        } catch (error) {
          return options.databaseError(reply, error);
        }
      }
    });
  }

  let window = Math.floor(now() / WINDOW_MS);
  let inFlight = 0;
  const rate = new Map<string, number>();
  void app.register(async (ingress) => {
    ingress.removeAllContentTypeParsers();
    ingress.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: BODY_LIMIT },
      (_, body, done) => done(null, body)
    );
    const admitted = new WeakSet<object>();
    ingress.post(
      '/webhooks/:taskId/channel/:channel',
      {
        bodyLimit: BODY_LIMIT,
        onRequest(request, reply, done) {
          const slot = Math.floor(now() / WINDOW_MS);
          if (window !== slot) {
            window = slot;
            rate.clear();
          }
          const count = rate.get(request.ip) ?? 0;
          if (inFlight >= IN_FLIGHT_LIMIT || count >= WINDOW_LIMIT) {
            reply.header('retry-after', '60');
            sendError(reply, 429, 'AUTOMATION_WEBHOOK_RATE_LIMITED');
            return;
          }
          rate.set(request.ip, count + 1);
          admitted.add(request);
          inFlight += 1;
          done();
        },
        onResponse(request, _reply, done) {
          if (admitted.delete(request)) inFlight -= 1;
          done();
        },
        onRequestAbort(request, done) {
          if (admitted.delete(request)) inFlight -= 1;
          done();
        }
      },
      async (request, reply) => {
        const params = z
          .object({ taskId: uuid, channel: automationWebhookChannelSchema })
          .safeParse(request.params);
        if (!params.success || !Buffer.isBuffer(request.body))
          return sendError(reply, 400, 'AUTOMATION_WEBHOOK_INVALID');
        const { taskId, channel } = params.data;
        const signature = automationWebhookSignature(channel, request.headers, request.body, now());
        if (signature === undefined)
          return sendError(reply, 401, 'AUTOMATION_WEBHOOK_SIGNATURE_INVALID');
        try {
          // Verify against the credentials available at ingress. Revocation does not
          // retroactively invalidate a verified request; task admission is a separate gate.
          const scope = await store.matchingScope(taskId, signature.matches);
          if (scope === undefined)
            return sendError(reply, 401, 'AUTOMATION_WEBHOOK_SIGNATURE_INVALID');
          const delivery = signature.delivery();
          if (delivery === undefined) return sendError(reply, 400, 'AUTOMATION_WEBHOOK_INVALID');
          const result = await options.deliver(scope, {
            taskId,
            channel,
            workspaceId: scope.workspaceId,
            generation: scope.generation,
            deliveryId: delivery.id,
            ...(delivery.target ? { target: delivery.target } : {}),
            ...(delivery.ping ? { verificationOnly: true } : {})
          });
          if (!resultSchema.safeParse(result).success)
            return sendError(reply, 503, 'AUTOMATION_WEBHOOK_UNAVAILABLE');
          return reply.code(delivery.ping ? 204 : 202).send();
        } catch (error) {
          const code = error instanceof Error && 'code' in error ? error.code : undefined;
          if (code === 'AUTOMATION_WEBHOOK_DISABLED')
            return sendError(reply, 404, 'AUTOMATION_WEBHOOK_DISABLED');
          return sendError(reply, 503, 'AUTOMATION_WEBHOOK_UNAVAILABLE');
        }
      }
    );
  });
}

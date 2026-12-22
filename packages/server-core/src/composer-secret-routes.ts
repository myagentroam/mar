import { z } from 'zod';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { protectedAdmin, validCsrf, type SessionLookup } from './session.js';
import { isAllowedOrigin } from './auth.js';
import { sendError } from './http-errors.js';
import type { ComposerSecrets } from './composer-secrets.js';
import type { EnvironmentSecretScope } from './environment-secret-contracts.js';
const id = z.string().min(1).max(512);
const targetSchema = z.union([
  z.object({ nodeId: id, workspaceId: id }).strict(),
  z.object({ nodeId: id, conversationId: id }).strict(),
  z.object({ draftId: z.string().uuid() }).strict()
]);
const bodySchema = z
  .object({
    target: targetSchema,
    remove: z.string().uuid().optional(),
    create: z
      .object({ name: z.string().max(128).optional(), value: z.string() })
      .strict()
      .optional()
  })
  .strict()
  .refine((body) => !body.remove || !body.create);
export interface ComposerSecretRoutes {
  readonly resolver: {
    composerSecrets: Pick<ComposerSecrets, 'create' | 'list' | 'remove'>;
    resolveComposerScopes(
      userId: number,
      workspace?: { nodeId: string; workspaceId: string }
    ): Promise<Readonly<Record<string, EnvironmentSecretScope>>>;
  };
  readonly authorizeChat: (
    userId: number,
    nodeId: string,
    conversationId: string
  ) => Promise<boolean>;
}
/** Resolve execution visibility, never management visibility or individual stored values. */
export function registerComposerSecretRoutes(
  input: ComposerSecretRoutes & {
    app: FastifyInstance;
    database: SessionLookup;
    publicOrigin: string | undefined;
    databaseError: (reply: FastifyReply, error: unknown) => FastifyReply;
  }
) {
  const { resolver } = input;
  input.app.post('/api/composer-secrets', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    if (!isAllowedOrigin(request, input.publicOrigin))
      return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
    const actor = protectedAdmin(input.database, request, reply);
    if (!actor) return;
    if (!validCsrf(request, actor)) return sendError(reply, 403, 'CSRF_INVALID');
    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'SECRET_SCOPE_INVALID');
    const { userId } = actor,
      { target, create } = parsed.data;
    try {
      if (
        'conversationId' in target &&
        !(await input.authorizeChat(userId, target.nodeId, target.conversationId))
      )
        return sendError(reply, 404, 'CONVERSATION_NOT_FOUND');
      const base = await resolver.resolveComposerScopes(
        userId,
        'workspaceId' in target ? target : undefined
      );
      if (parsed.data.remove) {
        await resolver.composerSecrets.remove(userId, target, parsed.data.remove);
        return reply.send({ removed: true });
      }
      return create
        ? reply.code(201).send(await resolver.composerSecrets.create(userId, target, base, create))
        : reply.send(await resolver.composerSecrets.list(userId, target, base));
    } catch (error) {
      return input.databaseError(reply, error);
    }
  });
}

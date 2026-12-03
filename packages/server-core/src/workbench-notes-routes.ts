import { WORKBENCH_NOTES_PATH, workbenchNotesSchema } from '@myagentroam/protocol';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { isAllowedOrigin } from './auth.js';
import { sendError } from './http-errors.js';
import { protectedAdmin, validCsrf, type SessionLookup } from './session.js';
import type { WorkbenchNotesStore } from './workbench-notes-store.js';

/** Exposes notes only to the authenticated account; the client cannot choose an owner. */
export function registerWorkbenchNotesRoutes({
  app,
  sessions,
  store,
  publicOrigin,
  databaseError
}: {
  readonly app: FastifyInstance;
  readonly sessions: SessionLookup;
  readonly store: Pick<WorkbenchNotesStore, 'read' | 'write'>;
  readonly publicOrigin: string | undefined;
  readonly databaseError: (reply: FastifyReply, error: unknown) => FastifyReply;
}): void {
  app.get(WORKBENCH_NOTES_PATH, async (request, reply) => {
    const actor = protectedAdmin(sessions, request, reply);
    if (!actor) return;
    try {
      const snapshot = await store.read(actor.userId);
      return snapshot
        ? reply.header('Cache-Control', 'no-store').send(snapshot)
        : sendError(reply, 401, 'UNAUTHENTICATED');
    } catch (error) {
      return databaseError(reply, error);
    }
  });

  app.put(WORKBENCH_NOTES_PATH, async (request, reply) => {
    if (!isAllowedOrigin(request, publicOrigin)) return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
    const actor = protectedAdmin(sessions, request, reply);
    if (!actor) return;
    if (!validCsrf(request, actor)) return sendError(reply, 403, 'CSRF_INVALID');
    const parsed = workbenchNotesSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'WORKBENCH_NOTES_INVALID');
    try {
      const snapshot = await store.write(actor.userId, parsed.data);
      return snapshot
        ? reply.header('Cache-Control', 'no-store').send(snapshot)
        : sendError(reply, 409, 'WORKBENCH_NOTES_CONFLICT');
    } catch (error) {
      return databaseError(reply, error);
    }
  });
}

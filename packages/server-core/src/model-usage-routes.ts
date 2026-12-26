import type { FastifyInstance } from 'fastify';
import { personalUsageQuerySchema, personalUsagePageSchema } from '@myagentroam/protocol';
import { protectedManagementAdmin, currentSession, type SessionLookup } from './session.js';
import { UsageReadScheduler, UsageBusyError } from './model-usage-read-scheduler.js';
import { sendError } from './http-errors.js';
import { ModelUsageQueryError, type ModelUsageQueryService } from './model-usage-query.js';

export function registerModelUsageRoutes(input: {
  app: FastifyInstance;
  database: SessionLookup;
  usage: ModelUsageQueryService;
}): void {
  const scheduler = new UsageReadScheduler();
  for (const scope of ['me', 'admin'] as const)
    for (const kind of ['overview', 'records'] as const) {
      input.app.get(`/api/${scope}/usage/${kind}`, async (request, reply) => {
        reply.header('Cache-Control', 'no-store');
        const admin = scope === 'admin';
        const user = admin
          ? protectedManagementAdmin(input.database, request, reply)
          : currentSession(input.database, request);
        if (admin && !user) return;
        if (!user || user.mustChangePassword) return sendError(reply, 401, 'UNAUTHENTICATED');
        const { cursor, page, userId, ...query } = request.query as Record<string, unknown>;
        const parsed = personalUsageQuerySchema.safeParse(query);
        const parsedPage = page === undefined ? undefined : personalUsagePageSchema.safeParse(page);
        if (
          !parsed.success ||
          (userId !== undefined &&
            (!admin ||
              typeof userId !== 'string' ||
              !/^[1-9][0-9]*$/u.test(userId) ||
              !Number.isSafeInteger(Number(userId)))) ||
          (admin && cursor !== undefined) ||
          (cursor !== undefined && typeof cursor !== 'string') ||
          (parsedPage && !parsedPage.success) ||
          (page !== undefined && (kind !== 'records' || cursor !== undefined))
        )
          return sendError(reply, 400, 'USAGE_QUERY_INVALID', {
            message: 'The usage query is invalid.'
          });
        const owner = admin ? 'global' : user.userId;
        const selection = {
          ...parsed.data,
          ...(userId === undefined ? {} : { userId: Number(userId) })
        };
        const metadata = request.headers['x-mar-usage-metadata'] !== 'omit';
        const pageNumber = parsedPage?.success ? parsedPage.data : undefined;
        const key = JSON.stringify([owner, kind, selection, cursor, pageNumber, metadata]);
        try {
          if (kind === 'overview')
            return await scheduler.run(key, admin, !metadata, () =>
              input.usage.overview(owner, selection, metadata)
            );
          return await scheduler.run(key, admin, false, () =>
            input.usage.records(owner, selection, cursor as string | undefined, pageNumber)
          );
        } catch (error) {
          if (error instanceof UsageBusyError || (error as { errno?: number })?.errno === 3024) {
            reply.header('Retry-After', '2');
            return sendError(reply, 503, 'USAGE_BUSY', {
              message: 'Usage statistics are busy. Please retry shortly.'
            });
          }
          if (error instanceof ModelUsageQueryError)
            return sendError(reply, 400, error.code, { message: error.message });
          throw error;
        }
      });
    }
}

import type { FastifyInstance } from 'fastify';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { isAllowedOrigin } from './auth.js';
import { sendError } from './http-errors.js';
import { currentSession, validCsrf, type SessionLookup } from './session.js';

const preference = z.object({ enabled: z.boolean() }).strict();

/** Account persistence for presentation guidance; no prompt text crosses this boundary. */
export class IntelligentUiPreferenceStore {
  constructor(private readonly database: Pick<Pool, 'execute'>) {}

  async enabled(userId: number): Promise<boolean> {
    const [rows] = await this.database.execute<RowDataPacket[]>(
      'SELECT intelligent_ui_enabled FROM users WHERE id=? AND enabled=TRUE',
      [userId]
    );
    return rows[0]?.['intelligent_ui_enabled'] === 1;
  }

  async setEnabled(userId: number, enabled: boolean): Promise<void> {
    await this.database.execute(
      'UPDATE users SET intelligent_ui_enabled=? WHERE id=? AND enabled=TRUE',
      [enabled ? 1 : 0, userId]
    );
  }
}

export function registerIntelligentUiPreferenceRoutes(input: {
  readonly app: FastifyInstance;
  readonly sessions: SessionLookup;
  readonly store: Pick<IntelligentUiPreferenceStore, 'enabled' | 'setEnabled'>;
  readonly publicOrigin: string | undefined;
}): void {
  const { app, sessions, store, publicOrigin } = input;
  const path = '/api/auth/preferences/intelligent-ui';
  app.get(path, async (request, reply) => {
    const user = currentSession(sessions, request);
    if (user === undefined) return sendError(reply, 401, 'UNAUTHENTICATED');
    if (user.mustChangePassword) return sendError(reply, 403, 'PASSWORD_CHANGE_REQUIRED');
    return { enabled: await store.enabled(user.userId) };
  });
  app.put(path, async (request, reply) => {
    if (!isAllowedOrigin(request, publicOrigin)) return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
    const user = currentSession(sessions, request);
    if (user === undefined) return sendError(reply, 401, 'UNAUTHENTICATED');
    if (user.mustChangePassword) return sendError(reply, 403, 'PASSWORD_CHANGE_REQUIRED');
    if (!validCsrf(request, user)) return sendError(reply, 403, 'CSRF_INVALID');
    const parsed = preference.safeParse(request.body);
    if (!parsed.success)
      return sendError(reply, 400, 'INTELLIGENT_UI_PREFERENCE_INVALID', {
        message: 'The Intelligent UI preference requires a boolean enabled value.'
      });
    await store.setEnabled(user.userId, parsed.data.enabled);
    return reply.code(204).send();
  });
}

import Fastify from 'fastify';
import type { Pool } from 'mysql2/promise';
import { expect, it, vi } from 'vitest';
import { NotificationPreferenceStore } from '../../src/notification-preferences.js';
import { registerNotificationRoutes } from '../../src/notification-routes.js';
import { hashOpaque } from '../../src/session-token.js';
import { WorkbenchNotificationService } from '../../src/workbench-notification-service.js';

it('reads legacy dual opt-ins as Push and rejects new dual opt-ins without saving', async () => {
  const origin = 'https://console.example.test';
  const headers = {
    origin,
    cookie: 'mar_user_session=session-id',
    'x-csrf-token': 'csrf'
  };
  const execute = vi.fn(async () => [[{ notification_preferences: { email: true, push: true } }]]);
  const database = { raw: { execute } as unknown as Pool };
  const app = Fastify();
  registerNotificationRoutes({
    app,
    database: {
      findCurrentUserSession: () => ({
        userId: 1,
        username: 'alice',
        sessionHash: 'a'.repeat(43),
        csrfTokenHash: hashOpaque('csrf'),
        isAdmin: false,
        mustChangePassword: false
      })
    },
    notifications: new WorkbenchNotificationService(
      database,
      async () => false,
      () => {}
    ),
    preferences: new NotificationPreferenceStore(database),
    publicOrigin: origin
  });

  try {
    const url = '/api/notifications/preferences';
    const read = await app.inject({ url, headers });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual({ email: false, push: true });

    const invalid = await app.inject({
      method: 'PUT',
      url,
      headers,
      payload: { email: true, push: true }
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('NOTIFICATION_PREFERENCES_INVALID');
    expect(execute).toHaveBeenCalledOnce();
  } finally {
    await app.close();
  }
});

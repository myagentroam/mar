import { describe, expect, it } from 'vitest';
import { createTestServerApp } from '../support/create-test-server-app.ts';
import { openServerDatabase } from '../../ee/server/src/database.ts';
import { INITIAL_ADMIN_PASSWORD } from '../../packages/server-core/src/password.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function temporaryDatabasePath(): string {
  return join(mkdtempSync(join(tmpdir(), 'mar-idle-upgrade-')), 'server.sqlite');
}

async function login(
  app: Awaited<ReturnType<typeof createTestServerApp>>,
  username: string,
  password: string
): Promise<{ cookie: string; csrfToken: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    remoteAddress: '192.0.2.10',
    payload: { username, password }
  });
  expect(response.statusCode).toBe(200);
  const cookies = response.headers['set-cookie'];
  const cookie = Array.isArray(cookies) ? cookies[0]! : String(cookies);
  return {
    cookie: cookie.split(';')[0]!,
    csrfToken: response.json<{ csrfToken: string }>().csrfToken
  };
}

describe('idle upgrade preference authorization', () => {
  it('rejects a member changing their own Node preference and allows an admin', async () => {
    const databasePath = temporaryDatabasePath();
    // The same file backs the app; this handle seeds fixtures and asserts persistence.
    const database = openServerDatabase(databasePath);
    const app = createTestServerApp({ databasePath });
    try {
      const adminId = database.getAdmin().id;
      const memberNode = database.registerNode(
        database.createNodeRegistrationToken(adminId).token,
        { metadata: '{}' }
      )!;
      const adminNode = database.registerNode(database.createNodeRegistrationToken(adminId).token, {
        metadata: '{}'
      })!;
      database.createUser({
        username: 'member',
        email: 'member@example.com',
        nickname: 'Member',
        password: INITIAL_ADMIN_PASSWORD
      });
      // The member owns the Node, so management authority alone would otherwise pass.
      database.raw
        .prepare(
          'UPDATE nodes SET owner_user_id = (SELECT id FROM users WHERE username = ?) WHERE id = ?'
        )
        .run('member', memberNode.nodeId);

      const memberLogin = await login(app, 'member', INITIAL_ADMIN_PASSWORD);
      const memberChanged = await app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: { cookie: memberLogin.cookie, 'x-csrf-token': memberLogin.csrfToken },
        payload: { currentPassword: INITIAL_ADMIN_PASSWORD, password: 'member-2026-pass' }
      });
      expect(memberChanged.statusCode).toBe(200);
      const member = {
        cookie: String(memberChanged.headers['set-cookie']).split(';')[0]!,
        csrfToken: memberChanged.json<{ csrfToken: string }>().csrfToken
      };
      const denied = await app.inject({
        method: 'PATCH',
        url: `/api/nodes/${memberNode.nodeId}/idle-upgrade`,
        headers: { cookie: member.cookie, 'x-csrf-token': member.csrfToken },
        payload: { enabled: false }
      });
      // Management authority over the Node is not enough: the preference write is ADMIN-only.
      expect(denied.statusCode).toBe(403);
      expect(denied.json<{ error: { code: string } }>().error.code).toBe('ADMIN_REQUIRED');
      expect(database.getNode(memberNode.nodeId)?.idleUpgradeEnabled).toBe(true);

      const adminLogin = await login(app, 'admin', INITIAL_ADMIN_PASSWORD);
      // First admin login must change the documented initial password (product rule).
      const changed = await app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: { cookie: adminLogin.cookie, 'x-csrf-token': adminLogin.csrfToken },
        payload: { currentPassword: INITIAL_ADMIN_PASSWORD, password: 'mar-admin-2026' }
      });
      expect(changed.statusCode).toBe(200);
      const admin = {
        cookie: String(changed.headers['set-cookie']).split(';')[0]!,
        csrfToken: changed.json<{ csrfToken: string }>().csrfToken
      };
      const allowed = await app.inject({
        method: 'PATCH',
        url: `/api/nodes/${adminNode.nodeId}/idle-upgrade`,
        headers: { cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
        payload: { enabled: false }
      });
      expect(allowed.statusCode).toBe(200);
      expect(database.getNode(adminNode.nodeId)?.idleUpgradeEnabled).toBe(false);
    } finally {
      await app.close();
      database.close();
    }
  });
});

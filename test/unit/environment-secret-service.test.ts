import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openServerDatabase } from '../../ee/server/src/database.js';
import { EnvironmentSecretService } from '../../ee/server/src/service/environment-secret-service.js';
import { createTestServerApp as createServerApp } from '../support/create-test-server-app.js';
import { INITIAL_ADMIN_PASSWORD } from '../../packages/server-core/src/password.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

describe('EnvironmentSecretService', () => {
  it('Personal then Node secrets override duplicate names and return values only to authorized users', async () => {
    const database = openServerDatabase(await databasePath());
    const admin = database.getAdmin();
    const node = database.registerNode(database.createNodeRegistrationToken(admin.id).token, {
      metadata: JSON.stringify({ nodeAppVersion: '0.1.4' })
    })!;
    const service = new EnvironmentSecretService(database);
    service.create(
      { userId: admin.id, isAdmin: true },
      { scope: 'NODE', nodeId: node.nodeId, name: 'API_KEY', value: 'node' }
    );
    service.create(
      { userId: admin.id, isAdmin: true },
      { scope: 'PERSONAL', name: 'API_KEY', value: 'personal' }
    );

    expect(service.resolve(admin.id, node.nodeId)).toEqual({ API_KEY: 'personal' });
    const actor = { userId: admin.id, isAdmin: true };
    const listed = service.list(actor);
    expect(listed.map((secret) => secret.scope)).toEqual(['PERSONAL', 'NODE']);
    expect(listed.every((secret) => !Object.hasOwn(secret, 'value'))).toBe(true);
    expect(listed.map((secret) => service.reveal(actor, secret.id))).toEqual(['personal', 'node']);
    database.close();
  });

  it('Personal secrets return values while SQLite compatibility rejects organization and other-user Node secrets', async () => {
    const database = openServerDatabase(await databasePath());
    const admin = database.getAdmin();
    const userId = database.createUser({
      username: 'user',
      email: null,
      nickname: null,
      password: 'user-password-123'
    });
    const node = database.registerNode(database.createNodeRegistrationToken(admin.id).token, {
      metadata: JSON.stringify({ nodeAppVersion: '0.1.4' })
    })!;
    const service = new EnvironmentSecretService(database);
    service.create(
      { userId: admin.id, isAdmin: true },
      { scope: 'PERSONAL', name: 'TOKEN', value: 'hidden' }
    );

    const actor = { userId: admin.id, isAdmin: true };
    const secret = service.list(actor)[0]!;
    expect(secret).not.toHaveProperty('value');
    expect(service.reveal(actor, secret.id)).toBe('hidden');
    expect(() => service.reveal({ userId, isAdmin: false }, secret.id)).toThrow('SECRET_NOT_FOUND');
    expect(() =>
      service.create({ userId, isAdmin: false }, { scope: 'ORGANIZATION', name: 'X', value: 'x' })
    ).toThrow('SECRET_SCOPE_INVALID');
    expect(() =>
      service.create(
        { userId, isAdmin: false },
        { scope: 'NODE', nodeId: node.nodeId, name: 'X', value: 'x' }
      )
    ).toThrow('NODE_FORBIDDEN');
    database.close();
  });

  it('Effective secrets cannot be sent to older Nodes without injection capability', async () => {
    const database = openServerDatabase(await databasePath());
    const admin = database.getAdmin();
    const node = database.registerNode(database.createNodeRegistrationToken(admin.id).token, {
      metadata: JSON.stringify({ nodeAppVersion: '0.1.3' })
    })!;
    const service = new EnvironmentSecretService(database);
    service.create(
      { userId: admin.id, isAdmin: true },
      { scope: 'PERSONAL', name: 'TOKEN', value: 'hidden' }
    );

    expect(() => service.resolve(admin.id, node.nodeId)).toThrow('CAPABILITY_VERSION_UNSUPPORTED');
    database.close();
  });

  it('Capacity limits apply only to the effective merged environment', async () => {
    const database = openServerDatabase(await databasePath());
    const admin = database.getAdmin();
    const node = database.registerNode(database.createNodeRegistrationToken(admin.id).token, {
      metadata: JSON.stringify({ nodeAppVersion: '0.1.4' })
    })!;
    const service = new EnvironmentSecretService(database);
    for (const name of ['KEY_A', 'KEY_B', 'KEY_C', 'KEY_D']) {
      for (const scope of ['NODE', 'PERSONAL'] as const)
        service.create(
          { userId: admin.id, isAdmin: true },
          {
            scope,
            name,
            value: `${scope}:`.padEnd(12 * 1024, 'x'),
            ...(scope === 'NODE' ? { nodeId: node.nodeId } : {})
          }
        );
    }

    expect(Object.keys(service.resolve(admin.id, node.nodeId)).sort()).toEqual([
      'KEY_A',
      'KEY_B',
      'KEY_C',
      'KEY_D'
    ]);
    expect(service.resolve(admin.id, node.nodeId)['KEY_A']).toMatch(/^PERSONAL:/u);
    database.close();
  });

  it('Management APIs return secret values only to authorized users and enforce CSRF and uniqueness on writes', async () => {
    const path = await databasePath();
    const database = openServerDatabase(path);
    database.raw.prepare('UPDATE users SET must_change_password = 0').run();
    database.close();
    const app = createServerApp({ databasePath: path, secureCookies: false });
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: INITIAL_ADMIN_PASSWORD }
    });
    const cookie = String(login.headers['set-cookie']).split(';', 1)[0]!;
    const csrf = login.json<{ csrfToken: string }>().csrfToken;
    const payload = { scope: 'PERSONAL', name: 'API_TOKEN', value: 'never-return-this' };

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/environment-secrets',
          headers: { cookie },
          payload
        })
      ).json()
    ).toMatchObject({ error: { code: 'CSRF_INVALID', message: expect.any(String) } });
    const created = await app.inject({
      method: 'POST',
      url: '/api/environment-secrets',
      headers: { cookie, 'x-csrf-token': csrf },
      payload
    });
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain(payload.value);
    const listed = await app.inject({
      method: 'GET',
      url: '/api/environment-secrets',
      headers: { cookie }
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain(payload.value);
    expect(listed.json()).toMatchObject({
      secrets: [{ scope: 'PERSONAL', name: 'API_TOKEN' }]
    });
    const secretPath = `/api/environment-secrets/${created.json().secret.id}`;
    const url = `${secretPath}/value`;
    expect((await app.inject({ method: 'HEAD', url, headers: { cookie } })).statusCode).toBe(404);
    const revealed = await app.inject({ url, headers: { cookie } });
    expect(revealed.statusCode).toBe(200);
    expect(revealed.headers['cache-control']).toBe('private, no-store');
    expect(revealed.json()).toEqual({ value: payload.value });
    const unauthorized = await app.inject({ url });
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthorized.body).not.toContain(payload.value);
    const crossOrigin = await app.inject({
      url,
      headers: { cookie, origin: 'https://example.test' }
    });
    expect(crossOrigin.statusCode).toBe(403);
    expect(crossOrigin.body).not.toContain(payload.value);
    const missing = await app.inject({
      url: '/api/environment-secrets/missing/value',
      headers: { cookie }
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: 'SECRET_NOT_FOUND' } });
    const replacement = { value: 'replacement-fixture' };
    const updated = await app.inject({
      method: 'PUT',
      url: secretPath,
      headers: { cookie, 'x-csrf-token': csrf },
      payload: replacement
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().secret).not.toHaveProperty('value');
    expect((await app.inject({ url, headers: { cookie } })).json()).toEqual(replacement);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/environment-secrets',
          headers: { cookie, 'x-csrf-token': csrf },
          payload
        })
      ).json()
    ).toMatchObject({ error: { code: 'SECRET_ALREADY_EXISTS', message: expect.any(String) } });
    await app.shutdown();
  });
});

async function databasePath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mar-secret-service-'));
  temporaryDirectories.push(directory);
  return join(directory, 'server.sqlite');
}

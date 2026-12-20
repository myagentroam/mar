import { expect, request, test, type APIRequestContext } from '@playwright/test';
import mysql from 'mysql2/promise';
import { randomUUID } from 'node:crypto';
import { createEnterpriseTestServer } from './support/enterprise-test-server.js';
import { createPlaywrightTestLicenseDocument } from './support/playwright-test-license.js';
import { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import { AuthorizationService } from '../../ee/server/src/rbac/authorization-service.js';
import { NetworkProxyAccess } from '../../ee/server/src/rbac/network-proxy-access.js';
import { NetworkProxyService } from '../../packages/server-core/src/network-proxy-service.js';

const proxies = '/api/network-proxies';
const models = '/api/admin/mar-agent/models';
const connectors = '/api/connectors/instances';
const credentials = '/api/admin/mar-agent/codex-credentials';
const grants = '/api/resource-grants';
async function session(api: APIRequestContext, username: string, currentPassword: string) {
  const login = await api.post('/api/auth/login', {
    data: { username, password: currentPassword }
  });
  expect(login.status()).toBe(200);
  const password = randomUUID() + 'Mar1!';
  const change = await api.post('/api/auth/change-password', {
    data: { currentPassword, password },
    headers: { 'x-csrf-token': (await login.json()).csrfToken }
  });
  expect(change.status()).toBe(200);
  const headers = { 'x-csrf-token': (await change.json()).csrfToken };
  return {
    async reset() {
      expect(
        (
          await api.post('/api/auth/change-password', {
            headers,
            data: { currentPassword: password, password: currentPassword }
          })
        ).status()
      ).toBe(200);
    },
    async call(path: string, method = 'GET', data?: unknown, status = 200) {
      const response = await api.fetch(path, { headers, method, data });
      expect.soft((await response.text()).includes('private-fixture')).toBe(false);
      expect(
        response.status(),
        `${method} ${path} ${response.ok() ? '' : (await response.json()).error.code}`
      ).toBe(status);
      if (status !== 204) return response.json();
    }
  };
}

test('proxy grants, rotation, reference counts and deletion use the same persisted bindings', async () => {
  const server = await createEnterpriseTestServer('network-proxies');
  const database = new MysqlServerDatabase(mysql.createPool(server.databaseUrl));
  const access = new NetworkProxyAccess(database, new AuthorizationService(database));
  const resolver = new NetworkProxyService(database, access);
  const adminApi = await request.newContext({ baseURL: server.baseURL });
  const memberApi = await request.newContext({ baseURL: server.baseURL });
  let admin: Awaited<ReturnType<typeof session>> | undefined;
  try {
    admin = await session(adminApi, 'admin', server.initialPassword);
    const { call } = admin;
    const body = {
      name: 'Research',
      enabled: true,
      socks5Url: 'socks5://user:private-fixture@proxy.test:1080'
    };
    const personal = { ownerType: 'PERSONAL', ownerUserId: 1 };
    const personalProxy = await call(proxies, 'POST', { ...body, ownership: personal });
    expect(await call(proxies + '/options')).toMatchObject({ items: [{ id: personalProxy.id }] });
    expect((await adminApi.post(proxies, { data: body })).status()).toBe(403);
    await call('/api/license/import', 'POST', { document: createPlaywrightTestLicenseDocument() });
    const ownership = { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 };
    const { user, temporaryPassword } = await call(
      '/api/enterprise/users',
      'POST',
      { username: 'proxy-member', role: 'MEMBER', organizationId: 1 },
      201
    );
    const member = await session(memberApi, 'proxy-member', temporaryPassword);
    const { id } = await call(proxies, 'POST', { ...body, ownership });
    const path = proxies + '/' + id;
    expect(await member.call(proxies + '/options')).toEqual({ items: [] });
    await expect(resolver.resolve(user.id, id)).rejects.toThrow('NETWORK_PROXY_ACCESS_DENIED');
    const grant = await call(
      grants,
      'POST',
      {
        resourceType: 'NETWORK_PROXY',
        networkProxyId: id,
        targetType: 'USER',
        targetUserId: user.id
      },
      201
    );
    expect(
      (await call(grants + '?resourceType=NETWORK_PROXY&networkProxyId=' + id)).grants
    ).toMatchObject([{ id: grant.id, networkProxyId: id }]);
    expect(await member.call(proxies + '/options')).toEqual({
      items: [{ id, name: body.name, ownership }]
    });
    expect(await member.call(proxies)).toEqual({ items: [] });
    await member.call(path + '/references', 'GET', undefined, 404);
    expect(await resolver.resolve(user.id, id)).toBe(body.socks5Url);
    const replacement = 'socks5://new.test:1080';
    await call(path, 'PATCH', {
      name: body.name,
      revision: 1,
      enabled: true,
      socks5Url: replacement
    });
    expect(await resolver.resolve(user.id, id)).toBe(replacement);
    await call(path, 'PATCH', { name: body.name, revision: 2, enabled: false });
    await expect(resolver.resolve(user.id, id)).rejects.toThrow('NETWORK_PROXY_DISABLED');
    await call(path, 'PATCH', { name: body.name, revision: 3, enabled: true });
    expect(await resolver.resolve(user.id, id)).toBe(replacement);
    const { model } = await member.call(
      models,
      'POST',
      {
        name: 'Hidden model',
        protocol: 'ANTHROPIC_MESSAGES',
        baseUrl: 'https://models.example.test',
        credential: { type: 'INLINE_API_KEY', value: 'private-fixture' },
        modelId: 'test',
        contextWindowTokens: 200000,
        maxOutputTokens: 16384,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: ['high'],
        defaultReasoningEffort: 'high',
        hostedWebSearch: false,
        enabled: true,
        networkProxyId: id
      },
      201
    );
    const connection = models + '/' + model.id + '/connection';
    expect((await member.call(connection)).details).toMatchObject({
      socks5Url: null,
      networkProxy: { id, status: 'AVAILABLE' }
    });
    await call(grants + '/' + grant.id, 'DELETE', undefined, 204);
    await expect(resolver.resolve(user.id, id)).rejects.toThrow('NETWORK_PROXY_ACCESS_DENIED');
    expect((await member.call(connection)).details.networkProxy).toEqual({
      id,
      status: 'ACCESS_DENIED'
    });
    const before = await call(path + '/references');
    expect(before).toEqual({ referenceCount: 1, items: [{ type: 'MODEL' }] });
    const { instance } = await call(
      connectors,
      'POST',
      {
        packageId: 'imagegen',
        configVersion: 1,
        enabled: false,
        defaultEnabled: false,
        config: {
          provider: 'OPENAI',
          authType: 'API_KEY',
          apiKey: 'private-fixture',
          modelId: 'gpt-image-1'
        },
        networkProxyIds: { socks5Url: id }
      },
      201
    );
    const now = Date.now();
    await database.raw.execute(
      `INSERT INTO system_settings (setting_key,setting_value,updated_at) VALUES ('mar_agent_credentials',CAST(? AS JSON),?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)`,
      [
        JSON.stringify({
          version: 3,
          credentials: [
            {
              id: 'proxy-credential',
              name: 'OAuth',
              type: 'CODEX_OAUTH',
              ownership: personal,
              status: 'ACTIVE',
              accessToken: 'private-fixture',
              refreshToken: 'private-fixture',
              accountId: 'account',
              accessTokenExpiresAt: now + 3600000,
              lastRefreshAt: now,
              lastCheckedAt: now,
              proxy: null,
              revision: 1,
              createdAt: now,
              updatedAt: now
            }
          ]
        }),
        now
      ]
    );
    await call(credentials + '/proxy-credential', 'PATCH', { networkProxyId: id });
    expect((await call(credentials + '/proxy-credential')).details.networkProxy).toMatchObject({
      id,
      status: 'AVAILABLE'
    });
    await call(path, 'DELETE', { revision: 4, referenceCount: before.referenceCount }, 409);
    expect((await call(path + '/references')).referenceCount).toBe(3);
    expect((await call(proxies)).items.find((x: { id: string }) => x.id === id)).not.toHaveProperty(
      'referenceCount'
    );
    await call(path, 'DELETE', { revision: 4, referenceCount: 3 }, 204);
    expect((await member.call(connection)).details.networkProxy).toEqual({ id, status: 'DELETED' });
    expect((await call(credentials + '/proxy-credential')).details.networkProxy).toEqual({
      id,
      status: 'DELETED'
    });
    expect(await call(connectors + '/' + instance.id + '/connection')).toMatchObject({
      networkProxies: { socks5Url: { id, status: 'DELETED' } }
    });
    await member.call(models + '/' + model.id, 'PUT', { name: 'Still bound' });
    expect((await member.call(connection)).details.networkProxy.status).toBe('DELETED');
    await member.call(models + '/' + model.id, 'PUT', { networkProxyId: null });
    expect((await member.call(connection)).details).toEqual({ socks5Url: null });
  } finally {
    try {
      await admin?.reset();
    } finally {
      await Promise.all([adminApi.dispose(), memberApi.dispose(), database.close()]);
      await server.close();
    }
  }
});

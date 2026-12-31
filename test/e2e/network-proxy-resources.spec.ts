import { expect, request, test, type APIRequestContext } from '@playwright/test';
import mysql from 'mysql2/promise';
import { randomUUID } from 'node:crypto';
import { createEnterpriseTestServer } from './support/enterprise-test-server.js';
import { createPlaywrightTestLicenseDocument } from './support/playwright-test-license.js';
import { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import { AuthorizationService } from '../../ee/server/src/rbac/authorization-service.js';
import { NetworkProxyAccess } from '../../ee/server/src/rbac/network-proxy-access.js';
import { ResourceAccessService } from '../../ee/server/src/rbac/resource-access-service.js';
import { MarAgentModelService } from '../../ee/server/src/service/mar-agent-model-service.js';
import { NetworkProxyService } from '../../packages/server-core/src/network-proxy-service.js';
import { MarAgentRuntimeModelService } from '../../packages/server-core/src/mar-agent-runtime-model-service.js';
import { connectorAccess } from '../../ee/server/src/rbac/connector-access.js';
import { CodexCredentialService } from '../../ee/server/src/service/codex-credential-service.js';
import { ConnectorConfigurationService } from '../../packages/server-core/src/connector-configuration-service.js';
import { connectorCatalog } from '../../packages/server-core/src/connector-catalog.js';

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
    const ownership = { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 } as const;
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
    const input = {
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
    };
    await member.call(models, 'POST', input, 403);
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
    const { model } = await member.call(models, 'POST', input, 201);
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
    const { model: shared } = await call(
      models,
      'POST',
      { ...input, name: 'Shared model', ownership },
      201
    );
    const service = new MarAgentModelService(
      database,
      Date.now,
      undefined,
      new ResourceAccessService(database, new AuthorizationService(database)),
      undefined,
      undefined,
      resolver
    );
    await expect(service.runtimeForUser(user.id, shared.id)).rejects.toThrow(
      'MAR_AGENT_MODEL_FORBIDDEN'
    );
    await call(
      grants,
      'POST',
      { resourceType: 'MODEL', modelId: shared.id, targetType: 'USER', targetUserId: user.id },
      201
    );
    expect(await member.call(proxies + '/options')).toEqual({ items: [] });
    await expect(service.runtimeForUser(user.id, shared.id)).resolves.toMatchObject({
      socks5Url: replacement
    });
    await expect(service.runtimeForUser(user.id, model.id)).rejects.toThrow(
      'NETWORK_PROXY_ACCESS_DENIED'
    );
    expect((await service.runtimeConfigurationsForUser(user.id)).map((m) => m.id)).toEqual([
      shared.id
    ]);
    await member.call(models + '/' + shared.id + '/connection', 'GET', undefined, 403);
    const runtime = new MarAgentRuntimeModelService({
      models: service,
      tickets: {
        issue: async () => {
          throw new Error('Unexpected credential ticket');
        }
      },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1'],
        modelSocks5Proxy: true
      })
    });
    const prepared = await runtime.prepare({
      userId: user.id,
      nodeId: 'node',
      workspaceId: 'workspace',
      selectedModelId: shared.id
    });
    expect(prepared.models.map((m) => m.id)).toEqual([shared.id]);
    expect(prepared.model).toMatchObject({ id: shared.id, socks5Url: replacement });
    expect(prepared.model).not.toHaveProperty('networkProxyId');
    expect(prepared.model).not.toHaveProperty('proxyOrganizationId');
    // Only the child, not this member, holds the proxy grant.
    const { organization: child } = await call(
      '/api/organizations',
      'POST',
      { name: 'Child', parentOrganizationId: 1 },
      201
    );
    const childGrant = {
      resourceType: 'NETWORK_PROXY',
      networkProxyId: id,
      targetType: 'ORGANIZATION',
      targetOrganizationId: child.id
    };
    const delegated = await call(grants, 'POST', childGrant, 201);
    expect(await member.call(proxies + '/options')).toEqual({ items: [] });
    const { model: childModel } = await call(
      models,
      'POST',
      {
        ...input,
        name: 'Child model',
        ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: child.id }
      },
      201
    );
    await call(
      grants,
      'POST',
      { resourceType: 'MODEL', modelId: childModel.id, targetType: 'USER', targetUserId: user.id },
      201
    );
    await expect(service.runtimeForUser(user.id, childModel.id)).resolves.toMatchObject({
      socks5Url: replacement
    });
    await call(grants + '/' + delegated.id, 'DELETE', undefined, 204);
    await expect(service.runtimeForUser(user.id, childModel.id)).rejects.toThrow(
      'NETWORK_PROXY_ACCESS_DENIED'
    );
    expect((await service.runtimeConfigurationsForUser(user.id)).map((m) => m.id)).toEqual([
      shared.id
    ]);
    const restored = await call(grants, 'POST', childGrant, 201);
    await expect(service.runtimeForUser(user.id, childModel.id)).resolves.toMatchObject({
      socks5Url: replacement
    });
    await call(models + '/' + childModel.id, 'PUT', { networkProxyId: null });
    await call(models + '/' + shared.id, 'PUT', { networkProxyId: null });
    const { model: direct } = await member.call(
      models,
      'POST',
      { ...input, name: 'Direct', networkProxyId: null },
      201
    );
    await member.call(models + '/' + direct.id, 'PUT', { networkProxyId: id }, 403);
    expect((await member.call(models + '/' + direct.id + '/connection')).details).toEqual({
      socks5Url: null
    });
    const before = await call(path + '/references');
    expect(before).toEqual({ referenceCount: 1, items: [{ type: 'MODEL' }] });
    const { instance } = await call(
      connectors,
      'POST',
      {
        packageId: 'imagegen',
        ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: child.id },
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
              ownership,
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
    // Even disabled instances count as references.
    expect((await call(path + '/references')).referenceCount).toBe(3);
    await call(connectors + '/' + instance.id, 'PATCH', {
      expectedRevision: instance.revision,
      configVersion: 1,
      enabled: true
    });
    const authorization = new AuthorizationService(database);
    const oauth = new CodexCredentialService(database, { authorization, networkProxies: resolver });
    await oauth.assertUserInScope(user.id, 'proxy-credential');
    const resolveOAuth = () => oauth.resolve('proxy-credential', 'RUNTIME', user.id);
    const images = new ConnectorConfigurationService(database, {
      catalog: connectorCatalog.manifests,
      access: connectorAccess(database, new ResourceAccessService(database, authorization), oauth),
      networkProxies: resolver,
      credentials: oauth
    });
    await database.raw.execute(
      "INSERT INTO nodes(id,owner_type,owner_user_id,registered_address,metadata,created_at,updated_at) VALUES ('proxy-node','PERSONAL',?,'test','{}',1,1)",
      [user.id]
    );
    await database.raw.execute(
      "INSERT INTO workspaces(workspace_id,display_name,node_id,owner_type,owner_user_id,registered_at) VALUES ('proxy-ws','Proxy','proxy-node','PERSONAL',?,1)",
      [user.id]
    );
    await test.step('organization bindings permit use through a grant, never direct access to personal resources', async () => {
      const other = await member.call(proxies, 'POST', {
        ...body,
        ownership: { ownerType: 'PERSONAL', ownerUserId: user.id }
      });
      const options = await resolver.options(1, ownership);
      expect(options.map((option) => option.id)).toContain(personalProxy.id);
      expect(options.map((option) => option.id)).not.toContain(other.id);
      await expect(resolver.assertBinding(1, other.id, ownership)).rejects.toThrow(
        'NETWORK_PROXY_ACCESS_DENIED'
      );
      await expect(resolver.resolve(user.id, personalProxy.id)).rejects.toThrow(
        'NETWORK_PROXY_ACCESS_DENIED'
      );
      const { model: delegatedModel } = await call(
        models,
        'POST',
        { ...input, ownership, name: 'Personal exit', networkProxyId: personalProxy.id },
        201
      );
      await call(
        grants,
        'POST',
        {
          resourceType: 'MODEL',
          modelId: delegatedModel.id,
          targetType: 'USER',
          targetUserId: user.id
        },
        201
      );
      await expect(service.runtimeForUser(user.id, delegatedModel.id)).resolves.toMatchObject({
        socks5Url: body.socks5Url
      });
      const { CredentialDocumentStore } =
        await import('../../packages/server-core/src/credential-document-store.js');
      await new CredentialDocumentStore(database.raw, Date.now).mutate((doc) => {
        doc.credentials.push({
          ...doc.credentials[0]!,
          id: 'personal-image',
          name: 'Image',
          ownership: { ownerType: 'PERSONAL', ownerUserId: 1 },
          networkProxyId: personalProxy.id
        });
      });
      const { instance: image } = await call(
        connectors,
        'POST',
        {
          packageId: 'imagegen',
          ownership,
          configVersion: 1,
          enabled: true,
          defaultEnabled: true,
          config: {
            provider: 'OPENAI',
            authType: 'CODEX_OAUTH',
            credentialId: 'personal-image',
            modelId: 'gpt-image-1'
          }
        },
        201
      );
      const scope = {
        userId: user.id,
        scene: 'RUN' as const,
        nodeId: 'proxy-node',
        workspaceId: 'proxy-ws'
      };
      const current = () =>
        images.assertCredentialBindingCurrent({
          ...scope,
          instanceId: image.id,
          bindingRevision: 1,
          name: 'codex',
          type: 'CODEX_OAUTH',
          credentialId: 'personal-image'
        });
      await expect(current()).rejects.toThrow('CONNECTOR_CREDENTIAL_UNAVAILABLE');
      const grant = await call(
        grants,
        'POST',
        {
          resourceType: 'CONNECTOR',
          connectorId: image.id,
          targetType: 'USER',
          targetUserId: user.id
        },
        201
      );
      await expect(oauth.assertUserInScope(user.id, 'personal-image')).rejects.toThrow(
        'CODEX_CREDENTIAL_SCOPE_FORBIDDEN'
      );
      await database.raw.execute('UPDATE users SET enabled=0 WHERE id=1');
      await expect(service.runtimeForUser(user.id, delegatedModel.id)).rejects.toThrow(
        'NETWORK_PROXY_ACCESS_DENIED'
      );
      await expect(current()).rejects.toThrow('CONNECTOR_CREDENTIAL_UNAVAILABLE');
      await database.raw.execute('UPDATE users SET enabled=1 WHERE id=1');
      await expect(service.runtimeForUser(user.id, delegatedModel.id)).resolves.toMatchObject({
        socks5Url: body.socks5Url
      });
      await expect(current()).resolves.toBeUndefined();
      expect(
        (await images.selectForExecution(scope)).some((item) =>
          item.bindings.some((b) => b.credentialId === 'personal-image')
        )
      ).toBe(true);
      await service.update(1, delegatedModel.id, { name: 'Current rename' });
      expect((await service.stored(delegatedModel.id)).networkProxyId).toBe(personalProxy.id);
      // Interleave a committed proxy change between the editor snapshot and its write transaction.
      for (const nextId of [id, null]) {
        const staleEditor = new (class extends MarAgentModelService {
          override async stored(modelId: string) {
            const snapshot = await super.stored(modelId);
            await call(models + '/' + modelId, 'PUT', { networkProxyId: nextId });
            return snapshot;
          }
        })(
          database,
          Date.now,
          undefined,
          new ResourceAccessService(database, new AuthorizationService(database)),
          undefined,
          undefined,
          resolver
        );
        await expect(
          staleEditor.update(1, delegatedModel.id, { name: 'Stale rename' })
        ).rejects.toThrow('NETWORK_PROXY_REFERENCE_CHANGED');
        const saved = await service.stored(delegatedModel.id);
        expect(saved.networkProxyId).toBe(nextId ?? undefined);
        expect(saved.name).toBe('Current rename');
      }
      await call(grants + '/' + grant.id, 'DELETE', undefined, 204);
      await expect(current()).rejects.toThrow('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    });
    const resolveImage = () =>
      images.resolveCredentialBinding({
        userId: user.id,
        scene: 'RUN',
        nodeId: 'proxy-node',
        workspaceId: 'proxy-ws',
        instanceId: instance.id,
        bindingRevision: 1,
        name: 'proxy',
        type: 'SOCKS5_URL'
      });
    await expect(resolveImage()).rejects.toThrow('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    const imageGrant = await call(
      grants,
      'POST',
      {
        resourceType: 'CONNECTOR',
        connectorId: instance.id,
        targetType: 'USER',
        targetUserId: user.id
      },
      201
    );
    await expect(resolver.resolve(user.id, id)).rejects.toThrow('NETWORK_PROXY_ACCESS_DENIED');
    await expect(resolveOAuth()).resolves.toMatchObject({ socks5Url: replacement });
    await expect(resolveImage()).resolves.toEqual({ type: 'SOCKS5_URL', value: replacement });
    await call(grants + '/' + restored.id, 'DELETE', undefined, 204);
    await expect(resolveImage()).rejects.toThrow('NETWORK_PROXY_ACCESS_DENIED');
    await expect(resolveOAuth()).resolves.toMatchObject({ socks5Url: replacement });
    await call(grants, 'POST', childGrant, 201);
    await expect(resolveImage()).resolves.toEqual({ type: 'SOCKS5_URL', value: replacement });
    await call(path, 'DELETE', { revision: 4, referenceCount: before.referenceCount }, 409);
    expect((await call(path + '/references')).referenceCount).toBe(3);
    expect((await call(proxies)).items.find((x: { id: string }) => x.id === id)).not.toHaveProperty(
      'referenceCount'
    );
    await call(path, 'DELETE', { revision: 4, referenceCount: 3 }, 204);
    await expect(resolveOAuth()).rejects.toThrow('NETWORK_PROXY_DELETED');
    await expect(resolveImage()).rejects.toThrow('NETWORK_PROXY_DELETED');
    await call(grants + '/' + imageGrant.id, 'DELETE', undefined, 204);
    await expect(resolveImage()).rejects.toThrow('CONNECTOR_CREDENTIAL_UNAVAILABLE');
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

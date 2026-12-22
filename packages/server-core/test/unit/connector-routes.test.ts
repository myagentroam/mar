import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerConnectorRoutes } from '../../src/connector-routes.js';
import { connectorPackageStatus } from '../../src/connector-package-status.js';
import { hashOpaque } from '../../src/session-token.js';

const descriptor = {
  id: 'imagegen',
  version: '1.0.0',
  runtimeApiVersion: 1,
  configVersion: 1,
  size: 3,
  contentHash: 'a'.repeat(64)
};
const web = { cookie: 'mar_user_session=session' };
const node = { 'x-mar-node-id': 'node', authorization: 'Bearer proof' };
const apps: Array<ReturnType<typeof Fastify>> = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});
const detail = {
  id: 'image-1',
  packageId: 'imagegen',
  ownership: { ownerType: 'PERSONAL' as const, ownerUserId: 7 },
  configVersion: 1,
  revision: 1,
  enabled: true,
  defaultEnabled: true,
  config: {},
  configured: { proxy: true }
};
function fixture() {
  const app = Fastify();
  apps.push(app);
  const configuration = {
    getCatalog: vi.fn(() => []),
    getInstances: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    getOverrides: vi.fn(),
    putOverride: vi.fn().mockResolvedValue({ ...detail, mode: 'INHERIT' }),
    getInstance: vi.fn(async () => detail),
    connectionDetails: vi.fn(async () => ({
      revision: 1,
      proxies: { socks5Url: 'socks5://proxy.example:1080' }
    }))
  };
  const resolveConnector = vi.fn(async () => ({ type: 'API_KEY' as const, value: 'key' }));
  const admitted = vi.fn(() => true);
  const audit = vi.fn();
  const writable = vi.fn(async () => true);
  const database = {
    audit,
    findCurrentUserSession: (id: string) =>
      id === 'session'
        ? {
            userId: 7,
            isAdmin: false,
            username: 'member',
            sessionHash: 'hash',
            mustChangePassword: false,
            csrfTokenHash: hashOpaque('csrf')
          }
        : undefined,
    authenticateNode: async (id: string, token: string) =>
      id === 'node' && token === 'proof' ? { id } : undefined
  };
  registerConnectorRoutes({
    app,
    keyAccess: async () => ({ fixedAdminOnly: false, writable: await writable() }),
    keys: {
      authenticate: async (header) =>
        header === 'Bearer manager'
          ? { userId: 8, isFixedAdmin: false, metadata: { connectors: ['manage'] } }
          : undefined
    },
    database,
    configuration,
    admitted,
    resolveConnector,
    packages: [descriptor],
    archive: (id, v) =>
      id === descriptor.id && v === descriptor.version ? Buffer.from('abc') : undefined
  });
  return { app, configuration, admitted, resolveConnector, audit, writable };
}
describe('Connector routes', () => {
  it('enforces the license for key writes and audits only actor, operation and instance', async () => {
    const { app, configuration, audit, writable } = fixture();
    const headers = { ...web, authorization: 'Bearer manager' };
    const url = '/api/connectors/instances/image-1';
    const patch = {
      method: 'PATCH' as const,
      url,
      headers,
      payload: { expectedRevision: 1, configVersion: 1, config: { apiKey: 'never-in-audit' } }
    };
    writable.mockResolvedValue(false);
    expect((await app.inject({ url, headers })).statusCode).toBe(200);
    expect(configuration.getInstance).toHaveBeenCalledWith(8, 'image-1');
    expect((await app.inject(patch)).statusCode).toBe(403);
    expect(configuration.update).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    writable.mockResolvedValue(true);
    configuration.update.mockResolvedValueOnce(detail);
    expect((await app.inject(patch)).statusCode).toBe(200);
    expect(audit.mock.calls).toEqual([
      [
        {
          eventType: 'connector.updated',
          actorUserId: 8,
          targetType: 'CONNECTOR',
          targetId: 'image-1',
          occurredAt: expect.any(Number),
          metadata: JSON.stringify({ enabled: true, ownerType: 'PERSONAL' })
        }
      ]
    ]);
  });
  it('keeps the deleted organization scope without including config in the audit', async () => {
    const { app, configuration, audit } = fixture();
    configuration.delete.mockResolvedValueOnce({
      ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 11 },
      name: 'logs',
      enabled: false
    });
    const response = await app.inject({
      method: 'DELETE',
      url: '/api/connectors/instances/logs',
      headers: { authorization: 'Bearer manager' },
      payload: { expectedRevision: 3 }
    });
    expect(response.statusCode).toBe(200);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'connector.deleted',
        organizationId: 11,
        targetName: 'logs',
        targetId: 'logs'
      })
    );
  });
  it('separates authenticated package delivery from management and checks current business admission', async () => {
    const { app, admitted } = fixture();
    const url = '/api/connectors/packages';
    expect((await app.inject({ url, headers: web })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/connectors/catalog', headers: node })).statusCode).toBe(
      401
    );
    expect((await app.inject({ url, headers: node })).json()).toEqual({ packages: [descriptor] });
    const path = url + '/imagegen/versions/';
    expect((await app.inject({ url: path + '1.0.0', headers: node })).body).toBe('abc');
    expect((await app.inject({ url: path + 'latest', headers: node })).statusCode).toBe(404);
    admitted.mockReturnValue(false);
    expect((await app.inject({ url, headers: node })).statusCode).toBe(403);
  });
  it('only resolves a named binding as the authenticated Node, not a browser session', async () => {
    const { app, resolveConnector } = fixture();
    const req = {
      method: 'POST' as const,
      url: '/api/connectors/runtime/credentials/resolve',
      payload: { name: 'apiKey', ticket: 'ticket', runtimeScopeId: 'run', executionId: 'exec' }
    };
    expect((await app.inject({ ...req, headers: web })).statusCode).toBe(401);
    expect(resolveConnector).not.toHaveBeenCalled();
    const response = await app.inject({ ...req, headers: node });
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.json()).toEqual({ type: 'API_KEY', value: 'key' });
    expect(resolveConnector).toHaveBeenCalledWith('node', req.payload);
  });
  it('authorizes connection details independently and never fetches the full list', async () => {
    const { app, configuration } = fixture();
    const url = '/api/connectors/instances/image-1';
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect(configuration.getInstance).not.toHaveBeenCalled();
    const res = await app.inject({ url, headers: web });
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.json()).toEqual({ instance: detail });
    expect(res.body).not.toContain('socks5');
    const connection = `${url}/connection`;
    expect((await app.inject({ url: connection })).statusCode).toBe(401);
    expect(
      (await app.inject({ url: connection, headers: { ...web, authorization: 'Bearer manager' } }))
        .statusCode
    ).toBe(403);
    expect(configuration.connectionDetails).not.toHaveBeenCalled();
    const edit = await app.inject({ url: connection, headers: web });
    expect(edit.headers['cache-control']).toBe('private, no-store');
    expect(edit.json()).toEqual({
      revision: 1,
      proxies: { socks5Url: 'socks5://proxy.example:1080' }
    });
    expect(configuration.connectionDetails).toHaveBeenCalledWith(7, 'image-1');
    expect(configuration.getInstance).toHaveBeenCalledWith(7, 'image-1');
    expect(configuration.getInstances).not.toHaveBeenCalled();
    for (const [code, status] of [
      ['CONNECTOR_RESOURCE_ADMIN_REQUIRED', 403],
      ['CONNECTOR_INSTANCE_NOT_FOUND', 404]
    ] as const) {
      configuration.getInstance.mockRejectedValueOnce(new Error(code));
      const failure = await app.inject({ url, headers: web });
      expect(failure.statusCode).toBe(status);
      expect(failure.json()).toMatchObject({ error: { code } });
      expect(failure.body).not.toContain('socks5');
      configuration.connectionDetails.mockRejectedValueOnce(new Error(code));
      const denied = await app.inject({ url: connection, headers: web });
      expect(denied.statusCode).toBe(status);
      expect(denied.body).not.toContain('socks5');
    }
  });
  it('binds personal creation to the current actor and rejects foreign origin and invalid mutations before service access', async () => {
    const { app, configuration } = fixture();
    const payload = {
      packageId: 'imagegen',
      configVersion: 1,
      enabled: true,
      defaultEnabled: false,
      config: { apiKey: 'private' }
    };
    const req = { method: 'POST' as const, url: '/api/connectors/instances', payload };
    const headers = { ...web, 'x-csrf-token': 'csrf' };
    expect((await app.inject({ ...req, headers: web })).statusCode).toBe(403);
    expect(
      (await app.inject({ ...req, headers: { ...headers, origin: 'https://other.test' } }))
        .statusCode
    ).toBe(403);
    const malformed = await app.inject({
      ...req,
      headers,
      payload: { ...payload, id: 'provided' }
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.body).not.toContain('private');
    expect(configuration.create).not.toHaveBeenCalled();
    configuration.create.mockRejectedValueOnce(new Error('CONNECTOR_ALREADY_CONFIGURED'));
    expect((await app.inject({ ...req, headers })).statusCode).toBe(409);
    expect(configuration.create).toHaveBeenCalledWith(7, {
      ...payload,
      ownership: { ownerType: 'PERSONAL', ownerUserId: 7 }
    });
  });
  it('does not treat inherited mode as ON or let the body override the target', async () => {
    const { app, configuration } = fixture();
    const req = {
      method: 'PUT' as const,
      url: '/api/connectors/nodes/node/workspaces/work/overrides/instance',
      headers: { ...web, 'x-csrf-token': 'csrf' },
      payload: { mode: 'INHERIT', expectedRevision: null }
    };
    expect((await app.inject(req)).statusCode).toBe(200);
    expect(configuration.putOverride).toHaveBeenCalledWith(
      7,
      'instance',
      { nodeId: 'node', workspaceId: 'work' },
      req.payload
    );
  });
  it('requires an exact hash and compatible runtime for readiness', () => {
    const cap = { connectors: { apiVersion: 1, packages: [descriptor] } };
    expect(connectorPackageStatus(descriptor, undefined).syncStatus).toBe('OFFLINE');
    expect(connectorPackageStatus(descriptor, {}).syncStatus).toBe('INCOMPATIBLE');
    const previous = { ...descriptor, version: '0.9.0' };
    expect(
      connectorPackageStatus(descriptor, { connectors: { apiVersion: 1, packages: [previous] } })
    ).toEqual({
      syncStatus: 'READY',
      installedVersion: previous.version,
      targetVersion: descriptor.version
    });
    expect(
      connectorPackageStatus(descriptor, {
        connectors: {
          apiVersion: 1,
          packages: [previous],
          failures: [{ id: descriptor.id, code: 'SYNC_FAILED' }]
        }
      })
    ).toEqual({
      syncStatus: 'FAILED',
      installedVersion: previous.version,
      targetVersion: descriptor.version
    });
    expect(connectorPackageStatus(descriptor, cap).syncStatus).toBe('READY');
    expect(
      connectorPackageStatus(descriptor, { connectors: { apiVersion: 1, packages: [] } }).syncStatus
    ).toBe('PENDING');
    expect(
      connectorPackageStatus(descriptor, {
        connectors: { apiVersion: 1, packages: [{ ...descriptor, contentHash: 'b'.repeat(64) }] }
      }).syncStatus
    ).toBe('PENDING');
  });
});

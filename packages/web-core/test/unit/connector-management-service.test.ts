import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { connectorManifestSchema } from '@myagentroam/protocol';
import { createConnectorManagementService } from '../../src/service/connector-management-service.js';
type Request = <T>(path: string, init?: RequestInit) => Promise<T>;

const template = {
  id: 'imagegen',
  name: 'ImageGen',
  version: '1.0.0',
  configVersion: 1,
  scenes: ['RUN', 'PLAN', 'HOSTED'],
  capabilities: ['SKILL', 'TOOL']
} as const;
const instance = {
  id: 'connector-1',
  packageId: 'imagegen',
  configVersion: 1,
  ownership: { ownerType: 'PERSONAL', ownerUserId: 4 },
  revision: 2,
  enabled: true,
  defaultEnabled: false,
  config: { provider: 'OPENAI', authType: 'API_KEY' },
  configured: { apiKey: true }
} as const;
const override = {
  instanceId: 'connector-1',
  packageId: 'imagegen',
  ownership: instance.ownership,
  enabled: true,
  mode: 'INHERIT',
  effectiveEnabled: false,
  source: 'DEFAULT',
  revision: null,
  syncStatus: 'READY',
  targetVersion: '1.0.0',
  installedVersion: '1.0.0'
} as const;

describe('Connector management service', () => {
  it('accepts the real ImageGen manifest and exposes the declared oneOf schema', () => {
    const raw = JSON.parse(
      readFileSync(
        new URL('../../../connectors/src/imagegen/connector.json', import.meta.url),
        'utf8'
      )
    );
    const manifest = connectorManifestSchema.parse(raw);

    expect(manifest.id).toBe('imagegen');
    expect(manifest.configSchema?.oneOf).toHaveLength(2);
    expect(
      manifest.configSchema?.oneOf?.map((branch) => branch.properties.authType?.const)
    ).toEqual(['API_KEY', 'CODEX_OAUTH']);
  });

  it('reads typed catalog and instance envelopes from the connector API', async () => {
    const request = vi.fn(
      async <T>(path: string): Promise<T> =>
        (path.endsWith('/catalog') ? { catalog: [template] } : { instances: [instance] }) as T
    );
    const service = createConnectorManagementService(request as unknown as Request);

    await expect(service.catalog()).resolves.toEqual([template]);
    await expect(service.instances()).resolves.toEqual([instance]);
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      '/api/connectors/catalog',
      '/api/connectors/instances'
    ]);
  });

  it('loads proxies only for the requested editor revision without caching or returning unexpected fields', async () => {
    const details = { revision: 2, proxies: { outbound: 'socks5://proxy.test:1080' } };
    const request = vi
      .fn()
      .mockResolvedValueOnce(details)
      .mockResolvedValueOnce({ ...details, apiKey: 'sentinel' });
    const service = createConnectorManagementService(request);
    await expect(service.connectionDetails('a/b')).resolves.toEqual(details);
    expect(request).toHaveBeenCalledWith('/api/connectors/instances/a%2Fb/connection', {
      cache: 'no-store'
    });
    await expect(service.connectionDetails('a/b')).rejects.toThrow('CONNECTOR_RESPONSE_INVALID');
  });

  it('sends revisioned instance mutations and never places secrets in a read request', async () => {
    const request = vi.fn(async <T>(_path: string, init?: RequestInit): Promise<T> => {
      if (init?.method === 'POST' || init?.method === 'PATCH') return { instance } as T;
      if (init?.method === 'DELETE') return { ok: true } as T;
      return { socks5Url: null } as T;
    });
    const service = createConnectorManagementService(request as unknown as Request);
    const create = {
      packageId: 'imagegen',
      configVersion: 1,
      ownership: instance.ownership,
      enabled: true,
      defaultEnabled: false,
      config: { provider: 'OPENAI', authType: 'API_KEY', apiKey: 'secret-only-on-write' }
    } as const;

    await expect(service.create(create)).resolves.toEqual(instance);
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual(create);
    await service.update('connector-1', {
      expectedRevision: 2,
      configVersion: 1,
      enabled: false
    });
    expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toEqual({
      expectedRevision: 2,
      configVersion: 1,
      enabled: false
    });
    await service.remove('connector-1', 3);
    expect(request.mock.calls[2]).toEqual([
      '/api/connectors/instances/connector-1',
      { method: 'DELETE', body: JSON.stringify({ expectedRevision: 3 }) }
    ]);
  });

  it('preserves null revision for inherited overrides and encodes target identifiers', async () => {
    const request = vi.fn(async <T>(_path: string): Promise<T> => ({ overrides: [override] }) as T);
    const service = createConnectorManagementService(request as unknown as Request);
    const target = { nodeId: 'node/1', workspaceId: 'workspace ?' };

    await expect(service.overrides(target)).resolves.toEqual([override]);
    expect(request.mock.calls[0]?.[0]).toBe(
      '/api/connectors/nodes/node%2F1/workspaces/workspace%20%3F/overrides'
    );

    request.mockImplementationOnce(async <T>(): Promise<T> => ({ override }) as T);
    await expect(
      service.setOverride(target, 'connector/1', { mode: 'INHERIT', expectedRevision: null })
    ).resolves.toEqual(override);
    expect(request.mock.calls[1]).toEqual([
      '/api/connectors/nodes/node%2F1/workspaces/workspace%20%3F/overrides/connector%2F1',
      { method: 'PUT', body: JSON.stringify({ mode: 'INHERIT', expectedRevision: null }) }
    ]);
  });

  it('rejects malformed response envelopes and schema violations', async () => {
    const request = vi.fn(
      async <T>(): Promise<T> => ({ catalog: [{ ...template, capabilities: ['UNKNOWN'] }] }) as T
    );
    const service = createConnectorManagementService(request as unknown as Request);

    await expect(service.catalog()).rejects.toThrow();
    request.mockImplementationOnce(async <T>(): Promise<T> => ({ instances: null }) as T);
    await expect(service.instances()).rejects.toThrow();
  });
});

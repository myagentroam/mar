import { describe, expect, it, vi } from 'vitest';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { createServer } from 'node:net';
import { startSocks5Proxy } from '../support/socks5-proxy.js';
import { NetworkProxyService } from '../../src/network-proxy-service.js';

function fixture() {
  const row = {
    id: 'p1',
    owner_type: 'PERSONAL',
    owner_user_id: 7,
    name: 'West',
    enabled: 1,
    revision: 4,
    socks5_url: 'socks5://user:secret@proxy.test:1080',
    created_at: 3,
    updated_at: 4
  };
  const items = [
    { proxy_id: 'p1', kind: 'MODEL', id: 'm', name: 'M', owner_type: 'PERSONAL', owner_user_id: 7 },
    {
      proxy_id: 'p1',
      kind: 'CONNECTOR',
      id: 'c',
      name: 'Hidden instance',
      owner_type: 'PERSONAL',
      owner_user_id: 8
    }
  ];
  const state = { exists: true, canUse: true, canManage: true };
  const execute = vi.fn(async (sql: string) => {
    if (sql.includes('proxy_references'))
      return sql.includes('COUNT(*)') ? [[{ proxy_id: 'p1', total: 2 }]] : [items];
    if (sql.startsWith('DELETE FROM network_proxies')) {
      state.exists = false;
      return [{}];
    }
    if (sql.includes('FROM network_proxies')) return [state.exists ? [row] : []];
    throw new Error('Unexpected query');
  });
  const connection = {
    execute,
    beginTransaction: vi.fn(),
    commit: vi.fn(),
    rollback: vi.fn(),
    release: vi.fn()
  };
  const database = {
    raw: { execute, getConnection: async () => connection } as unknown as Pool,
    audit: vi.fn()
  };
  const access = {
    referenceVisibility: async () => (owner: import('@myagentroam/protocol').ResourceOwnership) =>
      owner.ownerType === 'PERSONAL' && owner.ownerUserId === 7,
    canManageNetworkProxy: async () => state.canManage,
    canUseNetworkProxy: async () => state.canUse,
    canBindOrganizationProxy: async () => false,
    listNetworkProxyAccess: async () => new Set(['p1']),
    assertOwnershipSelection: vi.fn(),
    lockOwnership: vi.fn(),
    cleanupNetworkProxyResources: vi.fn()
  };
  const service = new NetworkProxyService(database, access);
  return { state, row, service, database, access, connection };
}

describe('network proxy resources', () => {
  it('resolves at each admission without exposing credentials in management projections', async () => {
    const { service, row, state } = fixture();
    expect(await service.resolve(7, 'p1')).toBe(row.socks5_url);
    row.socks5_url = 'socks5://new.test:1080';
    expect(await service.resolve(7, 'p1')).toBe(row.socks5_url);
    expect(await service.describe(7, 'p1')).toEqual({
      id: 'p1',
      name: 'West',
      status: 'AVAILABLE'
    });
    expect(await service.list(7)).toEqual([
      {
        id: 'p1',
        name: 'West',
        ownership: { ownerType: 'PERSONAL', ownerUserId: 7 },
        revision: 4,
        enabled: true,
        createdAt: 3,
        updatedAt: 4
      }
    ]);
    row.enabled = 0;
    await expect(service.resolve(7, 'p1')).rejects.toThrow('NETWORK_PROXY_DISABLED');
    state.canUse = false;
    expect(await service.describe(7, 'p1')).toEqual({ id: 'p1', status: 'ACCESS_DENIED' });
    await expect(service.resolve(7, 'p1')).rejects.toThrow('NETWORK_PROXY_ACCESS_DENIED');
  });
  it('rejects unusable stored addresses before handing them to a runtime', async () => {
    const { service, row } = fixture();
    for (const value of ['', 'http://invalid.test:8080']) {
      row.socks5_url = value;
      await expect(service.resolve(7, 'p1')).rejects.toThrow(/^NETWORK_PROXY_INVALID$/);
      await expect(service.test(7, { id: 'p1' })).rejects.toThrow(/^NETWORK_PROXY_INVALID$/);
    }
  });
  it('probes the fixed destination via authenticated SOCKS5 and hides transport errors', async () => {
    const origin = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
    const address = origin.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    try {
      const proxy = await startSocks5Proxy({
        targetPort: address.port,
        username: 'test',
        password: 'fixture'
      });
      try {
        const { service, row } = fixture();
        row.socks5_url = proxy.url;
        await expect(service.test(7, { id: 'p1' })).rejects.toThrow(/^NETWORK_PROXY_TEST_FAILED$/);
        expect(proxy.destinations).toContainEqual({ host: 'example.com', port: 443 });
        expect(proxy.authentications).toContainEqual({ username: 'test', password: 'fixture' });
      } finally {
        await proxy.close();
      }
    } finally {
      await new Promise<void>((resolve) => origin.close(() => resolve()));
    }
  });
  it('locks new bindings, rejects personal-to-organization sharing and hides guessed ids', async () => {
    const { service, state, connection } = fixture();
    const bind = () =>
      service.assertBinding(
        7,
        'p1',
        { ownerType: 'ORGANIZATION', ownerOrganizationId: 2 },
        connection as unknown as PoolConnection
      );
    await expect(bind()).rejects.toThrow('NETWORK_PROXY_ACCESS_DENIED');
    state.exists = false;
    await expect(bind()).rejects.toThrow('NETWORK_PROXY_ACCESS_DENIED');
  });
  it('requires fresh confirmation, cleans grants and leaves dangling references intact', async () => {
    const { service, access, database, connection } = fixture();
    const impact = await service.references(7, 'p1');
    expect(impact).toEqual({
      referenceCount: 2,
      items: [
        { type: 'MODEL', id: 'm', name: 'M', ownership: { ownerType: 'PERSONAL', ownerUserId: 7 } },
        { type: 'CONNECTOR' }
      ]
    });
    await expect(service.remove(7, 'p1', { revision: 4, referenceCount: 1 })).rejects.toThrow(
      'NETWORK_PROXY_REFERENCE_CHANGED'
    );
    expect(connection.rollback).toHaveBeenCalledOnce();
    expect(access.cleanupNetworkProxyResources).not.toHaveBeenCalled();
    await service.remove(7, 'p1', { revision: 4, referenceCount: 2 });
    expect(access.cleanupNetworkProxyResources).toHaveBeenCalledWith(connection, 'p1');
    expect(connection.commit).toHaveBeenCalledOnce();
    expect(JSON.stringify(database.audit.mock.calls)).not.toContain('secret');
    expect(await service.describe(7, 'p1')).toEqual({ id: 'p1', status: 'DELETED' });
    await expect(service.resolve(7, 'p1')).rejects.toThrow('NETWORK_PROXY_DELETED');
  });
});

import { describe, expect, it, vi } from 'vitest';
import {
  createNetworkProxy,
  deleteNetworkProxy,
  getNetworkProxyImpact,
  listNetworkProxyOptions,
  listNetworkProxies,
  testNetworkProxy,
  updateNetworkProxy
} from '../../src/service/network-proxy-service.js';

type Request = <T>(path: string, init?: RequestInit) => Promise<T>;

const option = {
  id: 'proxy-1',
  name: 'Office egress',
  ownership: { ownerType: 'PERSONAL', ownerUserId: 4 }
} as const;
const summary = {
  ...option,
  enabled: true,
  revision: 3,
  createdAt: 100,
  updatedAt: 200
} as const;
const impact = {
  referenceCount: 2,
  items: [
    {
      type: 'MODEL',
      id: 'model-1',
      name: 'Assistant',
      ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 8 }
    },
    { type: 'CONNECTOR', id: 'connector-1', name: 'ImageGen' }
  ]
} as const;

describe('Network proxy service', () => {
  it('reads options for the default personal scope without adding a query', async () => {
    const request = vi.fn(
      async <T>(_path: string, _init?: RequestInit): Promise<T> => ({ items: [option] }) as T
    );

    await expect(listNetworkProxyOptions(request as Request)).resolves.toEqual([option]);
    expect(request).toHaveBeenCalledWith('/api/network-proxies/options', { cache: 'no-store' });
  });

  it('encodes the selected ownership as the exact options query', async () => {
    const request = vi.fn(
      async <T>(_path: string, _init?: RequestInit): Promise<T> => ({ items: [option] }) as T
    );

    await listNetworkProxyOptions(request as Request, {
      ownerType: 'PERSONAL',
      ownerUserId: 42
    });
    await listNetworkProxyOptions(request as Request, {
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: 9
    });

    expect(request.mock.calls.map(([path]) => path)).toEqual([
      '/api/network-proxies/options?ownerType=PERSONAL&ownerUserId=42',
      '/api/network-proxies/options?ownerType=ORGANIZATION&ownerOrganizationId=9'
    ]);
  });

  it('parses list and impact projections and rejects malformed responses', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ items: [summary] })
      .mockResolvedValueOnce(impact)
      .mockResolvedValueOnce({ items: [{ ...option, unexpectedSecret: 'must-not-project' }] });

    await expect(listNetworkProxies(request as Request)).resolves.toEqual([summary]);
    await expect(getNetworkProxyImpact(request as Request, 'proxy/1')).resolves.toEqual(impact);
    expect(request.mock.calls[1]?.[0]).toBe('/api/network-proxies/proxy%2F1/references');
    await expect(listNetworkProxyOptions(request as Request)).rejects.toThrow(
      'NETWORK_PROXY_RESPONSE_INVALID'
    );
  });

  it('sends create and revisioned update bodies without inventing an ownership patch', async () => {
    const request = vi.fn(
      async <T>(_path: string, _init?: RequestInit): Promise<T> => summary as T
    );
    const create = {
      name: 'Office egress',
      ownership: { ownerType: 'PERSONAL', ownerUserId: 4 },
      socks5Url: 'socks5://user:secret@proxy.example:1080',
      enabled: true
    } as const;

    await expect(createNetworkProxy(request as Request, create)).resolves.toEqual(summary);
    await updateNetworkProxy(request as Request, 'proxy/1', {
      revision: 3,
      name: 'Office egress',
      enabled: false
    });

    expect(request.mock.calls[0]).toEqual([
      '/api/network-proxies',
      { method: 'POST', body: JSON.stringify(create) }
    ]);
    expect(request.mock.calls[1]).toEqual([
      '/api/network-proxies/proxy%2F1',
      {
        method: 'PATCH',
        body: JSON.stringify({ revision: 3, name: 'Office egress', enabled: false })
      }
    ]);
  });

  it('includes a replacement URL only when requested and deletes against the current impact count', async () => {
    const request = vi.fn(
      async <T>(_path: string, _init?: RequestInit): Promise<T> => summary as T
    );

    await updateNetworkProxy(request as Request, 'proxy-1', {
      revision: 3,
      name: 'Office egress',
      enabled: true,
      socks5Url: 'socks5://proxy.example:1080'
    });
    await deleteNetworkProxy(request as Request, 'proxy-1', 4, 2);

    expect(request.mock.calls[0]?.[1]?.body).toBe(
      JSON.stringify({
        revision: 3,
        name: 'Office egress',
        enabled: true,
        socks5Url: 'socks5://proxy.example:1080'
      })
    );
    expect(request.mock.calls[1]).toEqual([
      '/api/network-proxies/proxy-1',
      { method: 'DELETE', body: JSON.stringify({ revision: 4, referenceCount: 2 }) }
    ]);
  });

  it('tests an existing entry by ID or an unsaved URL and validates duration', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ durationMs: 12 })
      .mockResolvedValueOnce({ durationMs: -1 });

    await expect(testNetworkProxy(request as Request, { id: 'proxy/1' })).resolves.toEqual({
      durationMs: 12
    });
    expect(request.mock.calls[0]).toEqual([
      '/api/network-proxies/test',
      { method: 'POST', body: JSON.stringify({ id: 'proxy/1' }) }
    ]);
    await expect(
      testNetworkProxy(request as Request, { socks5Url: 'socks5://proxy:1080' })
    ).rejects.toThrow('NETWORK_PROXY_RESPONSE_INVALID');
  });
});

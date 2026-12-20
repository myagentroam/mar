import {
  networkProxyImpactSchema,
  networkProxyListSchema,
  networkProxyOptionsSchema,
  networkProxySummarySchema,
  networkProxyTestResultSchema,
  type NetworkProxyCreateInput,
  type NetworkProxyImpact,
  type NetworkProxyOption,
  type NetworkProxySummary,
  type NetworkProxyTestInput,
  type NetworkProxyUpdateInput,
  type ResourceOwnership
} from '@myagentroam/protocol';

type Request = <T>(path: string, init?: RequestInit) => Promise<T>;

function parseResponse<T>(value: unknown, schema: { parse(input: unknown): T }): T {
  try {
    return schema.parse(value);
  } catch {
    throw new Error('NETWORK_PROXY_RESPONSE_INVALID');
  }
}

function resourceQuery(ownership?: ResourceOwnership): string {
  if (ownership === undefined) return '';
  const query = new URLSearchParams({ ownerType: ownership.ownerType });
  if (ownership.ownerType === 'PERSONAL') query.set('ownerUserId', String(ownership.ownerUserId));
  else query.set('ownerOrganizationId', String(ownership.ownerOrganizationId));
  return `?${query}`;
}

/** Reads and mutates proxy configuration without ever receiving a stored SOCKS5 URL. */
export function listNetworkProxyOptions(
  request: Request,
  ownership?: ResourceOwnership
): Promise<NetworkProxyOption[]> {
  return request<unknown>(`/api/network-proxies/options${resourceQuery(ownership)}`, {
    cache: 'no-store'
  }).then((response) => parseResponse(response, networkProxyOptionsSchema).items);
}

export async function listNetworkProxies(request: Request): Promise<NetworkProxySummary[]> {
  const response = await request<unknown>('/api/network-proxies', { cache: 'no-store' });
  return parseResponse(response, networkProxyListSchema).items;
}

export async function createNetworkProxy(
  request: Request,
  input: NetworkProxyCreateInput
): Promise<NetworkProxySummary> {
  const response = await request<unknown>('/api/network-proxies', {
    method: 'POST',
    body: JSON.stringify(input)
  });
  return parseResponse(response, networkProxySummarySchema);
}

export async function updateNetworkProxy(
  request: Request,
  id: string,
  input: NetworkProxyUpdateInput
): Promise<NetworkProxySummary> {
  const response = await request<unknown>(`/api/network-proxies/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input)
  });
  return parseResponse(response, networkProxySummarySchema);
}

export async function getNetworkProxyImpact(
  request: Request,
  id: string
): Promise<NetworkProxyImpact> {
  const response = await request<unknown>(
    `/api/network-proxies/${encodeURIComponent(id)}/references`,
    { cache: 'no-store' }
  );
  return parseResponse(response, networkProxyImpactSchema);
}

export async function deleteNetworkProxy(
  request: Request,
  id: string,
  revision: number,
  referenceCount: number
): Promise<void> {
  await request(`/api/network-proxies/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    body: JSON.stringify({ revision, referenceCount })
  });
}

export async function testNetworkProxy(
  request: Request,
  input: NetworkProxyTestInput
): Promise<{ readonly durationMs: number }> {
  const response = await request<unknown>('/api/network-proxies/test', {
    method: 'POST',
    body: JSON.stringify(input)
  });
  return parseResponse(response, networkProxyTestResultSchema);
}

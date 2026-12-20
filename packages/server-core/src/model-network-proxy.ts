import type { MarAgentStoredModelConfiguration } from '@myagentroam/protocol';

/** Replace a persisted proxy reference with its user-authorized URL for one runtime snapshot. */
function projectResolvedModelNetworkProxy(
  model: MarAgentStoredModelConfiguration,
  socks5Url: string
): MarAgentStoredModelConfiguration {
  const { networkProxyId: _networkProxyId, ...configuration } = model;
  return { ...configuration, socks5Url };
}

function isNetworkProxyUnavailable(error: unknown): boolean {
  return (
    error instanceof Error &&
    [
      'NETWORK_PROXY_DELETED',
      'NETWORK_PROXY_DISABLED',
      'NETWORK_PROXY_ACCESS_DENIED',
      'NETWORK_PROXY_INVALID'
    ].includes(error.message)
  );
}

/** Unavailable optional entries cannot block an unrelated explicitly selected model. */
export async function resolveModelProxies(
  source: { resolveNetworkProxy?: (userId: number, id: string) => Promise<string> },
  userId: number,
  models: readonly MarAgentStoredModelConfiguration[],
  required?: MarAgentStoredModelConfiguration
) {
  const resolved: MarAgentStoredModelConfiguration[] = [];
  const urls = new Map<string, Promise<string>>();
  for (const model of models) {
    const id = model.networkProxyId;
    if (!id) {
      resolved.push(model);
      continue;
    }
    if (!source.resolveNetworkProxy) throw new Error('NETWORK_PROXY_INVALID');
    try {
      const url = urls.get(id) ?? source.resolveNetworkProxy(userId, id);
      urls.set(id, url);
      resolved.push(projectResolvedModelNetworkProxy(model, await url));
    } catch (error) {
      if (model.id === required?.id || !isNetworkProxyUnavailable(error)) throw error;
    }
  }
  return {
    models: resolved,
    requiredModel: required && resolved.find((model) => model.id === required.id)
  };
}

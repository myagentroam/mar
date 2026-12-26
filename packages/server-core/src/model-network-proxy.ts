import type { MarAgentStoredModelConfiguration, ResourceOwnership } from '@myagentroam/protocol';

/** Server-only scope from the persisted model row, never from a caller or the Node protocol. */
type ResolvedModel = MarAgentStoredModelConfiguration & { readonly hostedPersonal?: true };
export type StoredModel = ResolvedModel & {
  readonly proxyOrganizationId?: number;
};

export interface ModelProxySource {
  resolveNetworkProxy?(owner: ResourceOwnership, id: string): Promise<string>;
}

/** Consume the binding without exposing the proxy identifier or its scope to the Node. */
function projectResolvedModelNetworkProxy(model: StoredModel, socks5Url: string): ResolvedModel {
  const {
    networkProxyId: _networkProxyId,
    proxyOrganizationId: _organization,
    ...configuration
  } = model;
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
  source: ModelProxySource,
  userId: number,
  models: readonly StoredModel[],
  required?: MarAgentStoredModelConfiguration
) {
  const resolved: ResolvedModel[] = [];
  // A shared proxy may be valid for one model owner and forbidden for another.
  const urls = new Map<string, Promise<string>>();
  for (const model of models) {
    const id = model.networkProxyId;
    if (!id) {
      resolved.push(model);
      continue;
    }
    try {
      if (!source.resolveNetworkProxy) throw new Error('NETWORK_PROXY_INVALID');
      const organization = model.proxyOrganizationId;
      const key = organization === undefined ? 'user:' + id : 'org:' + organization + ':' + id;
      const url =
        urls.get(key) ??
        source.resolveNetworkProxy(
          organization === undefined
            ? { ownerType: 'PERSONAL', ownerUserId: userId }
            : { ownerType: 'ORGANIZATION', ownerOrganizationId: organization },
          id
        );
      urls.set(key, url);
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

import type { CredentialRecord } from './credential-document.js';
import { sameOwnership } from './credential-provider-values.js';

type NetworkBinding = Pick<CredentialRecord, 'ownership' | 'networkProxyId' | 'proxy'>;

/** Per-operation proxy binding; resolved URLs are never written to the credential document. */
export interface CredentialNetworkContext extends Readonly<NetworkBinding> {
  readonly socks5Url?: string;
}

export function sameNetworkBinding(left: NetworkBinding, right: NetworkBinding): boolean {
  return (
    sameOwnership(left.ownership, right.ownership) &&
    left.networkProxyId === right.networkProxyId &&
    left.proxy === right.proxy
  );
}

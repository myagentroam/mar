import type { NetworkProxyReference } from '@myagentroam/protocol';

export type NetworkProxySelection =
  | { readonly kind: 'DIRECT' }
  | { readonly kind: 'INLINE'; readonly socks5Url: string }
  | { readonly kind: 'RESOURCE'; readonly reference: NetworkProxyReference };

export function networkProxySelectionFrom(input: {
  readonly socks5Url?: string | null | undefined;
  readonly networkProxy?: NetworkProxyReference | undefined;
}): NetworkProxySelection {
  if (input.networkProxy !== undefined) return { kind: 'RESOURCE', reference: input.networkProxy };
  if (input.socks5Url) return { kind: 'INLINE', socks5Url: input.socks5Url };
  return { kind: 'DIRECT' };
}

export function proxyUpdate(selection: NetworkProxySelection) {
  return {
    socks5Url: selection.kind === 'INLINE' ? selection.socks5Url.trim() || null : null,
    networkProxyId: selection.kind === 'RESOURCE' ? selection.reference.id : null
  };
}

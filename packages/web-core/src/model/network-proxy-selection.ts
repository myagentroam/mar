import { modelSocks5UrlSchema, type NetworkProxyReference } from '@myagentroam/protocol';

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

export function proxySelectionError(selection: NetworkProxySelection) {
  if (selection.kind === 'RESOURCE' && !selection.reference.id)
    return 'networkProxyManagement.pick';
  if (selection.kind !== 'INLINE') return;
  if (!selection.socks5Url.trim()) return 'networkProxyManagement.socks5UrlRequired';
  if (!modelSocks5UrlSchema.safeParse(selection.socks5Url).success)
    return 'marAgentModels.codexProxyInvalid';
}

export function proxyUpdate(selection: NetworkProxySelection) {
  return {
    socks5Url: selection.kind === 'INLINE' ? selection.socks5Url.trim() : null,
    networkProxyId: selection.kind === 'RESOURCE' ? selection.reference.id : null
  };
}

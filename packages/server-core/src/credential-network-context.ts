/** Per-operation proxy binding; resolved URLs are never written to the credential document. */
export interface CredentialNetworkContext {
  readonly networkProxyId?: string;
  readonly proxy: string | null;
  readonly socks5Url?: string;
}

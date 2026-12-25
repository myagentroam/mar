import type { CodexModelCatalog } from '@myagentroam/protocol';
import { normalizeCatalog, normalizeChatgptCatalog } from './codex-catalog-adapter.js';
import type { CredentialRecord } from './credential-document.js';
import { sameNetworkBinding, type CredentialNetworkContext } from './credential-network-context.js';
import { safeJson } from './credential-provider-values.js';
import { assertXaiResponse, normalizeXaiCatalog } from './xai-oauth-provider.js';

/** Owns deduplication and freshness of credential-backed catalog reads. */
export class CredentialCatalogService {
  readonly #flights = new Map<
    string,
    { context: CredentialNetworkContext; promise: Promise<CodexModelCatalog> }
  >();

  constructor(
    private readonly input: {
      readonly resolve: (
        id: string,
        force: boolean,
        context: CredentialNetworkContext
      ) => Promise<CredentialRecord>;
      readonly response: (
        credential: CredentialRecord,
        context: CredentialNetworkContext
      ) => Promise<Response>;
      readonly markReauthentication: (id: string, credential: CredentialRecord) => Promise<boolean>;
      readonly accept: (id: string, credential: CredentialRecord) => Promise<boolean>;
      readonly now: () => number;
    }
  ) {}

  load(id: string, context: CredentialNetworkContext): Promise<CodexModelCatalog> {
    const existing = this.#flights.get(id);
    // A resource can rotate without changing either ID. Never join a read on its old route.
    if (
      existing &&
      sameNetworkBinding(existing.context, context) &&
      existing.context.socks5Url === context.socks5Url
    )
      return existing.promise;
    const flight = this.#load(id, context).finally(() => {
      if (this.#flights.get(id)?.promise === flight) this.#flights.delete(id);
    });
    this.#flights.set(id, { context, promise: flight });
    return flight;
  }

  async #load(id: string, context: CredentialNetworkContext): Promise<CodexModelCatalog> {
    for (let freshnessAttempt = 0; freshnessAttempt < 2; freshnessAttempt++) {
      let credential = await this.input.resolve(id, false, context);
      let response = await this.input.response(credential, context);
      if (response.status === 401) {
        credential = await this.input.resolve(id, true, context);
        response = await this.input.response(credential, context);
      }
      if (response.status === 401) {
        if (!(await this.input.markReauthentication(id, credential))) continue;
        throw new Error('CODEX_CREDENTIAL_REAUTH_REQUIRED');
      }
      if (credential.type === 'XAI_OAUTH') assertXaiResponse(response, 'XAI_CATALOG_LOAD_FAILED');
      if (!response.ok) throw new Error('CODEX_CATALOG_LOAD_FAILED');
      const catalog =
        credential.type === 'XAI_OAUTH'
          ? normalizeXaiCatalog(await safeJson(response), this.input.now())
          : credential.type === 'CHATGPT_OAUTH'
            ? normalizeChatgptCatalog(await safeJson(response), this.input.now())
            : normalizeCatalog(await safeJson(response), this.input.now());
      if (await this.input.accept(id, credential)) return catalog;
    }
    throw new Error('CODEX_CATALOG_LOAD_FAILED');
  }
}

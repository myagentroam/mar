import { codexConnectorReferences } from './connector-credential-references.js';
import { emitAudit, resourceAuditEvent, type AuditObserver, type AuditEvent } from './audit.js';
import { CodexDeviceLoginService, type CodexDeviceCommit } from './codex-device-login-service.js';
import {
  MaintenanceOwnerUnavailable,
  CredentialRefreshCoordinator,
  REFRESH_WINDOW_MS,
  REFRESH_FALLBACK_MS,
  AUTHORIZATION_CHECK_MS,
  type ResolveReason,
  type BackgroundResolveReason,
  type CodexCredentialMaintenanceResult
} from './credential-refresh-coordinator.js';
export type { CodexCredentialMaintenanceResult } from './credential-refresh-coordinator.js';
import { CredentialCatalogService } from './credential-catalog-service.js';
import { sameNetworkBinding, type CredentialNetworkContext } from './credential-network-context.js';
import { XaiLoginService } from './xai-login-service.js';
import { ChatgptLoginService, type ChatgptNodeRequest } from './chatgpt-login-service.js';
import type { CredentialLoginActor as LoginActor } from './credential-login-contracts.js';
import {
  XaiOAuthProvider,
  XaiOAuthError,
  xaiTokenFields,
  scopes as xaiScopes,
  normalizeXaiUsage,
  assertXaiResponse
} from './xai-oauth-provider.js';
import {
  CODEX_MAX_CREDENTIALS as MAX_CREDENTIALS,
  credentialRecordSchema,
  credentialOwnershipKey,
  normalizeCredentialName as normalizeName,
  isValidSocks5Url,
  type CredentialRecord,
  type CredentialTransaction,
  type CredentialDocument,
  type CredentialDocumentAccess
} from './credential-document.js';
import { randomUUID } from 'node:crypto';
import { normalizeCatalog } from './codex-catalog-adapter.js';
import {
  asRecord,
  asOptionalRecord,
  requiredString,
  optionalString,
  safeJson,
  sameOwnership
} from './credential-provider-values.js';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { Socks5ProxyAgent, type Dispatcher } from 'undici';
import { z } from 'zod';
import type { ResourceOwnership } from '@myagentroam/protocol';
import {
  CHATGPT_RESOURCE,
  XAI_SUBSCRIPTION_BASE_URL,
  CHATGPT_TOKEN_ENDPOINT,
  CHATGPT_JWKS_ENDPOINT,
  CHATGPT_REVOKE_ENDPOINT,
  CHATGPT_PLAN_SCOPE,
  modelSocks5UrlSchema,
  networkProxyIdSchema,
  chatgptTokenResponseSchema,
  verifyChatgptIdentity,
  codexCredentialDetailsSchema,
  codexCredentialSummarySchema,
  codexCredentialUsageSchema,
  codexUsageProfileSchema,
  runnerUsageSchema,
  type CodexCredentialDetails,
  type CodexCredentialOwnership,
  type CodexCredentialSummary,
  type CodexCredentialUsage,
  type CodexLoginAttempt,
  type CodexModelCatalog,
  type ResolvedRuntimeCredential,
  type RunnerUsage,
  type RunnerUsageWindow
} from '@myagentroam/protocol';
import type { CredentialScopePolicy } from './credential-scope-policy.js';
import type { NetworkProxyResolver } from './network-proxy-service.js';

export const CODEX_CREDENTIAL_MAINTENANCE_INTERVAL_MS = 60_000;
const ORIGINATOR = 'myagentroam';
const DEFAULT_AUTH_ISSUER = 'https://auth.openai.com';
const DEFAULT_CODEX_BASE_URL = 'https://chatgpt.com/backend-api/codex';
const DEFAULT_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CODEX_CATALOG_CLIENT_VERSION = '99.99.99';
const USAGE_RESPONSE_MAX_BYTES = 256 * 1024;
const RESPONSE_BODY_LIMIT_EXCEEDED = 'CODEX_RESPONSE_BODY_LIMIT_EXCEEDED';
const PERMANENT_REFRESH_CODES = new Set([
  'invalid_grant',
  'refresh_token_expired',
  'refresh_token_reused',
  'refresh_token_invalidated'
]);

const credentialOwnershipInputSchema = z.discriminatedUnion('ownerType', [
  z
    .object({
      ownerType: z.literal('PERSONAL'),
      ownerUserId: z.number().refine(Number.isInteger).positive().optional()
    })
    .strict(),
  z
    .object({
      ownerType: z.literal('ORGANIZATION'),
      ownerOrganizationId: z.number().refine(Number.isInteger).positive()
    })
    .strict()
]);
const loginDraftObjectSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    ownership: credentialOwnershipInputSchema,
    socks5Url: modelSocks5UrlSchema.nullable().optional(),
    networkProxyId: networkProxyIdSchema.nullable().optional(),
    targetCredentialId: z.string().trim().min(1).max(128).optional()
  })
  .strict();
type CredentialProxyInput = Pick<
  z.infer<typeof loginDraftObjectSchema>,
  'networkProxyId' | 'socks5Url'
>;
function singleProxySource(input: CredentialProxyInput) {
  return !(input.networkProxyId && input.socks5Url);
}
const loginDraftSchema = loginDraftObjectSchema.refine(singleProxySource);
const credentialUpdateSchema = loginDraftObjectSchema
  .omit({ targetCredentialId: true })
  .partial()
  .refine(singleProxySource);

// Older clients only know the inline field. Preserve a resource binding until explicitly replaced.
function credentialProxySelection(input: CredentialProxyInput, current?: CredentialRecord) {
  return {
    networkProxyId:
      input.networkProxyId === undefined && !input.socks5Url
        ? current?.networkProxyId
        : (input.networkProxyId ?? undefined),
    proxy:
      input.socks5Url === undefined && !input.networkProxyId
        ? (current?.proxy ?? null)
        : (input.socks5Url ?? null)
  };
}

interface ConditionalCredentialMutation {
  readonly credential: CredentialRecord;
  readonly applied: boolean;
}

export interface CodexCredentialServiceOptions {
  readonly scopePolicy: CredentialScopePolicy;
  readonly documentStore: CredentialDocumentAccess;
  readonly networkProxies?: NetworkProxyResolver;
  readonly chatgptNodeRequest?: ChatgptNodeRequest;
  readonly request?: typeof fetch;
  readonly now?: () => number;
  readonly id?: () => string;
  readonly authIssuer?: string;
  readonly codexBaseUrl?: string;
  readonly clientId?: string | undefined;
  readonly projectVersion?: string;
}

export class CodexCredentialService {
  readonly #xai: XaiOAuthProvider;
  readonly #xaiLogins: XaiLoginService;
  readonly #chatgptLogins: ChatgptLoginService;
  readonly #request: typeof fetch;
  readonly #now: () => number;
  readonly #id: () => string;
  readonly #authIssuer: string;
  readonly #codexBaseUrl: string;
  readonly #codexUsageUrl: string;
  readonly #codexProfileUsageUrl: string;
  readonly #clientId: string;
  readonly #userAgent: string;
  readonly #deviceLogins: CodexDeviceLoginService;
  readonly #refresh: CredentialRefreshCoordinator;
  readonly #catalog: CredentialCatalogService;
  readonly #scopes: CredentialScopePolicy;
  #startingLogins = 0;
  readonly #documentStore: CredentialDocumentAccess;
  readonly #networkProxies: NetworkProxyResolver | undefined;

  closeChatgptLogins(): void {
    this.#xaiLogins.close();
    this.#deviceLogins.close();
    this.#chatgptLogins.close();
  }

  async credentialTarget(actorUserId: number, credentialId: string): Promise<string> {
    const credential = await this.#requireManagedCredential(actorUserId, credentialId);
    if (credential.type === 'CHATGPT_OAUTH')
      await this.assertUserInScope(actorUserId, credentialId);
    return this.#credentialBaseUrl(credential.type);
  }

  #credentialBaseUrl(type: CredentialRecord['type']): string {
    return type === 'XAI_OAUTH'
      ? XAI_SUBSCRIPTION_BASE_URL
      : type === 'CHATGPT_OAUTH'
        ? CHATGPT_RESOURCE
        : this.#codexBaseUrl;
  }

  async assertCredentialTarget(
    actorUserId: number,
    credentialId: string,
    baseUrl: string
  ): Promise<void> {
    const credential = await this.#requireManagedCredential(actorUserId, credentialId);
    if (credential.type === 'CHATGPT_OAUTH')
      await this.assertUserInScope(actorUserId, credentialId);
    await this.assertStoredCredentialTarget(credentialId, baseUrl);
  }

  async type(credentialId: string): Promise<CredentialRecord['type']> {
    return (await this.#requireCredential(credentialId)).type;
  }

  async assertStoredCredentialTarget(credentialId: string, baseUrl: string): Promise<void> {
    const expected = this.#credentialBaseUrl(await this.type(credentialId));
    if (baseUrl !== expected) throw new Error('MAR_AGENT_MODEL_CONFIG_INVALID');
  }

  constructor(
    private readonly database: { readonly raw: Pool } & Partial<AuditObserver>,
    options: CodexCredentialServiceOptions
  ) {
    this.#scopes = options.scopePolicy;
    this.#documentStore = options.documentStore;
    this.#networkProxies = options.networkProxies;
    this.#request = options.request ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#id = options.id ?? randomUUID;
    this.#authIssuer = normalizedHttpsBase(options.authIssuer ?? DEFAULT_AUTH_ISSUER);
    this.#codexBaseUrl = normalizedHttpsBase(options.codexBaseUrl ?? DEFAULT_CODEX_BASE_URL);
    this.#codexUsageUrl = codexUsageUrl(this.#codexBaseUrl);
    this.#codexProfileUsageUrl = codexProfileUsageUrl(this.#codexBaseUrl);
    this.#clientId = boundedText(options.clientId ?? DEFAULT_CLIENT_ID, 512);
    const projectVersion = boundedText(options.projectVersion ?? 'unknown', 128);
    this.#userAgent = `MyAgentRoam/${projectVersion} (${process.platform}; ${process.arch})`;
    this.#refresh = new CredentialRefreshCoordinator(
      async () => {
        const document = await this.#readDocument();
        if (!this.#scopes.maintenanceOwners || !document.credentials.length) return document;
        const owners = await this.#scopes.maintenanceOwners(
          document.credentials.map((c) => c.ownership)
        );
        return {
          ...document,
          credentials: document.credentials.filter(
            (c) => owners.get(credentialOwnershipKey(c.ownership)) === 'active'
          )
        };
      },
      (id, reason, force, context) => this.#refreshAndCheck(id, reason, force, context),
      this.#now
    );
    this.#catalog = new CredentialCatalogService({
      resolve: (id, force, context) =>
        this.#refresh.resolve(id, force ? 'UNAUTHORIZED' : 'CATALOG', force, context),
      response: (credential, context) => this.#catalogResponse(credential, context),
      markReauthentication: async (id, credential) =>
        (await this.#markReauthenticationRequired(id, credential)).applied,
      accept: (id, credential) => this.#acceptCatalog(id, credential),
      now: this.#now
    });
    this.#deviceLogins = new CodexDeviceLoginService({
      issuer: this.#authIssuer,
      clientId: this.#clientId,
      now: this.#now,
      id: this.#id,
      request: (url, method, proxy, headers, body) =>
        this.#requestWithProxy(url, method, proxy, headers, body),
      commit: (attempt, response, assertCurrent) =>
        this.#commitDeviceLogin(attempt, response, assertCurrent)
    });
    this.#xai = new XaiOAuthProvider(async (url, method, proxy, headers, body) => {
      try {
        return await this.#requestWithProxy(url, method, proxy, headers, body, {
          maxResponseBytes: 256 * 1024
        });
      } catch (error) {
        if (error instanceof Error && error.message === RESPONSE_BODY_LIMIT_EXCEEDED)
          throw new XaiOAuthError('XAI_RESPONSE_INVALID');
        throw new XaiOAuthError('XAI_REQUEST_FAILED');
      }
    }, projectVersion);
    this.#xaiLogins = new XaiLoginService(this.#xai, this.#now, this.#id);
    this.#chatgptLogins = new ChatgptLoginService(
      options.chatgptNodeRequest,
      (actor, raw, type) => this.#prepareLoginDraft(actor, raw, type),
      (userId, id) => this.#requireManagedCredential(userId, id),
      this.#scopes,
      (url, method, proxy, headers, body, signal) =>
        this.#requestWithProxy(url, method, proxy, headers, body, {
          maxResponseBytes: 512 * 1024,
          signal
        }),
      (mutate, validateCommit, owner) => this.#mutateDocument(mutate, validateCommit, owner),
      (userId, id, ownership, connection) =>
        this.#assertNetworkProxyBinding(userId, id, ownership, connection),
      (userId, credential, event) => this.#recordAudit(userId, credential, event),
      this.#now,
      this.#id
    );
  }

  async list(actorUserId: number): Promise<readonly CodexCredentialSummary[]> {
    const document = await this.#readDocument();
    const checks = new Map<string, Promise<boolean>>();
    for (const { ownership } of document.credentials) {
      const key = credentialOwnershipKey(ownership);
      if (!checks.has(key))
        checks.set(key, this.#scopes.canActorManageOwnership(actorUserId, ownership));
    }
    const visible = await Promise.all(
      document.credentials.map(async (credential) =>
        (await checks.get(credentialOwnershipKey(credential.ownership)))
          ? codexCredentialSummarySchema.parse(summary(credential))
          : null
      )
    );
    return visible.filter(
      (credential): credential is CodexCredentialSummary => credential !== null
    );
  }

  async details(actorUserId: number, credentialId: string): Promise<CodexCredentialDetails> {
    const credential = await this.#requireManagedCredential(actorUserId, credentialId);
    const networkProxy =
      credential.networkProxyId === undefined
        ? undefined
        : await this.#requireNetworkProxies().describe(actorUserId, credential.networkProxyId);
    return codexCredentialDetailsSchema.parse({
      credential: summary(credential),
      socks5Url: credential.proxy,
      ...(networkProxy === undefined ? {} : { networkProxy })
    });
  }

  async usage(actorUserId: number, credentialId: string): Promise<CodexCredentialUsage> {
    const managed = await this.#requireManagedCredential(actorUserId, credentialId);
    if (managed.type === 'CHATGPT_OAUTH') throw new Error('CHATGPT_USAGE_UNAVAILABLE');
    let context = await this.#requestContext(managed);
    if (managed.type === 'XAI_OAUTH') return this.#xaiUsage(credentialId, context);
    try {
      for (let freshnessAttempt = 0; freshnessAttempt < 2; freshnessAttempt++) {
        if (freshnessAttempt > 0) context = await this.#retryContext(credentialId, context);
        let credential = await this.#refresh.resolve(credentialId, 'USAGE', false, context);
        this.#assertRequestContextMatches(credential, context);
        let rateLimitResponse = await this.#usageResponse(credential, context);
        if (rateLimitResponse.status === 401) {
          credential = await this.#refresh.resolve(credentialId, 'UNAUTHORIZED', true, context);
          this.#assertRequestContextMatches(credential, context);
          rateLimitResponse = await this.#usageResponse(credential, context);
        }
        if (rateLimitResponse.status === 401) {
          const marked = await this.#markReauthenticationRequired(credentialId, credential);
          if (!marked.applied) continue;
          throw new Error('CODEX_CREDENTIAL_REAUTH_REQUIRED');
        }
        if (rateLimitResponse.status === 429) throw new Error('CODEX_USAGE_RATE_LIMITED');
        if (!rateLimitResponse.ok) throw new Error('CODEX_USAGE_LOAD_FAILED');
        let profileResponse = await this.#profileUsageResponse(credential, context);
        if (profileResponse.status === 401) {
          credential = await this.#refresh.resolve(credentialId, 'UNAUTHORIZED', true, context);
          this.#assertRequestContextMatches(credential, context);
          rateLimitResponse = await this.#usageResponse(credential, context);
          if (rateLimitResponse.status === 401) {
            const marked = await this.#markReauthenticationRequired(credentialId, credential);
            if (!marked.applied) continue;
            throw new Error('CODEX_CREDENTIAL_REAUTH_REQUIRED');
          }
          if (rateLimitResponse.status === 429) throw new Error('CODEX_USAGE_RATE_LIMITED');
          if (!rateLimitResponse.ok) throw new Error('CODEX_USAGE_LOAD_FAILED');
          profileResponse = await this.#profileUsageResponse(credential, context);
        }
        if (profileResponse.status === 401) {
          const marked = await this.#markReauthenticationRequired(credentialId, credential);
          if (!marked.applied) continue;
          throw new Error('CODEX_CREDENTIAL_REAUTH_REQUIRED');
        }
        if (profileResponse.status === 429) throw new Error('CODEX_USAGE_RATE_LIMITED');
        if (!profileResponse.ok) throw new Error('CODEX_USAGE_LOAD_FAILED');
        try {
          return normalizeCredentialUsage(
            await safeJson(rateLimitResponse),
            await safeJson(profileResponse),
            this.#now()
          );
        } catch {
          throw new Error('CODEX_USAGE_RESPONSE_INVALID');
        }
      }
      throw new Error('CODEX_USAGE_LOAD_FAILED');
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === 'CODEX_CREDENTIAL_NOT_FOUND' ||
          error.message === 'CODEX_CREDENTIAL_REAUTH_REQUIRED' ||
          error.message === 'CODEX_CREDENTIAL_REFRESH_TRANSIENT' ||
          error.message === 'CODEX_CREDENTIAL_UNAVAILABLE' ||
          error.message === 'CODEX_USAGE_RATE_LIMITED' ||
          error.message === 'CODEX_USAGE_RESPONSE_INVALID' ||
          error.message === 'CODEX_USAGE_LOAD_FAILED')
      )
        throw error;
      throw new Error('CODEX_USAGE_LOAD_FAILED');
    }
  }

  maintain(reason: BackgroundResolveReason): Promise<CodexCredentialMaintenanceResult> {
    return this.#refresh.maintain(reason);
  }

  #requireNetworkProxies() {
    if (!this.#networkProxies) throw new Error('NETWORK_PROXY_INVALID');
    return this.#networkProxies;
  }
  #assertNetworkProxyBinding(
    userId: number,
    id: string,
    ownership: ResourceOwnership,
    connection: CredentialTransaction
  ) {
    return this.#requireNetworkProxies().assertBinding(userId, id, ownership, connection);
  }
  // Resolve the saved owner's route before joining a credential-wide token refresh.
  async #requestContext(credential: CredentialRecord): Promise<CredentialNetworkContext> {
    const { ownership, networkProxyId, proxy } = credential;
    if (networkProxyId === undefined)
      return proxy === null ? { ownership, proxy } : { ownership, proxy, socks5Url: proxy };
    const socks5Url = await this.#requireNetworkProxies().resolveForOwner(
      ownership,
      networkProxyId
    );
    return { ownership, networkProxyId, proxy, socks5Url };
  }
  async #retryContext(id: string, previous: CredentialNetworkContext) {
    const current = await this.#requireCredential(id);
    if (!sameOwnership(current.ownership, previous.ownership))
      throw new Error('CODEX_CREDENTIAL_UNAVAILABLE');
    return this.#requestContext(current);
  }
  #assertRequestContextMatches(credential: CredentialRecord, context: CredentialNetworkContext) {
    if (!sameNetworkBinding(credential, context)) throw new Error('CODEX_CREDENTIAL_UNAVAILABLE');
  }
  async #prepareLoginDraft(actor: LoginActor, raw: unknown, type: CredentialRecord['type']) {
    const parsed = loginDraftSchema.safeParse(raw);
    if (!parsed.success) throw new Error('CODEX_CREDENTIAL_INPUT_INVALID');
    const ownership = credentialOwnership(actor.userId, parsed.data.ownership);
    const document = await this.#readDocument();
    const target =
      parsed.data.targetCredentialId === undefined
        ? undefined
        : document.credentials.find(
            (credential) => credential.id === parsed.data.targetCredentialId
          );
    if (parsed.data.targetCredentialId !== undefined && target === undefined)
      throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
    if (
      target !== undefined &&
      !(await this.#scopes.canActorManageOwnership(actor.userId, target.ownership))
    )
      throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
    if (target === undefined || !sameOwnership(target.ownership, ownership))
      await this.#scopes.assertActorCanSelectOwnership(actor.userId, ownership);
    if (target !== undefined && !sameOwnership(target.ownership, ownership))
      await this.#scopes.assertCredentialScopeChangeAllowed(target.id, ownership);
    const draft = parsed.data;
    const normalized = normalizeName(draft.name);
    if (
      document.credentials.some(
        (credential) =>
          normalizeName(credential.name) === normalized &&
          sameOwnership(credential.ownership, ownership) &&
          credential.id !== draft.targetCredentialId
      )
    )
      throw new Error('CODEX_CREDENTIAL_NAME_CONFLICT');
    if (target !== undefined && target.type !== type)
      throw new Error('CODEX_CREDENTIAL_INPUT_INVALID');
    const { networkProxyId, proxy } = credentialProxySelection(parsed.data, target);
    const socks5Url =
      networkProxyId === undefined
        ? (proxy ?? undefined)
        : await this.#requireNetworkProxies().resolve(actor.userId, networkProxyId);
    return {
      draft: {
        name: parsed.data.name,
        ownership,
        ...(socks5Url === undefined ? {} : { socks5Url }),
        ...(networkProxyId === undefined ? {} : { networkProxyId }),
        ...(parsed.data.targetCredentialId === undefined
          ? {}
          : { targetCredentialId: parsed.data.targetCredentialId })
      },
      target
    };
  }

  async startLogin(actor: LoginActor, raw: unknown): Promise<CodexLoginAttempt> {
    if (
      this.#deviceLogins.size +
        this.#chatgptLogins.size +
        this.#xaiLogins.size +
        this.#startingLogins >=
      128
    )
      throw new Error('CODEX_LOGIN_ATTEMPT_LIMIT_REACHED');
    this.#startingLogins++;
    let reserved = true;
    const releaseReservation = () => {
      if (reserved) {
        reserved = false;
        this.#startingLogins--;
      }
    };
    try {
      if (asOptionalRecord(raw)?.['type'] === 'XAI_OAUTH') {
        const { type: _type, ...input } = asRecord(raw);
        const { draft, target } = await this.#prepareLoginDraft(actor, input, 'XAI_OAUTH');
        return await this.#xaiLogins.start(actor, draft, target?.revision, releaseReservation);
      }
      if (asOptionalRecord(raw)?.['type'] === 'CHATGPT_OAUTH')
        return await this.#chatgptLogins.start(actor, raw, releaseReservation);
      const { draft, target } = await this.#prepareLoginDraft(actor, raw, 'CODEX_OAUTH');
      return await this.#deviceLogins.start(actor, draft, target?.revision, releaseReservation);
    } finally {
      releaseReservation();
    }
  }

  async loginAttempt(
    actor: LoginActor,
    attemptId: string,
    validateCommit?: () => void
  ): Promise<CodexLoginAttempt> {
    if (this.#xaiLogins.has(attemptId))
      return this.#xaiLogins.poll(
        actor,
        attemptId,
        async (draft, tokens, identity, targetRevision, assertCurrent, id) => {
          const saved = await this.#mutateDocument(
            async (document, connection) => {
              const credentialId = draft.targetCredentialId ?? id;
              const index = document.credentials.findIndex((value) => value.id === credentialId);
              const current = document.credentials[index];
              if (
                draft.targetCredentialId !== undefined &&
                (!current || current.type !== 'XAI_OAUTH' || current.revision !== targetRevision)
              )
                throw new XaiOAuthError('XAI_LOGIN_CONFLICT');
              if (
                current &&
                !(await this.#scopes.canActorManageOwnership(actor.userId, current.ownership))
              )
                throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
              if (
                current &&
                (current.xai?.subject !== identity.subject ||
                  current.accountId !== identity.accountId)
              )
                throw new XaiOAuthError('XAI_LOGIN_CONFLICT');
              await this.#scopes.assertActorCanSelectOwnership(actor.userId, draft.ownership);
              if (current && !sameOwnership(current.ownership, draft.ownership))
                await this.#scopes.assertCredentialScopeChangeAllowed(
                  current.id,
                  draft.ownership,
                  connection
                );
              if (
                document.credentials.some(
                  (value) =>
                    value.id !== credentialId &&
                    sameOwnership(value.ownership, draft.ownership) &&
                    normalizeName(value.name) === normalizeName(draft.name)
                )
              )
                throw new Error('CODEX_CREDENTIAL_NAME_CONFLICT');
              if (!current && document.credentials.length >= MAX_CREDENTIALS)
                throw new Error('CODEX_CREDENTIAL_LIMIT_REACHED');
              if (draft.networkProxyId !== undefined)
                await this.#assertNetworkProxyBinding(
                  actor.userId,
                  draft.networkProxyId,
                  draft.ownership,
                  connection
                );
              assertCurrent();
              const now = this.#now();
              const next: CredentialRecord = {
                id: credentialId,
                type: 'XAI_OAUTH',
                name: draft.name,
                ownership: draft.ownership,
                status: 'ACTIVE',
                accountId: identity.accountId,
                xai: { subject: identity.subject, scopes: identity.scopes },
                ...xaiTokenFields(tokens, now),
                proxy: draft.networkProxyId === undefined ? (draft.socks5Url ?? null) : null,
                ...(draft.networkProxyId === undefined
                  ? {}
                  : { networkProxyId: draft.networkProxyId }),
                revision: (current?.revision ?? 0) + 1,
                lastCheckedAt: null,
                createdAt: current?.createdAt ?? now,
                updatedAt: now
              };
              if (current) document.credentials[index] = next;
              else document.credentials.push(next);
              return next;
            },
            assertCurrent,
            draft.ownership
          );
          this.#recordAudit(actor.userId, saved, 'credential.saved');
          return saved.id;
        },
        validateCommit
      );
    if (this.#chatgptLogins.has(attemptId))
      return this.#chatgptLogins.poll(actor, attemptId, validateCommit);
    return this.#deviceLogins.poll(actor, attemptId, validateCommit);
  }

  async #commitDeviceLogin(
    attempt: CodexDeviceCommit,
    tokenResponse: Response,
    assertCurrent: () => void
  ): Promise<string> {
    const tokens = parseTokenResponse(await safeJson(tokenResponse), undefined);
    assertCurrent();
    const credentialId = attempt.draft.targetCredentialId ?? attempt.id;
    const candidate = credentialFromTokens({
      id: credentialId,
      name: attempt.draft.name,
      ownership: attempt.draft.ownership,
      tokens,
      proxy: attempt.draft.networkProxyId === undefined ? (attempt.draft.socks5Url ?? null) : null,
      ...(attempt.draft.networkProxyId === undefined
        ? {}
        : { networkProxyId: attempt.draft.networkProxyId }),
      now: this.#now(),
      revision: 1
    });
    const loginContext: CredentialNetworkContext = {
      ownership: candidate.ownership,
      proxy: candidate.proxy,
      ...(candidate.networkProxyId === undefined
        ? {}
        : { networkProxyId: candidate.networkProxyId }),
      ...(attempt.draft.socks5Url === undefined ? {} : { socks5Url: attempt.draft.socks5Url })
    };
    await this.#requestCatalog(candidate, loginContext);
    assertCurrent();
    const saved = await this.#mutateDocument(
      async (document, connection) => {
        const index = document.credentials.findIndex(
          (credential) => credential.id === credentialId
        );
        if (attempt.draft.targetCredentialId !== undefined && index < 0)
          throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
        const existing = index < 0 ? undefined : document.credentials[index];
        if (
          attempt.draft.targetCredentialId !== undefined &&
          (existing?.type !== 'CODEX_OAUTH' || existing.revision !== attempt.targetRevision)
        )
          throw new Error('CODEX_LOGIN_CONFLICT');
        if (
          existing !== undefined &&
          !(await this.#scopes.canActorManageOwnership(attempt.actor.userId, existing.ownership))
        )
          throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
        if (existing === undefined || !sameOwnership(existing.ownership, attempt.draft.ownership)) {
          await this.#scopes.assertActorCanSelectOwnership(
            attempt.actor.userId,
            attempt.draft.ownership
          );
          if (existing !== undefined)
            await this.#scopes.assertCredentialScopeChangeAllowed(
              existing.id,
              attempt.draft.ownership,
              connection
            );
        }
        if (attempt.draft.networkProxyId !== undefined)
          await this.#assertNetworkProxyBinding(
            attempt.actor.userId,
            attempt.draft.networkProxyId,
            attempt.draft.ownership,
            connection
          );
        if (
          document.credentials.some(
            (credential) =>
              credential.id !== credentialId &&
              sameOwnership(credential.ownership, attempt.draft.ownership) &&
              normalizeName(credential.name) === normalizeName(attempt.draft.name)
          )
        )
          throw new Error('CODEX_CREDENTIAL_NAME_CONFLICT');
        const next = {
          ...candidate,
          revision: (existing?.revision ?? 0) + 1,
          createdAt: existing?.createdAt ?? candidate.createdAt,
          lastCheckedAt: this.#now(),
          updatedAt: this.#now()
        };
        if (index < 0) {
          if (document.credentials.length >= MAX_CREDENTIALS)
            throw new Error('CODEX_CREDENTIAL_LIMIT_REACHED');
          document.credentials.push(next);
        } else {
          document.credentials[index] = next;
        }
        return next;
      },
      assertCurrent,
      attempt.draft.ownership
    );
    this.#recordAudit(attempt.actor.userId, saved, 'credential.saved');
    return saved.id;
  }

  async cancelLogin(actor: LoginActor, attemptId: string): Promise<void> {
    if (this.#xaiLogins.has(attemptId)) return this.#xaiLogins.cancel(actor, attemptId);
    if (this.#chatgptLogins.has(attemptId)) return this.#chatgptLogins.cancel(actor, attemptId);
    this.#deviceLogins.cancel(actor, attemptId);
  }

  async update(
    actorUserId: number,
    credentialId: string,
    raw: unknown
  ): Promise<CodexCredentialSummary> {
    const parsed = credentialUpdateSchema.safeParse(raw);
    if (!parsed.success || Object.keys(parsed.data).length === 0)
      throw new Error('CODEX_CREDENTIAL_INPUT_INVALID');
    const before = await this.#requireManagedCredential(actorUserId, credentialId);
    const updated = await this.#mutateDocument(
      async (document, connection) => {
        const index = document.credentials.findIndex(
          (credential) => credential.id === credentialId
        );
        if (index < 0) throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
        const current = document.credentials[index]!;
        if (!(await this.#scopes.canActorManageOwnership(actorUserId, current.ownership)))
          throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
        const ownership =
          parsed.data.ownership === undefined
            ? current.ownership
            : credentialOwnership(actorUserId, parsed.data.ownership);
        if (!sameOwnership(current.ownership, ownership)) {
          await this.#scopes.assertActorCanSelectOwnership(actorUserId, ownership);
          await this.#scopes.assertCredentialScopeChangeAllowed(
            credentialId,
            ownership,
            connection
          );
        }
        const { networkProxyId, proxy } = credentialProxySelection(parsed.data, current);
        if (networkProxyId !== undefined && proxy !== null)
          throw new Error('CODEX_CREDENTIAL_INPUT_INVALID');
        if (
          networkProxyId !== undefined &&
          (networkProxyId !== current.networkProxyId ||
            !sameOwnership(current.ownership, ownership))
        )
          await this.#assertNetworkProxyBinding(actorUserId, networkProxyId, ownership, connection);
        const name = parsed.data.name ?? current.name;
        if (
          document.credentials.some(
            (credential) =>
              credential.id !== credentialId &&
              sameOwnership(credential.ownership, ownership) &&
              normalizeName(credential.name) === normalizeName(name)
          )
        )
          throw new Error('CODEX_CREDENTIAL_NAME_CONFLICT');
        const nextValue: CredentialRecord = {
          ...current,
          name,
          ownership,
          proxy,
          revision: current.revision + 1,
          updatedAt: this.#now()
        };
        if (networkProxyId === undefined) delete nextValue.networkProxyId;
        else nextValue.networkProxyId = networkProxyId;
        const next = credentialRecordSchema.parse(nextValue);
        document.credentials[index] = next;
        return next;
      },
      undefined,
      parsed.data.ownership === undefined
        ? undefined
        : credentialOwnership(actorUserId, parsed.data.ownership)
    );
    this.#recordAudit(actorUserId, updated, 'credential.updated', {
      before: {
        name: before.name,
        ownerType: before.ownership.ownerType,
        organizationId:
          before.ownership.ownerType === 'ORGANIZATION'
            ? before.ownership.ownerOrganizationId
            : undefined
      },
      after: {
        name: updated.name,
        ownerType: updated.ownership.ownerType,
        organizationId:
          updated.ownership.ownerType === 'ORGANIZATION'
            ? updated.ownership.ownerOrganizationId
            : undefined
      }
    });
    return codexCredentialSummarySchema.parse(summary(updated));
  }

  async orphanSummary(actor: number) {
    if (!(await this.#scopes.canCleanOrphans?.(actor))) return undefined;
    const { credentials } = await this.#readDocument();
    const states = await this.#scopes.maintenanceOwners!(credentials.map((c) => c.ownership));
    const ids = credentials
      .filter((c) => !states.has(credentialOwnershipKey(c.ownership)))
      .map((c) => c.id);
    return ids.length ? ids : undefined;
  }

  /** Local retirement deliberately never uses a missing owner's proxy or provider account. */
  async cleanupOrphans(actor: number, ids: unknown) {
    if (!(await this.#scopes.canCleanOrphans?.(actor)))
      throw Error('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
    if (!Array.isArray(ids) || !ids.length) throw Error('CODEX_CREDENTIAL_NOT_FOUND');
    const removed = await this.#mutateDocument(async (document, connection) => {
      const states = await this.#scopes.maintenanceOwners!(
        document.credentials.map((c) => c.ownership),
        connection
      );
      const orphans = document.credentials.filter(
        (c) => !states.has(credentialOwnershipKey(c.ownership))
      );
      if (orphans.length !== ids.length || orphans.some((c, i) => c.id !== ids[i]))
        throw Error('CODEX_CREDENTIAL_NOT_FOUND');
      const counts = await this.#modelCounts(connection);
      for (const c of orphans)
        if (counts.has(c.id) || (await codexConnectorReferences(connection, c.id)).length)
          throw Error('CODEX_CREDENTIAL_IN_USE');
      document.credentials = document.credentials.filter((c) =>
        states.has(credentialOwnershipKey(c.ownership))
      );
      return orphans;
    });
    for (const c of removed)
      this.#recordAudit(actor, c, 'credential.deleted', {
        reason: 'MISSING_OWNER',
        count: removed.length
      });
  }

  async remove(
    actorUserId: number,
    credentialId: string
  ): Promise<{ readonly warningCode?: string }> {
    await this.#requireManagedCredential(actorUserId, credentialId);
    const removed = await this.#mutateDocument(async (document, connection) => {
      const index = document.credentials.findIndex((credential) => credential.id === credentialId);
      if (index < 0) throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
      const current = document.credentials[index]!;
      if (!(await this.#scopes.canActorManageOwnership(actorUserId, current.ownership)))
        throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
      const count = (await this.#modelCounts(connection)).get(credentialId) ?? 0;
      const connectorCount = (await codexConnectorReferences(connection, credentialId)).length;
      if (count > 0 || connectorCount > 0) throw new Error('CODEX_CREDENTIAL_IN_USE');
      return document.credentials.splice(index, 1)[0]!;
    });
    this.#recordAudit(actorUserId, removed, 'credential.deleted');
    try {
      const { socks5Url } = await this.#requestContext(removed);
      const response =
        removed.type === 'XAI_OAUTH'
          ? await this.#xai.revoke(removed, socks5Url)
          : await this.#requestWithProxy(
              removed.type === 'CHATGPT_OAUTH'
                ? CHATGPT_REVOKE_ENDPOINT
                : `${this.#authIssuer}/oauth/revoke`,
              'POST',
              socks5Url,
              { 'content-type': 'application/x-www-form-urlencoded' },
              new URLSearchParams({
                token: removed.refreshToken || removed.accessToken,
                token_type_hint: removed.refreshToken ? 'refresh_token' : 'access_token',
                client_id: removed.chatgpt?.clientId ?? this.#clientId
              }).toString()
            );
      const ok = response.ok;
      await response.body?.cancel().catch(() => undefined);
      return ok ? {} : { warningCode: 'CODEX_CREDENTIAL_REVOKE_FAILED' };
    } catch {
      return { warningCode: 'CODEX_CREDENTIAL_REVOKE_FAILED' };
    }
  }

  async refresh(actorUserId: number, credentialId: string): Promise<CodexCredentialSummary> {
    const managed = await this.#requireManagedCredential(actorUserId, credentialId);
    await this.#refresh.resolve(credentialId, 'ADMIN', true, await this.#requestContext(managed));
    const current = await this.#requireManagedCredential(actorUserId, credentialId);
    if (!sameOwnership(current.ownership, managed.ownership))
      throw new Error('CODEX_CREDENTIAL_UNAVAILABLE');
    const value = codexCredentialSummarySchema.parse(summary(current));
    this.#recordAudit(actorUserId, value, 'credential.refreshed');
    return value;
  }

  async test(
    actorUserId: number,
    credentialId: string
  ): Promise<{ readonly success: boolean; readonly code: string | null }> {
    const credential = await this.#requireManagedCredential(actorUserId, credentialId);
    try {
      const context = await this.#requestContext(credential);
      await this.#refresh.resolve(credentialId, 'TEST', true, context);
      await this.#catalog.load(credentialId, context);
      this.#recordAudit(actorUserId, credential, 'credential.tested', {}, { result: 'SUCCESS' });
      return { success: true, code: null };
    } catch (error) {
      const result = {
        success: false,
        code:
          error instanceof Error &&
          /^(CODEX|CHATGPT|XAI|NETWORK_PROXY)_[A-Z0-9_]+$/u.test(error.message)
            ? error.message
            : 'CODEX_CREDENTIAL_TEST_FAILED'
      };
      this.#recordAudit(
        actorUserId,
        credential,
        'credential.tested',
        {},
        { result: 'FAILED', errorCode: result.code }
      );
      return result;
    }
  }

  async resolve(
    credentialId: string,
    reason: ResolveReason,
    userId?: number
  ): Promise<ResolvedRuntimeCredential> {
    const managed = await this.#requireCredential(credentialId);
    if (managed.networkProxyId && userId === undefined)
      throw new Error('NETWORK_PROXY_ACCESS_DENIED');
    const context = await this.#requestContext(managed);
    const credential = await this.#refresh.resolve(
      credentialId,
      reason,
      reason === 'UNAUTHORIZED' || reason === 'ADMIN',
      context
    );
    this.#assertRequestContextMatches(credential, context);
    if (credential.chatgpt && !credential.chatgpt.scopes.includes(CHATGPT_PLAN_SCOPE))
      throw new Error('CHATGPT_PLAN_UNAUTHORIZED');
    return {
      bearer: credential.accessToken,
      headers:
        credential.type === 'XAI_OAUTH'
          ? this.#xai.headers(credential.accountId)
          : credential.type === 'CHATGPT_OAUTH'
            ? {}
            : {
                'ChatGPT-Account-ID': credential.accountId,
                originator: ORIGINATOR,
                'user-agent': this.#userAgent
              },
      ...(context.socks5Url === undefined ? {} : { socks5Url: context.socks5Url }),
      expiresAt: credential.accessTokenExpiresAt ?? this.#now() + REFRESH_FALLBACK_MS,
      revision: credential.revision
    };
  }

  async loadCatalog(actorUserId: number, credentialId: string): Promise<CodexModelCatalog> {
    const managed = await this.#requireManagedCredential(actorUserId, credentialId);
    return this.#catalog.load(credentialId, await this.#requestContext(managed));
  }

  async assertUserInScope(userId: number, credentialId: string): Promise<void> {
    await this.#scopes.assertUserInCredentialScope(userId, credentialId);
    const credential = await this.#requireCredential(credentialId);
    if (credential.chatgpt && !credential.chatgpt.scopes.includes(CHATGPT_PLAN_SCOPE))
      throw new Error('CHATGPT_PLAN_UNAUTHORIZED');
  }

  async status(credentialId: string): Promise<CodexCredentialSummary['status']> {
    return (await this.#requireCredential(credentialId)).status;
  }

  async assertModelCredentialBinding(
    actorUserId: number,
    credentialId: string,
    modelId?: string
  ): Promise<void> {
    await this.#scopes.assertModelCredentialBinding(actorUserId, credentialId, modelId);
  }

  async #acceptCatalog(id: string, credential: CredentialRecord): Promise<boolean> {
    return this.#mutateDocument((document) => {
      const index = document.credentials.findIndex((value) => value.id === id);
      if (index < 0) throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
      const current = document.credentials[index]!;
      if (!sameCredentialRequest(current, credential)) return false;
      document.credentials[index] = {
        ...current,
        status: retainCredentialFailureStatus(current.status, credential.status),
        lastCheckedAt: this.#now(),
        revision: current.revision + 1,
        updatedAt: this.#now()
      };
      return true;
    });
  }

  async #refreshAndCheck(
    credentialId: string,
    reason: ResolveReason,
    force: boolean,
    admitted?: CredentialNetworkContext
  ): Promise<CredentialRecord> {
    let credential = await this.#requireCredential(credentialId);
    // The maintenance queue can outlive its owner's access. Recheck only when a worker starts.
    if ((reason === 'STARTUP' || reason === 'EXPIRING') && this.#scopes.maintenanceOwners) {
      const owners = await this.#scopes.maintenanceOwners([credential.ownership]);
      if (owners.get(credentialOwnershipKey(credential.ownership)) !== 'active')
        throw new MaintenanceOwnerUnavailable('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
    }
    const context = admitted ?? (await this.#requestContext(credential));
    this.#assertRequestContextMatches(credential, context);
    if (credential.status === 'REAUTH_REQUIRED')
      throw new Error('CODEX_CREDENTIAL_REAUTH_REQUIRED');
    const now = this.#now();
    const due =
      force ||
      reason === 'UNAUTHORIZED' ||
      (credential.accessTokenExpiresAt !== null
        ? credential.accessTokenExpiresAt - now <= REFRESH_WINDOW_MS
        : credential.lastRefreshAt === null ||
          now - credential.lastRefreshAt >= REFRESH_FALLBACK_MS);
    if (due)
      credential = await this.#refreshCredential(
        credential,
        force || reason === 'UNAUTHORIZED',
        context
      );
    if (
      credential.type === 'CODEX_OAUTH' &&
      reason !== 'CATALOG' &&
      reason !== 'USAGE' &&
      (credential.lastCheckedAt === null ||
        this.#now() - credential.lastCheckedAt >= AUTHORIZATION_CHECK_MS)
    ) {
      const response = await this.#catalogResponse(credential, context);
      if (!response.ok) {
        if (response.status === 401) {
          const marked = await this.#markReauthenticationRequired(credentialId, credential);
          if (marked.applied) throw new Error('CODEX_CREDENTIAL_REAUTH_REQUIRED');
          credential = marked.credential;
        } else {
          throw new Error('CODEX_CREDENTIAL_CHECK_FAILED');
        }
      } else
        credential = await this.#mutateDocument((document) => {
          const index = document.credentials.findIndex((value) => value.id === credentialId);
          if (index < 0) throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
          const current = document.credentials[index]!;
          if (!sameCredentialRequest(current, credential)) return current;
          const next: CredentialRecord = {
            ...current,
            status: retainCredentialFailureStatus(current.status, credential.status),
            lastCheckedAt: this.#now(),
            revision: current.revision + 1,
            updatedAt: this.#now()
          };
          document.credentials[index] = next;
          return next;
        });
    }
    if (credential.accessTokenExpiresAt !== null && credential.accessTokenExpiresAt <= this.#now())
      throw new Error('CODEX_CREDENTIAL_UNAVAILABLE');
    return credential;
  }

  async #refreshCredential(
    credential: CredentialRecord,
    allowEarlyRefresh: boolean,
    context: CredentialNetworkContext
  ): Promise<CredentialRecord> {
    if (credential.type === 'XAI_OAUTH')
      return this.#refreshXaiCredential(credential, allowEarlyRefresh, context);
    if (credential.type === 'CHATGPT_OAUTH')
      return this.#refreshChatgptCredential(credential, allowEarlyRefresh, context);
    try {
      const response = await this.#requestWithProxy(
        `${this.#authIssuer}/oauth/token`,
        'POST',
        context.socks5Url,
        { 'content-type': 'application/json' },
        JSON.stringify({
          client_id: this.#clientId,
          grant_type: 'refresh_token',
          refresh_token: credential.refreshToken
        })
      );
      if (!response.ok) {
        const code = refreshFailureCode(await safeJson(response));
        if (response.status === 401 || (code !== undefined && PERMANENT_REFRESH_CODES.has(code))) {
          const marked = await this.#markReauthenticationRequired(credential.id, credential);
          if (!marked.applied) return marked.credential;
          throw new Error('CODEX_CREDENTIAL_REAUTH_REQUIRED');
        }
        throw new Error('CODEX_CREDENTIAL_REFRESH_TRANSIENT');
      }
      const tokens = parseTokenResponse(await safeJson(response), credential);
      return this.#mutateDocument((document) => {
        const index = document.credentials.findIndex((value) => value.id === credential.id);
        if (index < 0) throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
        const current = document.credentials[index]!;
        if (!sameRefreshIdentity(current, credential)) return current;
        if (tokens.accountId !== current.accountId)
          throw new Error('CODEX_CREDENTIAL_ACCOUNT_MISMATCH');
        const next: CredentialRecord = {
          ...current,
          status: 'ACTIVE',
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          accessTokenExpiresAt: tokens.accessTokenExpiresAt,
          lastRefreshAt: this.#now(),
          revision: current.revision + 1,
          updatedAt: this.#now()
        };
        document.credentials[index] = next;
        return next;
      });
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === 'CODEX_CREDENTIAL_REAUTH_REQUIRED' ||
          error.message === 'CODEX_CREDENTIAL_ACCOUNT_MISMATCH')
      )
        throw error;
      if (credential.accessTokenExpiresAt === null || credential.accessTokenExpiresAt > this.#now())
        return this.#mutateDocument((document) => {
          const index = document.credentials.findIndex((value) => value.id === credential.id);
          if (index < 0) throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
          const current = document.credentials[index]!;
          if (!sameCredentialRequest(current, credential)) return current;
          const next: CredentialRecord = {
            ...current,
            status: 'DEGRADED',
            revision: current.revision + 1,
            updatedAt: this.#now()
          };
          document.credentials[index] = next;
          return next;
        });
      throw new Error('CODEX_CREDENTIAL_UNAVAILABLE');
    }
  }

  async #markReauthenticationRequired(
    credentialId: string,
    expected?: CredentialRecord
  ): Promise<ConditionalCredentialMutation> {
    return this.#mutateDocument((document) => {
      const index = document.credentials.findIndex((value) => value.id === credentialId);
      if (index < 0) throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
      const current = document.credentials[index]!;
      if (expected !== undefined && !sameCredentialRequest(current, expected))
        return { credential: current, applied: false };
      const next: CredentialRecord = {
        ...current,
        status: 'REAUTH_REQUIRED',
        revision: current.revision + 1,
        updatedAt: this.#now()
      };
      document.credentials[index] = next;
      return { credential: next, applied: true };
    });
  }

  async #xaiUsage(
    credentialId: string,
    context: CredentialNetworkContext
  ): Promise<CodexCredentialUsage> {
    let forcedRefresh = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) context = await this.#retryContext(credentialId, context);
      let credential = await this.#refresh.resolve(credentialId, 'USAGE', false, context);
      this.#assertRequestContextMatches(credential, context);
      let response = await this.#xai.usageResponse(credential, context.socks5Url);
      if (response.status === 401 && !forcedRefresh) {
        forcedRefresh = true;
        credential = await this.#refresh.resolve(credentialId, 'UNAUTHORIZED', true, context);
        this.#assertRequestContextMatches(credential, context);
        response = await this.#xai.usageResponse(credential, context.socks5Url);
      }
      if (response.status === 401) {
        const marked = await this.#markReauthenticationRequired(credentialId, credential);
        if (!marked.applied) continue;
        throw new Error('CODEX_CREDENTIAL_REAUTH_REQUIRED');
      }
      if (response.status === 429) throw new XaiOAuthError('XAI_USAGE_RATE_LIMITED');
      assertXaiResponse(response, 'XAI_USAGE_LOAD_FAILED');
      const usage = normalizeXaiUsage(await safeJson(response), this.#now());
      if (sameCredentialRequest(await this.#requireCredential(credentialId), credential))
        return usage;
    }
    throw new XaiOAuthError('XAI_USAGE_LOAD_FAILED');
  }

  async #refreshXaiCredential(
    credential: CredentialRecord,
    forced: boolean,
    context: CredentialNetworkContext
  ): Promise<CredentialRecord> {
    try {
      const tokens = await this.#xai.refresh(credential, context.socks5Url);
      return await this.#mutateDocument((document) => {
        const index = document.credentials.findIndex((value) => value.id === credential.id);
        const current = document.credentials[index];
        if (!current) throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
        // A concurrent proxy/name edit must not discard an already rotated refresh token.
        if (
          current.type !== 'XAI_OAUTH' ||
          current.accessToken !== credential.accessToken ||
          current.refreshToken !== credential.refreshToken ||
          current.accountId !== credential.accountId ||
          current.xai?.subject !== credential.xai?.subject
        )
          return current;
        const next: CredentialRecord = {
          ...current,
          status: 'ACTIVE',
          ...xaiTokenFields(tokens, this.#now()),
          xai: {
            subject: current.xai!.subject,
            scopes: tokens.scope === undefined ? current.xai!.scopes : xaiScopes(tokens.scope)
          },
          revision: current.revision + 1,
          updatedAt: this.#now()
        };
        document.credentials[index] = next;
        return next;
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'CODEX_CREDENTIAL_REAUTH_REQUIRED') {
        const marked = await this.#markReauthenticationRequired(credential.id, credential);
        if (!marked.applied) return marked.credential;
        throw error;
      }
      if (
        !forced &&
        error instanceof XaiOAuthError &&
        (error.code === 'XAI_REQUEST_FAILED' || error.code === 'XAI_REFRESH_FAILED') &&
        credential.accessTokenExpiresAt !== null &&
        credential.accessTokenExpiresAt > this.#now()
      )
        return this.#mutateDocument((document) => {
          const index = document.credentials.findIndex((value) => value.id === credential.id);
          const current = document.credentials[index];
          if (!current) throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
          if (current.status === 'REAUTH_REQUIRED')
            throw new Error('CODEX_CREDENTIAL_REAUTH_REQUIRED');
          if (!sameCredentialRequest(current, credential)) return current;
          const next: CredentialRecord = {
            ...current,
            status: 'DEGRADED',
            revision: current.revision + 1,
            updatedAt: this.#now()
          };
          document.credentials[index] = next;
          return next;
        });
      if (error instanceof XaiOAuthError) throw error;
      throw new XaiOAuthError('XAI_REFRESH_FAILED');
    }
  }

  async #refreshChatgptCredential(
    credential: CredentialRecord,
    allowEarlyRefresh: boolean,
    context: CredentialNetworkContext
  ): Promise<CredentialRecord> {
    const metadata = credential.chatgpt!;
    if (
      !allowEarlyRefresh &&
      metadata.earliestRefreshAt !== null &&
      this.#now() < metadata.earliestRefreshAt &&
      credential.accessTokenExpiresAt !== null &&
      this.#now() < credential.accessTokenExpiresAt
    )
      return credential;
    if (!credential.refreshToken) {
      await this.#markReauthenticationRequired(credential.id, credential);
      throw new Error('CODEX_CREDENTIAL_REAUTH_REQUIRED');
    }
    try {
      const response = await this.#requestWithProxy(
        CHATGPT_TOKEN_ENDPOINT,
        'POST',
        context.socks5Url,
        { 'content-type': 'application/x-www-form-urlencoded' },
        new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: metadata.clientId,
          refresh_token: credential.refreshToken,
          resource: CHATGPT_RESOURCE
        }).toString()
      );
      if (!response.ok) {
        const code = refreshFailureCode(await safeJson(response));
        if (response.status === 401 || (code && PERMANENT_REFRESH_CODES.has(code))) {
          const marked = await this.#markReauthenticationRequired(credential.id, credential);
          if (!marked.applied) return marked.credential;
          throw new Error('CODEX_CREDENTIAL_REAUTH_REQUIRED');
        }
        throw new Error('CODEX_CREDENTIAL_REFRESH_TRANSIENT');
      }
      const parsed = chatgptTokenResponseSchema.safeParse(await safeJson(response));
      if (!parsed.success || !parsed.data.refresh_token)
        throw new Error('CHATGPT_TOKEN_RESPONSE_INVALID');
      const tokens = parsed.data;
      if (tokens.id_token) {
        const jwks = await this.#requestWithProxy(
          CHATGPT_JWKS_ENDPOINT,
          'GET',
          context.socks5Url,
          {}
        );
        if (!jwks.ok) throw new Error('CHATGPT_IDENTITY_INVALID');
        await verifyChatgptIdentity(tokens.id_token, await safeJson(jwks), {
          clientId: metadata.clientId,
          subject: metadata.subject,
          now: this.#now()
        });
      }
      return this.#mutateDocument((document) => {
        const index = document.credentials.findIndex((c) => c.id === credential.id);
        if (index < 0) throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
        const current = document.credentials[index]!;
        if (!sameRefreshIdentity(current, credential)) return current;
        const next: CredentialRecord = {
          ...current,
          status: 'ACTIVE',
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token!,
          accessTokenExpiresAt: this.#now() + tokens.expires_in * 1000,
          lastRefreshAt: this.#now(),
          revision: current.revision + 1,
          updatedAt: this.#now(),
          chatgpt: {
            ...current.chatgpt!,
            idToken: tokens.id_token ?? metadata.idToken,
            scopes: tokens.scope.split(/\s+/u).filter(Boolean),
            earliestRefreshAt:
              tokens.earliest_refresh_at === undefined ? null : tokens.earliest_refresh_at * 1000
          }
        };
        document.credentials[index] = next;
        return next;
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'CODEX_CREDENTIAL_REAUTH_REQUIRED')
        throw error;
      if (credential.accessTokenExpiresAt !== null && credential.accessTokenExpiresAt > this.#now())
        return this.#mutateDocument((document) => {
          const index = document.credentials.findIndex((c) => c.id === credential.id);
          if (index < 0) throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
          const current = document.credentials[index]!;
          if (!sameCredentialRequest(current, credential)) return current;
          const next = {
            ...current,
            status: 'DEGRADED' as const,
            revision: current.revision + 1,
            updatedAt: this.#now()
          };
          document.credentials[index] = next;
          return next;
        });
      throw new Error('CODEX_CREDENTIAL_UNAVAILABLE');
    }
  }

  async #requestCatalog(
    credential: CredentialRecord,
    context: CredentialNetworkContext
  ): Promise<CodexModelCatalog> {
    const response = await this.#catalogResponse(credential, context);
    if (!response.ok) throw new Error('CODEX_CREDENTIAL_CHECK_FAILED');
    return normalizeCatalog(await safeJson(response), this.#now());
  }

  #catalogResponse(
    credential: CredentialRecord,
    context: CredentialNetworkContext
  ): Promise<Response> {
    this.#assertRequestContextMatches(credential, context);
    if (credential.type === 'XAI_OAUTH')
      return this.#xai.catalogResponse(credential, context.socks5Url);
    if (credential.chatgpt) {
      if (!credential.chatgpt.scopes.includes(CHATGPT_PLAN_SCOPE))
        return Promise.reject(new Error('CHATGPT_PLAN_UNAUTHORIZED'));
      return this.#requestWithProxy(
        `${CHATGPT_RESOURCE}/models?client_version=${CODEX_CATALOG_CLIENT_VERSION}`,
        'GET',
        context.socks5Url,
        { authorization: `Bearer ${credential.accessToken}` }
      );
    }
    return this.#requestWithProxy(
      `${this.#codexBaseUrl}/models?client_version=${CODEX_CATALOG_CLIENT_VERSION}`,
      'GET',
      context.socks5Url,
      catalogHeaders(credential, this.#userAgent)
    );
  }

  async #usageResponse(
    credential: CredentialRecord,
    context: CredentialNetworkContext
  ): Promise<Response> {
    try {
      return await this.#requestWithProxy(
        this.#codexUsageUrl,
        'GET',
        context.socks5Url,
        catalogHeaders(credential, this.#userAgent),
        undefined,
        {
          maxResponseBytes: USAGE_RESPONSE_MAX_BYTES,
          discardBodyWhenNotOk: true
        }
      );
    } catch (error) {
      if (error instanceof Error && error.message === RESPONSE_BODY_LIMIT_EXCEEDED)
        throw new Error('CODEX_USAGE_RESPONSE_INVALID');
      throw error;
    }
  }

  async #profileUsageResponse(
    credential: CredentialRecord,
    context: CredentialNetworkContext
  ): Promise<Response> {
    try {
      return await this.#requestWithProxy(
        this.#codexProfileUsageUrl,
        'GET',
        context.socks5Url,
        catalogHeaders(credential, this.#userAgent),
        undefined,
        {
          maxResponseBytes: USAGE_RESPONSE_MAX_BYTES,
          discardBodyWhenNotOk: true
        }
      );
    } catch (error) {
      if (error instanceof Error && error.message === RESPONSE_BODY_LIMIT_EXCEEDED)
        throw new Error('CODEX_USAGE_RESPONSE_INVALID');
      throw error;
    }
  }

  async #requestWithProxy(
    url: string,
    method: string,
    socks5Url: string | undefined,
    headers: Record<string, string>,
    body?: string,
    responsePolicy?: {
      readonly signal?: AbortSignal;
      readonly maxResponseBytes?: number;
      readonly discardBodyWhenNotOk?: boolean;
    }
  ): Promise<Response> {
    const request = requestOptions(method, headers, body, responsePolicy?.signal);
    if (socks5Url === undefined) {
      const response = await this.#request(url, request);
      if (responsePolicy?.discardBodyWhenNotOk === true && !response.ok)
        return discardResponseBody(response);
      return response.ok && responsePolicy === undefined
        ? response
        : bufferResponse(response, responsePolicy?.maxResponseBytes);
    }
    validateSocks5Url(socks5Url);
    const dispatcher = new Socks5ProxyAgent(socks5Url);
    try {
      const response = await this.#request(url, {
        ...request,
        dispatcher
      } as RequestInit & { readonly dispatcher: Dispatcher });
      return responseWithDispatcherLifecycle(response, dispatcher, responsePolicy);
    } catch (error) {
      await dispatcher.destroy(error instanceof Error ? error : null).catch(() => undefined);
      throw error;
    }
  }

  #recordAudit(
    actorUserId: number,
    credential: {
      readonly id: string;
      readonly name: string;
      readonly ownership: ResourceOwnership;
    },
    eventType: string,
    metadata: Readonly<Record<string, unknown>> = {},
    outcome: Pick<AuditEvent, 'result' | 'errorCode'> = {}
  ): void {
    emitAudit(
      this.database,
      resourceAuditEvent(
        { eventType, actorUserId, targetType: 'CREDENTIAL', targetId: credential.id, ...outcome },
        { name: credential.name, ...credential.ownership },
        metadata
      )
    );
  }

  async #requireManagedCredential(
    actorUserId: number,
    credentialId: string
  ): Promise<CredentialRecord> {
    const credential = await this.#requireCredential(credentialId);
    if (!(await this.#scopes.canActorManageOwnership(actorUserId, credential.ownership)))
      throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
    return credential;
  }

  async #requireCredential(credentialId: string): Promise<CredentialRecord> {
    const credential = (await this.#readDocument()).credentials.find(
      (value) => value.id === credentialId
    );
    if (credential === undefined) throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
    return credential;
  }

  async #modelCounts(connection: CredentialTransaction): Promise<Map<string, number>> {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT JSON_UNQUOTE(JSON_EXTRACT(credential,'$.credentialId')) AS credential_id,
              COUNT(*) AS imported_model_count
       FROM mar_agent_models
       WHERE JSON_UNQUOTE(JSON_EXTRACT(credential,'$.type'))='CREDENTIAL_REF'
       GROUP BY credential_id`
    );
    return new Map(
      rows.flatMap((row) => {
        const id = row['credential_id'];
        const count = Number(row['imported_model_count']);
        return typeof id === 'string' && Number.isSafeInteger(count) && count >= 0
          ? [[id, count] as const]
          : [];
      })
    );
  }

  async #readDocument(): Promise<CredentialDocument> {
    return this.#documentStore.read();
  }

  async #mutateDocument<T>(
    mutate: (document: CredentialDocument, connection: CredentialTransaction) => T | Promise<T>,
    validateCommit?: () => void,
    owner?: CodexCredentialOwnership
  ): Promise<T> {
    return this.#documentStore.mutate(
      mutate,
      validateCommit,
      owner ? async (db) => this.#scopes.lockOwner?.(db, owner) : undefined
    );
  }
}

function sameCredentialRequest(current: CredentialRecord, requested: CredentialRecord): boolean {
  return (
    current.accessToken === requested.accessToken &&
    current.refreshToken === requested.refreshToken &&
    current.accountId === requested.accountId &&
    sameNetworkBinding(current, requested)
  );
}

function sameRefreshIdentity(current: CredentialRecord, requested: CredentialRecord): boolean {
  return (
    current.type === requested.type &&
    current.accessToken === requested.accessToken &&
    current.refreshToken === requested.refreshToken &&
    current.accountId === requested.accountId &&
    current.chatgpt?.subject === requested.chatgpt?.subject &&
    current.chatgpt?.clientId === requested.chatgpt?.clientId
  );
}

function retainCredentialFailureStatus(
  current: CredentialRecord['status'],
  checked: CredentialRecord['status']
): CredentialRecord['status'] {
  if (current === 'REAUTH_REQUIRED' || checked === 'REAUTH_REQUIRED') return 'REAUTH_REQUIRED';
  if (current === 'DEGRADED' || checked === 'DEGRADED') return 'DEGRADED';
  return 'ACTIVE';
}

interface ParsedTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly accountId: string;
  readonly accessTokenExpiresAt: number | null;
}

function parseTokenResponse(raw: unknown, current: CredentialRecord | undefined): ParsedTokens {
  const value = asRecord(raw);
  const accessToken = requiredString(value['access_token'], 131_072);
  const refreshToken = optionalString(value['refresh_token'], 131_072) ?? current?.refreshToken;
  if (refreshToken === undefined) throw new Error('CODEX_TOKEN_RESPONSE_INVALID');
  const claims = jwtClaims(optionalString(value['id_token'], 131_072) ?? accessToken);
  const auth = asOptionalRecord(claims['https://api.openai.com/auth']);
  const accountId = optionalString(auth?.['chatgpt_account_id'], 512) ?? current?.accountId;
  if (accountId === undefined) throw new Error('CODEX_TOKEN_ACCOUNT_MISSING');
  const expiration = jwtExpiration(accessToken);
  return {
    accessToken,
    refreshToken,
    accountId,
    accessTokenExpiresAt: expiration
  };
}

function credentialFromTokens(input: {
  readonly id: string;
  readonly name: string;
  readonly ownership: CodexCredentialOwnership;
  readonly tokens: ParsedTokens;
  readonly proxy: string | null;
  readonly networkProxyId?: string;
  readonly now: number;
  readonly revision: number;
}): CredentialRecord {
  return credentialRecordSchema.parse({
    id: input.id,
    name: input.name,
    type: 'CODEX_OAUTH',
    ownership: input.ownership,
    status: 'ACTIVE',
    accessToken: input.tokens.accessToken,
    refreshToken: input.tokens.refreshToken,
    accountId: input.tokens.accountId,
    accessTokenExpiresAt: input.tokens.accessTokenExpiresAt,
    lastRefreshAt: input.now,
    lastCheckedAt: null,
    proxy: input.proxy,
    ...(input.networkProxyId ? { networkProxyId: input.networkProxyId } : {}),
    revision: input.revision,
    createdAt: input.now,
    updatedAt: input.now
  });
}

function summary(credential: CredentialRecord): CodexCredentialSummary {
  const proxy =
    credential.proxy === null
      ? ({ configured: false } as const)
      : (() => {
          const value = new URL(credential.proxy);
          return {
            configured: true as const,
            host: value.hostname,
            port: Number(value.port || 1080),
            hasUsername: value.username.length > 0
          };
        })();
  return {
    id: credential.id,
    name: credential.name,
    type: credential.type,
    ...(credential.chatgpt === undefined
      ? {}
      : {
          authorization: credential.chatgpt.scopes.includes(CHATGPT_PLAN_SCOPE)
            ? ('AUTHORIZED' as const)
            : ('UNAUTHORIZED' as const),
          earliestRefreshAt: credential.chatgpt.earliestRefreshAt
        }),
    ownership: credential.ownership,
    status: credential.status,
    accessTokenExpiresAt: credential.accessTokenExpiresAt,
    lastRefreshAt: credential.lastRefreshAt,
    lastCheckedAt: credential.lastCheckedAt,
    accountId: credential.accountId,
    proxy,
    revision: credential.revision
  };
}

function normalizeCredentialUsage(
  rateLimitRaw: unknown,
  profileRaw: unknown,
  fetchedAt: number
): CodexCredentialUsage {
  const rateLimits = normalizeUsage(rateLimitRaw, fetchedAt);
  const profile = normalizeUsageProfile(profileRaw, fetchedAt);
  const parsed = codexCredentialUsageSchema.safeParse({
    ...rateLimits,
    profile
  });
  if (!parsed.success) throw new Error('CODEX_USAGE_RESPONSE_INVALID');
  return parsed.data;
}

function normalizeUsage(raw: unknown, fetchedAt: number): RunnerUsage {
  const rateLimit = asOptionalRecord(asOptionalRecord(raw)?.['rate_limit']);
  const windows = (
    [
      normalizeUsageWindow(rateLimit?.['primary_window'], 'primary_window'),
      normalizeUsageWindow(rateLimit?.['secondary_window'], 'secondary_window')
    ] as const
  ).filter((window): window is RunnerUsageWindow => window !== undefined);
  if (windows.length === 0) throw new Error('CODEX_USAGE_RESPONSE_INVALID');
  const parsed = runnerUsageSchema.safeParse({
    runner: 'codex',
    windows,
    fetchedAt,
    cached: false
  });
  if (!parsed.success) throw new Error('CODEX_USAGE_RESPONSE_INVALID');
  return parsed.data;
}

function normalizeUsageProfile(raw: unknown, fetchedAt: number): CodexCredentialUsage['profile'] {
  const root = asOptionalRecord(raw);
  if (root === undefined) throw new Error('CODEX_USAGE_RESPONSE_INVALID');
  const stats = asOptionalRecord(root['stats']) ?? root;
  const rawBuckets = Array.isArray(root['daily_usage_buckets'])
    ? root['daily_usage_buckets']
    : Array.isArray(stats['daily_usage_buckets'])
      ? stats['daily_usage_buckets']
      : undefined;
  if (
    stats === root &&
    rawBuckets === undefined &&
    !Object.prototype.hasOwnProperty.call(root, 'lifetime_tokens')
  )
    throw new Error('CODEX_USAGE_RESPONSE_INVALID');
  const buckets = new Map<string, number>();
  for (const rawBucket of rawBuckets ?? []) {
    const bucket = asOptionalRecord(rawBucket);
    if (bucket === undefined) continue;
    const startDate = optionalUsageDate(bucket['start_date'] ?? bucket['date']);
    const tokens = optionalUsageMetric(bucket['tokens']);
    if (startDate === undefined || tokens === undefined) continue;
    buckets.set(startDate, tokens);
  }
  const metadata = asOptionalRecord(root['metadata']);
  const upstreamStatsAsOf =
    optionalUsageDate(metadata?.['stats_as_of']) ??
    optionalUsageDate(root['stats_as_of']) ??
    optionalUsageDate(stats['stats_as_of']) ??
    null;
  const today = losAngelesUsageDate(fetchedAt);
  const statsAsOf = offsetUsageDate(today, -1);
  const sevenDaysAnchor = [...buckets.keys()].sort().at(-1) ?? upstreamStatsAsOf;
  const sevenDaysEnd =
    sevenDaysAnchor === today ? offsetUsageDate(sevenDaysAnchor, -1) : sevenDaysAnchor;
  const sevenDayBuckets =
    sevenDaysEnd === null
      ? []
      : (() => {
          const sevenDaysStart = offsetUsageDate(sevenDaysEnd, -6);
          return [...buckets.entries()].filter(
            ([startDate]) => startDate >= sevenDaysStart && startDate <= sevenDaysEnd
          );
        })();
  const parsed = codexUsageProfileSchema.safeParse({
    lifetimeTokens: usageMetric(stats, root, 'lifetime_tokens'),
    currentDayTokens: buckets.get(statsAsOf) ?? null,
    lastSevenDaysTokens:
      sevenDayBuckets.length === 0
        ? null
        : sevenDayBuckets.reduce((total, [, tokens]) => total + tokens, 0),
    statsAsOf,
    dailyUsageBuckets: [...buckets.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([startDate, tokens]) => ({ startDate, tokens }))
  });
  if (!parsed.success) throw new Error('CODEX_USAGE_RESPONSE_INVALID');
  return parsed.data;
}

function usageMetric(
  stats: Record<string, unknown>,
  root: Record<string, unknown>,
  key: string
): number | null {
  const value = Object.prototype.hasOwnProperty.call(stats, key) ? stats[key] : root[key];
  if (value === undefined || value === null) return null;
  return (
    optionalUsageMetric(value) ??
    (() => {
      throw new Error('CODEX_USAGE_RESPONSE_INVALID');
    })()
  );
}

function optionalUsageMetric(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function optionalUsageDate(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return undefined;
  const date = new Date(`${value}T00:00:00.000Z`);
  return date.toISOString().slice(0, 10) === value ? value : undefined;
}

function losAngelesUsageDate(timestamp: number): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(timestamp);
  const value = (type: 'year' | 'month' | 'day') => parts.find((part) => part.type === type)!.value;
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function offsetUsageDate(value: string, days: number): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function normalizeUsageWindow(
  raw: unknown,
  fallbackId: 'primary_window' | 'secondary_window'
): RunnerUsageWindow | undefined {
  const window = asOptionalRecord(raw);
  if (window === undefined) return undefined;
  const usedPercentage = finiteNumber(
    window['used_percent'] ?? window['used_percentage'] ?? window['utilization']
  );
  if (usedPercentage === undefined || usedPercentage < 0 || usedPercentage > 100) return undefined;
  const durationSeconds = finiteNumber(window['limit_window_seconds']);
  if (durationSeconds === undefined || durationSeconds <= 0) return undefined;
  const identity = usageWindowIdentity(durationSeconds, fallbackId);
  return {
    ...identity,
    usedPercentage,
    resetsAt: usageTimestamp(window['reset_at'] ?? window['resets_at'])
  };
}

function usageWindowIdentity(
  durationSeconds: number,
  fallbackId: 'primary_window' | 'secondary_window'
): Pick<RunnerUsageWindow, 'id' | 'label'> {
  if (approximately(durationSeconds, 5 * 60 * 60))
    return { id: 'five_hour', label: '5-hour limit' };
  if (approximately(durationSeconds, 7 * 24 * 60 * 60))
    return { id: 'seven_day', label: '7-day limit' };
  const durationMinutes = Math.max(1, Math.round(durationSeconds / 60));
  if (durationMinutes % (24 * 60) === 0) {
    const days = durationMinutes / (24 * 60);
    return { id: fallbackId, label: `${days}-day limit` };
  }
  if (durationMinutes % 60 === 0) {
    const hours = durationMinutes / 60;
    return { id: fallbackId, label: `${hours}-hour limit` };
  }
  return { id: fallbackId, label: `${durationMinutes}-minute limit` };
}

function approximately(value: number, expected: number): boolean {
  return Math.abs(value - expected) / expected <= 0.1;
}

function usageTimestamp(value: unknown): number | null {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^[0-9]+(?:\.[0-9]+)?$/u.test(value)
        ? Number(value)
        : undefined;
  if (numeric !== undefined && Number.isFinite(numeric) && numeric >= 0)
    return Math.floor(numeric < 10_000_000_000 ? numeric * 1000 : numeric);
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function finiteNumber(value: unknown): number | undefined {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim().length > 0
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function catalogHeaders(credential: CredentialRecord, userAgent: string): Record<string, string> {
  return {
    authorization: `Bearer ${credential.accessToken}`,
    'ChatGPT-Account-ID': credential.accountId,
    originator: ORIGINATOR,
    'user-agent': userAgent
  };
}

function codexUsageUrl(codexBaseUrl: string): string {
  const suffix = '/codex';
  if (!codexBaseUrl.endsWith(suffix)) throw new Error('CODEX_ENDPOINT_INVALID');
  return `${codexBaseUrl.slice(0, -suffix.length)}/wham/usage`;
}

function codexProfileUsageUrl(codexBaseUrl: string): string {
  const suffix = '/codex';
  if (!codexBaseUrl.endsWith(suffix)) throw new Error('CODEX_ENDPOINT_INVALID');
  return `${codexBaseUrl.slice(0, -suffix.length)}/wham/profiles/me`;
}

function requestOptions(
  method: string,
  headers: Record<string, string>,
  body?: string,
  signal?: AbortSignal
): RequestInit {
  const deadline = AbortSignal.timeout(10_000);
  return {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline
  };
}

async function responseWithDispatcherLifecycle(
  response: Response,
  dispatcher: Dispatcher,
  policy?: {
    readonly maxResponseBytes?: number;
    readonly discardBodyWhenNotOk?: boolean;
  }
): Promise<Response> {
  try {
    const buffered =
      policy?.discardBodyWhenNotOk === true && !response.ok
        ? await discardResponseBody(response)
        : await bufferResponse(response, policy?.maxResponseBytes);
    await dispatcher.close().catch(() => undefined);
    return buffered;
  } catch (error) {
    await dispatcher.destroy(error instanceof Error ? error : null).catch(() => undefined);
    throw error;
  }
}

async function bufferResponse(response: Response, maxBytes?: number): Promise<Response> {
  const body =
    response.body === null
      ? null
      : maxBytes === undefined
        ? await response.arrayBuffer()
        : await boundedResponseBody(response.body, maxBytes);
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

async function discardResponseBody(response: Response): Promise<Response> {
  await response.body?.cancel();
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

async function boundedResponseBody(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number
): Promise<ArrayBuffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(RESPONSE_BODY_LIMIT_EXCEEDED);
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new ArrayBuffer(bytes);
  const view = new Uint8Array(body);
  let offset = 0;
  for (const chunk of chunks) {
    view.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function validateSocks5Url(value: string): void {
  if (!isValidSocks5Url(value)) throw new Error('CODEX_CREDENTIAL_PROXY_INVALID');
}

function refreshFailureCode(raw: unknown): string | undefined {
  const value = asOptionalRecord(raw);
  if (value === undefined) return undefined;
  const error = value['error'];
  if (typeof error === 'string') return error.toLowerCase();
  const errorRecord = asOptionalRecord(error);
  const nested = optionalString(errorRecord?.['code'], 128);
  return (nested ?? optionalString(value['code'], 128))?.toLowerCase();
}

function jwtClaims(token: string): Record<string, unknown> {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) throw new Error('CODEX_TOKEN_RESPONSE_INVALID');
  try {
    return asRecord(JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')));
  } catch {
    throw new Error('CODEX_TOKEN_RESPONSE_INVALID');
  }
}

function jwtExpiration(token: string): number | null {
  const exp = jwtClaims(token)['exp'];
  return typeof exp === 'number' && Number.isSafeInteger(exp) && exp >= 0 ? exp * 1000 : null;
}

function credentialOwnership(
  actorUserId: number,
  ownership: z.infer<typeof credentialOwnershipInputSchema>
): CodexCredentialOwnership {
  return ownership.ownerType === 'PERSONAL'
    ? { ownerType: 'PERSONAL', ownerUserId: ownership.ownerUserId ?? actorUserId }
    : ownership;
}

function normalizedHttpsBase(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('CODEX_ENDPOINT_INVALID');
  return url.toString().replace(/\/$/u, '');
}

function boundedText(value: string, maximum: number): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > maximum) throw new Error('CODEX_CONFIGURATION_INVALID');
  return normalized;
}

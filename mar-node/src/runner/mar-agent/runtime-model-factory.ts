import {
  AgentError,
  SecretValue,
  type AgentModelConfiguration,
  type ModelCredential,
  type ModelCredentialAcquireReason,
  type ModelCredentialProvider
} from '@myagentroam/agent';
import {
  marAgentRuntimeModelConfigurationSchema,
  resolveMarAgentDefaultReasoningEffort,
  resolveMarAgentRuntimeContextGcMode,
  type MarAgentRuntimeModelConfiguration,
  type RuntimeCredentialTicket
} from '@myagentroam/protocol';
import { nodeLog } from '../../operational.js';
import type { RuntimeCredentialControlService } from '../../service/runtime-credential-control-service.js';

export interface MarAgentRuntimeModel extends AgentModelConfiguration {
  readonly unifiedCompact?: boolean;
}

export function sdkModelConfigurations(
  models: readonly MarAgentRuntimeModel[]
): AgentModelConfiguration[] {
  return models.map(({ unifiedCompact: _unifiedCompact, ...model }) => model);
}

interface RuntimeModelContext {
  readonly runtimeScopeId?: string;
  readonly executionId: string;
}

export interface ConnectorCredentialProviderContext {
  readonly runtimeScopeId: string;
  readonly executionId: string;
  readonly scene: import('@myagentroam/protocol').ConnectorScene;
  readonly instanceId: string;
  readonly bindingRevision: number;
  readonly conversationId?: string;
  readonly templateId?: string;
}

class PendingCredentialResolution {
  forceUnauthorized = false;
  promise!: Promise<ModelCredential>;

  constructor(
    readonly abort: AbortController,
    public reason: ModelCredentialAcquireReason
  ) {}
}

interface TicketState {
  ticket: RuntimeCredentialTicket;
  credential?: ModelCredential;
  pending?: PendingCredentialResolution;
  readonly providers: Set<ServerRuntimeCredentialProvider>;
  refreshTimer?: NodeJS.Timeout;
  released: boolean;
}

// Refresh while the cached credential still has a useful offline lifetime.
const CREDENTIAL_REFRESH_WINDOW_MS = 5 * 60_000;
const EXPIRY_MARGIN_MS = 60_000;
const CREDENTIAL_REFRESH_RETRY_MS = 30_000;

export class MarAgentRuntimeModelFactory {
  constructor(
    private readonly control: Pick<RuntimeCredentialControlService, 'resolve'>,
    private readonly now: () => number = Date.now
  ) {}

  create(
    configurations: readonly MarAgentRuntimeModelConfiguration[],
    context: RuntimeModelContext
  ): MarAgentRuntimeModel[] {
    const tickets = new Map<string, TicketState>();
    const providers: ServerRuntimeCredentialProvider[] = [];
    try {
      return configurations.map((raw) => {
        const configuration = marAgentRuntimeModelConfigurationSchema.parse(raw);
        const model = {
          id: configuration.id,
          name: configuration.name,
          protocol: configuration.protocol,
          baseUrl: configuration.baseUrl,
          modelId: configuration.modelId,
          contextWindowTokens: configuration.contextWindowTokens,
          maxOutputTokens: configuration.maxOutputTokens,
          inputCapabilities: configuration.inputCapabilities,
          outputCapabilities: configuration.outputCapabilities,
          reasoningEfforts: configuration.reasoningEfforts,
          defaultReasoningEffort: resolveMarAgentDefaultReasoningEffort(
            configuration.defaultReasoningEffort,
            configuration.reasoningEfforts
          ),
          conversationModel: configuration.conversationModel ?? true,
          subagentModel: configuration.subagentModel ?? false,
          unifiedCompact: configuration.unifiedCompact ?? false,
          titleGeneration: configuration.titleGeneration,
          codeMode: configuration.codeMode,
          contextGcMode: resolveMarAgentRuntimeContextGcMode(configuration.contextGcMode),
          ...(configuration.serviceTier === undefined
            ? {}
            : { serviceTier: configuration.serviceTier }),
          hostedWebSearch: configuration.hostedWebSearch,
          useResourceUrl: configuration.useResourceUrl,
          ...(configuration.responsesTransport === undefined
            ? {}
            : { responsesTransport: configuration.responsesTransport }),
          responsesToolNamespace: configuration.responsesToolNamespace,
          ...(configuration.responsesOptionalParameters === undefined
            ? {}
            : {
                responsesOptionalParameters: configuration.responsesOptionalParameters
              }),
          ...(configuration.inputCapabilities.includes('VIDEO')
            ? {
                responsesNativeVideo:
                  configuration.responsesNativeVideo ??
                  configuration.protocol === 'OPENAI_RESPONSES'
              }
            : {}),
          responsesPreviousResponseId: configuration.responsesPreviousResponseId,
          ...(configuration.responsesConfigurationUpdates === undefined
            ? {}
            : { responsesConfigurationUpdates: configuration.responsesConfigurationUpdates }),
          enabled: configuration.enabled
        };
        const { credential } = configuration;
        if (credential.type === 'INLINE_API_KEY')
          return {
            ...model,
            apiKey: new SecretValue(credential.value),
            ...(configuration.socks5Url === undefined
              ? {}
              : { socks5Url: new SecretValue(configuration.socks5Url) })
          };
        if (credential?.type !== 'RUNTIME_TICKET')
          throw new AgentError(
            'MAR_AGENT_RUNTIME_MODEL_CREDENTIAL_INVALID',
            'The runtime model credential is invalid.'
          );
        if (
          context.runtimeScopeId === undefined ||
          context.runtimeScopeId !== credential.ticket.runtimeScopeId ||
          !credential.ticket.allowedModelIds.includes(configuration.id)
        )
          throw new AgentError(
            'MAR_AGENT_RUNTIME_CREDENTIAL_SCOPE_INVALID',
            'The runtime credential does not authorize this execution or model.'
          );
        const provider = runtimeProvider(
          credential,
          configuration.id,
          context,
          tickets,
          providers,
          this.control,
          this.now
        );
        return {
          ...model,
          credentialProvider: provider
        } satisfies MarAgentRuntimeModel;
      });
    } catch (error) {
      for (const provider of providers) void provider.close();
      throw error;
    }
  }

  createConnectorCredentialProvider(
    ticket: RuntimeCredentialTicket,
    context: ConnectorCredentialProviderContext
  ): ModelCredentialProvider {
    const binding = ticket.connector;
    if (
      ticket.purpose !== 'IMAGE_GENERATION' ||
      binding === undefined ||
      binding.instanceId !== context.instanceId ||
      binding.bindingRevision !== context.bindingRevision ||
      // The Node can narrow a workspace message to Plan after Server preparation.
      // The loader has already checked the scope of the prepared grant.
      (binding.scene !== context.scene && !(binding.scene === 'RUN' && context.scene === 'PLAN')) ||
      binding.conversationId !== context.conversationId ||
      binding.templateId !== context.templateId ||
      ticket.runtimeScopeId !== context.runtimeScopeId ||
      !ticket.allowedModelIds.includes('image-generation')
    )
      throw new AgentError(
        'MAR_AGENT_RUNTIME_CREDENTIAL_SCOPE_INVALID',
        'The connector credential does not authorize this execution.'
      );
    return runtimeProvider(
      { credentialId: ticket.credentialId, ticket },
      'image-generation',
      { runtimeScopeId: context.runtimeScopeId, executionId: context.executionId },
      new Map(),
      [],
      this.control,
      this.now
    );
  }
}

function runtimeProvider(
  credential: { readonly credentialId: string; readonly ticket: RuntimeCredentialTicket },
  consumerId: string,
  context: RuntimeModelContext,
  tickets: Map<string, TicketState>,
  providers: ServerRuntimeCredentialProvider[],
  control: Pick<RuntimeCredentialControlService, 'resolve'>,
  now: () => number
): ServerRuntimeCredentialProvider {
  if (
    context.runtimeScopeId === undefined ||
    context.runtimeScopeId !== credential.ticket.runtimeScopeId ||
    !credential.ticket.allowedModelIds.includes(consumerId)
  )
    throw new AgentError(
      'MAR_AGENT_RUNTIME_CREDENTIAL_SCOPE_INVALID',
      'The runtime credential does not authorize this execution or model.'
    );
  const key = `${credential.credentialId}\0${credential.ticket.runtimeScopeId}\0${credential.ticket.purpose ?? 'MODEL'}`;
  let state = tickets.get(key);
  if (state === undefined) {
    state = {
      ticket: credential.ticket,
      providers: new Set(),
      released: false
    };
    tickets.set(key, state);
  } else if (!sameRuntimeCredentialTicket(state.ticket, credential.ticket))
    throw new AgentError(
      'MAR_AGENT_RUNTIME_CREDENTIAL_SCOPE_INVALID',
      'The runtime credential does not authorize this execution or model.'
    );
  const provider = new ServerRuntimeCredentialProvider(
    control,
    state,
    consumerId,
    context.runtimeScopeId,
    context.executionId,
    now
  );
  providers.push(provider);
  return provider;
}

class ServerRuntimeCredentialProvider implements ModelCredentialProvider {
  readonly #pending = new Set<AbortController>();
  #closed = false;

  constructor(
    private readonly control: Pick<RuntimeCredentialControlService, 'resolve'>,
    private readonly state: TicketState,
    private readonly modelId: string,
    private readonly runtimeScopeId: string,
    private readonly executionId: string,
    private readonly now: () => number
  ) {
    this.state.providers.add(this);
    scheduleRefresh(this.state, this.now);
  }

  async acquire(reason: ModelCredentialAcquireReason): Promise<ModelCredential> {
    if (this.#closed || this.state.released)
      throw new AgentError(
        'MAR_AGENT_RUNTIME_CREDENTIAL_PROVIDER_CLOSED',
        'The runtime credential provider is closed.'
      );
    if (isReusableCredential(this.state.credential, this.now())) {
      if (isWithinExpiryMargin(this.state.ticket.expiresAt, this.now()))
        this.refreshAutomatically();
      return this.state.credential;
    }

    const abort = new AbortController();
    this.#pending.add(abort);
    try {
      const pending = this.pendingResolution(reason);
      return await waitForCredential(pending.promise, abort.signal);
    } finally {
      this.#pending.delete(abort);
    }
  }

  invalidate(revision: number): void {
    if (this.state.credential?.revision === revision) delete this.state.credential;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending) pending.abort();
    this.#pending.clear();
    this.state.providers.delete(this);
    if (this.state.providers.size === 0) {
      this.state.released = true;
      delete this.state.credential;
      clearRefreshTimer(this.state);
      this.state.pending?.abort.abort();
    }
  }

  refreshAutomatically(): void {
    if (this.#closed || this.state.released) return;
    const pending = this.pendingResolution('REQUEST', true);
    void pending.promise.catch(() => undefined);
  }

  private pendingResolution(
    reason: ModelCredentialAcquireReason,
    automatic = false
  ): PendingCredentialResolution {
    const current = this.state.pending;
    if (current !== undefined) {
      if (reason === 'UNAUTHORIZED' && current.reason !== 'UNAUTHORIZED')
        current.forceUnauthorized = true;
      return current;
    }

    clearRefreshTimer(this.state);
    const abort = new AbortController();
    const pending = new PendingCredentialResolution(abort, reason);
    pending.promise = this.runResolution(pending, abort.signal);
    this.state.pending = pending;
    pending.promise.then(
      () => {
        if (this.state.pending !== pending) return;
        delete this.state.pending;
        scheduleRefresh(this.state, this.now, CREDENTIAL_REFRESH_RETRY_MS);
      },
      (error: unknown) => {
        if (this.state.pending !== pending) return;
        delete this.state.pending;
        scheduleRefresh(this.state, this.now, CREDENTIAL_REFRESH_RETRY_MS);
        if (!this.state.released) {
          nodeLog('runner.mar-agent.credential.resolve_failed', {
            executionId: this.executionId,
            automatic,
            reason: pending.reason,
            remainingMs: this.state.credential
              ? this.state.credential.expiresAt - this.now()
              : null,
            code: error instanceof AgentError ? error.code : 'UNKNOWN'
          });
        }
      }
    );
    return pending;
  }

  private async runResolution(
    pending: PendingCredentialResolution,
    signal: AbortSignal
  ): Promise<ModelCredential> {
    const credential = await this.resolveFromServer(pending.reason, signal);
    if (pending.reason === 'UNAUTHORIZED' || !pending.forceUnauthorized) return credential;
    if (this.state.credential?.revision === credential.revision) delete this.state.credential;
    pending.reason = 'UNAUTHORIZED';
    return this.resolveFromServer(pending.reason, signal);
  }

  private async resolveFromServer(
    reason: ModelCredentialAcquireReason,
    signal: AbortSignal
  ): Promise<ModelCredential> {
    const response = await this.control.resolve(
      {
        ticket: this.state.ticket,
        modelId: this.modelId,
        runtimeScopeId: this.runtimeScopeId,
        executionId: this.executionId,
        reason
      },
      signal
    );
    if (this.state.released)
      throw new AgentError(
        'MAR_AGENT_RUNTIME_CREDENTIAL_PROVIDER_CLOSED',
        'The runtime credential provider is closed.'
      );
    if ('error' in response) throw new AgentError(response.error.code, response.error.message);
    this.state.ticket = response.nextTicket;
    const credential: ModelCredential = {
      revision: response.credential.revision,
      expiresAt: response.credential.expiresAt,
      bearer: new SecretValue(response.credential.bearer),
      headers: Object.fromEntries(
        Object.entries(response.credential.headers).map(([name, value]) => [
          name,
          new SecretValue(value)
        ])
      ),
      ...(response.credential.socks5Url === undefined
        ? {}
        : { socks5Url: new SecretValue(response.credential.socks5Url) })
    };
    this.state.credential = credential;
    return credential;
  }
}

function isReusableCredential(
  credential: ModelCredential | undefined,
  now: number
): credential is ModelCredential {
  return credential !== undefined && !isWithinExpiryMargin(credential.expiresAt, now);
}

function isWithinExpiryMargin(expiresAt: number, now: number): boolean {
  return expiresAt - now <= EXPIRY_MARGIN_MS;
}

function sameRuntimeCredentialTicket(
  first: RuntimeCredentialTicket,
  second: RuntimeCredentialTicket
): boolean {
  return (
    first.userId === second.userId &&
    first.credentialId === second.credentialId &&
    first.nodeId === second.nodeId &&
    first.workspaceId === second.workspaceId &&
    first.sessionId === second.sessionId &&
    first.runtimeScopeId === second.runtimeScopeId &&
    first.purpose === second.purpose &&
    first.issuedAt === second.issuedAt &&
    first.expiresAt === second.expiresAt &&
    first.nonce === second.nonce &&
    first.signature === second.signature &&
    first.allowedModelIds.length === second.allowedModelIds.length &&
    first.allowedModelIds.every((modelId, index) => modelId === second.allowedModelIds[index])
  );
}

function scheduleRefresh(state: TicketState, now: () => number, minimumDelayMs = 0): void {
  clearRefreshTimer(state);
  if (state.released || state.pending !== undefined || state.providers.size === 0) return;
  const timestamp = now();
  if (state.ticket.expiresAt <= timestamp) return;
  const refreshAt = Math.min(
    state.ticket.expiresAt - EXPIRY_MARGIN_MS,
    (state.credential?.expiresAt ?? Number.POSITIVE_INFINITY) - CREDENTIAL_REFRESH_WINDOW_MS
  );
  const delay = Math.max(minimumDelayMs, refreshAt - timestamp);
  if (timestamp + delay > state.ticket.expiresAt) return;
  const timer = setTimeout(() => {
    if (state.refreshTimer === timer) delete state.refreshTimer;
    const provider = state.providers.values().next().value as
      ServerRuntimeCredentialProvider | undefined;
    provider?.refreshAutomatically();
  }, delay);
  timer.unref();
  state.refreshTimer = timer;
}

function clearRefreshTimer(state: TicketState): void {
  if (state.refreshTimer === undefined) return;
  clearTimeout(state.refreshTimer);
  delete state.refreshTimer;
}

function waitForCredential(
  pending: Promise<ModelCredential>,
  signal: AbortSignal
): Promise<ModelCredential> {
  if (signal.aborted)
    return Promise.reject(
      new AgentError(
        'MAR_AGENT_RUNTIME_CREDENTIAL_PROVIDER_CLOSED',
        'The runtime credential provider is closed.'
      )
    );
  return new Promise((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(
        new AgentError(
          'MAR_AGENT_RUNTIME_CREDENTIAL_PROVIDER_CLOSED',
          'The runtime credential provider is closed.'
        )
      );
    };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    pending.then(
      (credential) => {
        cleanup();
        resolve(credential);
      },
      (error) => {
        cleanup();
        reject(error);
      }
    );
  });
}

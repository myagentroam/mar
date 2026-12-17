import { randomUUID } from 'node:crypto';
import {
  preparedConnectorLimits,
  CHATGPT_RESOURCE,
  OPENAI_IMAGE_EDIT_ENDPOINT,
  OPENAI_IMAGE_GENERATION_ENDPOINT,
  XAI_SUBSCRIPTION_BASE_URL,
  encodeMarAgentRuntimeContextGcMode,
  marAgentRuntimeModelConfigurationSchema,
  resolveMarAgentDefaultReasoningEffort,
  type MarAgentRuntimeCredentialCapability,
  type MarAgentRuntimeModelConfiguration,
  type MarAgentStoredModelConfiguration,
  type NodeCapabilities,
  type PreparedConnector,
  type ConnectorScene,
  type ConnectorPackage,
  type RuntimeCredentialTicket
} from '@myagentroam/protocol';
import type { MarAgentModelService } from './mar-agent-model-service.js';
import type { RuntimeCredentialService } from './runtime-credential-service.js';
import type { MarAgentCompactService } from './mar-agent-compact-service.js';
import type { ConnectorConfigurationService } from './connector-configuration-service.js';
import { connectorPackageStatus } from './connector-package-status.js';
export { MarAgentCompactService } from './mar-agent-compact-service.js';
import type { MarAgentRuntimeCompactConfiguration } from '@myagentroam/protocol';

interface MarAgentRuntimeModelServiceOptions {
  readonly allowHostedPersonal?: () => Promise<boolean>;
  readonly compact?: Pick<MarAgentCompactService, 'runtime'>;
  readonly models: Pick<MarAgentModelService, 'storedConfigurationsForUser'> &
    Partial<Pick<MarAgentModelService, 'stored' | 'resourceInputEnabled'>>;
  readonly connectors?: Pick<
    ConnectorConfigurationService,
    'selectForExecution' | 'forLegacyExecution'
  >;
  readonly tickets: Pick<RuntimeCredentialService, 'issue'> &
    Partial<Pick<RuntimeCredentialService, 'issueConnectorStaticCredential'>>;
  readonly capability: (nodeId: string) => MarAgentRuntimeCredentialCapability | undefined;
  readonly nodeCapabilities?: (nodeId: string) => NodeCapabilities | undefined;
  readonly onConnectorBudgetExceeded?: (packageId: string, version: string) => void;
  readonly packages?: readonly ConnectorPackage[];
  readonly supportsOpenAiImages?: (nodeId: string) => boolean;
  readonly id?: () => string;
}

interface RuntimeModelContext {
  readonly userId: number;
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly sessionId?: string;
  readonly selectedModelId?: string;
  readonly scene?: ConnectorScene;
  readonly conversationId?: string;
  readonly templateId?: string;
  readonly connectorsEnabled?: boolean;
  readonly connectorIds?: readonly string[];
}

interface ModelTransportTestContext {
  readonly userId: number;
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly modelId: string;
}

export interface PreparedMarAgentRuntimeModels {
  readonly compact?: MarAgentRuntimeCompactConfiguration;
  readonly runtimeScopeId: string;
  readonly model?: MarAgentRuntimeModelConfiguration;
  readonly models: readonly MarAgentRuntimeModelConfiguration[];
  readonly connectors?: readonly PreparedConnector[];
}

/** Projects authorized models and deployment settings into one execution snapshot.
 * Persistence remains with the model/settings services; Node and SDK own execution.
 */
export class MarAgentRuntimeModelService {
  readonly compact: MarAgentRuntimeModelServiceOptions['compact'];
  readonly #allowHostedPersonal: MarAgentRuntimeModelServiceOptions['allowHostedPersonal'];
  readonly #models: MarAgentRuntimeModelServiceOptions['models'];
  readonly #connectors: MarAgentRuntimeModelServiceOptions['connectors'];
  readonly #supportsOpenAiImages: NonNullable<
    MarAgentRuntimeModelServiceOptions['supportsOpenAiImages']
  >;
  readonly #tickets: MarAgentRuntimeModelServiceOptions['tickets'];
  readonly #capability: MarAgentRuntimeModelServiceOptions['capability'];
  readonly #nodeCapabilities: MarAgentRuntimeModelServiceOptions['nodeCapabilities'];
  readonly #onConnectorBudgetExceeded: MarAgentRuntimeModelServiceOptions['onConnectorBudgetExceeded'];
  readonly #packages: NonNullable<MarAgentRuntimeModelServiceOptions['packages']>;
  readonly #id: () => string;

  constructor(options: MarAgentRuntimeModelServiceOptions) {
    this.compact = options.compact;
    this.#allowHostedPersonal = options.allowHostedPersonal;
    this.#models = options.models;
    this.#connectors = options.connectors;
    this.#supportsOpenAiImages = options.supportsOpenAiImages ?? (() => false);
    this.#tickets = options.tickets;
    this.#capability = options.capability;
    this.#nodeCapabilities = options.nodeCapabilities;
    this.#onConnectorBudgetExceeded = options.onConnectorBudgetExceeded;
    this.#packages = options.packages ?? [];
    this.#id = options.id ?? randomUUID;
  }

  async prepare(context: RuntimeModelContext): Promise<PreparedMarAgentRuntimeModels> {
    const allowPersonal =
      context.scene === 'HOSTED' && (await this.#allowHostedPersonal?.()) === true;
    const available = await this.#models.storedConfigurationsForUser(context.userId, allowPersonal);
    const capability = this.#capability(context.nodeId);
    // Filter before issuing tickets: older Nodes reject the whole catalog on an unknown enum.
    const stored = available.filter((model) => supportsMedia(model, capability));
    if (
      stored.length !== available.length &&
      (stored.length === 0 ||
        available.some(
          (model) => model.id === context.selectedModelId && !supportsMedia(model, capability)
        ))
    )
      throw new Error('CAPABILITY_VERSION_UNSUPPORTED');
    const resourceUrlsEnabled = (await this.#models.resourceInputEnabled?.()) ?? true;
    const selected =
      context.selectedModelId === undefined
        ? undefined
        : stored.find((model) => model.id === context.selectedModelId);
    if (context.selectedModelId !== undefined && selected === undefined)
      throw new Error('MAR_AGENT_MODEL_FORBIDDEN');
    if (selected !== undefined && (!selected.enabled || selected.conversationModel === false))
      throw new Error('MAR_AGENT_MODEL_DISABLED');
    const runtimeScopeId = this.#id();
    // GC belongs to Agent executions, not the shared transport projection used for one-off requests.
    if (stored.length > 0) assertContextGcCapability(capability);
    if (
      stored.some((model) => model.conversationModel === false) &&
      capability?.conversationModels !== true
    )
      throw Object.assign(new Error('CAPABILITY_VERSION_UNSUPPORTED'), {
        publicMessage: 'Upgrade this Node to use a model catalog containing auxiliary-only models.'
      });
    const grouped = groupCredentialModels(stored);
    const tickets = new Map<string, RuntimeCredentialTicket>();
    for (const [credentialId, models] of grouped) {
      if (capability?.apiVersion !== 1)
        throw new Error('MAR_AGENT_RUNTIME_CREDENTIALS_UNSUPPORTED');
      for (const model of models) assertTransportAvailable(model, capability);
      tickets.set(
        credentialId,
        await this.#tickets.issue({
          userId: context.userId,
          credentialId,
          nodeId: context.nodeId,
          workspaceId: context.workspaceId,
          ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
          runtimeScopeId,
          allowedModelIds: models.map((model) => model.id)
        })
      );
    }
    const scene = context.scene ?? 'RUN';
    const nodeCapabilities = this.#nodeCapabilities?.(context.nodeId);
    const connectorApiAvailable = nodeCapabilities?.connectors?.apiVersion === 1;
    const legacyImageProjection =
      context.connectorsEnabled !== false &&
      scene !== 'HOSTED' &&
      !connectorApiAvailable &&
      this.#nodeCapabilities !== undefined &&
      nodeCapabilities !== undefined &&
      nodeCapabilities.connectors === undefined;
    const connectors =
      context.connectorsEnabled === false || !connectorApiAvailable
        ? undefined
        : await this.#prepareConnectors({ ...context, scene }, runtimeScopeId, nodeCapabilities);
    const imageGeneration = legacyImageProjection
      ? await this.#prepareImageGeneration({ ...context, scene }, runtimeScopeId)
      : undefined;
    const models = stored.map((model) =>
      runtimeModel(
        model,
        model.credential.type === 'CREDENTIAL_REF'
          ? tickets.get(model.credential.credentialId)
          : undefined,
        imageGeneration,
        capability,
        {
          hostedPersonal: allowPersonal && model.hostedPersonal === true,
          resourceUrlsEnabled,
          contextGcMode: encodeMarAgentRuntimeContextGcMode(model.contextGcMode)
        }
      )
    );
    const compact =
      capability?.unifiedCompactControl === true ? await this.compact?.runtime(models) : undefined;
    return {
      runtimeScopeId,
      ...(compact === undefined ? {} : { compact }),
      ...(connectors === undefined || connectors.length === 0 ? {} : { connectors }),
      ...(selected === undefined
        ? {}
        : { model: models.find((model) => model.id === selected.id)! }),
      models
    };
  }

  async #prepareConnectors(
    context: RuntimeModelContext & { readonly scene: ConnectorScene },
    runtimeScopeId: string,
    nodeCapabilities: NodeCapabilities | undefined
  ): Promise<PreparedConnector[] | undefined> {
    if (
      this.#connectors === undefined ||
      (context.scene === 'HOSTED' && !context.connectorIds?.length)
    )
      return undefined;
    const selections = await this.#connectors.selectForExecution({
      userId: context.userId,
      nodeId: context.nodeId,
      workspaceId: context.workspaceId,
      scene: context.scene,
      ...(context.conversationId === undefined ? {} : { conversationId: context.conversationId }),
      ...(context.templateId === undefined ? {} : { templateId: context.templateId })
    });
    // Plan may be selected locally after workspace preparation. Never mix workspace
    // grants with a conversation grant, even on a Node supporting all modes.
    const scope: ConnectorScene[] = context.scene === 'RUN' ? ['RUN', 'PLAN'] : [context.scene];
    const result: PreparedConnector[] = [];
    let bytes = 2; // Array brackets; measure each signed entry once, including the comma.
    for (const selection of selections) {
      if (context.scene === 'HOSTED' && !context.connectorIds?.includes(selection.instanceId))
        continue;
      const scenes = nodeCapabilities?.connectors?.unifiedExecution
        ? scope
        : scope.filter((scene) => selection.legacyNodeScenes.includes(scene));
      if (!scenes.includes(context.scene)) continue;
      const descriptor =
        selection.descriptor ??
        this.#packages.find(
          (candidate) =>
            candidate.id === selection.packageId && candidate.version === selection.version
        );
      const status =
        descriptor === undefined ? undefined : connectorPackageStatus(descriptor, nodeCapabilities);
      if (status?.syncStatus !== 'READY') continue;
      try {
        const credentialBindings: NonNullable<PreparedConnector['credentialBindings']> = {};
        for (const binding of selection.bindings) {
          if (binding.type === 'CODEX_OAUTH') {
            if (binding.credentialId === undefined)
              throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
            const ticket = await this.#tickets.issue({
              userId: context.userId,
              credentialId: binding.credentialId,
              nodeId: context.nodeId,
              workspaceId: context.workspaceId,
              ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
              runtimeScopeId,
              allowedModelIds: ['image-generation'],
              purpose: 'IMAGE_GENERATION',
              connector: {
                instanceId: selection.instanceId,
                bindingRevision: selection.bindingRevision,
                scene: context.scene,
                ...(context.conversationId === undefined
                  ? {}
                  : { conversationId: context.conversationId }),
                ...(context.templateId === undefined ? {} : { templateId: context.templateId })
              }
            });
            credentialBindings[binding.name] = { type: 'CODEX_OAUTH', ticket };
            continue;
          }
          if (this.#tickets.issueConnectorStaticCredential === undefined)
            throw new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE');
          credentialBindings[binding.name] = {
            type: binding.type,
            ticket: await this.#tickets.issueConnectorStaticCredential({
              userId: context.userId,
              nodeId: context.nodeId,
              workspaceId: context.workspaceId,
              runtimeScopeId,
              packageId: selection.packageId,
              packageVersion: selection.version,
              instanceId: selection.instanceId,
              bindingRevision: selection.bindingRevision,
              name: binding.name,
              type: binding.type,
              scene: context.scene,
              ...(context.conversationId === undefined
                ? {}
                : { conversationId: context.conversationId }),
              ...(context.templateId === undefined ? {} : { templateId: context.templateId })
            })
          };
        }
        const entry: PreparedConnector = {
          ...(selection.sourceId ? { sourceId: selection.sourceId } : {}),
          packageId: selection.packageId,
          version: selection.version,
          configVersion: selection.configVersion,
          instanceId: selection.instanceId,
          bindingRevision: selection.bindingRevision,
          config: { ...selection.config },
          scenes,
          ...(Object.keys(credentialBindings).length === 0 ? {} : { credentialBindings })
        };
        const size = Buffer.byteLength(JSON.stringify(entry)) + (result.length ? 1 : 0);
        if (
          result.length >= preparedConnectorLimits.count ||
          bytes + size > preparedConnectorLimits.bytes
        ) {
          this.#onConnectorBudgetExceeded?.(entry.packageId, entry.version);
          continue;
        }
        result.push(entry);
        bytes += size;
      } catch (error) {
        // One unavailable selected connector must not remove unrelated packages or models.
        if (isKnownCredentialUnavailable(error)) continue;
        throw error;
      }
    }
    return result;
  }

  async preparePromptCompletion(
    context: RuntimeModelContext & { readonly selectedModelId: string }
  ): Promise<{
    readonly runtimeScopeId: string;
    readonly model: MarAgentRuntimeModelConfiguration;
  }> {
    const available = await this.#models.storedConfigurationsForUser(context.userId);
    const model = available.find((value) => value.id === context.selectedModelId && value.enabled);
    if (!model) throw new Error('MAR_AGENT_MODEL_FORBIDDEN');
    const capability = this.#capability(context.nodeId);
    const runtimeScopeId = this.#id();
    let ticket: RuntimeCredentialTicket | undefined;
    if (model.credential.type === 'CREDENTIAL_REF') {
      if (capability?.apiVersion !== 1)
        throw new Error('MAR_AGENT_RUNTIME_CREDENTIALS_UNSUPPORTED');
      assertTransportAvailable(model, capability);
      ticket = await this.#tickets.issue({
        userId: context.userId,
        credentialId: model.credential.credentialId,
        nodeId: context.nodeId,
        workspaceId: context.workspaceId,
        ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
        runtimeScopeId,
        allowedModelIds: [model.id]
      });
    }
    // Auxiliary generation has no image, Compact, child-agent or unrelated model authority.
    return {
      runtimeScopeId,
      model: runtimeModel(model, ticket, undefined, capability, { resourceUrlsEnabled: false })
    };
  }

  async prepareTest(context: ModelTransportTestContext): Promise<{
    readonly runtimeScopeId: string;
    readonly model: MarAgentRuntimeModelConfiguration;
  }> {
    if (this.#models.stored === undefined)
      throw new Error('MAR_AGENT_MODEL_TEST_CONFIGURATION_UNAVAILABLE');
    const model = await this.#models.stored(context.modelId);
    if (!model.enabled) throw new Error('MAR_AGENT_MODEL_DISABLED');
    const capability = this.#capability(context.nodeId);
    if (capability?.apiVersion !== 1) throw new Error('MAR_AGENT_RUNTIME_CREDENTIALS_UNSUPPORTED');
    if (model.credential.type === 'CREDENTIAL_REF') assertTransportAvailable(model, capability);
    const runtimeScopeId = this.#id();
    const ticket =
      model.credential.type === 'CREDENTIAL_REF'
        ? await this.#tickets.issue({
            userId: context.userId,
            credentialId: model.credential.credentialId,
            nodeId: context.nodeId,
            workspaceId: context.workspaceId,
            runtimeScopeId,
            allowedModelIds: [model.id]
          })
        : undefined;
    return {
      runtimeScopeId,
      model: runtimeModel(model, ticket, undefined, capability, {
        resourceUrlsEnabled: (await this.#models.resourceInputEnabled?.()) ?? true
      })
    };
  }

  async #prepareImageGeneration(
    context: RuntimeModelContext & { readonly scene: ConnectorScene },
    runtimeScopeId: string
  ) {
    if (this.#connectors === undefined || context.connectorsEnabled === false) return undefined;
    const supportsOpenAi = this.#supportsOpenAiImages(context.nodeId);
    const configuration = await this.#connectors.forLegacyExecution(
      {
        userId: context.userId,
        nodeId: context.nodeId,
        workspaceId: context.workspaceId,
        scene: context.scene,
        ...(context.conversationId === undefined ? {} : { conversationId: context.conversationId }),
        ...(context.templateId === undefined ? {} : { templateId: context.templateId })
      },
      supportsOpenAi,
      this.#capability(context.nodeId)?.modelSocks5Proxy === true
    );
    if (configuration === undefined || configuration === null) return undefined;
    if (configuration.provider === 'OPENAI' && configuration.config.authType === 'API_KEY') {
      const { apiKey, modelId, socks5Url } = configuration.config;
      if (!apiKey) return undefined;
      return {
        provider: configuration.provider,
        generateEndpoint: OPENAI_IMAGE_GENERATION_ENDPOINT,
        editEndpoint: OPENAI_IMAGE_EDIT_ENDPOINT,
        imageModelId: modelId,
        httpVersion: '1.1' as const,
        ...(socks5Url ? { socks5Url } : {}),
        credential: { type: 'INLINE_API_KEY' as const, value: apiKey }
      };
    }
    if (configuration.config.authType !== 'CODEX_OAUTH') return undefined;
    const { credentialId } = configuration.config;
    const capability = this.#capability(context.nodeId);
    if (capability?.apiVersion !== 1) throw new Error('MAR_AGENT_RUNTIME_CREDENTIALS_UNSUPPORTED');
    if (!capability.httpVersions.includes('1.1'))
      throw new Error('MAR_AGENT_MODEL_HTTP1_UNAVAILABLE');
    const ticket = await this.#tickets.issue({
      userId: context.userId,
      credentialId,
      nodeId: context.nodeId,
      workspaceId: context.workspaceId,
      ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
      runtimeScopeId,
      allowedModelIds: ['image-generation'],
      purpose: 'IMAGE_GENERATION'
    });
    return {
      // Older Nodes already understand the Codex OAuth wire discriminator.
      provider: supportsOpenAi ? 'OPENAI' : 'CODEX',
      generateEndpoint: 'https://chatgpt.com/backend-api/codex/images/generations',
      editEndpoint: 'https://chatgpt.com/backend-api/codex/images/edits',
      imageModelId: configuration.config.modelId,
      httpVersion: '1.1' as const,
      credential: {
        type: 'RUNTIME_TICKET' as const,
        credentialId,
        ticket
      }
    };
  }
}

function groupCredentialModels(
  models: readonly MarAgentStoredModelConfiguration[]
): Map<string, MarAgentStoredModelConfiguration[]> {
  const grouped = new Map<string, MarAgentStoredModelConfiguration[]>();
  for (const model of models) {
    if (model.credential.type !== 'CREDENTIAL_REF') continue;
    const group = grouped.get(model.credential.credentialId) ?? [];
    group.push(model);
    grouped.set(model.credential.credentialId, group);
  }
  return grouped;
}

function isKnownCredentialUnavailable(error: unknown): boolean {
  return (
    error instanceof Error &&
    [
      'CONNECTOR_CREDENTIAL_UNAVAILABLE',
      'CODEX_CREDENTIAL_UNAVAILABLE',
      'CODEX_CREDENTIAL_REAUTH_REQUIRED',
      'CODEX_CREDENTIAL_SCOPE_CONFLICT'
    ].includes(error.message)
  );
}

function assertTransportAvailable(
  model: MarAgentStoredModelConfiguration,
  capability: MarAgentRuntimeCredentialCapability
): void {
  if (
    model.baseUrl === XAI_SUBSCRIPTION_BASE_URL &&
    capability.responsesOptionalParameters !== true
  )
    throw new Error('MAR_AGENT_RUNTIME_CREDENTIALS_UNSUPPORTED');
  if (
    model.baseUrl === CHATGPT_RESOURCE &&
    model.credential.type === 'CREDENTIAL_REF' &&
    capability.namespacedTools !== true
  )
    throw new Error('MAR_AGENT_RUNTIME_CREDENTIALS_UNSUPPORTED');
  const transport = model.responsesTransport;
  if (transport === undefined) throw new Error('MAR_AGENT_MODEL_TRANSPORT_INVALID');
  if (transport.transport === 'WEBSOCKET') {
    if (!capability.websocket) throw new Error('MAR_AGENT_MODEL_WEBSOCKET_UNAVAILABLE');
    return;
  }
  if (!capability.httpVersions.includes(transport.httpVersion))
    throw new Error(
      transport.httpVersion === '2'
        ? 'MAR_AGENT_MODEL_HTTP2_UNAVAILABLE'
        : 'MAR_AGENT_MODEL_HTTP1_UNAVAILABLE'
    );
}

function assertContextGcCapability(
  capability: MarAgentRuntimeCredentialCapability | undefined
): void {
  if (capability?.contextGcWithThought !== true)
    throw Object.assign(new Error('CAPABILITY_VERSION_UNSUPPORTED'), {
      publicMessage: 'Upgrade this Node to use per-model Context GC settings.'
    });
}

function supportsMedia(
  model: MarAgentStoredModelConfiguration,
  capability: MarAgentRuntimeCredentialCapability | undefined
) {
  const video = model.inputCapabilities.includes('VIDEO');
  if (!capability?.mediaInput) return !video && !model.inputCapabilities.includes('AUDIO');
  return (
    !video ||
    (model.responsesNativeVideo ?? model.protocol === 'OPENAI_RESPONSES') ||
    capability.localVideoInput === true
  );
}
function runtimeModel(
  model: MarAgentStoredModelConfiguration,
  ticket: RuntimeCredentialTicket | undefined,
  imageGeneration: MarAgentRuntimeModelConfiguration['imageGeneration'],
  capability: MarAgentRuntimeCredentialCapability | undefined,
  options: {
    readonly hostedPersonal?: boolean;
    readonly resourceUrlsEnabled: boolean;
    readonly contextGcMode?: ReturnType<typeof encodeMarAgentRuntimeContextGcMode>;
  }
): MarAgentRuntimeModelConfiguration {
  if (!supportsMedia(model, capability)) throw new Error('CAPABILITY_VERSION_UNSUPPORTED');
  if (model.socks5Url !== undefined && capability?.modelSocks5Proxy !== true)
    throw new Error('CAPABILITY_VERSION_UNSUPPORTED');
  if (model.inputCapabilities.includes('IMAGE') && capability?.resourceInput !== true)
    throw new Error('MAR_AGENT_MODEL_RESOURCE_INPUT_UNAVAILABLE');
  const responses = model.protocol === 'OPENAI_RESPONSES';
  if (
    responses &&
    model.responsesPreviousResponseId &&
    model.responsesTransport?.transport !== 'WEBSOCKET' &&
    capability?.responsesHttpContinuation !== true
  )
    throw new Error('MAR_AGENT_MODEL_HTTP_CONTINUATION_UNAVAILABLE');
  if (
    responses &&
    model.credential.type === 'INLINE_API_KEY' &&
    model.responsesTransport !== undefined
  ) {
    if (capability === undefined) throw new Error('MAR_AGENT_MODEL_TRANSPORT_INVALID');
    assertTransportAvailable(model, capability);
  }
  const grok =
    model.baseUrl === XAI_SUBSCRIPTION_BASE_URL && model.credential.type === 'CREDENTIAL_REF';
  const serviceTier = grok ? undefined : model.serviceTier;
  const supportsTier =
    serviceTier !== undefined && capability?.serviceTiers?.includes(serviceTier) === true;
  if (serviceTier !== undefined && serviceTier !== 'default' && !supportsTier)
    throw new Error('MAR_AGENT_MODEL_SERVICE_TIER_UNAVAILABLE');
  return marAgentRuntimeModelConfigurationSchema.parse({
    ...(options.hostedPersonal ? { hostedPersonal: true } : {}),
    id: model.id,
    name: model.name,
    protocol: model.protocol,
    baseUrl: model.baseUrl,
    ...(model.socks5Url === undefined ? {} : { socks5Url: model.socks5Url }),
    ...(model.credential.type === 'INLINE_API_KEY'
      ? { credential: { type: 'INLINE_API_KEY', value: model.credential.value } }
      : {
          credential: {
            type: 'RUNTIME_TICKET',
            credentialId: model.credential.credentialId,
            ticket
          }
        }),
    modelId: model.modelId,
    contextWindowTokens: model.contextWindowTokens,
    maxOutputTokens: model.maxOutputTokens,
    inputCapabilities: model.inputCapabilities,
    outputCapabilities: model.outputCapabilities,
    reasoningEfforts: model.reasoningEfforts,
    defaultReasoningEffort: resolveMarAgentDefaultReasoningEffort(
      model.defaultReasoningEffort,
      model.reasoningEfforts
    ),
    conversationModel: model.conversationModel ?? true,
    subagentModel: model.subagentModel ?? false,
    titleGeneration: model.titleGeneration,
    codeMode: model.codeMode,
    ...(options.contextGcMode === undefined ? {} : { contextGcMode: options.contextGcMode }),
    unifiedCompact: model.unifiedCompact ?? false,
    ...(supportsTier ? { serviceTier } : {}),
    hostedWebSearch: model.hostedWebSearch,
    useResourceUrl: options.resourceUrlsEnabled && model.metadata?.useResourceUrl === true,
    ...(model.responsesTransport === undefined
      ? {}
      : { responsesTransport: model.responsesTransport }),
    ...(model.credential.type === 'CREDENTIAL_REF'
      ? { responsesConfigurationUpdates: model.baseUrl !== CHATGPT_RESOURCE && !grok }
      : {}),
    ...(grok
      ? {
          responsesOptionalParameters: {
            reasoningEffort: model.reasoningEfforts.length > 0,
            reasoningSummary: false,
            textVerbosity: false,
            promptCacheKey: false,
            nativeTools: false
          }
        }
      : {}),
    ...(model.baseUrl === CHATGPT_RESOURCE && model.credential.type === 'CREDENTIAL_REF'
      ? { responsesToolNamespace: 'mar' }
      : {}),
    ...(capability?.localVideoInput && model.inputCapabilities.includes('VIDEO')
      ? { responsesNativeVideo: model.responsesNativeVideo ?? responses }
      : {}),
    responsesPreviousResponseId: model.responsesPreviousResponseId,
    ...(imageGeneration === undefined ? {} : { imageGeneration }),
    enabled: model.enabled
  });
}

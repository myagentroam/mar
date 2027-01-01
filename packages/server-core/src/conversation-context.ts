import type { ConversationDirectoryBaseline, PreparedExecution } from '@myagentroam/protocol';
import {
  conversationIdInputSchema,
  conversationRuntimeSnapshotSchema,
  type ConversationTemplateSummary,
  type ConversationRuntimeSnapshot,
  type MarAgentRuntimeModelConfiguration
} from '@myagentroam/protocol';

import type { UserNodeAuthorization } from './node-access-contracts.js';
import type { ConversationNodeControl } from './conversation-contracts.js';
import type { ConversationTemplateService } from './conversation-template-service.js';
import type { MarAgentModelService } from './mar-agent-model-service.js';
import { assertLegacyModelCompatibility } from './run-model-payload.js';
import type { MarAgentRuntimeModelService } from './mar-agent-runtime-model-service.js';
import { requestConversationNode } from './conversation-http-support.js';
import { prepareGitExecutionContext } from './git-execution-forwarding.js';
import type { PersonalGitService } from './personal-git-service.js';

export interface ConversationProcessResources {
  readonly accountLocale?: (userId: number) => Promise<import('./auth-contracts.js').UserLocale>;
  readonly publicOrigin?: string | undefined;
  readonly composerSecrets?: Pick<import('./composer-secrets.js').ComposerSecrets, 'bindDraft'>;
  readonly directoryBaseline?: import('./conversation-directory-service.js').ConversationDirectoryService['readBaseline'];
  readonly personalEnvironment?: (userId: number) => Promise<Readonly<Record<string, string>>>;
  readonly git?: Pick<PersonalGitService, 'getRuntime'>;
}
export interface ConversationContextDependencies extends ConversationProcessResources {
  readonly collaborationRevision?: (
    userId: number,
    target: { nodeId: string; conversationId: string }
  ) => Promise<number | undefined>;
  readonly prepareMemory?: import('./memory/memory-runtime.js').MemoryRuntime['prepareContext'];
  readonly searchBackendAvailable?: () => boolean;
  readonly conversationInstructions?: (userId: number) => Promise<string>;
  readonly intelligentUiEnabled?: (userId: number) => Promise<boolean>;
  readonly templates: Pick<
    ConversationTemplateService,
    'assertCanUse' | 'runtimeContext' | 'publishedConnectorIds'
  >;
  readonly models: Pick<MarAgentModelService, 'runtimeConfigurationsForUser' | 'runtimeForUser'>;
  readonly marAgentRuntimeModels?: Pick<MarAgentRuntimeModelService, 'prepare'>;
  readonly nodeControl: Pick<ConversationNodeControl, 'requestConversationNode'>;
}

interface ExistingConversationAuthorization {
  readonly snapshot: ConversationRuntimeSnapshot;
  readonly runtime: Awaited<ReturnType<typeof conversationRuntimeModels>>;
  readonly workspaceId?: string;
}

interface AuthorizedConversationBinding {
  readonly probe: ConversationRuntimeSnapshot;
  readonly template: ConversationTemplateSummary;
  readonly workspaceId?: string;
}

export async function conversationOwnerSnapshot(
  nodeControl: Pick<ConversationNodeControl, 'requestConversationNode'>,
  actor: UserNodeAuthorization,
  identifiers: { readonly nodeId: string; readonly conversationId: string }
): Promise<ConversationRuntimeSnapshot> {
  const conversation = conversationIdInputSchema.parse({
    conversationId: identifiers.conversationId
  });
  const probe = conversationRuntimeSnapshotSchema.parse(
    await requestConversationNode(
      nodeControl,
      // Never forward this lightweight authorization read as a conversation snapshot.
      {
        ...actor,
        preparedExecution: {
          model: { catalog: [] },
          dispatchHints: { conversationOwnerProbe: true }
        }
      },
      identifiers.nodeId,
      'conversation.runtime.get',
      conversation
    )
  );
  assertConversationSnapshotIdentity(probe, identifiers);
  return probe;
}

/** Resolve the current owner and template grant without preparing execution credentials. */
export async function authorizeConversationBinding(
  input: ConversationContextDependencies,
  actor: UserNodeAuthorization,
  identifiers: { readonly nodeId: string; readonly conversationId: string }
): Promise<AuthorizedConversationBinding> {
  const probe = await conversationOwnerSnapshot(input.nodeControl, actor, identifiers);
  let template: ConversationTemplateSummary;
  let workspaceId: string | undefined;
  if (input.marAgentRuntimeModels === undefined) {
    template = await input.templates.assertCanUse(actor.userId, probe.conversation.templateId);
  } else {
    const context = await input.templates.runtimeContext(
      actor.userId,
      probe.conversation.templateId
    );
    if (context.nodeId !== identifiers.nodeId)
      throw new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED');
    template = context.template;
    workspaceId = context.workspaceId;
  }
  if (template.id !== probe.conversation.templateId || template.nodeId !== identifiers.nodeId)
    throw new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED');
  return { probe, template, ...(workspaceId === undefined ? {} : { workspaceId }) };
}

async function readBoundConversationSnapshot(
  nodeControl: ConversationContextDependencies['nodeControl'],
  actor: UserNodeAuthorization,
  { probe, template }: AuthorizedConversationBinding,
  preparedExecution: PreparedExecution
): Promise<ConversationRuntimeSnapshot> {
  const { conversation } = probe;
  const identifiers = { nodeId: conversation.nodeId, conversationId: conversation.id };
  const retainTemplate = template.status === 'DELETED';
  const read = async () => {
    const snapshot = conversationRuntimeSnapshotSchema.parse(
      await requestConversationNode(
        nodeControl,
        { ...actor, preparedExecution },
        identifiers.nodeId,
        'conversation.runtime.get',
        {
          conversationId: identifiers.conversationId,
          __sourceTemplateId: template.id,
          ...(retainTemplate ? { __templateDeleted: true } : {})
        }
      )
    );
    assertConversationSnapshotIdentity(snapshot, identifiers);
    if (snapshot.conversation.sessionId !== conversation.sessionId)
      throw new Error('CONVERSATION_NOT_AUTHORIZED');
    if (snapshot.conversation.templateId !== template.id)
      throw new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED');
    return snapshot;
  };
  let snapshot = await read();
  if (retainTemplate && snapshot.template.status !== 'DELETED') {
    snapshot = await read();
    if (snapshot.template.status !== 'DELETED') throw new Error('CONVERSATION_NOT_AUTHORIZED');
  }
  return snapshot;
}

export async function authorizeExistingConversation(
  input: ConversationContextDependencies,
  actor: UserNodeAuthorization,
  identifiers: { readonly nodeId: string; readonly conversationId: string }
): Promise<ExistingConversationAuthorization> {
  const binding = await authorizeConversationBinding(input, actor, identifiers);
  const runtime = await prepareConversationModels(input, actor, binding);
  const snapshot = await readBoundConversationSnapshot(
    input.nodeControl,
    actor,
    binding,
    prepareConversationRuntimeResources(runtime)
  );
  return {
    snapshot,
    runtime,
    ...(binding.workspaceId === undefined ? {} : { workspaceId: binding.workspaceId })
  };
}

export async function prepareConversationMessageContext(
  input: ConversationContextDependencies,
  actor: UserNodeAuthorization,
  identifiers: { readonly nodeId: string; readonly conversationId: string },
  modelId: string | undefined,
  web?: { locale: string | string[] | undefined; origin: string | undefined }
) {
  const { conversation, runtime, template } = await prepareConversationSessionContext(
    input,
    actor,
    identifiers,
    true
  );
  const requested = runtime.modelCatalog.find(
    (model) => model.id === (modelId ?? conversation.modelId)
  );
  if (requested !== undefined && (!requested.enabled || requested.conversationModel === false))
    throw new Error('MAR_AGENT_MODEL_DISABLED');
  const browserLocale = web?.locale === 'zh-CN' || web?.locale === 'en-US' ? web.locale : undefined;
  const [environment, git, instructions, intelligentUi, conversationDirectoryBaseline, locale] =
    await Promise.all([
      input.personalEnvironment?.(actor.userId),
      input.git && prepareGitExecutionContext(input.git, actor.userId),
      input.conversationInstructions?.(actor.userId),
      input.intelligentUiEnabled?.(actor.userId),
      input.directoryBaseline?.(actor.userId, identifiers),
      browserLocale ? undefined : input.accountLocale?.(actor.userId).catch(() => undefined)
    ]);
  const preparedExecution = prepareConversationRuntimeResources(
    runtime,
    conversationDirectoryBaseline
  );
  if (environment) preparedExecution.environment = environment;
  if (git?.gitConfiguration) preparedExecution.gitConfiguration = git.gitConfiguration;
  if (instructions) preparedExecution.personalInstructions = instructions;
  // The interactive origin has already passed writableActor. Never infer it from proxy headers.
  const url = URL.parse(web?.origin ?? input.publicOrigin ?? '');
  const origin =
    url && (url.protocol === 'http:' || url.protocol === 'https:') && url.origin.length <= 2048
      ? url.origin
      : undefined;
  preparedExecution.dispatchHints = {
    ...preparedExecution.dispatchHints,
    ...(intelligentUi !== undefined ? { intelligentUi } : {}),
    conversationWeb: { locale: browserLocale ?? locale ?? 'en-US', ...(origin ? { origin } : {}) }
  };
  // Bind last: a role change invalidates earlier memory progress, but a cursor created
  // after unbinding must never be paired with the previous assistant's tool grant.
  const { memory, projectContext } =
    (await input.prepareMemory?.(actor.userId, identifiers).catch(() => undefined)) ?? {};
  if (projectContext) preparedExecution.projectContext = projectContext;
  const personalAgentRevision = await input.collaborationRevision?.(actor.userId, identifiers);
  if (personalAgentRevision !== undefined)
    preparedExecution.dispatchHints = { ...preparedExecution.dispatchHints, personalAgentRevision };
  if (memory) {
    const { consumedMemoryVersion, ...snapshot } = memory;
    preparedExecution.memory = snapshot;
    if (consumedMemoryVersion !== undefined)
      preparedExecution.dispatchHints = {
        ...preparedExecution.dispatchHints,
        consumedMemoryVersion
      };
  }
  return { templateId: conversation.templateId, available: template.available, preparedExecution };
}

export async function prepareConversationWatchContext(
  input: ConversationContextDependencies,
  actor: UserNodeAuthorization,
  identifiers: { readonly nodeId: string; readonly conversationId: string }
) {
  const { conversation, runtime } = await prepareConversationSessionContext(
    input,
    actor,
    identifiers
  );
  return {
    templateId: conversation.templateId,
    preparedExecution: prepareConversationRuntimeResources(runtime)
  };
}

async function prepareConversationSessionContext(
  input: ConversationContextDependencies,
  actor: UserNodeAuthorization,
  identifiers: { readonly nodeId: string; readonly conversationId: string },
  includeConnectors = false
) {
  const binding = await authorizeConversationBinding(input, actor, identifiers);
  // Message and Watch each recheck owner and template in Node, so neither needs a hydrated GET.
  const { conversation } =
    binding.template.status === 'DELETED' && binding.probe.template.status !== 'DELETED'
      ? await readBoundConversationSnapshot(input.nodeControl, actor, binding, {
          model: { catalog: [] }
        })
      : binding.probe;
  const runtime = await prepareConversationModels(
    input,
    actor,
    binding,
    conversation.sessionId,
    includeConnectors
  );
  return { conversation, runtime, template: binding.template };
}

async function prepareConversationModels(
  input: ConversationContextDependencies,
  actor: UserNodeAuthorization,
  binding: AuthorizedConversationBinding,
  sessionId?: string,
  includeConnectors = false
) {
  const versionId =
    binding.template.status === 'DELETED'
      ? binding.probe.conversation.activeVersionId
      : binding.template.currentVersionId;
  const connectorIds =
    includeConnectors && versionId && input.marAgentRuntimeModels
      ? await input.templates.publishedConnectorIds(binding.template.id, versionId)
      : [];
  return conversationRuntimeModels({
    ...(input.searchBackendAvailable === undefined
      ? {}
      : { searchBackendAvailable: input.searchBackendAvailable() }),
    userId: actor.userId,
    nodeId: binding.probe.conversation.nodeId,
    ...(binding.workspaceId === undefined ? {} : { workspaceId: binding.workspaceId }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(includeConnectors
      ? {
          scene: 'HOSTED' as const,
          connectorIds,
          conversationId: binding.probe.conversation.id,
          templateId: binding.probe.conversation.templateId
        }
      : {}),
    models: input.models,
    ...(input.marAgentRuntimeModels === undefined
      ? {}
      : { marAgentRuntimeModels: input.marAgentRuntimeModels })
  });
}

export function assertConversationSnapshotIdentity(
  snapshot: ConversationRuntimeSnapshot,
  identifiers: { readonly nodeId: string; readonly conversationId: string }
): void {
  if (
    snapshot.conversation.id !== identifiers.conversationId ||
    snapshot.conversation.nodeId !== identifiers.nodeId ||
    snapshot.template.id !== snapshot.conversation.templateId ||
    snapshot.template.nodeId !== identifiers.nodeId
  )
    throw new Error('CONVERSATION_NOT_AUTHORIZED');
}

export async function conversationRuntimeModels(input: {
  readonly searchBackendAvailable?: boolean;
  readonly userId: number;
  readonly nodeId: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly scene?: import('@myagentroam/protocol').ConnectorScene;
  readonly conversationId?: string;
  readonly templateId?: string;
  readonly connectorIds?: readonly string[];
  readonly selectedModelId?: string;
  readonly models: Pick<MarAgentModelService, 'runtimeConfigurationsForUser' | 'runtimeForUser'>;
  readonly marAgentRuntimeModels?: Pick<MarAgentRuntimeModelService, 'prepare'>;
}): Promise<{
  readonly searchBackendAvailable?: boolean;
  readonly compact?: import('@myagentroam/protocol').MarAgentRuntimeCompactConfiguration;
  readonly runtimeScopeId?: string;
  readonly connectors?: readonly import('@myagentroam/protocol').PreparedConnector[];
  readonly model?: MarAgentRuntimeModelConfiguration;
  readonly modelCatalog: readonly MarAgentRuntimeModelConfiguration[];
}> {
  if (input.marAgentRuntimeModels !== undefined) {
    if (input.workspaceId === undefined) throw new Error('MAR_AGENT_RUNTIME_WORKSPACE_REQUIRED');
    const prepared = await input.marAgentRuntimeModels.prepare({
      userId: input.userId,
      nodeId: input.nodeId,
      workspaceId: input.workspaceId,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      scene: 'HOSTED',
      // Only a bound message can prepare conversation connectors. Creation, switching and Watch are catalog operations.
      connectorsEnabled: input.scene === 'HOSTED',
      ...(input.connectorIds === undefined ? {} : { connectorIds: input.connectorIds }),
      ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
      ...(input.templateId === undefined ? {} : { templateId: input.templateId }),
      ...(input.selectedModelId === undefined ? {} : { selectedModelId: input.selectedModelId })
    });
    return {
      ...(input.searchBackendAvailable === undefined
        ? {}
        : { searchBackendAvailable: input.searchBackendAvailable }),
      runtimeScopeId: prepared.runtimeScopeId,
      ...(prepared.connectors === undefined ? {} : { connectors: prepared.connectors }),
      ...(prepared.compact === undefined ? {} : { compact: prepared.compact }),
      ...(prepared.model === undefined ? {} : { model: prepared.model }),
      modelCatalog: prepared.models
    };
  }
  const modelCatalog = await input.models.runtimeConfigurationsForUser(input.userId);
  const model =
    input.selectedModelId === undefined
      ? undefined
      : await input.models.runtimeForUser(input.userId, input.selectedModelId);
  assertLegacyModelCompatibility([...modelCatalog, model]);
  return {
    ...(input.searchBackendAvailable === undefined
      ? {}
      : { searchBackendAvailable: input.searchBackendAvailable }),
    ...(model === undefined ? {} : { model }),
    modelCatalog
  };
}

/** Base resources exclude Workspace settings. Only authorized messages add Conversation preferences. */
export function prepareConversationRuntimeResources(
  runtime: {
    readonly searchBackendAvailable?: boolean;
    readonly compact?: import('@myagentroam/protocol').MarAgentRuntimeCompactConfiguration;
    readonly runtimeScopeId?: string;
    readonly connectors?: readonly import('@myagentroam/protocol').PreparedConnector[];
    readonly model?: MarAgentRuntimeModelConfiguration;
    readonly modelCatalog: readonly MarAgentRuntimeModelConfiguration[];
  },
  conversationDirectoryBaseline?: ConversationDirectoryBaseline
): PreparedExecution {
  const prepared: PreparedExecution = {
    model: {
      selected: runtime.model,
      catalog: runtime.modelCatalog,
      compact: runtime.compact,
      runtimeScopeId: runtime.runtimeScopeId
    },
    ...(runtime.connectors === undefined ? {} : { connectors: [...runtime.connectors] })
  };
  if (runtime.searchBackendAvailable !== undefined)
    prepared.dispatchHints = { searchBackendAvailable: runtime.searchBackendAvailable };
  if (conversationDirectoryBaseline)
    prepared.dispatchHints = { ...prepared.dispatchHints, conversationDirectoryBaseline };
  return prepared;
}

import type { PreparedExecution } from '@myagentroam/protocol';
import {
  hostedConversationIdInputSchema,
  hostedConversationSnapshotSchema,
  type ConversationTemplateSummary,
  type HostedConversationSnapshot,
  type MarAgentRuntimeModelConfiguration
} from '@myagentroam/protocol';
import type { CurrentUserSession } from './session.js';
import type { UserNodeAuthorization } from './node-access-contracts.js';
import type { HostedNodeControl } from './hosted-contracts.js';
import type { ConversationTemplateService } from './conversation-template-service.js';
import type { MarAgentModelService } from './mar-agent-model-service.js';
import { assertLegacyModelCompatibility } from './run-model-payload.js';
import type { MarAgentRuntimeModelService } from './mar-agent-runtime-model-service.js';
import { requestHostedConversationNode } from './hosted-http-support.js';

interface HostedConversationContextDependencies {
  readonly searchBackendAvailable?: () => boolean;
  readonly conversationInstructions?: (userId: number) => Promise<string>;
  readonly intelligentUiEnabled?: (userId: number) => Promise<boolean>;
  readonly templates: Pick<
    ConversationTemplateService,
    'assertCanUse' | 'runtimeContext' | 'publishedConnectorIds'
  >;
  readonly models: Pick<MarAgentModelService, 'runtimeConfigurationsForUser' | 'runtimeForUser'>;
  readonly marAgentRuntimeModels?: Pick<MarAgentRuntimeModelService, 'prepare'>;
  readonly nodeControl: Pick<HostedNodeControl, 'requestHostedConversationNode'>;
}

interface ExistingConversationAuthorization {
  readonly snapshot: HostedConversationSnapshot;
  readonly runtime: Awaited<ReturnType<typeof hostedRuntimeModels>>;
  readonly workspaceId?: string;
}

interface AuthorizedHostedBinding {
  readonly probe: HostedConversationSnapshot;
  readonly template: ConversationTemplateSummary;
  readonly workspaceId?: string;
}

export async function hostedConversationOwnerSnapshot(
  nodeControl: Pick<HostedNodeControl, 'requestHostedConversationNode'>,
  actor: UserNodeAuthorization,
  identifiers: { readonly nodeId: string; readonly conversationId: string }
): Promise<HostedConversationSnapshot> {
  const conversation = hostedConversationIdInputSchema.parse({
    conversationId: identifiers.conversationId
  });
  const probe = hostedConversationSnapshotSchema.parse(
    await requestHostedConversationNode(
      nodeControl,
      // Never forward this lightweight authorization read as a conversation snapshot.
      {
        ...actor,
        preparedExecution: { model: { catalog: [] }, dispatchHints: { hostedOwnerProbe: true } }
      },
      identifiers.nodeId,
      'conversation.hosted.get',
      conversation
    )
  );
  assertHostedSnapshotIdentity(probe, identifiers);
  return probe;
}

/** Resolve the current owner and template grant without preparing execution credentials. */
async function authorizeHostedBinding(
  input: HostedConversationContextDependencies,
  actor: CurrentUserSession,
  identifiers: { readonly nodeId: string; readonly conversationId: string }
): Promise<AuthorizedHostedBinding> {
  const probe = await hostedConversationOwnerSnapshot(input.nodeControl, actor, identifiers);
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

async function readBoundHostedSnapshot(
  nodeControl: HostedConversationContextDependencies['nodeControl'],
  actor: CurrentUserSession,
  { probe, template }: AuthorizedHostedBinding,
  preparedExecution: PreparedExecution
): Promise<HostedConversationSnapshot> {
  const { conversation } = probe;
  const identifiers = { nodeId: conversation.nodeId, conversationId: conversation.id };
  const retainTemplate = template.status === 'DELETED';
  const read = async () => {
    const snapshot = hostedConversationSnapshotSchema.parse(
      await requestHostedConversationNode(
        nodeControl,
        { ...actor, preparedExecution },
        identifiers.nodeId,
        'conversation.hosted.get',
        {
          conversationId: identifiers.conversationId,
          __sourceTemplateId: template.id,
          ...(retainTemplate ? { __templateDeleted: true } : {})
        }
      )
    );
    assertHostedSnapshotIdentity(snapshot, identifiers);
    if (snapshot.conversation.sessionId !== conversation.sessionId)
      throw new Error('HOSTED_CONVERSATION_NOT_AUTHORIZED');
    if (snapshot.conversation.templateId !== template.id)
      throw new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED');
    return snapshot;
  };
  let snapshot = await read();
  if (retainTemplate && snapshot.template.status !== 'DELETED') {
    snapshot = await read();
    if (snapshot.template.status !== 'DELETED')
      throw new Error('HOSTED_CONVERSATION_NOT_AUTHORIZED');
  }
  return snapshot;
}

export async function authorizeExistingConversation(
  input: HostedConversationContextDependencies,
  actor: CurrentUserSession,
  identifiers: { readonly nodeId: string; readonly conversationId: string }
): Promise<ExistingConversationAuthorization> {
  const binding = await authorizeHostedBinding(input, actor, identifiers);
  const runtime = await prepareBoundHostedModels(input, actor, binding);
  const snapshot = await readBoundHostedSnapshot(
    input.nodeControl,
    actor,
    binding,
    prepareHostedRuntimeResources(runtime)
  );
  return {
    snapshot,
    runtime,
    ...(binding.workspaceId === undefined ? {} : { workspaceId: binding.workspaceId })
  };
}

export async function prepareHostedMessageContext(
  input: HostedConversationContextDependencies,
  actor: CurrentUserSession,
  identifiers: { readonly nodeId: string; readonly conversationId: string },
  modelId: string | undefined
) {
  const { conversation, runtime } = await prepareHostedSessionContext(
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
  const preparedExecution = prepareHostedRuntimeResources(runtime);
  const [instructions, intelligentUi] = await Promise.all([
    input.conversationInstructions?.(actor.userId),
    input.intelligentUiEnabled?.(actor.userId)
  ]);
  if (instructions) preparedExecution.personalInstructions = instructions;
  if (intelligentUi !== undefined) {
    preparedExecution.dispatchHints = {
      ...preparedExecution.dispatchHints,
      intelligentUi
    };
  }
  return {
    templateId: conversation.templateId,
    preparedExecution
  };
}

export async function prepareHostedWatchContext(
  input: HostedConversationContextDependencies,
  actor: CurrentUserSession,
  identifiers: { readonly nodeId: string; readonly conversationId: string }
) {
  const { conversation, runtime } = await prepareHostedSessionContext(input, actor, identifiers);
  return {
    templateId: conversation.templateId,
    preparedExecution: prepareHostedRuntimeResources(runtime)
  };
}

async function prepareHostedSessionContext(
  input: HostedConversationContextDependencies,
  actor: CurrentUserSession,
  identifiers: { readonly nodeId: string; readonly conversationId: string },
  includeConnectors = false
) {
  const binding = await authorizeHostedBinding(input, actor, identifiers);
  // Message and Watch each recheck owner and template in Node, so neither needs a hydrated GET.
  const { conversation } =
    binding.template.status === 'DELETED' && binding.probe.template.status !== 'DELETED'
      ? await readBoundHostedSnapshot(input.nodeControl, actor, binding, { model: { catalog: [] } })
      : binding.probe;
  const runtime = await prepareBoundHostedModels(
    input,
    actor,
    binding,
    conversation.sessionId,
    includeConnectors
  );
  return { conversation, runtime };
}

async function prepareBoundHostedModels(
  input: HostedConversationContextDependencies,
  actor: CurrentUserSession,
  binding: AuthorizedHostedBinding,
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
  return hostedRuntimeModels({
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

export function assertHostedSnapshotIdentity(
  snapshot: HostedConversationSnapshot,
  identifiers: { readonly nodeId: string; readonly conversationId: string }
): void {
  if (
    snapshot.conversation.id !== identifiers.conversationId ||
    snapshot.conversation.nodeId !== identifiers.nodeId ||
    snapshot.template.id !== snapshot.conversation.templateId ||
    snapshot.template.nodeId !== identifiers.nodeId
  )
    throw new Error('HOSTED_CONVERSATION_NOT_AUTHORIZED');
}

export async function hostedRuntimeModels(input: {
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
      ...(input.scene === undefined ? {} : { scene: input.scene }),
      // Only a bound message can prepare hosted connectors. Creation, switching and Watch are catalog operations.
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

/** Hosted resources exclude Workspace settings. Only authorized messages add Chat preferences. */
export function prepareHostedRuntimeResources(runtime: {
  readonly searchBackendAvailable?: boolean;
  readonly compact?: import('@myagentroam/protocol').MarAgentRuntimeCompactConfiguration;
  readonly runtimeScopeId?: string;
  readonly connectors?: readonly import('@myagentroam/protocol').PreparedConnector[];
  readonly model?: MarAgentRuntimeModelConfiguration;
  readonly modelCatalog: readonly MarAgentRuntimeModelConfiguration[];
}): PreparedExecution {
  return {
    model: {
      selected: runtime.model,
      catalog: runtime.modelCatalog,
      compact: runtime.compact,
      runtimeScopeId: runtime.runtimeScopeId
    },
    ...(runtime.searchBackendAvailable === undefined
      ? {}
      : { dispatchHints: { searchBackendAvailable: runtime.searchBackendAvailable } }),
    ...(runtime.connectors === undefined ? {} : { connectors: [...runtime.connectors] })
  };
}

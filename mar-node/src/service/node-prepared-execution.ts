import { isWorkspaceSessionExecution, type PreparedExecution } from '@myagentroam/protocol';
import { PREPARED_MARCTL_CREDENTIAL } from './marctl-caller.js';

const HOSTED_RUNTIME_OPERATIONS = new Set([
  'conversation.runtime.get',
  'conversation.runtime.watch',
  'conversation.runtime.model-options',
  'conversation.runtime.create',
  'conversation.runtime.template.switch',
  'conversation.runtime.message',
  'conversation.runtime.rollback',
  'conversation.runtime.config.update'
]);

/** Projects only Server-authorized resources into the existing Node domain inputs. */
export function projectPreparedExecution(
  operation: string,
  body: Record<string, unknown>,
  prepared: PreparedExecution | undefined,
  marctlCaller: unknown
): Record<PropertyKey, unknown> {
  const {
    __startSource: _source,
    __delegatedWork: _delegated,
    __workWake: _wake,
    __miniAppDelivery: _miniAppDelivery,
    __queueSource: _queueSource,
    __temporarySecrets: _temporarySecrets,
    __hostedProcess: _process,
    __projectContext: _projectContext,
    __memory: _memory,
    __personalAgentRevision: _personalAgentRevision,
    __consumedMemoryVersion: _consumedMemoryVersion,
    __conversationDirectoryBaseline: _untrustedBaseline,
    __conversationOwnerProbe: _untrustedProbe,
    __conversationWeb: _untrustedConversationWeb,
    __intelligentUi: _untrustedIntelligentUi,
    connectors: _untrustedConnectors,
    marAgentConnectors: _untrustedMarAgentConnectors,
    __marAgentConnectors: _untrustedHostedConnectors,
    ...operationInput
  } = body;
  const startSource = prepared?.dispatchHints?.startSource;
  if (operation === 'session.work.receipt')
    return { ...operationInput, __startSource: startSource };
  const workspace = isWorkspaceSessionExecution(operation);
  const hosted = HOSTED_RUNTIME_OPERATIONS.has(operation);
  const network = operation === 'agent.network';
  // Only Server-prepared collaboration queries may reuse the bounded public CLI projection.
  if (
    prepared?.dispatchHints?.personalAgentRevision &&
    [
      'session.get',
      'session.list',
      'session.turns.list',
      'session.work.subscribe',
      'workspace.sessions.history.search',
      'session.history.window'
    ].includes(operation)
  )
    return {
      ...operationInput,
      __personalAgentRevision: prepared.dispatchHints.personalAgentRevision
    };
  if (!workspace && !hosted && !network) return operationInput;

  // Flat resource names belong to domain inputs, never to untrusted operation data.
  const {
    secretEnvironment: _environment,
    personalInstructions: _instructions,
    gitConfiguration: _git,
    marAgentModel: _model,
    marAgentModels: _catalog,
    marAgentCompact: _compact,
    marAgentRuntimeScopeId: _scope,
    searchBackendAvailable: _search,
    __marAgentModel: _hostedModel,
    __marAgentModels: _hostedCatalog,
    __marAgentCompact: _hostedCompact,
    __marAgentRuntimeScopeId: _hostedScope,
    __searchBackendAvailable: _hostedSearch,
    __browserUseEnabled: _browserUse,
    ...input
  } = operationInput;
  const model = prepared?.model;
  const search = prepared?.dispatchHints?.searchBackendAvailable;
  const intelligentUi = prepared?.dispatchHints?.intelligentUi;
  const replyGuidance =
    intelligentUi !== undefined &&
    (operation === 'session.start' ||
      operation === 'session.message' ||
      operation === 'conversation.runtime.message')
      ? { __intelligentUi: intelligentUi }
      : {};
  if (hosted) {
    return {
      ...input,
      ...replyGuidance,
      ...(operation === 'conversation.runtime.message' && prepared?.dispatchHints?.conversationWeb
        ? { __conversationWeb: prepared.dispatchHints.conversationWeb }
        : {}),
      ...((operation === 'conversation.runtime.message' ||
        operation === 'conversation.runtime.template.switch') &&
      prepared?.dispatchHints?.conversationDirectoryBaseline
        ? { __conversationDirectoryBaseline: prepared.dispatchHints.conversationDirectoryBaseline }
        : {}),
      ...(operation === 'conversation.runtime.message' && prepared?.dispatchHints?.miniAppDelivery
        ? { __miniAppDelivery: prepared.dispatchHints.miniAppDelivery }
        : {}),
      ...(operation === 'conversation.runtime.message' && prepared?.dispatchHints?.queueSource
        ? { __queueSource: prepared.dispatchHints.queueSource }
        : {}),
      ...(operation === 'conversation.runtime.message' && prepared?.dispatchHints?.workWake
        ? { __workWake: prepared.dispatchHints.workWake }
        : {}),
      ...(operation === 'conversation.runtime.message' &&
      prepared?.dispatchHints?.personalAgentRevision
        ? { __personalAgentRevision: prepared.dispatchHints.personalAgentRevision }
        : {}),
      ...(operation === 'conversation.runtime.message' &&
      prepared?.dispatchHints?.consumedMemoryVersion !== undefined
        ? { __consumedMemoryVersion: prepared.dispatchHints.consumedMemoryVersion }
        : {}),
      ...(operation === 'conversation.runtime.message' &&
      (prepared?.environment !== undefined || prepared?.gitConfiguration !== undefined)
        ? {
            __hostedProcess: {
              environment: prepared.environment,
              gitConfiguration: prepared.gitConfiguration
            }
          }
        : {}),
      ...(operation === 'conversation.runtime.message' && prepared?.projectContext
        ? { __projectContext: prepared.projectContext }
        : {}),
      ...(operation === 'conversation.runtime.message' && prepared?.memory
        ? { __memory: prepared.memory }
        : {}),
      ...(operation === 'conversation.runtime.message' &&
      typeof prepared?.personalInstructions === 'string'
        ? { personalInstructions: prepared.personalInstructions }
        : {}),
      ...(operation === 'conversation.runtime.get' &&
      prepared?.dispatchHints?.conversationOwnerProbe === true
        ? { __conversationOwnerProbe: true }
        : {}),
      ...(model?.selected === undefined ? {} : { __marAgentModel: model.selected }),
      ...(model?.catalog === undefined ? {} : { __marAgentModels: model.catalog }),
      ...(model?.compact === undefined ? {} : { __marAgentCompact: model.compact }),
      ...(model?.runtimeScopeId === undefined
        ? {}
        : { __marAgentRuntimeScopeId: model.runtimeScopeId }),
      ...(operation === 'conversation.runtime.message' &&
      prepared?.dispatchHints?.browserUseEnabled === true
        ? { __browserUseEnabled: true }
        : {}),
      ...(search === undefined ? {} : { __searchBackendAvailable: search }),
      ...(operation !== 'conversation.runtime.message' || prepared?.connectors === undefined
        ? {}
        : { __marAgentConnectors: prepared.connectors })
    };
  }
  const modelResources = {
    ...(model?.selected === undefined ? {} : { marAgentModel: model.selected }),
    ...(model?.catalog === undefined ? {} : { marAgentModels: model.catalog }),
    ...(model?.compact === undefined ? {} : { marAgentCompact: model.compact }),
    ...(model?.runtimeScopeId === undefined
      ? {}
      : { marAgentRuntimeScopeId: model.runtimeScopeId }),
    ...(search === undefined ? {} : { searchBackendAvailable: search })
  };
  if (network) {
    if (marctlCaller === null || typeof marctlCaller !== 'object' || !('type' in marctlCaller))
      return input;
    if (marctlCaller.type === 'execution') {
      return ['start', 'start-peer', 'send'].includes(String(input.action)) &&
        (model !== undefined || search !== undefined || prepared?.connectors !== undefined)
        ? {
            ...input,
            __marctlExecutionResources: {
              ...modelResources,
              ...(prepared?.connectors === undefined
                ? {}
                : { marAgentConnectors: prepared.connectors })
            }
          }
        : input;
    }
    if (
      (marctlCaller.type !== 'terminal' && marctlCaller.type !== 'workspace') ||
      !['start', 'start-peer', 'send'].includes(String(input.action))
    )
      return input;
  }
  return {
    ...input,
    ...replyGuidance,
    ...(network && startSource ? { __startSource: startSource } : {}),
    ...modelResources,
    ...((network || operation === 'session.start' || operation === 'session.message') &&
    prepared?.dispatchHints?.delegatedWork
      ? { __delegatedWork: prepared.dispatchHints.delegatedWork }
      : {}),
    ...(operation === 'session.message' && prepared?.marctl !== undefined
      ? { [PREPARED_MARCTL_CREDENTIAL]: prepared.marctl }
      : {}),
    ...(prepared?.connectors !== undefined &&
    (operation === 'session.start' ||
      operation === 'session.message' ||
      (operation === 'session.command.execute' && input.commandId === 'goal') ||
      (network &&
        marctlCaller !== null &&
        typeof marctlCaller === 'object' &&
        'type' in marctlCaller &&
        (marctlCaller.type === 'terminal' || marctlCaller.type === 'workspace')))
      ? { marAgentConnectors: prepared.connectors }
      : {}),
    ...(prepared?.environment === undefined ? {} : { secretEnvironment: prepared.environment }),
    ...(prepared?.personalInstructions === undefined
      ? {}
      : { personalInstructions: prepared.personalInstructions }),
    ...(workspace && prepared?.gitConfiguration !== undefined
      ? { gitConfiguration: prepared.gitConfiguration }
      : {}),
    ...(workspace &&
    prepared?.dispatchHints?.browserUseEnabled === true &&
    (operation !== 'session.command.execute' || input.commandId === 'goal')
      ? { __browserUseEnabled: true }
      : {})
  };
}

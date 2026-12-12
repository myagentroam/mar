import { isWorkspaceSessionExecution, type PreparedExecution } from '@myagentroam/protocol';
import { PREPARED_MARCTL_CREDENTIAL } from './marctl-caller.js';

const HOSTED_RUNTIME_OPERATIONS = new Set([
  'conversation.hosted.get',
  'conversation.hosted.watch',
  'conversation.hosted.model-options',
  'conversation.hosted.create',
  'conversation.hosted.template.switch',
  'conversation.hosted.message',
  'conversation.hosted.rollback',
  'conversation.hosted.config.update'
]);

/** Projects only Server-authorized resources into the existing Node domain inputs. */
export function projectPreparedExecution(
  operation: string,
  body: Record<string, unknown>,
  prepared: PreparedExecution | undefined,
  marctlCaller: unknown
): Record<PropertyKey, unknown> {
  const {
    __hostedOwnerProbe: _untrustedProbe,
    __intelligentUi: _untrustedIntelligentUi,
    ...operationInput
  } = body;
  const workspace = isWorkspaceSessionExecution(operation);
  const hosted = HOSTED_RUNTIME_OPERATIONS.has(operation);
  const network = operation === 'agent.network';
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
    ...input
  } = operationInput;
  const model = prepared?.model;
  const search = prepared?.dispatchHints?.searchBackendAvailable;
  const intelligentUi = prepared?.dispatchHints?.intelligentUi;
  const replyGuidance =
    intelligentUi !== undefined &&
    (operation === 'session.start' ||
      operation === 'session.message' ||
      operation === 'conversation.hosted.message')
      ? { __intelligentUi: intelligentUi }
      : {};
  if (hosted) {
    return {
      ...input,
      ...replyGuidance,
      ...(operation === 'conversation.hosted.get' &&
      prepared?.dispatchHints?.hostedOwnerProbe === true
        ? { __hostedOwnerProbe: true }
        : {}),
      ...(model?.selected === undefined ? {} : { __marAgentModel: model.selected }),
      ...(model?.catalog === undefined ? {} : { __marAgentModels: model.catalog }),
      ...(model?.compact === undefined ? {} : { __marAgentCompact: model.compact }),
      ...(model?.runtimeScopeId === undefined
        ? {}
        : { __marAgentRuntimeScopeId: model.runtimeScopeId }),
      ...(search === undefined ? {} : { __searchBackendAvailable: search })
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
        (model !== undefined || search !== undefined)
        ? { ...input, __marctlExecutionResources: modelResources }
        : input;
    }
    if (
      marctlCaller.type !== 'terminal' ||
      !['start', 'start-peer', 'send'].includes(String(input.action))
    )
      return input;
  }
  return {
    ...input,
    ...replyGuidance,
    ...modelResources,
    ...(operation === 'session.message' && prepared?.marctl !== undefined
      ? { [PREPARED_MARCTL_CREDENTIAL]: prepared.marctl }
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

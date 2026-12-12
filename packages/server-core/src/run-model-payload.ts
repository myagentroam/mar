import type { MarAgentModelService, MarAgentRuntimeModelService } from './session-run-contracts.js';

/** Legacy delivery cannot relay model options that require explicit Node capability evidence. */
export function assertLegacyModelCompatibility(models: readonly unknown[]): void {
  if (
    models.some((model) => {
      if (model === null || typeof model !== 'object') return false;
      if ('socks5Url' in model && model.socks5Url !== undefined) return true;
      // This fallback accepts only the legacy wire value, not today's Automatic mode.
      return !('contextGcMode' in model) || model.contextGcMode !== 'auto';
    })
  )
    throw new Error('CAPABILITY_VERSION_UNSUPPORTED');
}

export async function runtimeModelPayload(input: {
  readonly userId: number;
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly sessionId?: string;
  readonly selectedModelId: string;
  readonly connectorsEnabled?: boolean;
  readonly marAgentModels?: MarAgentModelService;
  readonly marAgentRuntimeModels?: MarAgentRuntimeModelService;
}): Promise<Record<string, unknown>> {
  if (input.marAgentRuntimeModels !== undefined) {
    const prepared = await input.marAgentRuntimeModels.prepare({
      userId: input.userId,
      nodeId: input.nodeId,
      workspaceId: input.workspaceId,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.connectorsEnabled === false ? { connectorsEnabled: false } : {}),
      selectedModelId: input.selectedModelId
    });
    return {
      marAgentRuntimeScopeId: prepared.runtimeScopeId,
      marAgentModel: prepared.model,
      marAgentModels: prepared.models,
      ...(prepared.connectors === undefined ? {} : { connectors: prepared.connectors }),
      ...(prepared.compact === undefined ? {} : { marAgentCompact: prepared.compact })
    };
  }
  if (input.marAgentModels === undefined) return {};
  const model = await input.marAgentModels.runtimeForUser(input.userId, input.selectedModelId);
  const models = await input.marAgentModels.runtimeConfigurationsForUser(input.userId);
  assertLegacyModelCompatibility([model, ...(Array.isArray(models) ? models : [])]);
  return {
    marAgentModel: model,
    marAgentModels: models
  };
}

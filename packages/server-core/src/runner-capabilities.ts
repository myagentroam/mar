import {
  WORKBENCH_PROTOCOL_VERSION,
  type ServerWorkbenchCapabilities
} from '@myagentroam/protocol';
import type { Pool } from 'mysql2/promise';
import type { MarAgentModelService } from './mar-agent-model-service.js';
import { PromptCompletionSettings } from './prompt-completion-settings.js';

/** Expose deployment readiness only; execution still checks model and credential access. */
export function createPromptCompletionReadiness(
  pool: Pool,
  models: Pick<MarAgentModelService, 'listManagedForUser'>
) {
  const settings = new PromptCompletionSettings(pool, models);
  return async () => {
    const configuration = await settings.readConfiguration();
    return configuration.enabled && configuration.modelId !== null;
  };
}

export function serverWorkbenchCapabilities(serverVersion: string): ServerWorkbenchCapabilities {
  return {
    workbenchProtocolVersion: WORKBENCH_PROTOCOL_VERSION,
    serverVersion,
    conversationItemVersions: [2],
    supportsSessionDetailStream: false,
    supportsTerminalBrowserRelay: true,
    supportsTerminalNodeDataChannel: true,
    maxSseSubscriptionsPerUser: 8,
    maxTerminalBrowserConnectionsPerUser: 10
  };
}

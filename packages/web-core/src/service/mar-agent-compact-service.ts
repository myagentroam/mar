import {
  marAgentCompactConfigurationSchema,
  type MarAgentCompactConfiguration,
  type MarAgentModelSummary
} from '@myagentroam/protocol';
import { ApiError } from '../util/api-error.js';

/** The authority is deployment-wide; its UI belongs to MAR Agent management. */
export function createMarAgentCompactService(
  request: <T>(path: string, init?: RequestInit) => Promise<T>
) {
  const path = '/api/admin/mar-agent/compact';
  async function loadConfiguration(signal: AbortSignal) {
    try {
      const settings = await request<{ configuration: unknown }>(path, { signal });
      return { configuration: marAgentCompactConfigurationSchema.parse(settings.configuration) };
    } catch (error) {
      // Only an authoritative rejection of stored data permits a fresh replacement draft.
      if (error instanceof ApiError && error.code === 'MAR_AGENT_COMPACT_STORED_CONFIG_INVALID')
        return { configuration: null, invalidConfiguration: error };
      throw error;
    }
  }
  return {
    async load(signal: AbortSignal) {
      const [settings, directory] = await Promise.all([
        loadConfiguration(signal),
        request<{ models: MarAgentModelSummary[] }>('/api/admin/mar-agent/models', { signal })
      ]);
      return { ...settings, models: directory.models };
    },
    async save(configuration: MarAgentCompactConfiguration, signal: AbortSignal) {
      const response = await request<{ configuration: unknown }>(path, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(marAgentCompactConfigurationSchema.parse(configuration)),
        signal
      });
      return marAgentCompactConfigurationSchema.parse(response.configuration);
    }
  };
}

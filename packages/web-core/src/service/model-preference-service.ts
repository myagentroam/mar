import {
  memoryConfigurationSchema,
  type MemoryConfiguration,
  promptCompletionConfigurationSchema,
  type PromptCompletionConfiguration,
  type MarAgentModelSummary
} from '@myagentroam/protocol';

/** The authority is deployment-wide; its UI belongs to MAR Agent management. */
export function createModelPreferenceService(
  request: <T>(path: string, init?: RequestInit) => Promise<T>,
  kind: 'memory' | 'prompt'
) {
  const schema =
    kind === 'memory' ? memoryConfigurationSchema : promptCompletionConfigurationSchema;
  const path =
    kind === 'memory' ? '/api/admin/mar-agent/memory' : '/api/admin/mar-agent/prompt-completion';
  return {
    async load(signal: AbortSignal) {
      const [settings, directory] = await Promise.all([
        request<{ configuration: unknown }>(path, { signal }),
        request<{ models: MarAgentModelSummary[] }>('/api/admin/mar-agent/models', { signal })
      ]);
      return {
        configuration: schema.parse(settings.configuration),
        models: directory.models
      };
    },
    async save(
      configuration: PromptCompletionConfiguration | MemoryConfiguration,
      signal: AbortSignal
    ) {
      const response = await request<{ configuration: unknown }>(path, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(schema.parse(configuration)),
        signal
      });
      return schema.parse(response.configuration);
    }
  };
}

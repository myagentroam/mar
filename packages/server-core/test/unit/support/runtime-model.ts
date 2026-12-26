import { marAgentRuntimeModelConfigurationSchema } from '@myagentroam/protocol';

export function runtimeModel(id: string) {
  return marAgentRuntimeModelConfigurationSchema.parse({
    id,
    name: 'Main',
    protocol: 'OPENAI_RESPONSES',
    baseUrl: 'https://main.invalid',
    credential: { type: 'INLINE_API_KEY', value: 'fixture-main' },
    modelId: 'main-model',
    contextWindowTokens: 140_000,
    maxOutputTokens: 8_192,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: ['high'],
    defaultReasoningEffort: 'high',
    hostedWebSearch: false,
    responsesPreviousResponseId: false,
    titleGeneration: false,
    codeMode: false,
    enabled: true
  });
}

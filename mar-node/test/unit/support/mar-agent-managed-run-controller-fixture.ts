import { runtimeModelDefaults } from './runtime-model-defaults.js';
import {
  type MarAgentRuntimeModelConfiguration,
  type RuntimeCredentialTicket
} from '../../../../packages/protocol/src/index.js';

export function runtimeTicketModel(
  runtimeScopeId: string,
  nonce: string
): MarAgentRuntimeModelConfiguration {
  const ticket: RuntimeCredentialTicket = {
    userId: 1,
    credentialId: 'credential-1',
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    sessionId: 'native-session',
    runtimeScopeId,
    allowedModelIds: ['coding'],
    issuedAt: 1_000,
    expiresAt: 3_601_000,
    nonce,
    signature: 'a'.repeat(64)
  };
  return {
    ...runtimeModelDefaults,
    id: 'coding',
    name: 'Coding',
    protocol: 'OPENAI_RESPONSES',
    baseUrl: 'https://models.example.test/v1',
    credential: {
      type: 'RUNTIME_TICKET',
      credentialId: 'credential-1',
      ticket
    },
    modelId: 'gpt-5.6',
    contextWindowTokens: 200_000,
    maxOutputTokens: 4_096,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: [],
    hostedWebSearch: false,
    responsesPreviousResponseId: false,
    enabled: true
  };
}

import { MemoryError } from './memory-error.js';
import { randomUUID } from 'node:crypto';
import {
  generateModelText,
  SecretValue,
  type AgentModelConfiguration,
  type GenerateModelTextInput
} from '@myagentroam/agent';
import {
  resolveMarAgentDefaultReasoningEffort,
  type ResolvedRuntimeCredential
} from '@myagentroam/protocol';
import type { ModelUsageStore } from '../model-usage-store.js';
import {
  resolveModelProxies,
  type ModelProxySource,
  type StoredModel
} from '../model-network-proxy.js';

export interface MemoryModelAccess extends ModelProxySource {
  canUseModel(userId: number, modelId: string, expectedCredentialId?: string): Promise<boolean>;
  readModel(id: string): Promise<StoredModel>;
  resolveCredential(
    id: string,
    reason: 'RUNTIME' | 'UNAUTHORIZED',
    userId: number
  ): Promise<ResolvedRuntimeCredential>;
  usage: Pick<ModelUsageStore, 'recordMemory'>;
}

/** Local auxiliary inference only. No Node tickets, workspace, tool execution or session. */
export class MemoryModel {
  constructor(private readonly access: MemoryModelAccess) {}
  async generate(
    userId: number,
    modelId: string,
    input: Pick<
      GenerateModelTextInput,
      'system' | 'tools' | 'messages' | 'signal' | 'reasoningEffort'
    >
  ) {
    if (!(await this.access.canUseModel(userId, modelId)))
      throw new MemoryError('MEMORY_MODEL_FORBIDDEN');
    const config = await this.access.readModel(modelId);
    if (!config.enabled) throw new MemoryError('MEMORY_MODEL_UNAVAILABLE');
    const {
      models: [resolved]
    } = await resolveModelProxies(this.access, userId, [config]);
    if (!resolved) throw new MemoryError('MEMORY_MODEL_UNAVAILABLE');
    const { credential, socks5Url } = resolved;
    const model: AgentModelConfiguration = {
      id: config.id,
      name: config.name,
      protocol: config.protocol,
      baseUrl: config.baseUrl,
      modelId: config.modelId,
      inputCapabilities: config.inputCapabilities,
      outputCapabilities: config.outputCapabilities,
      reasoningEfforts: config.reasoningEfforts,
      defaultReasoningEffort: resolveMarAgentDefaultReasoningEffort(
        config.defaultReasoningEffort,
        config.reasoningEfforts
      ),
      maxOutputTokens: config.maxOutputTokens,
      contextWindowTokens: config.contextWindowTokens,
      hostedWebSearch: false,
      titleGeneration: false,
      codeMode: false,
      enabled: true,
      ...(config.serviceTier ? { serviceTier: config.serviceTier } : {}),
      ...(config.responsesTransport ? { responsesTransport: config.responsesTransport } : {}),
      ...(credential.type === 'INLINE_API_KEY'
        ? {
            apiKey: new SecretValue(credential.value),
            ...(socks5Url ? { socks5Url: new SecretValue(socks5Url) } : {})
          }
        : {
            credentialProvider: {
              acquire: async (reason) => {
                // A refresh or reconnect is a new use of the current model binding.
                if (!(await this.access.canUseModel(userId, modelId, credential.credentialId)))
                  throw new MemoryError('MEMORY_MODEL_FORBIDDEN');
                const value = await this.access.resolveCredential(
                  credential.credentialId,
                  reason === 'UNAUTHORIZED' ? 'UNAUTHORIZED' : 'RUNTIME',
                  userId
                );
                return {
                  revision: value.revision,
                  expiresAt: value.expiresAt,
                  bearer: new SecretValue(value.bearer),
                  headers: Object.fromEntries(
                    Object.entries(value.headers).map(([k, v]) => [k, new SecretValue(v)])
                  ),
                  ...(value.socks5Url ? { socks5Url: new SecretValue(value.socks5Url) } : {})
                };
              },
              invalidate() {},
              async close() {}
            }
          })
    };
    const scopeId = randomUUID();
    try {
      return await generateModelText({
        ...input,
        model,
        outputLimit: Math.min(8192, model.maxOutputTokens),
        onModelUsage: (usage) =>
          this.access.usage.recordMemory(userId, {
            ...usage,
            schemaVersion: 1,
            scopeId,
            runner: 'mar-agent',
            sessionId: scopeId,
            runId: usage.requestId,
            purpose: 'memory',
            agentRole: 'root',
            coverage: 'request'
          })
      });
    } finally {
      await model.credentialProvider?.close();
    }
  }
}

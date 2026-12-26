import { describe, expect, it, vi } from 'vitest';
import {
  preparedConnectorsSchema,
  type MarAgentStoredModelConfiguration,
  type MarAgentRuntimeModelConfiguration,
  type ConnectorPackage,
  type ResourceOwnership,
  type NodeCapabilities
} from '@myagentroam/protocol';
import { MarAgentRuntimeModelService } from '../../src/mar-agent-runtime-model-service.js';

function model(
  id: string,
  credential:
    | { readonly type: 'INLINE_API_KEY'; readonly value: string }
    | { readonly type: 'CREDENTIAL_REF'; readonly credentialId: string },
  responsesTransport:
    | { readonly transport: 'WEBSOCKET' }
    | { readonly transport: 'HTTP'; readonly httpVersion: '1.1' | '2' }
    | undefined = undefined
): MarAgentStoredModelConfiguration {
  return {
    id,
    conversationModel: true,
    subagentModel: false,
    unifiedCompact: false,
    titleGeneration: false,
    codeMode: false,
    name: id,
    protocol: 'OPENAI_RESPONSES',
    baseUrl: 'https://chatgpt.com/backend-api/codex',
    credential,
    modelId: id,
    contextWindowTokens: 200_000,
    maxOutputTokens: 32_000,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: ['high'],
    defaultReasoningEffort: 'high',
    hostedWebSearch: false,
    ...(responsesTransport === undefined ? {} : { responsesTransport }),
    responsesPreviousResponseId: true,
    enabled: true,
    contextGcMode: 'auto'
  };
}

describe('Server MAR Agent runtime model service', () => {
  it('marks personal models for display only in hosted contexts', async () => {
    const modelConfig = model('own', { type: 'INLINE_API_KEY', value: 'key' });
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: async (_userId, include) => [
          include ? { ...modelConfig, hostedPersonal: true as const } : modelConfig
        ]
      },
      tickets: { issue: vi.fn() },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1'],
        responsesHttpContinuation: true
      })
    });
    const context = { userId: 7, nodeId: 'n', workspaceId: 'w', scene: 'HOSTED' as const };
    expect((await service.prepare(context)).models[0]).toMatchObject({
      id: 'own',
      hostedPersonal: true
    });
    expect((await service.prepare({ ...context, scene: 'RUN' })).models[0]).not.toHaveProperty(
      'hostedPersonal'
    );
  });
  it('projects the full media catalog without per-format Node flags', async () => {
    const plain = model('plain', { type: 'INLINE_API_KEY', value: 'k' });
    const video: MarAgentStoredModelConfiguration = {
      ...plain,
      id: 'video',
      inputCapabilities: ['TEXT', 'VIDEO', 'AUDIO'] as const
    };
    const local: MarAgentStoredModelConfiguration = {
      ...video,
      id: 'local',
      inputCapabilities: ['TEXT', 'IMAGE', 'VIDEO'] as const,
      responsesNativeVideo: false
    };
    const service = new MarAgentRuntimeModelService({
      models: { storedConfigurationsForUser: vi.fn(async () => [plain, video, local]) },
      tickets: { issue: vi.fn() },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1'],
        responsesHttpContinuation: true,
        resourceInput: true
      })
    });
    const context = { userId: 1, nodeId: 'n', workspaceId: 'w' };
    expect((await service.prepare(context)).models.map((m) => m.id)).toEqual([
      'plain',
      'video',
      'local'
    ]);
    expect(
      (await service.prepare({ ...context, selectedModelId: 'video' })).model?.inputCapabilities
    ).toEqual(video.inputCapabilities);
    expect(
      (await service.prepare({ ...context, selectedModelId: 'local' })).model?.responsesNativeVideo
    ).toBe(false);
  });
  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
    [false, false, false],
    [true, undefined, false]
  ])('projects global %s AND model %s resource URLs as %s', async (global, selected, expected) => {
    const configured: MarAgentStoredModelConfiguration = {
      ...model('vision', { type: 'INLINE_API_KEY', value: 'test-key' }),
      responsesPreviousResponseId: false,
      protocol: 'ANTHROPIC_MESSAGES',
      inputCapabilities: ['TEXT', 'IMAGE'],
      ...(selected === undefined ? {} : { metadata: { useResourceUrl: selected } })
    };
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [configured]),
        resourceInputEnabled: vi.fn(async () => global)
      },
      tickets: { issue: vi.fn() },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1'],
        resourceInput: true
      })
    });
    const result = await service.prepare({ userId: 7, nodeId: 'node', workspaceId: 'workspace' });
    expect(result.models[0]?.useResourceUrl).toBe(expected);
  });

  it('rejects image delivery on a Node without resource input support', async () => {
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [
          {
            ...model('vision', { type: 'INLINE_API_KEY', value: 'test-key' }),
            responsesPreviousResponseId: false,
            protocol: 'ANTHROPIC_MESSAGES',
            inputCapabilities: ['TEXT', 'IMAGE']
          } satisfies MarAgentStoredModelConfiguration
        ])
      },
      tickets: { issue: vi.fn() },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1']
      })
    });
    await expect(
      service.prepare({ userId: 7, nodeId: 'node', workspaceId: 'workspace' })
    ).rejects.toThrow('MAR_AGENT_MODEL_RESOURCE_INPUT_UNAVAILABLE');
  });

  it('prepares only the authorized completion model without image or Compact configuration', async () => {
    const selected = model(
      'completion',
      { type: 'CREDENTIAL_REF', credentialId: 'credential' },
      { transport: 'WEBSOCKET' }
    );
    const issue = vi.fn(async (input) => ({
      ...input,
      issuedAt: 10,
      expiresAt: 90_010,
      nonce: 'nonce',
      signature: 'a'.repeat(64)
    }));
    const image = vi.fn();
    const compact = vi.fn();
    const available = vi.fn(async () => [
      selected,
      {
        ...model('unrelated', { type: 'CREDENTIAL_REF', credentialId: 'other' }),
        responsesPreviousResponseId: false
      }
    ]);
    const service = new MarAgentRuntimeModelService({
      models: { storedConfigurationsForUser: available },
      tickets: { issue },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1', '2']
      }),
      connectors: { selectForExecution: image },
      compact: { runtime: compact },
      id: () => 'completion-scope'
    });
    const result = await service.preparePromptCompletion({
      userId: 7,
      nodeId: 'node',
      workspaceId: 'workspace',
      sessionId: 'session',
      selectedModelId: 'completion'
    });
    expect(available).toHaveBeenCalledExactlyOnceWith(7, false, 'completion');
    expect(result.model.id).toBe('completion');
    expect(result.model.imageGeneration).toBeUndefined();
    expect(result.model).not.toHaveProperty('contextGcMode');
    expect(issue).toHaveBeenCalledExactlyOnceWith({
      userId: 7,
      credentialId: 'credential',
      nodeId: 'node',
      workspaceId: 'workspace',
      sessionId: 'session',
      runtimeScopeId: 'completion-scope',
      allowedModelIds: ['completion']
    });
    expect(image).not.toHaveBeenCalled();
    expect(compact).not.toHaveBeenCalled();
    available.mockResolvedValueOnce([]);
    await expect(
      service.preparePromptCompletion({
        userId: 7,
        nodeId: 'node',
        workspaceId: 'workspace',
        selectedModelId: 'completion'
      })
    ).rejects.toThrow('MAR_AGENT_MODEL_FORBIDDEN');
    expect(issue).toHaveBeenCalledTimes(1);
  });

  it('projects dedicated Compact and preserves the per-model opt-in', async () => {
    const main = {
      ...model('main', { type: 'INLINE_API_KEY', value: 'key' }),
      responsesPreviousResponseId: false,
      unifiedCompact: true
    };
    const legacy = {
      ...model('legacy', { type: 'INLINE_API_KEY', value: 'key' }),
      responsesPreviousResponseId: false
    };
    const compact = vi.fn(async (models: MarAgentRuntimeModelConfiguration[]) => ({
      model: models[0]!,
      reasoningEffort: 'high' as const
    }));
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [main, legacy]),
        stored: vi.fn(async () => main)
      },
      tickets: { issue: vi.fn() },
      compact: { runtime: compact },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1']
      })
    });
    const context = { userId: 1, nodeId: 'node', workspaceId: 'workspace' };
    await expect(service.prepare(context)).resolves.toMatchObject({
      compact: { reasoningEffort: 'high' },
      models: [
        { id: 'main', unifiedCompact: true },
        { id: 'legacy', unifiedCompact: false }
      ]
    });
  });
  it('preserves both baseline Context GC encodings', async () => {
    const configured: MarAgentStoredModelConfiguration = {
      ...model('api', { type: 'INLINE_API_KEY', value: 'key' }),
      responsesPreviousResponseId: false,
      contextGcMode: 'off'
    };
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [configured]),
        stored: vi.fn(async () => configured)
      },
      tickets: { issue: vi.fn() },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1']
      })
    });
    const context = { userId: 1, nodeId: 'node', workspaceId: 'workspace' };
    await expect(service.prepare(context)).resolves.toMatchObject({
      models: [{ contextGcMode: 'off' }]
    });
    configured.contextGcMode = 'auto';
    const snapshot = await service.prepare({ ...context, selectedModelId: configured.id });
    expect(snapshot.model).toBe(snapshot.models[0]);
    expect(snapshot.model).toMatchObject({ contextGcMode: 'with_thought' });
    expect(snapshot.model).not.toHaveProperty('gcEnabled');
  });
  it('requires Node SOCKS5 capability before projecting a configured model proxy', async () => {
    const configured: MarAgentStoredModelConfiguration = {
      ...model('proxied', { type: 'INLINE_API_KEY', value: 'key' }),
      responsesPreviousResponseId: false,
      socks5Url: 'socks5://proxy-user:proxy-password@proxy.example.test:1080'
    };
    let supportsModelSocks5Proxy = false;
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [configured]),
        stored: vi.fn(async () => configured)
      },
      tickets: { issue: vi.fn() },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1'],
        modelSocks5Proxy: supportsModelSocks5Proxy
      })
    });
    const context = {
      userId: 1,
      nodeId: 'node',
      workspaceId: 'workspace',
      selectedModelId: configured.id
    };

    await expect(service.prepare(context)).rejects.toThrow('CAPABILITY_VERSION_UNSUPPORTED');
    supportsModelSocks5Proxy = true;
    await expect(service.prepare(context)).resolves.toMatchObject({
      model: { id: configured.id, socks5Url: configured.socks5Url },
      models: [{ id: configured.id, socks5Url: configured.socks5Url }]
    });
  });
  it('isolates a shared proxy by model owner even when an allowed model resolves first', async () => {
    const shared = {
      ...model('shared', { type: 'INLINE_API_KEY', value: 'key' }),
      networkProxyId: 'p',
      proxyOrganizationId: 1
    };
    const personal = {
      ...model('personal', { type: 'INLINE_API_KEY', value: 'key' }),
      networkProxyId: 'p'
    };
    const other = { ...shared, id: 'other', proxyOrganizationId: 2 };
    const url = 'socks5://proxy.example.test:1080';
    const resolveNetworkProxy = vi.fn(async (owner: ResourceOwnership) => {
      if (owner.ownerType === 'ORGANIZATION' && owner.ownerOrganizationId === 1) return url;
      throw new Error('NETWORK_PROXY_ACCESS_DENIED');
    });
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: async () => [
          shared,
          personal,
          other,
          { ...shared, id: 'second' }
        ],
        resolveNetworkProxy
      },
      tickets: { issue: vi.fn() },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1'],
        responsesHttpContinuation: true,
        modelSocks5Proxy: true
      })
    });
    const context = { userId: 17, nodeId: 'node', workspaceId: 'workspace' };
    const result = await service.prepare({ ...context, selectedModelId: 'shared' });
    expect(result.models.map((m) => m.id)).toEqual(['shared', 'second']);
    expect(result.model).toMatchObject({ socks5Url: url });
    expect(result.model).not.toHaveProperty('proxyOrganizationId');
    expect(resolveNetworkProxy).toHaveBeenCalledTimes(3);
    for (const selectedModelId of ['personal', 'other']) {
      await expect(service.prepare({ ...context, selectedModelId })).rejects.toThrow(
        'NETWORK_PROXY_ACCESS_DENIED'
      );
    }
  });

  it('resolves model proxy references for the executing user and isolates unavailable catalog entries', async () => {
    const proxyUrl = 'socks5://proxy-user:proxy-password@proxy.example.test:1080';
    const referenced = {
      ...model('referenced', { type: 'INLINE_API_KEY', value: 'key' }),
      networkProxyId: 'proxy-1'
    };
    const deleted = {
      ...model('deleted', { type: 'INLINE_API_KEY', value: 'key' }),
      networkProxyId: 'proxy-deleted'
    };
    const direct = model('direct', { type: 'INLINE_API_KEY', value: 'key' });
    const resolveNetworkProxy = vi.fn(async (_owner: ResourceOwnership, id: string) => {
      if (id === 'proxy-deleted') throw new Error('NETWORK_PROXY_DELETED');
      return proxyUrl;
    });
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [deleted, direct, referenced]),
        stored: vi.fn(async () => referenced),
        resolveNetworkProxy
      },
      tickets: { issue: vi.fn() },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1'],
        responsesHttpContinuation: true,
        modelSocks5Proxy: true
      })
    });
    const context = { userId: 17, nodeId: 'node', workspaceId: 'workspace' };

    const prepared = await service.prepare(context);
    expect(prepared.models.map((entry) => entry.id)).toEqual(['direct', 'referenced']);
    expect(prepared.models.find((entry) => entry.id === 'referenced')).toMatchObject({
      socks5Url: proxyUrl
    });
    expect(prepared.models.find((entry) => entry.id === 'referenced')).not.toHaveProperty(
      'networkProxyId'
    );
    expect(resolveNetworkProxy).toHaveBeenCalledWith(
      { ownerType: 'PERSONAL', ownerUserId: 17 },
      'proxy-1'
    );
    await expect(service.prepare({ ...context, selectedModelId: 'deleted' })).rejects.toThrow(
      'NETWORK_PROXY_DELETED'
    );

    await expect(
      service.preparePromptCompletion({ ...context, selectedModelId: 'referenced' })
    ).resolves.toMatchObject({ model: { socks5Url: proxyUrl } });
    await expect(service.prepareTest({ ...context, modelId: 'referenced' })).resolves.toMatchObject(
      { model: { socks5Url: proxyUrl } }
    );
  });
  it('fails closed when a referenced model proxy cannot be resolved by the model service', async () => {
    const referenced = {
      ...model('referenced', { type: 'INLINE_API_KEY', value: 'key' }),
      networkProxyId: 'proxy-1'
    };
    const direct = {
      ...model('direct', { type: 'INLINE_API_KEY', value: 'key' }),
      responsesPreviousResponseId: false
    };
    const service = new MarAgentRuntimeModelService({
      models: { storedConfigurationsForUser: vi.fn(async () => [referenced, direct]) },
      tickets: { issue: vi.fn() },
      capability: () => ({ apiVersion: 1, websocket: true, httpVersions: ['1.1'] })
    });
    await expect(
      service.prepare({
        userId: 1,
        nodeId: 'node',
        workspaceId: 'workspace',
        selectedModelId: 'referenced'
      })
    ).rejects.toThrow('NETWORK_PROXY_INVALID');
    const result = await service.prepare({
      userId: 1,
      nodeId: 'node',
      workspaceId: 'workspace',
      selectedModelId: 'direct'
    });
    expect(result.models.map((m) => m.id)).toEqual(['direct']);
  });
  it('keeps auxiliary models for generation while refusing them as conversation models', async () => {
    const conversation = model('conversation', { type: 'INLINE_API_KEY', value: 'key' });
    const auxiliary = {
      ...model('auxiliary', { type: 'INLINE_API_KEY', value: 'key' }),
      conversationModel: false
    };
    const issue = vi.fn();
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [auxiliary, conversation]),
        stored: vi.fn(async () => auxiliary)
      },
      tickets: { issue },
      capability: () => ({
        apiVersion: 1,
        responsesHttpContinuation: true,
        websocket: true,
        httpVersions: ['1.1', '2']
      })
    });
    const context = { userId: 7, nodeId: 'node-1', workspaceId: 'workspace-1' };
    expect(await service.prepare({ ...context, selectedModelId: 'conversation' })).toMatchObject({
      model: { id: 'conversation', conversationModel: true },
      models: [
        { id: 'auxiliary', conversationModel: false },
        { id: 'conversation', conversationModel: true }
      ]
    });
    await expect(service.prepare({ ...context, selectedModelId: 'auxiliary' })).rejects.toThrow(
      'MAR_AGENT_MODEL_DISABLED'
    );
    expect(
      await service.preparePromptCompletion({ ...context, selectedModelId: 'auxiliary' })
    ).toMatchObject({
      model: { id: 'auxiliary', conversationModel: false }
    });
    expect(await service.prepareTest({ ...context, modelId: 'auxiliary' })).toMatchObject({
      model: { id: 'auxiliary' }
    });
    expect(issue).not.toHaveBeenCalled();
  });
  it('projects inline HTTP continuation and rejects Nodes without that capability', async () => {
    const configured: MarAgentStoredModelConfiguration = {
      ...model(
        'api',
        { type: 'INLINE_API_KEY', value: 'test-only' },
        { transport: 'HTTP', httpVersion: '1.1' }
      ),
      baseUrl: 'https://api.openai.com/v1'
    };
    let supportsHttpContinuation = true;
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [configured]),
        stored: vi.fn(async () => configured)
      },
      tickets: { issue: vi.fn() },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1'],
        responsesHttpContinuation: supportsHttpContinuation
      })
    });
    const context = { userId: 1, nodeId: 'node', workspaceId: 'workspace' };
    await expect(service.prepare(context)).resolves.toMatchObject({
      models: [
        {
          responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
          responsesPreviousResponseId: true
        }
      ]
    });
    supportsHttpContinuation = false;
    await expect(service.prepare(context)).rejects.toThrow(
      'MAR_AGENT_MODEL_HTTP_CONTINUATION_UNAVAILABLE'
    );
    configured.responsesPreviousResponseId = false;
    await expect(service.prepare(context)).resolves.toMatchObject({
      models: [{ responsesPreviousResponseId: false }]
    });
  });
  it.each(
    [true, false].flatMap((hostedWebSearch) => [
      {
        hostedWebSearch,
        responsesPreviousResponseId: true,
        responsesTransport: { transport: 'HTTP' as const, httpVersion: '1.1' as const }
      },
      ...[true, false].map((responsesPreviousResponseId) => ({
        hostedWebSearch,
        responsesPreviousResponseId,
        responsesTransport: { transport: 'WEBSOCKET' as const }
      }))
    ])
  )(
    'projects Grok hosted search $hostedWebSearch over $responsesTransport.transport without Codex fields and rejects older Nodes',
    async ({ hostedWebSearch, responsesTransport, responsesPreviousResponseId }) => {
      const configured: MarAgentStoredModelConfiguration = {
        ...model(
          'grok',
          { type: 'CREDENTIAL_REF', credentialId: 'grok-credential' },
          responsesTransport
        ),
        baseUrl: 'https://cli-chat-proxy.grok.com/v1',
        hostedWebSearch,
        responsesPreviousResponseId,
        serviceTier: 'default' as const,
        reasoningEfforts: []
      };
      let supported = true;
      const issue = vi.fn(async (input) => ({
        ...input,
        issuedAt: 1,
        expiresAt: 100,
        nonce: 'nonce',
        signature: 'a'.repeat(64)
      }));
      const service = new MarAgentRuntimeModelService({
        models: {
          storedConfigurationsForUser: vi.fn(async () => [configured]),
          stored: vi.fn(async () => configured)
        },
        capability: () => ({
          apiVersion: 1,
          responsesHttpContinuation: true,
          websocket: true,
          httpVersions: ['1.1'],
          responsesOptionalParameters: supported,
          serviceTiers: ['default', 'priority']
        }),
        tickets: { issue }
      });
      const value = (await service.prepare({ userId: 1, nodeId: 'node', workspaceId: 'workspace' }))
        .models[0]!;
      expect(value).toMatchObject({
        hostedWebSearch,
        responsesConfigurationUpdates: false,
        responsesPreviousResponseId,
        responsesTransport,
        responsesOptionalParameters: {
          reasoningEffort: false,
          reasoningSummary: false,
          textVerbosity: false,
          promptCacheKey: false
        }
      });
      expect(value.serviceTier).toBeUndefined();
      expect(value.responsesToolNamespace).toBeUndefined();
      issue.mockClear();
      supported = false;
      await expect(
        service.prepare({ userId: 1, nodeId: 'old', workspaceId: 'workspace' })
      ).rejects.toThrow('MAR_AGENT_RUNTIME_CREDENTIALS_UNSUPPORTED');
      expect(issue).not.toHaveBeenCalled();
    }
  );
  it('shares a ChatGPT credential across compatible Nodes with WS previous and distinct tickets', async () => {
    const configured: MarAgentStoredModelConfiguration = {
      ...model(
        'chatgpt',
        { type: 'CREDENTIAL_REF', credentialId: 'shared' },
        { transport: 'WEBSOCKET' }
      ),
      baseUrl: 'https://api.openai.com/v1',
      responsesPreviousResponseId: true
    };
    let supported = true;
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [configured]),
        stored: vi.fn(async () => configured)
      },
      capability: () => ({
        apiVersion: 1,
        responsesHttpContinuation: true,
        websocket: true,
        namespacedTools: supported,
        httpVersions: ['1.1', '2']
      }),
      tickets: {
        issue: vi.fn(async (input) => ({
          ...input,
          issuedAt: 1,
          expiresAt: 100,
          nonce: 'nonce',
          signature: 'a'.repeat(64)
        }))
      }
    });
    for (const nodeId of ['remote-one', 'remote-two']) {
      const value = (await service.prepare({ userId: 7, nodeId, workspaceId: 'workspace' }))
        .models[0]!;
      expect(value).toMatchObject({
        responsesToolNamespace: 'mar',
        responsesConfigurationUpdates: false,
        responsesTransport: { transport: 'WEBSOCKET' },
        responsesPreviousResponseId: true,
        credential: { type: 'RUNTIME_TICKET', ticket: { credentialId: 'shared', nodeId } }
      });
      expect(JSON.stringify(value)).not.toContain('refreshToken');
    }
    supported = false;
    await expect(
      service.prepare({ userId: 7, nodeId: 'old-node', workspaceId: 'workspace' })
    ).rejects.toThrow('MAR_AGENT_RUNTIME_CREDENTIALS_UNSUPPORTED');
  });
  it('enables native configuration updates only for Codex credential targets', async () => {
    const configured = model(
      'codex',
      { type: 'CREDENTIAL_REF', credentialId: 'credential-1' },
      { transport: 'WEBSOCKET' }
    );
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [configured]),
        stored: vi.fn(async () => configured)
      },
      capability: () => ({
        apiVersion: 1,
        responsesHttpContinuation: true,
        websocket: true,
        httpVersions: ['1.1']
      }),
      tickets: {
        issue: vi.fn(async (input) => ({
          ...input,
          issuedAt: 1,
          expiresAt: 100,
          nonce: 'nonce',
          signature: 'a'.repeat(64)
        }))
      }
    });
    await expect(
      service.prepare({ userId: 7, nodeId: 'node-1', workspaceId: 'workspace' })
    ).resolves.toMatchObject({
      models: [expect.objectContaining({ responsesConfigurationUpdates: true })]
    });
  });
  it('sends Fast only to Nodes that advertise support, including test requests', async () => {
    const configured: MarAgentStoredModelConfiguration = {
      ...model(
        'codex-fast',
        { type: 'CREDENTIAL_REF', credentialId: 'credential-1' },
        { transport: 'WEBSOCKET' }
      ),
      serviceTier: 'priority'
    };
    let supported = false;
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [configured]),
        stored: vi.fn(async () => configured)
      },
      tickets: {
        issue: vi.fn(async () => ({
          userId: 7,
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          credentialId: 'credential-1',
          runtimeScopeId: 'scope-1',
          allowedModelIds: ['codex-fast'],
          issuedAt: 1,
          expiresAt: 100,
          nonce: 'nonce',
          signature: 'a'.repeat(64)
        }))
      },
      capability: () => ({
        apiVersion: 1,
        responsesHttpContinuation: true,
        websocket: true,
        httpVersions: ['1.1', '2'],
        ...(supported ? { serviceTiers: ['priority'] as const } : { fastMode: true })
      })
    });
    const context = { userId: 7, nodeId: 'node-1', workspaceId: 'workspace-1' };
    await expect(service.prepare(context)).rejects.toThrow(
      'MAR_AGENT_MODEL_SERVICE_TIER_UNAVAILABLE'
    );
    await expect(service.prepareTest({ ...context, modelId: 'codex-fast' })).rejects.toThrow(
      'MAR_AGENT_MODEL_SERVICE_TIER_UNAVAILABLE'
    );
    supported = true;
    expect((await service.prepare(context)).models[0]?.serviceTier).toBe('priority');
    expect(
      (await service.prepareTest({ ...context, modelId: 'codex-fast' })).model.serviceTier
    ).toBe('priority');
  });

  it.each(['default', 'priority', 'ultrafast', 'auto', 'flex', 'fast'] as const)(
    'projects standard tier %s without degrading it on unsupported Nodes',
    async (serviceTier) => {
      const configured: MarAgentStoredModelConfiguration = {
        ...model('standard', { type: 'INLINE_API_KEY', value: 'key' }),
        baseUrl: 'https://api.openai.com/v1',
        serviceTier
      };
      let modern = true;
      const service = new MarAgentRuntimeModelService({
        models: {
          storedConfigurationsForUser: vi.fn(async () => [configured]),
          stored: vi.fn(async () => configured)
        },
        tickets: { issue: vi.fn() },
        capability: () => ({
          apiVersion: 1,
          responsesHttpContinuation: true,
          websocket: true,
          httpVersions: ['1.1', '2'],
          ...(modern
            ? {
                serviceTiers: ['auto', 'default', 'flex', 'priority', 'fast', 'ultrafast'] as const
              }
            : { fastMode: true })
        })
      });
      const context = { userId: 7, nodeId: 'node', workspaceId: 'workspace' };
      expect((await service.prepare(context)).models[0]).toMatchObject({ serviceTier });
      expect((await service.prepareTest({ ...context, modelId: 'standard' })).model).toMatchObject({
        serviceTier
      });
      modern = false;
      if (serviceTier === 'default') {
        expect((await service.prepare(context)).models[0]).not.toHaveProperty('serviceTier');
      } else {
        await expect(service.prepare(context)).rejects.toThrow(
          'MAR_AGENT_MODEL_SERVICE_TIER_UNAVAILABLE'
        );
        await expect(service.prepareTest({ ...context, modelId: 'standard' })).rejects.toThrow(
          'MAR_AGENT_MODEL_SERVICE_TIER_UNAVAILABLE'
        );
      }
    }
  );

  it('does not fall back to inline image credentials without a connector report', async () => {
    const issue = vi.fn();
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [
          {
            ...model('static-model', { type: 'INLINE_API_KEY', value: 'text-key' }),
            responsesPreviousResponseId: false
          }
        ])
      },
      connectors: {
        selectForExecution: vi.fn(async () => [])
      },
      tickets: { issue },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1'],
        modelSocks5Proxy: true
      }),
      nodeCapabilities: () => ({ connectors: undefined }) as unknown as NodeCapabilities
    });
    const context = { userId: 7, workspaceId: 'workspace-1', selectedModelId: 'static-model' };

    const result = await service.prepare({ ...context, nodeId: 'node' });
    expect(result.model).not.toHaveProperty('imageGeneration');
    expect(result).not.toHaveProperty('connectors');
    expect(issue).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'keeps static keys compatible and groups credential-reference models onto one scoped ticket (HTTP continuation: %s)',
    async (continuation) => {
      const values: MarAgentStoredModelConfiguration[] = [
        {
          ...model('static-model', { type: 'INLINE_API_KEY', value: 'static-secret' }),
          responsesPreviousResponseId: continuation
        },
        {
          ...model(
            'codex-primary',
            { type: 'CREDENTIAL_REF', credentialId: 'credential-1' },
            { transport: 'WEBSOCKET' }
          ),
          inputCapabilities: ['TEXT', 'IMAGE'] as const
        },
        {
          ...model(
            'codex-review',
            { type: 'CREDENTIAL_REF', credentialId: 'credential-1' },
            { transport: 'HTTP', httpVersion: '2' }
          ),
          responsesPreviousResponseId: continuation
        }
      ];
      const issue = vi.fn(async (input) => ({
        ...input,
        issuedAt: 10,
        expiresAt: 900_010,
        nonce: 'nonce-1',
        signature: 'a'.repeat(64)
      }));
      const service = new MarAgentRuntimeModelService({
        models: {
          storedConfigurationsForUser: vi.fn(async () => values)
        },
        connectors: {
          selectForExecution: vi.fn(async () => [])
        },
        tickets: { issue },
        capability: () => ({
          apiVersion: 1,
          ...(continuation ? { responsesHttpContinuation: true } : {}),
          resourceInput: true,
          websocket: true,
          httpVersions: ['1.1', '2']
        }),
        nodeCapabilities: () => ({ connectors: undefined }) as unknown as NodeCapabilities,
        id: () => 'scope-1'
      });

      const result = await service.prepare({
        userId: 7,
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        selectedModelId: 'codex-primary'
      });

      expect(result.runtimeScopeId).toBe('scope-1');
      expect(result.model).toMatchObject({
        id: 'codex-primary',
        codeMode: false,
        defaultReasoningEffort: 'high',
        credential: {
          type: 'RUNTIME_TICKET',
          credentialId: 'credential-1',
          ticket: { runtimeScopeId: 'scope-1' }
        }
      });
      expect(result.models.find((entry) => entry.id === 'static-model')).toMatchObject({
        responsesPreviousResponseId: continuation,
        credential: { type: 'INLINE_API_KEY', value: 'static-secret' }
      });
      const primaryTicket = result.models.find((entry) => entry.id === 'codex-primary')!.credential;
      const review = result.models.find((entry) => entry.id === 'codex-review')!;
      expect(review.responsesPreviousResponseId).toBe(continuation);
      expect(primaryTicket).toEqual(review.credential);
      expect(issue).toHaveBeenCalledTimes(1);
      expect(result.model).not.toHaveProperty('imageGeneration');
      expect(issue).toHaveBeenNthCalledWith(1, {
        userId: 7,
        credentialId: 'credential-1',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        runtimeScopeId: 'scope-1',
        allowedModelIds: ['codex-primary', 'codex-review']
      });
      expect(JSON.stringify(result)).not.toContain('account-secret');
    }
  );

  it('budgets the signed connector payload as a whole and continues after an oversized package', async () => {
    const selections = [17, 9, 9, 1].map((size, index) => ({
      packageId: `custom-${index}`,
      instanceId: `instance-${index}`,
      bindingRevision: 1,
      config: Object.fromEntries(
        Array.from({ length: size }, (_, n) => [`field${n}`, 'x'.repeat(16384)])
      ),
      bindings: [{ name: 'apiKey', type: 'API_KEY' as const }]
    }));
    const packages = selections.map((s) => ({
      id: s.packageId,
      version: '1.0.0',
      contentHash: 'a'.repeat(64),
      size: 123,
      configVersion: 1,
      runtimeApiVersion: 1
    }));
    const omitted = vi.fn();
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: async () => [
          {
            ...model('main', { type: 'INLINE_API_KEY', value: 'fake' }),
            responsesPreviousResponseId: false
          }
        ]
      },
      connectors: {
        selectForExecution: async () => selections
      },
      tickets: { issue: vi.fn(), issueConnectorStaticCredential: vi.fn(async () => 'ticket') },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1']
      }),
      nodeCapabilities: () =>
        ({
          connectors: { apiVersion: 1, packages }
        }) as unknown as NodeCapabilities,
      onConnectorBudgetExceeded: omitted
    });
    const output = await service.prepare({
      userId: 7,
      nodeId: 'node',
      workspaceId: 'ws',
      selectedModelId: 'main'
    });
    expect(preparedConnectorsSchema.parse(output.connectors).map((c) => c.packageId)).toEqual([
      'custom-1',
      'custom-3'
    ]);
    const hosted = {
      userId: 7,
      nodeId: 'node',
      workspaceId: 'ws',
      scene: 'HOSTED' as const,
      templateId: 't',
      conversationId: 'c'
    };
    expect((await service.prepare(hosted)).connectors).toBeUndefined();
    const allowed = await service.prepare({ ...hosted, connectorIds: ['instance-2', 'unknown'] });
    expect(allowed.connectors?.map((c) => c.instanceId)).toEqual(['instance-2']);
    expect(omitted.mock.calls).toEqual([
      ['custom-0', '1.0.0'],
      ['custom-2', '1.0.0']
    ]);
  });

  it('uses the active Node version during built-in and uploaded connector upgrades', async () => {
    const descriptor: ConnectorPackage = {
      id: 'voice-asr',
      version: '1.0.0',
      contentHash: 'a'.repeat(64),
      size: 123,
      configVersion: 1,
      runtimeApiVersion: 1
    };
    const selection = {
      packageId: 'voice-asr',
      instanceId: 'instance-1',
      bindingRevision: 4,
      config: { modelId: 'gpt-transcribe' },
      bindings: [{ name: 'apiKey', type: 'API_KEY' as const }]
    };
    const capabilities: NonNullable<NodeCapabilities['connectors']> = {
      apiVersion: 1,
      packages: [descriptor]
    };
    const issueStatic = vi.fn(async () => 'signed-static-ticket');
    const selectForExecution = vi.fn(async () => [selection]);
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [
          {
            ...model('main', { type: 'INLINE_API_KEY', value: 'model-secret' }),
            responsesPreviousResponseId: false
          }
        ])
      },
      connectors: { selectForExecution },
      tickets: { issue: vi.fn(), issueConnectorStaticCredential: issueStatic },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1']
      }),
      nodeCapabilities: () =>
        ({
          connectors: capabilities
        }) as unknown as NodeCapabilities,
      id: () => 'runtime-scope'
    });

    const result = await service.prepare({
      userId: 7,
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      selectedModelId: 'main'
    });

    expect(result.connectors).toEqual([
      {
        packageId: 'voice-asr',
        version: '1.0.0',
        configVersion: 1,
        instanceId: 'instance-1',
        bindingRevision: 4,
        config: { modelId: 'gpt-transcribe' },
        scenes: ['RUN', 'PLAN'],
        credentialBindings: { apiKey: { type: 'API_KEY', ticket: 'signed-static-ticket' } }
      }
    ]);
    expect(issueStatic).toHaveBeenCalledOnce();
    const target = {
      userId: 7,
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      selectedModelId: 'main'
    };
    const plan = await service.prepare({ ...target, scene: 'PLAN' });
    expect(plan.connectors?.[0]).toMatchObject({
      instanceId: selection.instanceId,
      scenes: ['PLAN']
    });
    expect(issueStatic).toHaveBeenNthCalledWith(2, expect.objectContaining({ scene: 'PLAN' }));
    const hosted = await service.prepare({
      ...target,
      scene: 'HOSTED',
      templateId: 'tpl',
      conversationId: 'chat',
      connectorIds: [selection.instanceId]
    });
    expect(hosted.connectors?.[0]).toMatchObject({
      instanceId: selection.instanceId,
      scenes: ['HOSTED']
    });
    expect(issueStatic).toHaveBeenCalledWith(
      expect.objectContaining({ scene: 'HOSTED', templateId: 'tpl', conversationId: 'chat' })
    );
    expect(result.models[0]).not.toHaveProperty('connectors');
    expect(result.models[0]).not.toHaveProperty('imageGeneration');
    expect(issueStatic).toHaveBeenCalledWith({
      userId: 7,
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      runtimeScopeId: 'runtime-scope',
      packageId: 'voice-asr',
      instanceId: 'instance-1',
      bindingRevision: 4,
      name: 'apiKey',
      type: 'API_KEY',
      scene: 'RUN'
    });

    capabilities.packages = [];
    await expect(service.prepare(target)).resolves.not.toHaveProperty('connectors');
    expect(issueStatic).toHaveBeenCalledTimes(3);

    const previous = {
      ...descriptor,
      version: '0.9.0',
      configVersion: 2,
      contentHash: 'b'.repeat(64)
    };
    capabilities.packages = [previous];
    capabilities.failures = [{ id: previous.id, code: 'SYNC_FAILED' }];
    const upload = { ...selection, sourceId: 'uploaded-asr' };
    selectForExecution.mockResolvedValueOnce([upload]);
    const active = {
      ...result.connectors![0],
      version: previous.version,
      configVersion: previous.configVersion
    };
    expect((await service.prepare(target)).connectors).toEqual([
      { ...active, sourceId: upload.sourceId }
    ]);
    expect((await service.prepare(target)).connectors).toEqual([active]);
    delete capabilities.failures;
    capabilities.packages = [descriptor];
    expect((await service.prepare(target)).connectors).toEqual(result.connectors);
    expect(issueStatic).toHaveBeenCalledTimes(6);
  });

  it('preserves explicit model-level runtime capabilities', async () => {
    const configured: MarAgentStoredModelConfiguration = {
      ...model('static-model', { type: 'INLINE_API_KEY', value: 'key' }),
      responsesPreviousResponseId: false,
      codeMode: true
    };
    const service = new MarAgentRuntimeModelService({
      models: { storedConfigurationsForUser: vi.fn(async () => [configured]) },
      tickets: { issue: vi.fn() },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1']
      }),
      id: () => 'scope-1'
    });

    const result = await service.prepare({
      userId: 7,
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      selectedModelId: configured.id
    });

    expect(result.model?.codeMode).toBe(true);
    expect(result.model).not.toHaveProperty('highDensityCompaction');
  });

  it.each([true, false])(
    'isolates runtime scopes and checks WebSocket availability (HTTP continuation advertised: %s)',
    async (advertised) => {
      let nextScope = 0;
      const values = [
        model(
          'codex-primary',
          { type: 'CREDENTIAL_REF', credentialId: 'credential-1' },
          { transport: 'WEBSOCKET' }
        )
      ];
      const createService = (websocket: boolean) =>
        new MarAgentRuntimeModelService({
          models: {
            storedConfigurationsForUser: vi.fn(async () => values)
          },
          tickets: {
            issue: vi.fn(async (input) => ({
              ...input,
              issuedAt: 10,
              expiresAt: 900_010,
              nonce: 'nonce-1',
              signature: 'a'.repeat(64)
            }))
          },
          capability: () => ({
            apiVersion: 1,
            websocket,
            httpVersions: ['1.1', '2'],
            ...(advertised ? { responsesHttpContinuation: true } : {})
          }),
          id: () => `scope-${++nextScope}`
        });
      const context = {
        userId: 7,
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        selectedModelId: 'codex-primary'
      };
      const supported = createService(true);
      const first = await supported.prepare(context);
      const second = await supported.prepare(context);
      expect(first.runtimeScopeId).not.toBe(second.runtimeScopeId);
      expect(first.model?.responsesPreviousResponseId).toBe(true);
      await expect(createService(false).prepare(context)).rejects.toThrow(
        'MAR_AGENT_MODEL_WEBSOCKET_UNAVAILABLE'
      );
    }
  );

  it('rejects a selected model outside the authorized enabled catalog', async () => {
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [
          model('static-model', { type: 'INLINE_API_KEY', value: 'static-secret' })
        ])
      },
      tickets: { issue: vi.fn() },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1']
      })
    });

    await expect(
      service.prepare({
        userId: 7,
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        selectedModelId: 'restricted-model'
      })
    ).rejects.toThrow('MAR_AGENT_MODEL_FORBIDDEN');
  });

  it.each([true, false])(
    'prepares only the selected model for an Admin transport test (HTTP continuation: %s)',
    async (continuation) => {
      const selected: MarAgentStoredModelConfiguration = {
        ...model(
          'codex-primary',
          { type: 'CREDENTIAL_REF', credentialId: 'credential-1' },
          { transport: 'HTTP', httpVersion: '2' }
        ),
        responsesPreviousResponseId: continuation
      };
      const issue = vi.fn(async (input) => ({
        ...input,
        issuedAt: 10,
        expiresAt: 900_010,
        nonce: 'nonce-1',
        signature: 'a'.repeat(64)
      }));
      const service = new MarAgentRuntimeModelService({
        models: {
          storedConfigurationsForUser: vi.fn(),
          stored: vi.fn(async () => selected)
        },
        tickets: { issue },
        capability: () => ({
          apiVersion: 1,
          ...(continuation ? { responsesHttpContinuation: true } : {}),
          websocket: true,
          httpVersions: ['1.1', '2']
        }),
        id: () => 'scope-test'
      });

      const prepared = await service.prepareTest({
        userId: 7,
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        modelId: 'codex-primary'
      });
      expect(prepared).toMatchObject({
        runtimeScopeId: 'scope-test',
        model: {
          id: 'codex-primary',
          responsesPreviousResponseId: continuation,
          credential: {
            type: 'RUNTIME_TICKET',
            credentialId: 'credential-1',
            ticket: { runtimeScopeId: 'scope-test' }
          }
        }
      });
      expect(prepared.model).not.toHaveProperty('contextGcMode');
      expect(issue).toHaveBeenCalledWith({
        userId: 7,
        credentialId: 'credential-1',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        runtimeScopeId: 'scope-test',
        allowedModelIds: ['codex-primary']
      });
    }
  );

  it.each([true, false])(
    'prepares an inline Responses model test with the default HTTP transport (HTTP continuation: %s)',
    async (continuation) => {
      const selected = {
        ...model('static-model', {
          type: 'INLINE_API_KEY',
          value: 'static-secret'
        }),
        responsesPreviousResponseId: continuation
      };
      const issue = vi.fn();
      const service = new MarAgentRuntimeModelService({
        models: {
          storedConfigurationsForUser: vi.fn(),
          stored: vi.fn(async () => selected)
        },
        tickets: { issue },
        capability: () => ({
          apiVersion: 1,
          ...(continuation ? { responsesHttpContinuation: true } : {}),
          websocket: false,
          httpVersions: ['1.1']
        }),
        id: () => 'scope-static-test'
      });

      await expect(
        service.prepareTest({
          userId: 7,
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          modelId: 'static-model'
        })
      ).resolves.toEqual({
        runtimeScopeId: 'scope-static-test',
        model: expect.objectContaining({
          id: 'static-model',
          responsesPreviousResponseId: continuation,
          credential: { type: 'INLINE_API_KEY', value: 'static-secret' }
        })
      });
      expect(issue).not.toHaveBeenCalled();
    }
  );
});

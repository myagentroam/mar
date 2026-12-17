import { describe, expect, it, vi } from 'vitest';
import {
  preparedConnectorsSchema,
  OPENAI_IMAGE_EDIT_ENDPOINT,
  OPENAI_IMAGE_GENERATION_ENDPOINT,
  type ImageGenerationModel,
  type MarAgentStoredModelConfiguration,
  type ConnectorPackage,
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
  it('only marks personal chat models for enterprise hosted contexts', async () => {
    let enterprise = false;
    const modelConfig = model('own', { type: 'INLINE_API_KEY', value: 'key' });
    const service = new MarAgentRuntimeModelService({
      allowHostedPersonal: async () => enterprise,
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
        responsesHttpContinuation: true,
        contextGcWithThought: true
      })
    });
    const context = { userId: 7, nodeId: 'n', workspaceId: 'w', scene: 'HOSTED' as const };
    expect((await service.prepare(context)).models[0]).not.toHaveProperty('hostedPersonal');
    enterprise = true;
    expect((await service.prepare(context)).models[0]).toMatchObject({
      id: 'own',
      hostedPersonal: true
    });
    expect((await service.prepare({ ...context, scene: 'RUN' })).models[0]).not.toHaveProperty(
      'hostedPersonal'
    );
  });
  it('does not issue an incompatible catalog to an older Node', async () => {
    const plain = model('plain', { type: 'INLINE_API_KEY', value: 'k' });
    const video = { ...plain, id: 'video', inputCapabilities: ['TEXT', 'VIDEO', 'AUDIO'] as const };
    const local = {
      ...video,
      id: 'local',
      inputCapabilities: ['TEXT', 'IMAGE', 'VIDEO'] as const,
      responsesNativeVideo: false
    };
    let localVideoInput = false;
    let mediaInput = false;
    const service = new MarAgentRuntimeModelService({
      models: { storedConfigurationsForUser: vi.fn(async () => [plain, video, local]) },
      tickets: { issue: vi.fn() },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        httpVersions: ['1.1'],
        responsesHttpContinuation: true,
        contextGcWithThought: true,
        mediaInput,
        localVideoInput,
        resourceInput: true
      })
    });
    const context = { userId: 1, nodeId: 'n', workspaceId: 'w' };
    expect((await service.prepare(context)).models.map((m) => m.id)).toEqual(['plain']);
    await expect(service.prepare({ ...context, selectedModelId: 'video' })).rejects.toThrow(
      'CAPABILITY_VERSION_UNSUPPORTED'
    );
    mediaInput = true;
    expect(
      (await service.prepare({ ...context, selectedModelId: 'video' })).model?.inputCapabilities
    ).toEqual(video.inputCapabilities);
    await expect(service.prepare({ ...context, selectedModelId: 'local' })).rejects.toThrow(
      'CAPABILITY_VERSION_UNSUPPORTED'
    );
    localVideoInput = true;
    expect(
      (await service.prepare({ ...context, selectedModelId: 'local' })).model?.responsesNativeVideo
    ).toBe(false);
  });
  it('projects each model opt-in and omits dedicated Compact on Nodes without model control', async () => {
    const main = {
      ...model('main', { type: 'INLINE_API_KEY', value: 'key' }),
      responsesPreviousResponseId: false,
      unifiedCompact: true
    };
    const legacy = {
      ...model('legacy', { type: 'INLINE_API_KEY', value: 'key' }),
      responsesPreviousResponseId: false
    };
    const compact = vi.fn(async () => ({ model: main, reasoningEffort: 'high' as const }));
    let supported = false;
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
        contextGcWithThought: true,
        httpVersions: ['1.1'],
        unifiedCompactControl: supported
      })
    });
    const context = { userId: 1, nodeId: 'node', workspaceId: 'workspace' };
    const fallback = await service.prepare(context);
    expect(fallback).not.toHaveProperty('compact');
    expect(compact).not.toHaveBeenCalled();
    supported = true;
    await expect(service.prepare(context)).resolves.toMatchObject({
      compact: { reasoningEffort: 'high' },
      models: [
        { id: 'main', unifiedCompact: true },
        { id: 'legacy', unifiedCompact: false }
      ]
    });
  });
  it('requires mode-aware Nodes and preserves the existing Automatic wire encoding', async () => {
    const configured: MarAgentStoredModelConfiguration = {
      ...model('api', { type: 'INLINE_API_KEY', value: 'key' }),
      responsesPreviousResponseId: false,
      contextGcMode: 'off'
    };
    let thoughtSupported = false;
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
        contextGcControl: true,
        contextGcWithThought: thoughtSupported
      })
    });
    const context = { userId: 1, nodeId: 'node', workspaceId: 'workspace' };
    await expect(service.prepare(context)).rejects.toThrow('CAPABILITY_VERSION_UNSUPPORTED');
    thoughtSupported = true;
    await expect(service.prepare(context)).resolves.toMatchObject({
      models: [{ contextGcMode: 'off' }]
    });
    thoughtSupported = false;
    configured.contextGcMode = 'auto';
    await expect(service.prepare(context)).rejects.toMatchObject({
      message: 'CAPABILITY_VERSION_UNSUPPORTED',
      publicMessage: 'Upgrade this Node to use per-model Context GC settings.'
    });
    thoughtSupported = true;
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
        contextGcWithThought: true,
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
  it('keeps auxiliary models for generation while refusing them as conversation models', async () => {
    const conversation = model('conversation', { type: 'INLINE_API_KEY', value: 'key' });
    const auxiliary = {
      ...model('auxiliary', { type: 'INLINE_API_KEY', value: 'key' }),
      conversationModel: false
    };
    const issue = vi.fn();
    let supportsConversationModels = true;
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [auxiliary, conversation]),
        stored: vi.fn(async () => auxiliary)
      },
      tickets: { issue },
      capability: () => ({
        apiVersion: 1,
        conversationModels: supportsConversationModels,
        responsesHttpContinuation: true,
        websocket: true,
        contextGcWithThought: true,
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
    supportsConversationModels = false;
    await expect(service.prepare({ ...context, selectedModelId: 'conversation' })).rejects.toThrow(
      'CAPABILITY_VERSION_UNSUPPORTED'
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
        contextGcWithThought: true,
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
      const configured = {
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
          contextGcWithThought: true,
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
    const configured = {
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
        contextGcWithThought: true,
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
        contextGcWithThought: true,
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
    const configured = {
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
        contextGcWithThought: true,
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
      const configured = {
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
          contextGcWithThought: true,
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

  it('only projects an OpenAI key and its proxy to Nodes that support the backend', async () => {
    const image = {
      id: 'openai-image',
      name: 'OpenAI image',
      enabled: true,
      provider: 'OPENAI',
      config: {
        authType: 'API_KEY',
        modelId: 'gpt-image-2',
        apiKey: 'image-key',
        socks5Url: 'socks5://user:password@proxy.test:1080'
      }
    } satisfies ImageGenerationModel;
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
        selectForExecution: vi.fn(async () => []),
        forLegacyExecution: async (_scope, supports) => (supports ? image : null)
      },
      tickets: { issue },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        contextGcWithThought: true,
        httpVersions: ['1.1'],
        modelSocks5Proxy: true
      }),
      nodeCapabilities: () => ({ connectors: undefined }) as unknown as NodeCapabilities,
      supportsOpenAiImages: (nodeId) => nodeId === 'new-node'
    });
    const context = { userId: 7, workspaceId: 'workspace-1', selectedModelId: 'static-model' };

    const legacy = await service.prepare({ ...context, nodeId: 'legacy-node' });
    expect(legacy.model).not.toHaveProperty('imageGeneration');
    const supported = await service.prepare({ ...context, nodeId: 'new-node' });
    expect(supported.model?.imageGeneration).toEqual({
      provider: 'OPENAI',
      generateEndpoint: OPENAI_IMAGE_GENERATION_ENDPOINT,
      editEndpoint: OPENAI_IMAGE_EDIT_ENDPOINT,
      imageModelId: 'gpt-image-2',
      httpVersion: '1.1',
      socks5Url: image.config.socks5Url,
      credential: { type: 'INLINE_API_KEY', value: 'image-key' }
    });
    expect(issue).not.toHaveBeenCalled();
  });

  it('keeps static keys compatible and groups credential-reference models onto one scoped ticket', async () => {
    const values = [
      model('static-model', { type: 'INLINE_API_KEY', value: 'static-secret' }),
      {
        ...model(
          'codex-primary',
          { type: 'CREDENTIAL_REF', credentialId: 'credential-1' },
          { transport: 'WEBSOCKET' }
        ),
        inputCapabilities: ['TEXT', 'IMAGE'] as const
      },
      model(
        'codex-review',
        { type: 'CREDENTIAL_REF', credentialId: 'credential-1' },
        { transport: 'HTTP', httpVersion: '2' }
      )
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
        selectForExecution: vi.fn(async () => []),
        forLegacyExecution: vi.fn(async () => ({
          id: 'image-1',
          name: 'Image',
          enabled: true,
          provider: 'OPENAI' as const,
          config: {
            authType: 'CODEX_OAUTH' as const,
            credentialId: 'credential-1',
            modelId: 'gpt-image-2'
          }
        }))
      },
      tickets: { issue },
      capability: () => ({
        apiVersion: 1,
        responsesHttpContinuation: true,
        resourceInput: true,
        websocket: true,
        contextGcWithThought: true,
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
      },
      imageGeneration: {
        generateEndpoint: 'https://chatgpt.com/backend-api/codex/images/generations',
        editEndpoint: 'https://chatgpt.com/backend-api/codex/images/edits',
        imageModelId: 'gpt-image-2',
        httpVersion: '1.1'
      }
    });
    expect(result.models.find((entry) => entry.id === 'static-model')).toMatchObject({
      credential: { type: 'INLINE_API_KEY', value: 'static-secret' }
    });
    const primaryTicket = result.models.find((entry) => entry.id === 'codex-primary')!.credential;
    const reviewTicket = result.models.find((entry) => entry.id === 'codex-review')!.credential;
    expect(primaryTicket).toEqual(reviewTicket);
    expect(issue).toHaveBeenCalledTimes(2);
    expect(issue).toHaveBeenNthCalledWith(1, {
      userId: 7,
      credentialId: 'credential-1',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      runtimeScopeId: 'scope-1',
      allowedModelIds: ['codex-primary', 'codex-review']
    });
    expect(issue).toHaveBeenNthCalledWith(2, {
      userId: 7,
      credentialId: 'credential-1',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      runtimeScopeId: 'scope-1',
      allowedModelIds: ['image-generation'],
      purpose: 'IMAGE_GENERATION'
    });
    expect(JSON.stringify(result)).not.toContain('account-secret');
  });

  it('budgets the signed connector payload as a whole and continues after an oversized package', async () => {
    const selections = [17, 9, 9, 1].map((size, index) => ({
      packageId: `custom-${index}`,
      legacyNodeScenes: ['RUN', 'HOSTED'] as const,
      version: '1.0.0',
      configVersion: 1,
      instanceId: `instance-${index}`,
      bindingRevision: 1,
      config: Object.fromEntries(
        Array.from({ length: size }, (_, n) => [`field${n}`, 'x'.repeat(16384)])
      ),
      bindings: [{ name: 'apiKey', type: 'API_KEY' as const }]
    }));
    const packages = selections.map((s) => ({
      id: s.packageId,
      version: s.version,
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
        selectForExecution: async () => selections,
        forLegacyExecution: async () => null
      },
      packages,
      tickets: { issue: vi.fn(), issueConnectorStaticCredential: vi.fn(async () => 'ticket') },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        contextGcWithThought: true,
        httpVersions: ['1.1']
      }),
      nodeCapabilities: () =>
        ({
          connectors: { apiVersion: 1, unifiedExecution: true, packages }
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

  it('prepares selected connector resources once, outside model entries, only for a ready descriptor', async () => {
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
      version: '1.0.0',
      configVersion: 1,
      instanceId: 'instance-1',
      bindingRevision: 4,
      legacyNodeScenes: ['RUN'] as const,
      config: { modelId: 'gpt-transcribe' },
      bindings: [{ name: 'apiKey', type: 'API_KEY' as const }]
    };
    let capabilities: NonNullable<NodeCapabilities['connectors']> = {
      apiVersion: 1,
      unifiedExecution: true,
      packages: [descriptor]
    };
    const issueStatic = vi.fn(async () => 'signed-static-ticket');
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [
          {
            ...model('main', { type: 'INLINE_API_KEY', value: 'model-secret' }),
            responsesPreviousResponseId: false
          }
        ])
      },
      connectors: {
        selectForExecution: vi.fn(async () => [selection]),
        forLegacyExecution: vi.fn(async () => null)
      },
      packages: [descriptor],
      tickets: { issue: vi.fn(), issueConnectorStaticCredential: issueStatic },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        contextGcWithThought: true,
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
      packageVersion: '1.0.0',
      instanceId: 'instance-1',
      bindingRevision: 4,
      name: 'apiKey',
      type: 'API_KEY',
      scene: 'RUN'
    });

    // A previous Node reports the same API version, but rejects Plan and hosted script
    // bindings before activating any package. Never issue unsupported tickets to it.
    capabilities = { apiVersion: 1, packages: [descriptor] };
    expect((await service.prepare({ ...target, scene: 'PLAN' })).connectors).toBeUndefined();
    expect(
      (
        await service.prepare({
          ...target,
          scene: 'HOSTED',
          templateId: 'tpl',
          conversationId: 'chat',
          connectorIds: [selection.instanceId]
        })
      ).connectors
    ).toBeUndefined();
    expect(issueStatic).toHaveBeenCalledTimes(3);
    expect((await service.prepare(target)).connectors?.[0]?.scenes).toEqual(['RUN']);
    expect(issueStatic).toHaveBeenCalledTimes(4);
    const pendingService = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(async () => [
          {
            ...model('main', { type: 'INLINE_API_KEY', value: 'model-secret' }),
            responsesPreviousResponseId: false
          }
        ])
      },
      connectors: {
        selectForExecution: vi.fn(async () => [selection]),
        forLegacyExecution: vi.fn(async () => null)
      },
      packages: [descriptor],
      tickets: { issue: vi.fn(), issueConnectorStaticCredential: issueStatic },
      capability: () => ({
        apiVersion: 1,
        websocket: true,
        contextGcWithThought: true,
        httpVersions: ['1.1']
      }),
      nodeCapabilities: () =>
        ({ connectors: { apiVersion: 1, packages: [] } }) as unknown as NodeCapabilities
    });
    await expect(
      pendingService.prepare({ userId: 7, nodeId: 'node-1', workspaceId: 'workspace-1' })
    ).resolves.not.toHaveProperty('connectors');
    expect(issueStatic).toHaveBeenCalledTimes(4);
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
        contextGcWithThought: true,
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

  it('uses a new runtime scope for every operation and rejects unavailable transports', async () => {
    let nextScope = 0;
    const values = [
      model(
        'codex-primary',
        { type: 'CREDENTIAL_REF', credentialId: 'credential-1' },
        { transport: 'WEBSOCKET' }
      )
    ];
    const createService = (
      capability: () => {
        apiVersion: 1;
        websocket: boolean;
        contextGcWithThought: boolean;
        httpVersions: ('1.1' | '2')[];
      }
    ) =>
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
        capability,
        id: () => `scope-${++nextScope}`
      });
    const supported = createService(() => ({
      apiVersion: 1,
      responsesHttpContinuation: true,
      websocket: true,
      contextGcWithThought: true,
      httpVersions: ['1.1', '2']
    }));
    const first = await supported.prepare({
      userId: 7,
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      selectedModelId: 'codex-primary'
    });
    const second = await supported.prepare({
      userId: 7,
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      selectedModelId: 'codex-primary'
    });
    expect(first.runtimeScopeId).not.toBe(second.runtimeScopeId);

    await expect(
      createService(() => ({
        apiVersion: 1,
        responsesHttpContinuation: true,
        websocket: false,
        contextGcWithThought: true,
        httpVersions: ['1.1', '2']
      })).prepare({
        userId: 7,
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        selectedModelId: 'codex-primary'
      })
    ).rejects.toThrow('MAR_AGENT_MODEL_WEBSOCKET_UNAVAILABLE');
  });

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
        contextGcWithThought: true,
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

  it('prepares only the selected model for an Admin transport test', async () => {
    const selected: MarAgentStoredModelConfiguration = {
      ...model(
        'codex-primary',
        { type: 'CREDENTIAL_REF', credentialId: 'credential-1' },
        { transport: 'HTTP', httpVersion: '2' }
      ),
      contextGcMode: 'auto'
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
        responsesHttpContinuation: true,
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
  });

  it('prepares an inline Responses model test with the default HTTP transport', async () => {
    const selected = model('static-model', {
      type: 'INLINE_API_KEY',
      value: 'static-secret'
    });
    const issue = vi.fn();
    const service = new MarAgentRuntimeModelService({
      models: {
        storedConfigurationsForUser: vi.fn(),
        stored: vi.fn(async () => selected)
      },
      tickets: { issue },
      capability: () => ({
        apiVersion: 1,
        responsesHttpContinuation: true,
        websocket: false,
        contextGcWithThought: true,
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
        credential: { type: 'INLINE_API_KEY', value: 'static-secret' }
      })
    });
    expect(issue).not.toHaveBeenCalled();
  });
});

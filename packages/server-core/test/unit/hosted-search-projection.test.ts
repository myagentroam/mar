import { describe, expect, it, vi } from 'vitest';
import { hostedConversationSnapshotSchema } from '@myagentroam/protocol';
import type { CurrentUserSession } from '../../src/session.js';
import {
  hostedRuntimeModels,
  prepareHostedRuntimeResources,
  prepareHostedMessageContext,
  prepareHostedWatchContext
} from '../../src/hosted-conversation-context.js';

describe('hosted execution search projection', () => {
  it('projects the account preference only for message execution after template authorization', async () => {
    const identifiers = { nodeId: 'node', conversationId: 'conversation' };
    const snapshot = hostedConversationSnapshotSchema.parse({
      conversation: {
        id: identifiers.conversationId,
        nodeId: identifiers.nodeId,
        sessionId: 'session',
        templateId: 'template',
        activeVersionId: 'version',
        templateName: 'Template',
        title: 'Conversation',
        pinnedAt: null,
        status: 'ACTIVE',
        modelId: 'model',
        createdAt: 0,
        updatedAt: 0,
        lastActivityAt: 0
      },
      template: {
        id: 'template',
        nodeId: identifiers.nodeId,
        name: 'Template',
        description: '',
        status: 'ACTIVE',
        currentVersionId: 'version',
        available: true,
        createdAt: 0,
        updatedAt: 0
      },
      run: null,
      turns: [],
      historyNextCursor: null,
      files: [],
      models: [],
      error: null,
      snapshotSequence: 0
    });
    const conversationInstructions = vi
      .fn()
      .mockResolvedValueOnce('Discuss options')
      .mockResolvedValueOnce('');
    const intelligentUiEnabled = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const assertCanUse = vi.fn(async () => snapshot.template);
    const deps: Parameters<typeof prepareHostedMessageContext>[0] = {
      intelligentUiEnabled,
      conversationInstructions,
      searchBackendAvailable: () => false,
      templates: { assertCanUse, runtimeContext: vi.fn(), publishedConnectorIds: vi.fn() },
      models: { runtimeConfigurationsForUser: vi.fn(async () => []), runtimeForUser: vi.fn() },
      nodeControl: { requestHostedConversationNode: vi.fn(async () => snapshot) }
    };
    const actor = { userId: 7 } as CurrentUserSession;
    for (const enabled of [true, false]) {
      const context = await prepareHostedMessageContext(deps, actor, identifiers, undefined);
      expect(context.preparedExecution.personalInstructions).toBe(
        enabled ? 'Discuss options' : undefined
      );
      expect(context.preparedExecution.dispatchHints).toEqual({
        searchBackendAvailable: false,
        intelligentUi: enabled
      });
    }
    expect(
      (await prepareHostedWatchContext(deps, actor, identifiers)).preparedExecution.dispatchHints
    ).toEqual({ searchBackendAvailable: false });
    assertCanUse.mockRejectedValueOnce(new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED'));
    await expect(prepareHostedMessageContext(deps, actor, identifiers, undefined)).rejects.toThrow(
      'CONVERSATION_TEMPLATE_NOT_AUTHORIZED'
    );
    expect(conversationInstructions.mock.calls).toEqual([[7], [7]]);
    expect(intelligentUiEnabled.mock.calls).toEqual([[7], [7]]);
  });

  it('propagates explicit unavailable while leaving legacy payloads unchanged', async () => {
    const base = {
      userId: 7,
      nodeId: 'node',
      models: {
        runtimeConfigurationsForUser: async () => [],
        runtimeForUser: async () => {
          throw new Error('unexpected model lookup');
        }
      }
    } as Parameters<typeof hostedRuntimeModels>[0];
    const unavailable = await hostedRuntimeModels({ ...base, searchBackendAvailable: false });
    expect(prepareHostedRuntimeResources(unavailable)).toMatchObject({
      dispatchHints: { searchBackendAvailable: false }
    });
    const legacy = await hostedRuntimeModels(base);
    expect(prepareHostedRuntimeResources(legacy)).not.toHaveProperty('dispatchHints');
  });

  it('only attaches HOSTED connector grants to message execution, never watch or owner reads', async () => {
    const identifiers = { nodeId: 'node', conversationId: 'conversation' };
    const snapshot = hostedConversationSnapshotSchema.parse({
      conversation: {
        id: identifiers.conversationId,
        nodeId: identifiers.nodeId,
        sessionId: 'session',
        templateId: 'template',
        activeVersionId: 'version',
        templateName: 'Template',
        title: 'Conversation',
        pinnedAt: null,
        status: 'ACTIVE',
        modelId: 'model',
        createdAt: 0,
        updatedAt: 0,
        lastActivityAt: 0
      },
      template: {
        id: 'template',
        nodeId: identifiers.nodeId,
        name: 'Template',
        description: '',
        status: 'ACTIVE',
        currentVersionId: 'version',
        available: true,
        createdAt: 0,
        updatedAt: 0
      },
      run: null,
      turns: [],
      historyNextCursor: null,
      files: [],
      models: [],
      error: null,
      snapshotSequence: 0
    });
    const connector = {
      packageId: 'imagegen',
      version: '1.0.0',
      configVersion: 1,
      instanceId: 'instance-1',
      bindingRevision: 2,
      config: { authType: 'API_KEY' },
      scenes: ['HOSTED']
    } as const;
    const prepare = vi.fn(async (context: { connectorsEnabled?: boolean }) => ({
      runtimeScopeId: 'scope',
      models: [],
      ...(context.connectorsEnabled ? { connectors: [connector] } : {})
    }));
    const deps = {
      templates: {
        assertCanUse: vi.fn(async () => snapshot.template),
        publishedConnectorIds: vi.fn(async () => [connector.instanceId]),
        runtimeContext: vi.fn(async () => ({
          template: snapshot.template,
          nodeId: identifiers.nodeId,
          workspaceId: 'source-workspace'
        }))
      },
      models: { runtimeConfigurationsForUser: vi.fn(async () => []), runtimeForUser: vi.fn() },
      marAgentRuntimeModels: { prepare },
      nodeControl: { requestHostedConversationNode: vi.fn(async () => snapshot) }
    } as unknown as Parameters<typeof prepareHostedMessageContext>[0];

    const message = await prepareHostedMessageContext(
      deps,
      { userId: 7 } as CurrentUserSession,
      identifiers,
      undefined
    );
    expect(message.preparedExecution.connectors).toEqual([connector]);
    expect(prepare).toHaveBeenLastCalledWith(
      expect.objectContaining({
        scene: 'HOSTED',
        connectorIds: ['instance-1'],
        connectorsEnabled: true,
        conversationId: 'conversation',
        templateId: 'template'
      })
    );

    const watch = await prepareHostedWatchContext(
      deps,
      { userId: 7 } as CurrentUserSession,
      identifiers
    );
    expect(watch.preparedExecution).not.toHaveProperty('connectors');
    expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ connectorsEnabled: false }));
  });
});

import { ComposerSecrets } from '../../src/composer-secrets.js';
import { serializeComposerTag } from '@myagentroam/protocol';
import { describe, expect, it, vi } from 'vitest';
import { conversationRuntimeSnapshotSchema } from '@myagentroam/protocol';
import type { CurrentUserSession } from '../../src/session.js';
import {
  conversationRuntimeModels,
  prepareConversationRuntimeResources,
  prepareConversationMessageContext,
  prepareConversationWatchContext
} from '../../src/conversation-context.js';

describe('hosted execution search projection', () => {
  function messageFixture() {
    const identifiers = { nodeId: 'node', conversationId: 'conversation' };
    const snapshot = conversationRuntimeSnapshotSchema.parse({
      conversation: {
        id: identifiers.conversationId,
        nodeId: identifiers.nodeId,
        sessionId: 'session',
        templateId: 'template',
        activeVersionId: 'version',
        templateName: 'Template',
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
    const personalEnvironment = vi
      .fn()
      .mockResolvedValueOnce({ DEMO: 'fixture' })
      .mockResolvedValueOnce({});
    const git = {
      getRuntime: vi
        .fn()
        .mockResolvedValueOnce({ credentials: [{ id: 'fixture' }] })
        .mockResolvedValueOnce({ credentials: [] })
    };
    const intelligentUiEnabled = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const assertCanUse = vi.fn(async () => snapshot.template);
    const deps: Parameters<typeof prepareConversationMessageContext>[0] = {
      intelligentUiEnabled,
      conversationInstructions,
      personalEnvironment,
      git,
      searchBackendAvailable: () => false,
      templates: { assertCanUse, runtimeContext: vi.fn(), publishedConnectorIds: vi.fn() },
      models: { runtimeConfigurationsForUser: vi.fn(async () => []), runtimeForUser: vi.fn() },
      nodeControl: { requestConversationNode: vi.fn(async () => snapshot) }
    };
    const actor = { userId: 7 } as CurrentUserSession;
    return {
      deps,
      actor,
      identifiers,
      assertCanUse,
      personalEnvironment,
      git,
      conversationInstructions,
      intelligentUiEnabled
    };
  }
  it('prepares temporary secrets separately from personal variables after chat authorization', async () => {
    const { deps, actor, identifiers } = messageFixture();
    const composerSecrets = new ComposerSecrets();
    const item = composerSecrets.create(
      actor.userId,
      identifiers,
      {},
      { name: 'ACCESS_KEY', value: 'fixture-only' }
    );
    const prompt = serializeComposerTag('mar_references', {
      references: [{ type: 'secret', name: item.name, temporaryId: item.temporaryId }]
    });
    const context = await prepareConversationMessageContext(
      { ...deps, composerSecrets },
      actor,
      identifiers,
      undefined,
      prompt
    );
    expect(context.preparedExecution.environment).toEqual({ DEMO: 'fixture' });
    expect(context.preparedExecution.temporarySecrets).toEqual([
      {
        name: 'ACCESS_KEY',
        value: 'fixture-only',
        temporaryId: item.temporaryId,
        expiresAt: item.expiresAt
      }
    ]);
  });
  it('prepares the owner-scoped directory cursor separately from the live template', async () => {
    const { deps, actor, identifiers } = messageFixture();
    const baseline = { templateId: 'previous', sourceVersion: 5 };
    const directoryBaseline = vi.fn(async () => baseline);
    const context = await prepareConversationMessageContext(
      { ...deps, directoryBaseline },
      actor,
      identifiers,
      undefined
    );
    expect(directoryBaseline).toHaveBeenCalledExactlyOnceWith(actor.userId, identifiers);
    expect(context.templateId).toBe('template');
    expect(context.preparedExecution.dispatchHints?.conversationDirectoryBaseline).toEqual(
      baseline
    );
  });

  it('never grants a former assistant the learning cursor created after unbinding', async () => {
    const { deps, actor, identifiers } = messageFixture();
    let bound = true;
    const { preparedExecution } = await prepareConversationMessageContext(
      {
        ...deps,
        personalAgentRevision: async () => (bound ? 7 : undefined),
        prepareMemory: async () => {
          // Unbinding invalidates all old progress before a new cursor can be issued.
          bound = false;
          return {
            summary: '',
            progressId: 'new-progress',
            recallId: 'e14557be-5891-4303-87ae-f23874631cfa',
            consumedMemoryVersion: 0
          };
        }
      },
      actor,
      identifiers,
      undefined
    );
    expect(preparedExecution.memory?.progressId).toBe('new-progress');
    expect(preparedExecution.dispatchHints?.personalAgentRevision).toBeUndefined();
  });
  it('projects the account preference only for message execution after template authorization', async () => {
    const {
      deps,
      actor,
      identifiers,
      assertCanUse,
      personalEnvironment,
      git,
      conversationInstructions,
      intelligentUiEnabled
    } = messageFixture();
    for (const enabled of [true, false]) {
      const context = await prepareConversationMessageContext(deps, actor, identifiers, undefined);
      expect(context.preparedExecution.environment).toEqual(enabled ? { DEMO: 'fixture' } : {});
      expect(context.preparedExecution.gitConfiguration).toEqual(
        enabled ? { credentials: [{ id: 'fixture' }] } : undefined
      );
      expect(context.preparedExecution.personalInstructions).toBe(
        enabled ? 'Discuss options' : undefined
      );
      expect(context.preparedExecution.dispatchHints).toEqual({
        searchBackendAvailable: false,
        intelligentUi: enabled
      });
    }
    expect(
      (await prepareConversationWatchContext(deps, actor, identifiers)).preparedExecution
        .dispatchHints
    ).toEqual({ searchBackendAvailable: false });
    assertCanUse.mockRejectedValueOnce(new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED'));
    await expect(
      prepareConversationMessageContext(deps, actor, identifiers, undefined)
    ).rejects.toThrow('CONVERSATION_TEMPLATE_NOT_AUTHORIZED');
    expect(personalEnvironment.mock.calls).toEqual([[7], [7]]);
    expect(git.getRuntime.mock.calls).toEqual([[7], [7]]);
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
    } as Parameters<typeof conversationRuntimeModels>[0];
    const unavailable = await conversationRuntimeModels({ ...base, searchBackendAvailable: false });
    expect(prepareConversationRuntimeResources(unavailable)).toMatchObject({
      dispatchHints: { searchBackendAvailable: false }
    });
    const legacy = await conversationRuntimeModels(base);
    expect(prepareConversationRuntimeResources(legacy)).not.toHaveProperty('dispatchHints');
  });

  it('only attaches HOSTED connector grants to message execution, never watch or owner reads', async () => {
    const identifiers = { nodeId: 'node', conversationId: 'conversation' };
    const snapshot = conversationRuntimeSnapshotSchema.parse({
      conversation: {
        id: identifiers.conversationId,
        nodeId: identifiers.nodeId,
        sessionId: 'session',
        templateId: 'template',
        activeVersionId: 'version',
        templateName: 'Template',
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
      nodeControl: { requestConversationNode: vi.fn(async () => snapshot) }
    } as unknown as Parameters<typeof prepareConversationMessageContext>[0];

    const message = await prepareConversationMessageContext(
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

    const watch = await prepareConversationWatchContext(
      deps,
      { userId: 7 } as CurrentUserSession,
      identifiers
    );
    expect(watch.preparedExecution).not.toHaveProperty('connectors');
    expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ connectorsEnabled: false }));
  });
});

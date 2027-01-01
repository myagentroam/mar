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
  it('prefers the sending browser and falls back to account settings for background runs', async () => {
    const { deps, actor, identifiers } = messageFixture();
    const accountLocale = vi.fn(async () => 'zh-CN' as const);
    const interactive = await prepareConversationMessageContext(
      { ...deps, accountLocale },
      actor,
      identifiers,
      undefined,
      { locale: 'en-US', origin: 'https://example.org:8443' }
    );
    expect(interactive.preparedExecution.dispatchHints?.conversationWeb).toEqual({
      locale: 'en-US',
      origin: 'https://example.org:8443'
    });
    expect(accountLocale).not.toHaveBeenCalled();
    const background = await prepareConversationMessageContext(
      { ...deps, accountLocale, publicOrigin: 'https://mar.example/' },
      actor,
      identifiers,
      undefined
    );
    expect(background.preparedExecution.dispatchHints?.conversationWeb).toEqual({
      locale: 'zh-CN',
      origin: 'https://mar.example'
    });
  });
  it('does not require a Web address or account locale to run', async () => {
    const { deps, actor, identifiers } = messageFixture();
    const context = await prepareConversationMessageContext(
      {
        ...deps,
        accountLocale: async () => {
          throw new Error('unavailable');
        }
      },
      actor,
      identifiers,
      undefined,
      { locale: 'invalid', origin: undefined }
    );
    expect(context.preparedExecution.dispatchHints?.conversationWeb).toEqual({ locale: 'en-US' });
  });
  it('does not snapshot temporary secrets in hosted message admission', async () => {
    const { deps, actor, identifiers } = messageFixture();
    const context = await prepareConversationMessageContext(deps, actor, identifiers, undefined);
    expect(context.preparedExecution.environment).toEqual({ DEMO: 'fixture' });
    expect(context.preparedExecution).not.toHaveProperty('temporarySecrets');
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
        collaborationRevision: async () => (bound ? 7 : undefined),
        prepareMemory: async () => {
          // Unbinding invalidates all old progress before a new cursor can be issued.
          bound = false;
          return {
            projectContext: { name: 'Pine' },
            memory: {
              summary: '',
              progressId: 'new-progress',
              recallId: 'e14557be-5891-4303-87ae-f23874631cfa',
              consumedMemoryVersion: 0
            }
          };
        }
      },
      actor,
      identifiers,
      undefined
    );
    expect(preparedExecution.projectContext).toEqual({ name: 'Pine' });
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
        conversationWeb: { locale: 'en-US' },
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

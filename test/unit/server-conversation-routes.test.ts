import {
  headers,
  type RuntimeModels,
  template,
  model,
  conversationSnapshot,
  runtimeSummary,
  routeFixture,
  connectHostedNode
} from './support/server-conversation-routes-fixture.js';
import { directoryFixture, directoryItem } from './support/conversation-directory.js';
import { projectPreparedExecution } from '../../mar-node/src/service/node-prepared-execution.js';
import Fastify from '../../ee/server/node_modules/fastify/fastify.js';
import { describe, expect, it, vi } from 'vitest';
import type {
  ConversationTemplateSummary,
  ConversationRuntimeSummary
} from '../../packages/protocol/src/index.js';
import { registerConversationRoutes } from '../../ee/server/src/route/conversation-routes.js';
import {
  createConversation,
  draft as runtimeDraft,
  modelOne as nodeModelOne,
  modelTwo as nodeModelTwo,
  runtimeFixture,
  seedVersion
} from './support/conversation-runtime-fixture.js';
function conversationTemplateSwitchResult(
  target: ConversationTemplateSummary,
  conversationOverrides: Partial<ConversationRuntimeSummary> = {}
) {
  if (target.currentVersionId === null)
    throw new Error('Target template requires a published version');
  return {
    conversation: runtimeSummary('node-1', 'conversation-1', {
      sessionId: 'session-1',
      templateId: target.id,
      templateName: target.name,
      activeVersionId: target.currentVersionId,
      ...conversationOverrides
    }),
    template: target,
    models: [
      {
        id: 'model-1',
        name: 'Model One',
        protocol: 'OPENAI_RESPONSES',
        baseUrl: 'https://models.example.test/v1',
        modelId: 'model-one',
        contextWindowTokens: 100_000,
        maxOutputTokens: 4096,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: ['high'],
        hostedWebSearch: false,
        responsesPreviousResponseId: false,
        titleGeneration: false,
        enabled: true,
        sortOrder: 0
      }
    ]
  };
}

describe('Server conversation routes', () => {
  it('binds only the logged-in user and refuses scope and revision injection', async () => {
    const app = Fastify(),
      fixture = routeFixture(),
      directory = directoryFixture();
    registerConversationRoutes({ app, ...fixture, directory, publicOrigin: undefined });
    const url = '/api/personal-agent';
    const payload = { revision: 0, target: { nodeId: 'node', conversationId: 'chat' } };
    expect((await app.inject({ method: 'GET', url, headers })).json()).toEqual({
      bound: false,
      autoHandle: false,
      autoRevision: 0,
      item: null,
      revision: 0
    });
    expect(
      (await app.inject({ method: 'PUT', url, headers, payload: { ...payload, userId: 8 } }))
        .statusCode
    ).toBe(400);
    expect((await app.inject({ method: 'PUT', url, headers, payload })).statusCode).toBe(200);
    expect(directory.setPersonalAgent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userId: 7 }),
      payload
    );
    expect(
      projectPreparedExecution('session.get', { __personalAgentRevision: 3 }, undefined, undefined)
    ).not.toHaveProperty('__personalAgentRevision');
    expect(
      projectPreparedExecution(
        'session.get',
        { __personalAgentRevision: 3 },
        { dispatchHints: { personalAgentRevision: 4 } },
        undefined
      )
    ).toHaveProperty('__personalAgentRevision', 4);
    await app.close();
  });
  it('serves scoped project pages and personal locations without contacting an offline Node', async () => {
    const fixture = routeFixture(),
      directory = directoryFixture(),
      app = Fastify();
    registerConversationRoutes({ app, ...fixture, directory, publicOrigin: undefined });
    const page = await app.inject({
      method: 'GET',
      headers,
      url: '/api/conversations?scope=project&projectId=project-1&limit=3&cursor=opaque'
    });
    expect(page.statusCode).toBe(200);
    expect(page.headers['cache-control']).toBe('private, no-store');
    expect(directory.list).toHaveBeenCalledWith(expect.objectContaining({ userId: 7 }), {
      scope: 'project',
      projectId: 'project-1',
      limit: 3,
      cursor: 'opaque'
    });
    for (const url of ['/api/conversations/node-1/conversation-1', '/api/conversation-projects'])
      expect((await app.inject({ method: 'GET', headers, url })).statusCode).toBe(200);
    for (const query of [
      'scope=project',
      'scope=ungrouped&projectId=x',
      'limit=101',
      'userId=8',
      'projectId=x',
      'limit=0'
    ])
      expect(
        (await app.inject({ method: 'GET', headers, url: '/api/conversations?' + query }))
          .statusCode
      ).toBe(400);
    expect(
      (await app.inject({ method: 'GET', headers, url: '/api/nodes/node-1/conversations' }))
        .statusCode
    ).toBe(404);
    expect(directory.list).toHaveBeenCalledTimes(1);
    expect(fixture.nodeControl.requestConversationNode).not.toHaveBeenCalled();
    expect(fixture.nodeControl.listNodes).not.toHaveBeenCalled();
  });
  it('requires CSRF and a valid project edit, and does not send project operations to Node', async () => {
    const fixture = routeFixture(),
      directory = directoryFixture(),
      app = Fastify();
    registerConversationRoutes({ app, ...fixture, directory, publicOrigin: undefined });
    const move = { kind: 'project', source: 'a', target: 'b', position: 'after' };
    const endpoint = '/api/conversation-pins';
    for (const payload of [
      { ...move, userId: 9 },
      { ...move, position: 'top' }
    ])
      expect(
        (await app.inject({ method: 'PATCH', headers, url: endpoint, payload })).statusCode
      ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          headers: { cookie: headers.cookie },
          url: endpoint,
          payload: move
        })
      ).statusCode
    ).toBe(403);
    expect(
      (await app.inject({ method: 'PATCH', headers, url: endpoint, payload: move })).statusCode
    ).toBe(200);
    expect(directory.movePin).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userId: 7 }),
      move
    );
    const url = '/api/conversation-projects';
    expect(
      (
        await app.inject({
          method: 'POST',
          headers: { cookie: headers.cookie },
          url,
          payload: { name: 'Work' }
        })
      ).statusCode
    ).toBe(403);
    for (const payload of [{ name: ' ' }, { name: 'Work', userId: 9 }])
      expect((await app.inject({ method: 'POST', headers, url, payload })).statusCode).toBe(400);
    expect(
      (await app.inject({ method: 'POST', headers, url, payload: { name: ' Work ' } })).statusCode
    ).toBe(201);
    expect(directory.createProject).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userId: 7 }),
      { name: 'Work' }
    );
    expect(
      (
        await app.inject({
          method: 'PATCH',
          headers,
          url: url + '/project-1',
          payload: { pinned: true }
        })
      ).statusCode
    ).toBe(200);
    expect(
      (await app.inject({ method: 'DELETE', headers, url: url + '/project-1' })).statusCode
    ).toBe(204);
    expect(fixture.nodeControl.requestConversationNode).not.toHaveBeenCalled();
  });
  it.each([
    ['NODE_REQUEST_TIMEOUT', false],
    ['CONVERSATION_HOSTING_STORAGE_FULL', true]
  ] as const)(
    'keeps the project only on Server and resolves the create intent after %s',
    async (code, definitive) => {
      const fixture = routeFixture(),
        directory = directoryFixture(),
        app = Fastify();
      registerConversationRoutes({ app, ...fixture, directory, publicOrigin: undefined });
      fixture.nodeControl.requestConversationNode.mockRejectedValueOnce(new Error(code));
      const payload = {
        templateId: 'template-1',
        clientRequestId: 'request-1',
        projectId: 'project-1'
      };
      const result = await app.inject({
        method: 'POST',
        headers,
        url: '/api/nodes/node-1/conversations',
        payload
      });
      expect(result.statusCode).toBeGreaterThanOrEqual(400);
      expect(directory.prepareCreate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ userId: 7 }),
        'node-1',
        payload
      );
      expect(fixture.nodeControl.requestConversationNode.mock.calls[0]?.[2]).not.toHaveProperty(
        'projectId'
      );
      expect(directory.cancelCreate).toHaveBeenCalledTimes(definitive ? 1 : 0);
      expect(directory.applyNodeChange).not.toHaveBeenCalled();
    }
  );
  it('binds a fork to its owned source and admitted template before creating', async () => {
    const fixture = routeFixture();
    const app = Fastify();
    const directory = directoryFixture();
    directory.applyNodeChange.mockResolvedValue(directoryItem('node-1', 'branch'));
    registerConversationRoutes({
      directory,
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });
    const fork = { conversationId: 'conversation-1', turnId: 'turn-1', itemId: 'item-1' };
    const request = () =>
      app.inject({
        method: 'POST',
        url: '/api/nodes/node-1/conversations',
        headers,
        payload: { templateId: 'template-1', clientRequestId: 'fork-1', fork }
      });
    const relay = fixture.nodeControl.requestConversationNode;
    relay.mockResolvedValueOnce(conversationSnapshot({ conversation: { templateId: 'other' } }));
    expect((await request()).statusCode).not.toBe(201);
    expect(relay.mock.calls.map((call) => call[1])).toEqual(['conversation.runtime.get']);
    expect(directory.prepareCreate).not.toHaveBeenCalled();
    for (const same of ['id', 'sessionId']) {
      const bad = conversationSnapshot();
      if (same === 'id') bad.conversation.sessionId = 'branch-session';
      else bad.conversation.id = 'branch';
      relay.mockResolvedValueOnce(conversationSnapshot()).mockResolvedValueOnce(bad);
      expect((await request()).statusCode).not.toBe(201);
      expect(directory.applyNodeChange).not.toHaveBeenCalled();
    }
    const branch = conversationSnapshot({ conversation: { sessionId: 'branch-session' } });
    branch.conversation.id = 'branch';
    relay.mockResolvedValueOnce(conversationSnapshot()).mockResolvedValueOnce(branch);
    const response = await request();
    expect(response.statusCode, response.body).toBe(201);
    expect(relay.mock.calls.at(-1)?.slice(1, 3)).toMatchObject([
      'conversation.runtime.create',
      { fork }
    ]);
    await app.close();
  });
  it('binds the draft independently of the retry ID without forwarding it to Node', async () => {
    const fixture = routeFixture();
    const app = Fastify();
    const bindDraft = vi.fn();
    const secretDraftId = '878642b7-170f-4b96-85a8-80ed3f7f53d3';
    registerConversationRoutes({
      app,
      ...fixture,
      directory: directoryFixture(),
      publicOrigin: undefined,
      composerSecrets: { bindDraft }
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/nodes/node-1/conversations',
        headers,
        payload: { templateId: 'template-1', clientRequestId: 'retry-2', secretDraftId }
      });
      expect(response.statusCode).toBe(201);
      expect(bindDraft).toHaveBeenCalledExactlyOnceWith(7, secretDraftId, {
        nodeId: 'node-1',
        conversationId: response.json().conversation.id
      });
      expect(fixture.nodeControl.requestConversationNode.mock.calls[0]![2]).not.toHaveProperty(
        'secretDraftId'
      );
    } finally {
      await app.close();
    }
  });
  it('injects the authorized template snapshot and model runtime catalog when creating', async () => {
    const fixture = routeFixture();
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations',
      headers,
      payload: {
        templateId: 'template-1',
        clientRequestId: 'create-1'
      }
    });

    expect(response.statusCode).toBe(201);
    expect(fixture.templates.requireForCreate).toHaveBeenCalledWith(7, 'template-1');
    expect(fixture.models.runtimeConfigurationsForUser).toHaveBeenCalledWith(7);
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenCalledWith(
      'node-1',
      'conversation.runtime.create',
      { templateId: 'template-1', clientRequestId: 'create-1', __template: template },
      expect.objectContaining({
        preparedExecution: { model: { catalog: [model] } },
        userId: 7,
        sessionHash: 'session-hash'
      }),
      undefined
    );
    expect(fixture.nodeControl.requestNode).not.toHaveBeenCalled();
    expect(response.json()).toEqual({
      ...conversationSnapshot(),
      conversation: {
        ...conversationSnapshot().conversation,
        title: 'Research',
        titleSource: 'CUSTOM',
        pinnedAt: null,
        projectId: null,
        directoryVersion: 1
      }
    });
  });
  it('reads draft model options and injects the selected model when creating', async () => {
    const fixture = routeFixture();
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });
    const optionModel = {
      id: model.id,
      name: model.name,
      protocol: model.protocol,
      baseUrl: model.baseUrl,
      modelId: model.modelId,
      contextWindowTokens: model.contextWindowTokens,
      maxOutputTokens: model.maxOutputTokens,
      inputCapabilities: model.inputCapabilities,
      outputCapabilities: model.outputCapabilities,
      reasoningEfforts: model.reasoningEfforts,
      defaultReasoningEffort: 'high',
      contextGcMode: 'auto',
      titleGeneration: false,
      codeMode: false,
      conversationModel: true,
      hostedWebSearch: false,
      responsesPreviousResponseId: false,
      subagentModel: false,
      enabled: true,
      sortOrder: 0
    };
    fixture.nodeControl.requestConversationNode.mockResolvedValueOnce({
      models: [optionModel],
      defaultModelId: 'model-1'
    });

    const options = await app.inject({
      method: 'GET',
      url: '/api/nodes/node-1/conversation-templates/template-1/model-options',
      headers
    });
    const created = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations',
      headers,
      payload: { templateId: 'template-1', clientRequestId: 'create-model', modelId: 'model-1' }
    });

    expect(options.statusCode).toBe(200);
    // Legacy Node options are normalized to the documented disabled Compact default.
    expect(options.json()).toEqual({
      models: [{ ...optionModel, unifiedCompact: false }],
      defaultModelId: 'model-1'
    });
    expect(created.statusCode).toBe(201);
    expect(fixture.models.runtimeForUser).toHaveBeenCalledWith(7, 'model-1');
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      1,
      'node-1',
      'conversation.runtime.model-options',
      { templateId: 'template-1', __template: template },
      expect.objectContaining({ preparedExecution: { model: { catalog: [model] } }, userId: 7 }),
      undefined
    );
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      2,
      'node-1',
      'conversation.runtime.create',
      {
        templateId: 'template-1',
        clientRequestId: 'create-model',
        modelId: 'model-1',
        __template: template
      },
      expect.objectContaining({
        preparedExecution: { model: { selected: model, catalog: [model] } },
        userId: 7
      }),
      undefined
    );
  });
  it('uses the hosted relay for owner-scoped Watch when ordinary Node access is denied', async () => {
    const fixture = routeFixture();
    const prepare = vi.fn(async () => ({ runtimeScopeId: 'watch-scope', models: [model] }));
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce({
        accepted: true,
        watchId: 'watch-hosted-1',
        nodeGeneration: 'generation-hosted',
        expiresAt: Date.now() + 45_000
      });
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      marAgentRuntimeModels: { prepare } as unknown as RuntimeModels,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations/conversation-1/watch',
      headers,
      payload: {
        mode: 'initial',
        workbenchConnectionId: 'connection-hosted',
        watchId: 'watch-hosted-1'
      }
    });

    expect(response.statusCode).toBe(200);
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      1,
      'node-1',
      'conversation.runtime.get',
      { conversationId: 'conversation-1' },
      expect.objectContaining({
        preparedExecution: {
          model: { catalog: [] },
          dispatchHints: { conversationOwnerProbe: true }
        },
        userId: 7
      }),
      undefined
    );
    expect(prepare).toHaveBeenCalledExactlyOnceWith({
      scene: 'HOSTED',
      connectorsEnabled: false,
      userId: 7,
      nodeId: 'node-1',
      workspaceId: 'workspace-source',
      sessionId: 'session-1'
    });
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenCalledTimes(2);
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      2,
      'node-1',
      'conversation.runtime.watch',
      {
        conversationId: 'conversation-1',
        mode: 'initial',
        workbenchConnectionId: 'connection-hosted',
        watchId: 'watch-hosted-1',
        __sourceTemplateId: 'template-1'
      },
      expect.objectContaining({
        preparedExecution: { model: { runtimeScopeId: 'watch-scope', catalog: [model] } },
        userId: 7
      }),
      undefined
    );
    expect(fixture.nodeControl.requestNode).not.toHaveBeenCalled();
  });
  it('does not prepare credentials or dispatch a message after template access is revoked', async () => {
    const fixture = routeFixture();
    fixture.templates.runtimeContext.mockRejectedValue(
      new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED')
    );
    const prepare = vi.fn();
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      marAgentRuntimeModels: { prepare } as unknown as RuntimeModels,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations/conversation-1/messages',
      headers,
      payload: { clientMessageId: 'revoked-message', prompt: 'Continue.', attachmentIds: [] }
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      error: { code: 'CONVERSATION_TEMPLATE_NOT_AUTHORIZED' }
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenCalledExactlyOnceWith(
      'node-1',
      'conversation.runtime.get',
      { conversationId: 'conversation-1' },
      expect.objectContaining({
        preparedExecution: {
          model: { catalog: [] },
          dispatchHints: { conversationOwnerProbe: true }
        },
        userId: 7
      }),
      undefined
    );
  });
  it('authorizes and forwards opaque hosted history pagination without caching the page', async () => {
    const fixture = routeFixture();
    fixture.nodeControl.requestConversationNode.mockImplementation(
      async (_nodeId: string, operation: string, data: unknown) => {
        if (operation === 'conversation.runtime.get') return conversationSnapshot();
        if (operation === 'conversation.runtime.history') {
          expect(data).toEqual({
            conversationId: 'conversation-1',
            limit: 7,
            cursor: 'opaque-node-cursor'
          });
          return { turns: [], nextCursor: 'older-node-cursor' };
        }
        throw new Error(`unexpected operation: ${operation}`);
      }
    );
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'GET',
      url: '/api/nodes/node-1/conversations/conversation-1/history?limit=7&cursor=opaque-node-cursor',
      headers
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ turns: [], nextCursor: 'older-node-cursor' });
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenCalledWith(
      'node-1',
      'conversation.runtime.history',
      {
        conversationId: 'conversation-1',
        limit: 7,
        cursor: 'opaque-node-cursor'
      },
      expect.objectContaining({ userId: 7 }),
      undefined
    );
    await app.close();
  });
  it('binds hosted create runtime models to the template source workspace without exposing it', async () => {
    const fixture = routeFixture();
    const prepare = vi.fn(async () => ({
      runtimeScopeId: 'scope-create',
      models: [model]
    }));
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      marAgentRuntimeModels: { prepare } as unknown as RuntimeModels,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations',
      headers,
      payload: {
        templateId: 'template-1',
        clientRequestId: 'create-runtime-1'
      }
    });

    expect(response.statusCode).toBe(201);
    expect(fixture.templates.requireForCreate).toHaveBeenCalledExactlyOnceWith(7, 'template-1');
    expect(fixture.templates.runtimeContext).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledWith({
      scene: 'HOSTED',
      connectorsEnabled: false,
      userId: 7,
      nodeId: 'node-1',
      workspaceId: 'workspace-source'
    });
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenCalledWith(
      'node-1',
      'conversation.runtime.create',
      { templateId: 'template-1', clientRequestId: 'create-runtime-1', __template: template },
      expect.objectContaining({
        preparedExecution: { model: { runtimeScopeId: 'scope-create', catalog: [model] } },
        userId: 7
      }),
      undefined
    );
    expect(JSON.stringify(fixture.nodeControl.requestConversationNode.mock.calls)).not.toContain(
      'workspace-source'
    );
  });
  it('probes existing hosted ownership before binding runtime models to the source workspace', async () => {
    const fixture = routeFixture();
    const prepare = vi.fn(async () => ({
      runtimeScopeId: 'scope-existing',
      models: [model]
    }));
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot({ conversation: { status: 'ACTIVE' } }))
      .mockResolvedValueOnce(conversationSnapshot({ conversation: { status: 'ACTIVE' } }));
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      marAgentRuntimeModels: { prepare } as unknown as RuntimeModels,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'GET',
      url: '/api/nodes/node-1/conversations/conversation-1',
      headers: { cookie: headers.cookie }
    });

    expect(response.statusCode).toBe(200);
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      1,
      'node-1',
      'conversation.runtime.get',
      { conversationId: 'conversation-1' },
      expect.objectContaining({
        preparedExecution: {
          model: { catalog: [] },
          dispatchHints: { conversationOwnerProbe: true }
        },
        userId: 7
      }),
      undefined
    );
    expect(fixture.templates.runtimeContext).toHaveBeenCalledWith(7, 'template-1');
    expect(prepare).toHaveBeenCalledWith({
      scene: 'HOSTED',
      connectorsEnabled: false,
      userId: 7,
      nodeId: 'node-1',
      workspaceId: 'workspace-source'
    });
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      2,
      'node-1',
      'conversation.runtime.get',
      { conversationId: 'conversation-1', __sourceTemplateId: 'template-1' },
      expect.objectContaining({
        preparedExecution: { model: { runtimeScopeId: 'scope-existing', catalog: [model] } },
        userId: 7
      }),
      undefined
    );
  });
  it('authorizes the existing binding and prepares target-template runtime models before switching', async () => {
    const fixture = routeFixture();
    const target = { ...template, id: 'template-2', name: 'Office', currentVersionId: 'version-2' };
    fixture.templates.requireForCreate.mockResolvedValue({
      template: target,
      nodeId: target.nodeId,
      workspaceId: 'workspace-target'
    });
    fixture.templates.runtimeContext.mockImplementation(async (_userId, templateId) => ({
      template: templateId === target.id ? target : template,
      nodeId: 'node-1',
      workspaceId: templateId === target.id ? 'workspace-target' : 'workspace-source'
    }));
    const prepare = vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
      runtimeScopeId: workspaceId === 'workspace-target' ? 'scope-target' : 'scope-source',
      models: [model]
    }));
    const result = conversationTemplateSwitchResult(target);
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce(result);
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      marAgentRuntimeModels: { prepare } as unknown as RuntimeModels,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations/conversation-1/template',
      headers,
      payload: { expectedTemplateId: 'template-1', templateId: target.id }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject(result);
    expect(fixture.templates.runtimeContext).toHaveBeenCalledWith(7, 'template-1');
    expect(fixture.templates.requireForCreate).toHaveBeenCalledWith(7, target.id);
    expect(fixture.templates.runtimeContext).not.toHaveBeenCalledWith(7, target.id);
    expect(prepare).toHaveBeenNthCalledWith(1, {
      scene: 'HOSTED',
      connectorsEnabled: false,
      userId: 7,
      nodeId: 'node-1',
      workspaceId: 'workspace-source'
    });
    expect(prepare).toHaveBeenCalledWith({
      scene: 'HOSTED',
      connectorsEnabled: false,
      userId: 7,
      nodeId: 'node-1',
      workspaceId: 'workspace-target'
    });
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      1,
      'node-1',
      'conversation.runtime.get',
      { conversationId: 'conversation-1' },
      expect.objectContaining({
        preparedExecution: {
          model: { catalog: [] },
          dispatchHints: { conversationOwnerProbe: true }
        },
        userId: 7
      }),
      undefined
    );
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      2,
      'node-1',
      'conversation.runtime.get',
      { conversationId: 'conversation-1', __sourceTemplateId: 'template-1' },
      expect.objectContaining({
        preparedExecution: { model: { runtimeScopeId: 'scope-source', catalog: [model] } },
        userId: 7
      }),
      undefined
    );
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      3,
      'node-1',
      'conversation.runtime.template.switch',
      {
        conversationId: 'conversation-1',
        expectedTemplateId: 'template-1',
        templateId: target.id,
        __template: target
      },
      expect.objectContaining({
        preparedExecution: { model: { runtimeScopeId: 'scope-target', catalog: [model] } },
        userId: 7
      }),
      undefined
    );
    expect(JSON.stringify(fixture.nodeControl.requestConversationNode.mock.calls)).not.toContain(
      'workspace-target'
    );
  });
  it('persists a routed template switch through the real Node service and exposes it on the next GET', async () => {
    const node = await runtimeFixture();
    let closeApp: (() => Promise<void>) | undefined;
    try {
      const targetDraft = {
        ...runtimeDraft,
        templateId: 'template-2',
        workspaceId: 'workspace-target',
        name: 'Office',
        description: 'Office template',
        allowedModels: [{ modelId: nodeModelTwo.id, name: nodeModelTwo.name }],
        defaultModelId: nodeModelTwo.id
      };
      await seedVersion(node, 'office-v1', 2, targetDraft);
      const original = await createConversation(node, [nodeModelOne, nodeModelTwo]);
      // Model a registered chat whose manifest predates the local directory cursor.
      expect(node.store.acknowledgeDirectoryChange(original.id, 1)).toBe(true);
      node.database.raw
        .prepare('DELETE FROM conversation_directory_state WHERE conversation_id=?')
        .run(original.id);
      const target = {
        ...template,
        id: targetDraft.templateId,
        name: targetDraft.name,
        description: targetDraft.description,
        currentVersionId: 'office-v1'
      };
      const fixture = routeFixture();
      // The live catalog, not legacy template references, controls conversation eligibility.
      const catalog = [{ ...nodeModelOne, conversationModel: false }, nodeModelTwo];
      fixture.models.runtimeConfigurationsForUser.mockResolvedValue(catalog);
      fixture.templates.requireForCreate.mockResolvedValue({
        template: target,
        nodeId: target.nodeId,
        workspaceId: 'workspace-target'
      });
      fixture.templates.runtimeContext.mockImplementation(async (_userId, templateId) => ({
        template: templateId === target.id ? target : template,
        nodeId: 'node-1',
        workspaceId: templateId === target.id ? 'workspace-target' : 'workspace-source'
      }));
      connectHostedNode(fixture, node);
      const app = Fastify();
      closeApp = () => app.close();
      registerConversationRoutes({
        directory: directoryFixture(),
        directoryBaseline: async () => ({ templateId: original.templateId, sourceVersion: 3 }),
        app,
        database: fixture.database,
        templates: fixture.templates,
        models: fixture.models,
        nodeControl: fixture.nodeControl,
        publicOrigin: undefined
      });

      const switched = await app.inject({
        method: 'POST',
        url: `/api/nodes/node-1/conversations/${original.id}/template`,
        headers,
        payload: { expectedTemplateId: original.templateId, templateId: target.id }
      });

      expect(switched.statusCode, switched.json().error?.code).toBe(200);
      expect(node.store.pendingDirectoryChanges()).toMatchObject([
        {
          kind: 'template',
          conversationId: original.id,
          previousTemplateId: original.templateId,
          templateId: target.id,
          version: 4
        }
      ]);
      expect(switched.json()).toMatchObject({
        conversation: {
          id: original.id,
          nodeId: original.nodeId,
          sessionId: original.sessionId,
          templateId: target.id,
          templateName: target.name,
          activeVersionId: 'office-v1',
          modelId: nodeModelTwo.id
        },
        template: { id: target.id, name: target.name, currentVersionId: 'office-v1' },
        models: [expect.objectContaining({ id: nodeModelTwo.id })]
      });
      expect(node.store.requireConversation(7, original.id)).toMatchObject({
        id: original.id,
        nodeId: original.nodeId,
        sessionId: original.sessionId,
        templateId: target.id,
        templateName: target.name,
        activeVersionId: 'office-v1',
        modelId: nodeModelTwo.id
      });

      const rebound = await app.inject({
        method: 'GET',
        url: `/api/nodes/node-1/conversations/${original.id}`,
        headers: { cookie: headers.cookie }
      });

      expect(rebound.statusCode).toBe(200);
      expect(rebound.json()).toMatchObject({
        conversation: {
          id: original.id,
          sessionId: original.sessionId,
          templateId: target.id,
          activeVersionId: 'office-v1',
          modelId: nodeModelTwo.id
        },
        template: { id: target.id, name: target.name, currentVersionId: 'office-v1' },
        models: [expect.objectContaining({ id: nodeModelTwo.id })]
      });
      expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
        5,
        'node-1',
        'conversation.runtime.get',
        { conversationId: original.id, __sourceTemplateId: target.id },
        expect.objectContaining({
          preparedExecution: { model: { catalog } },
          userId: 7
        }),
        undefined
      );
    } finally {
      await closeApp?.();
      await node.service.dispose();
    }
  });
  it('rejects a target template hosted by another Node before relaying a switch', async () => {
    const fixture = routeFixture();
    fixture.templates.requireForCreate.mockResolvedValue({
      template: { ...template, id: 'template-remote', nodeId: 'node-2' },
      nodeId: 'node-2',
      workspaceId: 'workspace-remote'
    });
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations/conversation-1/template',
      headers,
      payload: { expectedTemplateId: 'template-1', templateId: 'template-remote' }
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      error: { code: 'CONVERSATION_TEMPLATE_NOT_AUTHORIZED' }
    });
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenCalledTimes(2);
    expect(fixture.nodeControl.requestConversationNode).not.toHaveBeenCalledWith(
      'node-1',
      'conversation.runtime.template.switch',
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
  });
  it('rejects browser-supplied internal fields on the template-switch request', async () => {
    const fixture = routeFixture();
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations/conversation-1/template',
      headers,
      payload: {
        expectedTemplateId: 'template-1',
        templateId: 'template-2',
        __template: template,
        __marAgentModels: [model]
      }
    });

    expect(response.statusCode).toBe(400);
    expect(fixture.nodeControl.requestConversationNode).not.toHaveBeenCalled();
    expect(fixture.templates.requireForCreate).not.toHaveBeenCalled();
  });
  it('rejects a switch result that changes the existing Session identity', async () => {
    const fixture = routeFixture();
    const target = { ...template, id: 'template-2', name: 'Office', currentVersionId: 'version-2' };
    fixture.templates.requireForCreate.mockResolvedValue({
      template: target,
      nodeId: target.nodeId,
      workspaceId: 'workspace-target'
    });
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce(
        conversationTemplateSwitchResult(target, { sessionId: 'session-forged' })
      );
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations/conversation-1/template',
      headers,
      payload: { expectedTemplateId: 'template-1', templateId: target.id }
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ error: { code: 'NODE_RESPONSE_INVALID' } });
  });
  it('maps an invalid Node template-switch response to an upstream failure', async () => {
    const fixture = routeFixture();
    const target = { ...template, id: 'template-2', name: 'Office', currentVersionId: 'version-2' };
    fixture.templates.requireForCreate.mockResolvedValue({
      template: target,
      nodeId: target.nodeId,
      workspaceId: 'workspace-target'
    });
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce({ conversation: { id: 'conversation-1' } });
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations/conversation-1/template',
      headers,
      payload: { expectedTemplateId: 'template-1', templateId: target.id }
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ error: { code: 'NODE_RESPONSE_INVALID' } });
  });
  it('rejects an incomplete Node result instead of returning a successful create response', async () => {
    const fixture = routeFixture();
    fixture.nodeControl.requestConversationNode.mockResolvedValueOnce({
      conversation: { id: 'conversation-1' }
    });
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations',
      headers,
      payload: {
        templateId: 'template-1',
        clientRequestId: 'create-1'
      }
    });

    expect(response.statusCode).toBe(500);
    const body = response.json() as {
      error: {
        code: string;
        message: string;
        details?: string;
        requestId: string;
      };
    };
    expect(body).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An internal error occurred.',
        details: expect.stringContaining('"conversation"'),
        requestId: expect.any(String)
      }
    });
    expect(body.error.details).toContain('"nodeId"');
    expect(body.error.details?.length).toBeLessThanOrEqual(1_000);
  });
  it('returns Node diagnostics and both request IDs for precise troubleshooting', async () => {
    const fixture = routeFixture();
    fixture.nodeControl.requestConversationNode.mockRejectedValueOnce(
      Object.assign(new Error('INTERNAL_ERROR'), {
        publicMessage: 'An internal error occurred.',
        publicDetails: 'Git exited with status 128 while reading repository references.',
        upstreamRequestId: 'node-request-1'
      })
    );
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations',
      headers,
      payload: {
        templateId: 'template-1',
        clientRequestId: 'create-1'
      }
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An internal error occurred.',
        details: 'Git exited with status 128 while reading repository references.',
        requestId: expect.any(String),
        upstreamRequestId: 'node-request-1'
      }
    });
  });
  it.each([
    ['messages', { clientMessageId: 'message-1', prompt: 'Continue.', attachmentIds: [] }],
    ['template', { expectedTemplateId: 'template-1', templateId: 'template-2' }]
  ] as const)(
    'does not dispatch %s when the owner directory entry is already missing',
    async (path, payload) => {
      const fixture = routeFixture();
      fixture.templates.requireForCreate.mockResolvedValue({
        template: { ...template, id: 'template-2' },
        nodeId: 'node-1',
        workspaceId: 'workspace-target'
      });
      const app = Fastify();
      const directoryBaseline = vi.fn(async () => undefined);
      registerConversationRoutes({
        ...fixture,
        app,
        directory: { ...directoryFixture(), readItem: async () => null },
        directoryBaseline,
        publicOrigin: undefined
      });
      const response = await app.inject({
        method: 'POST',
        url: '/api/nodes/node-1/conversations/conversation-1/' + path,
        headers,
        payload
      });
      expect(directoryBaseline).toHaveBeenCalledExactlyOnceWith(7, {
        nodeId: 'node-1',
        conversationId: 'conversation-1'
      });
      const operations = fixture.nodeControl.requestConversationNode.mock.calls.map(
        (call) => call[1]
      );
      expect(operations).toEqual(
        path === 'messages'
          ? ['conversation.runtime.get']
          : ['conversation.runtime.get', 'conversation.runtime.get']
      );
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('CONVERSATION_DIRECTORY_NOT_FOUND');
    }
  );
  it('authorizes the owner snapshot and prepares only the Session-bound Run model catalog for a message', async () => {
    const fixture = routeFixture();
    const prepare = vi.fn(async () => ({ runtimeScopeId: 'run-scope', models: [model] }));
    const app = Fastify();
    registerConversationRoutes({
      directory: directoryFixture(),
      app,
      database: fixture.database,
      templates: fixture.templates,
      models: fixture.models,
      marAgentRuntimeModels: { prepare } as unknown as RuntimeModels,
      nodeControl: fixture.nodeControl,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations/conversation-1/messages',
      headers,
      payload: {
        clientMessageId: 'message-1',
        prompt: 'Continue.',
        attachmentIds: [],
        modelId: 'model-1',
        deliveryIntent: 'REPLACE_CURRENT'
      }
    });

    expect(response.statusCode).toBe(200);
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      1,
      'node-1',
      'conversation.runtime.get',
      { conversationId: 'conversation-1' },
      expect.objectContaining({
        preparedExecution: {
          model: { catalog: [] },
          dispatchHints: { conversationOwnerProbe: true }
        },
        userId: 7
      }),
      undefined
    );
    expect(fixture.templates.runtimeContext).toHaveBeenCalledExactlyOnceWith(7, 'template-1');
    expect(prepare).toHaveBeenCalledExactlyOnceWith({
      connectorsEnabled: true,
      scene: 'HOSTED',
      connectorIds: [],
      conversationId: 'conversation-1',
      templateId: 'template-1',
      userId: 7,
      nodeId: 'node-1',
      workspaceId: 'workspace-source',
      sessionId: 'session-1'
    });
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenCalledTimes(2);
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      2,
      'node-1',
      'conversation.runtime.message',
      {
        conversationId: 'conversation-1',
        clientMessageId: 'message-1',
        prompt: 'Continue.',
        attachmentIds: [],
        modelId: 'model-1',
        deliveryIntent: 'REPLACE_CURRENT',
        __sourceTemplateId: 'template-1'
      },
      expect.objectContaining({
        preparedExecution: { model: { runtimeScopeId: 'run-scope', catalog: [model] } },
        userId: 7
      }),
      undefined
    );
  });
});

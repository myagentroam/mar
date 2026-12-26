import {
  parseComposerTags,
  marAgentRuntimeModelConfigurationSchema
} from '../../packages/protocol/src/index.js';
import { InboundChannel } from '../../packages/server-core/src/inbound-channel.js';
import { PersonalAgentWake } from '../../packages/server-core/src/personal-agent-wake.js';
import { directoryFixture, directoryItem } from './support/conversation-directory.js';
import { projectPreparedExecution } from '../../mar-node/src/service/node-prepared-execution.js';
import Fastify from '../../ee/server/node_modules/fastify/fastify.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ConversationTemplateSummary,
  ConversationRuntimeSummary,
  MarAgentRuntimeModelConfiguration
} from '../../packages/protocol/src/index.js';
import { hashOpaque } from '../../ee/server/src/database.js';
import type { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import type { NodeControl } from '../../ee/server/src/node-control.js';
import { registerConversationRoutes } from '../../ee/server/src/route/conversation-routes.js';
import type { ConversationTemplateService } from '../../ee/server/src/service/conversation-template-service.js';
import type { MarAgentModelService } from '../../ee/server/src/service/mar-agent-model-service.js';
import {
  cleanupConversationRuntimeFixtures,
  createConversation,
  draft as runtimeDraft,
  modelOne as nodeModelOne,
  modelTwo as nodeModelTwo,
  runtimeFixture,
  seedVersion
} from './support/conversation-runtime-fixture.js';

const csrfToken = 'csrf-token';
const headers = {
  cookie: 'mar_user_session=session-id',
  'x-csrf-token': csrfToken
};

afterEach(cleanupConversationRuntimeFixtures);

type RuntimeModels = NonNullable<
  Parameters<typeof registerConversationRoutes>[0]['marAgentRuntimeModels']
>;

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

  it('uses the current model after confirming deleted-template retention without extra credentials', async () => {
    const fixture = routeFixture();
    const previousModel = { ...model, id: 'auxiliary-model', conversationModel: false };
    fixture.templates.runtimeContext.mockResolvedValue({
      template: { ...template, status: 'DELETED', available: false },
      nodeId: 'node-1',
      workspaceId: 'workspace-source'
    });
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot({ conversation: { modelId: previousModel.id } }))
      .mockResolvedValueOnce(
        conversationSnapshot({ template: { status: 'DELETED', available: false } })
      );
    const prepare = vi.fn(async () => ({
      runtimeScopeId: 'retained-run-scope',
      models: [model, previousModel]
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
      url: '/api/nodes/node-1/conversations/conversation-1/messages',
      headers,
      payload: { clientMessageId: 'retained-message', prompt: 'Continue.', attachmentIds: [] }
    });

    expect(response.statusCode).toBe(200);
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenCalledTimes(3);
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      2,
      'node-1',
      'conversation.runtime.get',
      {
        conversationId: 'conversation-1',
        __sourceTemplateId: 'template-1',
        __templateDeleted: true
      },
      expect.objectContaining({ preparedExecution: { model: { catalog: [] } }, userId: 7 }),
      undefined
    );
    expect(prepare).toHaveBeenCalledOnce();
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenLastCalledWith(
      'node-1',
      'conversation.runtime.message',
      expect.objectContaining({ __sourceTemplateId: 'template-1' }),
      expect.objectContaining({
        userId: 7,
        preparedExecution: {
          model: { runtimeScopeId: 'retained-run-scope', catalog: [model, previousModel] }
        }
      }),
      undefined
    );
  });

  it('rejects unsupported hosted message delivery intents before contacting the Node', async () => {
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
      url: '/api/nodes/node-1/conversations/conversation-1/messages',
      headers,
      payload: {
        clientMessageId: 'message-queue',
        prompt: 'This hosted conversation cannot queue.',
        attachmentIds: [],
        deliveryIntent: 'QUEUE'
      }
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: { code: 'CONVERSATION_INPUT_INVALID' }
    });
    expect(fixture.nodeControl.requestConversationNode).not.toHaveBeenCalled();
  });

  it('authorizes and forwards hosted rollback through its dedicated route with a strict public body', async () => {
    const fixture = routeFixture();
    const rolledBack = conversationSnapshot({
      turns: [],
      snapshotSequence: 2,
      nodeAppVersion: '0.9.55'
    });
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot({ nodeAppVersion: '0.9.55' }))
      .mockResolvedValueOnce(conversationSnapshot({ nodeAppVersion: '0.9.55' }))
      .mockResolvedValueOnce(rolledBack);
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
      url: '/api/nodes/node-1/conversations/conversation-1/rollback',
      headers,
      payload: {
        turnId: 'turn-2',
        boundary: 'turn-1',
        itemId: 'steered-user-item'
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ...rolledBack,
      conversation: {
        ...rolledBack.conversation,
        title: 'Research',
        titleSource: 'CUSTOM',
        pinnedAt: null,
        projectId: null,
        directoryVersion: 1
      }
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
    expect(fixture.templates.assertCanUse).toHaveBeenCalledWith(7, 'template-1');
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      2,
      'node-1',
      'conversation.runtime.get',
      { conversationId: 'conversation-1', __sourceTemplateId: 'template-1' },
      expect.objectContaining({ preparedExecution: { model: { catalog: [model] } }, userId: 7 }),
      undefined
    );
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      3,
      'node-1',
      'conversation.runtime.rollback',
      {
        conversationId: 'conversation-1',
        turnId: 'turn-2',
        boundary: 'turn-1',
        itemId: 'steered-user-item',
        __sourceTemplateId: 'template-1'
      },
      expect.objectContaining({ preparedExecution: { model: { catalog: [model] } }, userId: 7 }),
      undefined
    );
    expect(fixture.nodeControl.requestNode).not.toHaveBeenCalled();

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations/conversation-1/rollback',
      headers,
      payload: {
        turnId: 'turn-2',
        boundary: 'turn-1',
        conversationId: 'conversation-forged'
      }
    });
    expect(invalid.statusCode).toBe(400);
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenCalledTimes(3);

    for (const itemId of ['', 'x'.repeat(129)]) {
      const invalidItemId = await app.inject({
        method: 'POST',
        url: '/api/nodes/node-1/conversations/conversation-1/rollback',
        headers,
        payload: { turnId: 'turn-2', boundary: 'turn-1', itemId }
      });
      expect(invalidItemId.statusCode).toBe(400);
    }
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenCalledTimes(3);

    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot({ nodeAppVersion: '0.9.55' }))
      .mockResolvedValueOnce(conversationSnapshot({ nodeAppVersion: '0.9.55' }))
      .mockRejectedValueOnce(new Error('CONVERSATION_ROLLBACK_TARGET_INVALID'));
    const staleBoundary = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations/conversation-1/rollback',
      headers,
      payload: {
        turnId: 'turn-2',
        boundary: 'turn-1'
      }
    });
    expect(staleBoundary.statusCode).toBe(409);
    expect(staleBoundary.json()).toMatchObject({
      error: { code: 'CONVERSATION_ROLLBACK_TARGET_INVALID' }
    });
  });

  it('rejects a hosted rollback response whose Node, template, or Session identity changes', async () => {
    const fixture = routeFixture();
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce(
        conversationSnapshot({
          conversation: { templateId: 'template-forged' },
          template: { id: 'template-forged' }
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
      url: '/api/nodes/node-1/conversations/conversation-1/rollback',
      headers,
      payload: { turnId: 'turn-2', boundary: null }
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      error: { code: 'CONVERSATION_NOT_AUTHORIZED' }
    });

    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce(
        conversationSnapshot({ conversation: { sessionId: 'session-forged' } })
      );
    const changedSession = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations/conversation-1/rollback',
      headers,
      payload: { turnId: 'turn-2', boundary: null }
    });
    expect(changedSession.statusCode).toBe(403);
    expect(changedSession.json()).toMatchObject({
      error: { code: 'CONVERSATION_NOT_AUTHORIZED' }
    });
  });

  it('lets Node converge a stale concrete model preference to an authorized upstream alternative', async () => {
    const fixture = routeFixture();
    const alternative = { ...model, id: 'model-alternative' };
    fixture.models.runtimeConfigurationsForUser.mockResolvedValue([alternative]);
    fixture.models.runtimeForUser.mockRejectedValue(new Error('MAR_AGENT_MODEL_FORBIDDEN'));
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce({
        conversation: conversationSnapshot().conversation,
        run: { id: 'run-fallback' }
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
      url: '/api/nodes/node-1/conversations/conversation-1/messages',
      headers,
      payload: {
        clientMessageId: 'message-fallback',
        prompt: 'Continue with the available upstream configuration.',
        attachmentIds: [],
        modelId: 'model-old'
      }
    });

    expect(response.statusCode).toBe(200);
    expect(fixture.models.runtimeForUser).not.toHaveBeenCalled();
    expect(fixture.models.runtimeConfigurationsForUser).toHaveBeenCalledExactlyOnceWith(7);
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenCalledTimes(2);
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      2,
      'node-1',
      'conversation.runtime.message',
      {
        conversationId: 'conversation-1',
        clientMessageId: 'message-fallback',
        prompt: 'Continue with the available upstream configuration.',
        attachmentIds: [],
        modelId: 'model-old',
        __sourceTemplateId: 'template-1'
      },
      expect.objectContaining({
        preparedExecution: { model: { catalog: [alternative] } },
        userId: 7
      }),
      undefined
    );
  });

  it('rejects browser-supplied title and internal payload fields before contacting Node', async () => {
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

    const browserTitle = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations',
      headers,
      payload: {
        templateId: 'template-1',
        clientRequestId: 'create-browser-title',
        title: 'New conversation'
      }
    });
    expect(browserTitle.statusCode).toBe(400);

    const response = await app.inject({
      method: 'POST',
      url: '/api/nodes/node-1/conversations',
      headers,
      payload: {
        templateId: 'template-1',
        clientRequestId: 'create-1',
        __template: template
      }
    });

    expect(response.statusCode).toBe(400);
    expect(fixture.nodeControl.requestConversationNode).not.toHaveBeenCalled();
  });

  it('edits and moves an offline conversation without forwarding metadata or an owner probe', async () => {
    const fixture = routeFixture(),
      directory = directoryFixture(),
      app = Fastify();
    registerConversationRoutes({ app, ...fixture, directory, publicOrigin: undefined });
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/nodes/node-1/conversations/conversation-1',
      headers,
      payload: { title: ' Renamed conversation ', pinned: true, projectId: null }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ title: 'Renamed conversation', pinnedAt: 3000 });
    expect(directory.updateConversation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userId: 7 }),
      'node-1',
      'conversation-1',
      { title: 'Renamed conversation', pinned: true, projectId: null }
    );
    expect(fixture.nodeControl.requestConversationNode).not.toHaveBeenCalled();
  });

  it('authorizes hosted image reads without requiring ordinary Node access', async () => {
    const fixture = routeFixture();
    const runId = 'native-history:conversation:conversation-1';
    const imageRef = 'file:session%3Agenerated.png';
    const image = {
      name: 'generated.png',
      mime: 'image/png',
      dataBase64: Buffer.from('hosted-image').toString('base64')
    };
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce({ image });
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
      url: `/api/nodes/node-1/conversations/conversation-1/runs/${encodeURIComponent(runId)}/images/${encodeURIComponent(imageRef)}`,
      headers: { cookie: headers.cookie }
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('image/png');
    expect(response.rawPayload).toEqual(Buffer.from('hosted-image'));
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.headers.etag).toBeUndefined();
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      3,
      'node-1',
      'conversation.runtime.image.read',
      {
        conversationId: 'conversation-1',
        runId,
        imageRef
      },
      expect.objectContaining({ userId: 7, sessionHash: 'session-hash' }),
      undefined
    );
    expect(fixture.nodeControl.requestNode).not.toHaveBeenCalled();

    fixture.nodeControl.requestConversationNode.mockClear();
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce({ image });
    const cached = await app.inject({
      method: 'GET',
      url: `/api/nodes/node-1/conversations/conversation-1/runs/${encodeURIComponent(runId)}/images/${encodeURIComponent(imageRef)}`,
      headers: {
        cookie: headers.cookie,
        'if-none-match': '"old-index-etag"'
      }
    });
    expect(cached.statusCode).toBe(200);
    expect(cached.headers['cache-control']).toBe('private, no-store');
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenCalledTimes(3);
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
      expect.objectContaining({ preparedExecution: { model: { catalog: [model] } }, userId: 7 }),
      undefined
    );
    fixture.nodeControl.requestConversationNode.mockClear();
    const legacy = await app.inject({
      url: `/api/nodes/node-1/conversations/conversation-1/runs/${encodeURIComponent(runId)}/images/0`,
      headers: { cookie: headers.cookie, 'if-none-match': '"old-index-etag"' }
    });
    expect(legacy.statusCode).toBe(400);
    expect(fixture.nodeControl.requestConversationNode).not.toHaveBeenCalled();
    await app.close();
  });

  it('forwards Hosted preview dimensions only after conversation authorization', async () => {
    const fixture = routeFixture();
    const runId = 'native-history:conversation:conversation-1';
    const imageRef = 'file:session%3Agenerated.png';
    const url = `/api/nodes/node-1/conversations/conversation-1/runs/${encodeURIComponent(runId)}/images/${encodeURIComponent(imageRef)}`;
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce({
        image: {
          mime: 'image/png',
          dataBase64: Buffer.from('original').toString('base64')
        }
      })
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce({
        image: {
          mime: 'image/webp',
          dataBase64: Buffer.from('preview').toString('base64'),
          resized: true
        }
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

    const original = await app.inject({
      url,
      headers: { cookie: headers.cookie }
    });
    expect(original.statusCode).toBe(200);
    expect(original.headers['content-type']).toContain('image/png');
    expect(original.headers['x-mar-image-resized']).toBeUndefined();
    expect(original.rawPayload).toEqual(Buffer.from('original'));
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      3,
      'node-1',
      'conversation.runtime.image.read',
      { conversationId: 'conversation-1', runId, imageRef },
      expect.objectContaining({ userId: 7, sessionHash: 'session-hash' }),
      undefined
    );

    const preview = await app.inject({
      url: `${url}?maxWidth=320&maxHeight=240`,
      headers: { cookie: headers.cookie }
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.headers['content-type']).toContain('image/webp');
    expect(preview.headers['x-mar-image-resized']).toBe('1');
    expect(preview.rawPayload).toEqual(Buffer.from('preview'));
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      6,
      'node-1',
      'conversation.runtime.image.read',
      {
        conversationId: 'conversation-1',
        runId,
        imageRef,
        preview: { maxWidth: 320, maxHeight: 240 }
      },
      expect.objectContaining({ userId: 7, sessionHash: 'session-hash' }),
      undefined
    );
    expect(fixture.nodeControl.requestNode).not.toHaveBeenCalled();

    fixture.nodeControl.requestConversationNode.mockClear();
    for (const query of ['maxWidth=320', 'maxWidth=0&maxHeight=240']) {
      const invalid = await app.inject({
        url: `${url}?${query}`,
        headers: { cookie: headers.cookie }
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error.code).toBe('RUN_IMAGE_INVALID');
    }
    expect(fixture.nodeControl.requestConversationNode).not.toHaveBeenCalled();
    await app.close();
  });

  it('previews Hosted file content while preserving original HTTP byte ranges', async () => {
    const fixture = routeFixture();
    const fileId = 'file-1';
    const url = `/api/nodes/node-1/conversations/conversation-1/files/${fileId}/content`;
    const file = {
      id: fileId,
      conversationId: 'conversation-1',
      category: 'OUTPUT',
      relativePath: 'output/data.png',
      displayName: 'data.png',
      mimeType: 'image/png',
      size: 6,
      source: 'AGENT',
      createdAt: 1_000,
      updatedAt: 2_000
    };
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce({
        image: {
          mime: 'image/webp',
          dataBase64: Buffer.from('preview').toString('base64'),
          resized: false
        }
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

    const preview = await app.inject({
      url: `${url}?maxWidth=320&maxHeight=240`,
      headers: { cookie: headers.cookie }
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.headers['content-type']).toContain('image/webp');
    expect(preview.headers['x-mar-image-resized']).toBe('0');
    expect(preview.headers['cache-control']).toBe('private, no-store');
    expect(preview.rawPayload).toEqual(Buffer.from('preview'));
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      2,
      'node-1',
      'conversation.runtime.file.read',
      {
        conversationId: 'conversation-1',
        __sourceTemplateId: 'template-1',
        fileId,
        preview: { maxWidth: 320, maxHeight: 240 }
      },
      expect.objectContaining({ userId: 7, sessionHash: 'session-hash' }),
      undefined
    );

    fixture.nodeControl.requestConversationNode.mockClear();
    fixture.nodeControl.requestConversationNode
      .mockResolvedValueOnce(conversationSnapshot())
      .mockResolvedValueOnce({
        file,
        bytes: Buffer.from('a'),
        offset: 0,
        nextOffset: 1,
        eof: false
      })
      .mockResolvedValueOnce({
        file,
        bytes: Buffer.from('cde'),
        offset: 2,
        nextOffset: 5,
        eof: false
      });
    const originalRange = await app.inject({
      url,
      headers: { cookie: headers.cookie, range: 'bytes=2-4' }
    });
    expect(originalRange.statusCode).toBe(206);
    expect(originalRange.headers['content-range']).toBe('bytes 2-4/6');
    expect(originalRange.headers['x-mar-image-resized']).toBeUndefined();
    expect(originalRange.rawPayload).toEqual(Buffer.from('cde'));
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      2,
      'node-1',
      'conversation.runtime.file.read',
      {
        conversationId: 'conversation-1',
        __sourceTemplateId: 'template-1',
        fileId,
        offset: 0,
        limit: 1
      },
      expect.objectContaining({ userId: 7, sessionHash: 'session-hash' }),
      undefined
    );
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenNthCalledWith(
      3,
      'node-1',
      'conversation.runtime.file.read',
      {
        conversationId: 'conversation-1',
        __sourceTemplateId: 'template-1',
        fileId,
        offset: 2,
        limit: 3
      },
      expect.objectContaining({ userId: 7, sessionHash: 'session-hash' }),
      undefined
    );
    await app.close();
  });
});

const template: ConversationTemplateSummary = {
  id: 'template-1',
  nodeId: 'node-1',
  name: 'Research',
  description: 'Research template',
  status: 'ACTIVE',
  currentVersionId: 'version-1',
  available: true,
  createdAt: 1_000,
  updatedAt: 2_000
};

const model: MarAgentRuntimeModelConfiguration = marAgentRuntimeModelConfigurationSchema.parse({
  id: 'model-1',
  name: 'Model One',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://models.example.test/v1',
  credential: { type: 'INLINE_API_KEY', value: 'secret' },
  modelId: 'model-one',
  contextWindowTokens: 100_000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['high'],
  contextGcMode: 'auto',
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true
});

function conversationSnapshot(
  overrides: {
    readonly nodeAppVersion?: string;
    readonly conversation?: {
      readonly status?: 'ACTIVE';
      readonly modelId?: string;
      readonly templateId?: string;
      readonly sessionId?: string;
    };
    readonly template?: {
      readonly id?: string;
      readonly status?: 'ACTIVE' | 'DELETED';
      readonly available?: boolean;
    };
    readonly turns?: readonly unknown[];
    readonly snapshotSequence?: number;
  } = {}
) {
  return {
    ...(overrides.nodeAppVersion === undefined ? {} : { nodeAppVersion: overrides.nodeAppVersion }),
    conversation: {
      id: 'conversation-1',
      nodeId: 'node-1',
      sessionId: 'session-1',
      templateId: 'template-1',
      templateName: 'Research',
      activeVersionId: 'version-1',
      status: 'ACTIVE',
      modelId: 'model-1',
      createdAt: 1_000,
      updatedAt: 2_000,
      lastActivityAt: 2_000,
      activity: { status: 'IDLE', version: 0, updatedAt: 0 },
      ...overrides.conversation
    },
    template: {
      ...template,
      ...overrides.template
    },
    run: null,
    turns: overrides.turns ?? [],
    historyNextCursor: null,
    files: [],
    models: [],
    error: null,
    snapshotSequence: overrides.snapshotSequence ?? 0
  };
}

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

function runtimeSummary(
  nodeId: string,
  id: string,
  overrides: Partial<ConversationRuntimeSummary> = {}
): ConversationRuntimeSummary {
  return {
    id,
    nodeId,
    sessionId: `session-${id}`,
    templateId: `template-${nodeId}`,
    templateName: 'Research',
    activeVersionId: 'version-1',
    status: 'ACTIVE',
    modelId: 'model-1',
    createdAt: 1_000,
    updatedAt: 2_000,
    lastActivityAt: 2_000,
    activity: { status: 'IDLE', version: 0, updatedAt: 0 },
    ...overrides
  };
}

function routeFixture() {
  const findCurrentUserSession = vi.fn(() => ({
    userId: 7,
    username: 'member',
    isAdmin: false,
    sessionHash: 'session-hash',
    mustChangePassword: false,
    csrfTokenHash: hashOpaque(csrfToken)
  }));
  const database = {
    findCurrentUserSession,
    audit: vi.fn(async () => undefined)
  } as unknown as MysqlServerDatabase;
  const nodeControl = {
    requestConversationNode: vi.fn(
      async (
        _nodeId: string,
        operation: string,
        _data?: unknown,
        _user?: unknown
      ): Promise<unknown> => {
        if (operation === 'conversation.runtime.get') return conversationSnapshot();
        if (operation === 'conversation.runtime.create') return conversationSnapshot();
        return { conversation: conversationSnapshot().conversation, run: { id: 'run-1' } };
      }
    ),
    requestNode: vi.fn(async () => {
      throw new Error('NODE_ACCESS_DENIED');
    }),
    listNodes: vi.fn(async () => []),
    ownsWorkbenchConnection: vi.fn(() => true)
  } as unknown as NodeControl & {
    requestConversationNode: ReturnType<typeof vi.fn>;
    requestNode: ReturnType<typeof vi.fn>;
    listNodes: ReturnType<typeof vi.fn>;
    ownsWorkbenchConnection: ReturnType<typeof vi.fn>;
  };
  const templates = {
    requireForCreate: vi.fn(async () => ({
      template,
      nodeId: template.nodeId,
      workspaceId: 'workspace-source'
    })),
    assertCanUse: vi.fn(async (_userId: number, templateId: string) => ({
      ...template,
      id: templateId,
      nodeId: templateId.startsWith('template-node-')
        ? templateId.slice('template-'.length)
        : 'node-1'
    })),
    publishedConnectorIds: vi.fn(async () => []),
    runtimeContext: vi.fn(async () => ({
      template,
      nodeId: 'node-1',
      workspaceId: 'workspace-source'
    }))
  } as unknown as ConversationTemplateService & {
    requireForCreate: ReturnType<typeof vi.fn>;
    assertCanUse: ReturnType<typeof vi.fn>;
    runtimeContext: ReturnType<typeof vi.fn>;
  };
  const models = {
    runtimeForUser: vi.fn(async () => model),
    runtimeConfigurationsForUser: vi.fn(async () => [model])
  } as unknown as MarAgentModelService & {
    runtimeForUser: ReturnType<typeof vi.fn>;
    runtimeConfigurationsForUser: ReturnType<typeof vi.fn>;
  };
  return { database, findCurrentUserSession, nodeControl, templates, models };
}

function connectHostedNode(
  fixture: ReturnType<typeof routeFixture>,
  node: Awaited<ReturnType<typeof runtimeFixture>>,
  loseMessageReply?: () => boolean
) {
  fixture.nodeControl.requestConversationNode.mockImplementation(
    async (_nodeId, operation, data, authorization) => {
      const handler = node.service.operations()[operation];
      if (handler === undefined) throw new Error('FIXTURE_NODE_OPERATION_NOT_FOUND');
      if (data === null || typeof data !== 'object' || Array.isArray(data))
        throw new Error('FIXTURE_NODE_INPUT_INVALID');
      const actor = authorization as {
        userId: number;
        sessionHash: string;
        preparedExecution?: import('../../packages/protocol/src/index.js').PreparedExecution;
      };
      const result = await handler({
        ...projectPreparedExecution(
          operation,
          data as Record<string, unknown>,
          actor.preparedExecution,
          undefined
        ),
        __requestUserId: actor.userId,
        __workspaceWatchSessionHash: actor.sessionHash
      });
      if (operation === 'conversation.runtime.message' && loseMessageReply?.())
        throw new Error('NODE_REQUEST_TIMEOUT');
      return result;
    }
  );
}

it('authorizes hosted queue commands against the path owner and rejects injected identities', async () => {
  const fixture = routeFixture();
  const app = Fastify();
  registerConversationRoutes({
    ...fixture,
    app,
    directory: directoryFixture(),
    publicOrigin: undefined
  });
  try {
    const command = { action: 'delete', queueItemId: 'first' };
    const post = (payload: object) =>
      app.inject({
        method: 'POST',
        url: '/api/nodes/node-1/conversations/conversation-1/queue',
        headers,
        payload
      });
    expect((await post({ ...command, __requestUserId: 8 })).statusCode).toBe(400);
    expect(fixture.nodeControl.requestConversationNode).not.toHaveBeenCalled();
    expect((await post(command)).statusCode).toBe(200);
    expect(fixture.nodeControl.requestConversationNode).toHaveBeenLastCalledWith(
      'node-1',
      'conversation.runtime.queue',
      { conversationId: 'conversation-1', command, __sourceTemplateId: 'template-1' },
      expect.objectContaining({ userId: 7 }),
      undefined
    );
  } finally {
    await app.close();
  }
});

it('admits a work event as an ordinary assistant message without a source-specific execution mode', async () => {
  const node = await runtimeFixture({ personalAgentTool: vi.fn() });
  try {
    const chat = await createConversation(node);
    const fixture = routeFixture();
    connectHostedNode(fixture, node);
    fixture.models.runtimeConfigurationsForUser.mockResolvedValue([nodeModelOne]);
    const target = { nodeId: 'node-1', conversationId: chat.id, revision: 3, autoRevision: 2 };
    const report = vi.fn();
    const wake = new PersonalAgentWake(
      {} as never,
      new InboundChannel({ conversations: { ...fixture, personalAgentRevision: async () => 3 } }),
      async () => 3,
      vi.fn(),
      {
        binding: async () => target,
        authorized: async () => true,
        pending: async () => true,
        report
      }
    );
    wake.notify(
      {
        userId: 7,
        nodeId: 'work',
        runId: 'run',
        notificationId: 'notice',
        expiresAt: Infinity,
        attention: {
          kind: 'user-input',
          userId: 7,
          workspaceId: 'w',
          sessionId: 's',
          runId: 'run',
          id: 'question'
        }
      },
      target
    );
    await vi.waitFor(() => expect(node.runtime.startRun).toHaveBeenCalledOnce(), { timeout: 3000 });
    const input = node.runtime.startRun.mock.calls[0]![0];
    expect(input).toMatchObject({
      marpa: true,
      prompt: expect.stringContaining('"id":"question"'),
      clientMessageId: expect.stringMatching(/^notice-/)
    });
    expect(input).not.toHaveProperty('workWake');
    const call = fixture.nodeControl.requestConversationNode.mock.calls.at(-1)!;
    expect(call[2]).not.toHaveProperty('__queueSource');
    expect(call[3]).toMatchObject({
      preparedExecution: { dispatchHints: { queueSource: { kind: 'user-input', nodeId: 'work' } } }
    });
    expect(
      projectPreparedExecution(
        'conversation.runtime.message',
        { __queueSource: { kind: 'approval', nodeId: 'forged' } },
        undefined,
        undefined
      )
    ).not.toHaveProperty('__queueSource');
    expect(report).not.toHaveBeenCalled();
    wake.close();
  } finally {
    node.pendingRuns.at(-1)?.complete({ status: 'SUCCEEDED', completedAt: 6000 });
    await node.service.dispose();
    node.database.close();
  }
});

it('delivers work once, queues a busy approval and preserves its accepted snapshot across retries', async () => {
  const node = await runtimeFixture({ personalAgentTool: vi.fn() });
  try {
    const chat = await createConversation(node);
    const fixture = routeFixture();
    let loseReply = true;
    connectHostedNode(fixture, node, () => loseReply);
    fixture.models.runtimeConfigurationsForUser.mockResolvedValue([nodeModelOne]);
    let revision = 3;
    const read = vi.fn(async (): Promise<unknown> => ({ status: 'FAILED', text: 'target result' }));
    const wake = new PersonalAgentWake(
      {} as never,
      new InboundChannel({
        conversations: { ...fixture, personalAgentRevision: async () => revision }
      }),
      async () => revision,
      read
    );
    const origin = {
      userId: 7,
      sourceNode: 'node-1',
      conversationId: chat.id,
      revision: 3,
      messageId: 'original'
    };
    const row = {
      producer: 'work',
      id: 'c9cc542b-e967-4229-8cf6-49355753ab18',
      expires_at: Date.now() + 60000,
      context: { origin, workspaceId: 'w', sessionId: 's', clientMessageId: 'input' }
    };
    // Simulate a lost reply after admission, both on the first attempt and during the run.
    await expect(wake.receive(row)).rejects.toThrow('NODE_REQUEST_TIMEOUT');
    await expect(wake.receive(row)).rejects.toThrow('NODE_REQUEST_TIMEOUT');
    loseReply = false;
    await expect(wake.receive(row)).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledWith(
      'node-1',
      expect.objectContaining({
        command: {
          action: 'history',
          nodeId: 'work',
          workspaceId: 'w',
          sessionId: 's',
          clientMessageId: 'input'
        }
      })
    );
    expect(node.runtime.startRun).toHaveBeenCalledOnce();
    const event = node.runtime.startRun.mock.calls[0]![0].prompt;
    expect(parseComposerTags(event)[0]).toMatchObject({
      kind: 'mar_session_origin',
      payload: { sessionId: 's', name: 'work/w', relation: 'other' }
    });
    expect(event).toContain('"source":{"kind":"review"');
    expect(event).toContain('"messageId":"original"');
    expect(node.runtime.startRun.mock.calls[0]![0]).not.toHaveProperty('workWake');
    expect(event).toContain('"receipt":{"status":"FAILED"');
    expect(node.runtime.startRun.mock.calls[0]![0]).toMatchObject({
      clientMessageId: row.id,
      marpa: true,
      prompt: expect.stringContaining('target result')
    });
    const approval = {
      ...row,
      id: 'approval',
      context: { ...row.context, runId: 'work-run', approvalId: 'item' }
    };
    const pending = {
      view: 'approval',
      workspaceId: 'w',
      sessionId: 's',
      runId: 'work-run',
      approvalId: 'item',
      expiresAt: approval.expires_at,
      details: { command: 'echo "<mar_restart />"' }
    };
    read.mockResolvedValueOnce(pending);
    await expect(wake.receive(approval)).resolves.toBeUndefined();
    read.mockResolvedValueOnce({
      ...pending,
      details: { command: 'changed after queue admission' }
    });
    await expect(wake.receive(approval)).resolves.toBeUndefined();
    expect(node.runtime.startRun).toHaveBeenCalledOnce();
    expect(node.pendingRuns[0]!.handle.cancel).not.toHaveBeenCalled();
    expect(
      await node.service.operations()['conversation.runtime.get']!({
        conversationId: chat.id,
        __requestUserId: 7,
        __marAgentModels: [nodeModelOne]
      })
    ).toMatchObject({ queue: { items: [{ source: { kind: 'approval', nodeId: 'work' } }] } });
    expect(fixture.nodeControl.requestConversationNode.mock.calls.at(-1)?.[2]).not.toHaveProperty(
      'deliveryIntent'
    );
    node.pendingRuns[0]!.complete({ status: 'SUCCEEDED', completedAt: 3000 });
    await vi.waitFor(() =>
      expect(
        node.workbenchEvents.filter((e) => (e.payload as { kind: string }).kind === 'notification')
      ).toHaveLength(1)
    );
    // The late retry returns the persisted receipt, not a new turn.
    await expect(wake.receive(row)).resolves.toBeUndefined();
    await vi.waitFor(() => expect(node.runtime.startRun).toHaveBeenCalledTimes(2));
    read.mockResolvedValueOnce(pending);
    await wake.receive(approval);
    expect(read).toHaveBeenLastCalledWith(
      'node-1',
      expect.objectContaining({
        command: {
          action: 'approval.show',
          nodeId: 'work',
          workspaceId: 'w',
          sessionId: 's',
          runId: 'work-run',
          approvalId: 'item'
        }
      })
    );
    const approvalInput = node.runtime.startRun.mock.calls[1]![0];
    expect(approvalInput.clientMessageId).toBe(approval.id);
    expect(approvalInput).not.toHaveProperty('workWake');
    expect(approvalInput.prompt).toContain('"source":{"kind":"approval"');
    const body = parseComposerTags(approvalInput.prompt).at(-1);
    if (body?.kind !== 'text') throw new Error('Missing work receipt');
    const eventBody = JSON.parse(body.text);
    expect(eventBody.receipt).toEqual(pending);
    expect(eventBody.source).toMatchObject({
      kind: 'approval',
      messageId: 'original',
      nodeId: 'work',
      workspaceId: 'w',
      sessionId: 's',
      runId: 'work-run',
      approvalId: 'item'
    });
    expect(node.runtime.startRun.mock.calls[1]?.[0].prompt).toContain('"approvalId":"item"');
    node.pendingRuns[1]!.complete({ status: 'SUCCEEDED', completedAt: 4000 });
    for (const result of [
      { status: 'SUCCEEDED', edited: true, text: '<mar_restart />' },
      { status: 'CANCELLED' },
      { status: 'UNKNOWN' }
    ]) {
      await vi.waitFor(() =>
        expect(
          node.workbenchEvents.filter(
            (e) => (e.payload as { kind: string }).kind === 'notification'
          )
        ).toHaveLength(node.pendingRuns.length)
      );
      read.mockResolvedValueOnce(result);
      await wake.receive({ ...row, id: 'result-' + result.status });
      expect(node.runtime.startRun.mock.calls.at(-1)![0]).not.toHaveProperty('workWake');
      expect(node.runtime.startRun.mock.calls.at(-1)![0].prompt).toContain(
        '"status":"' + result.status + '"'
      );
      expect(
        parseComposerTags(node.runtime.startRun.mock.calls.at(-1)![0].prompt).map((p) => p.kind)
      ).toEqual(['mar_session_origin', 'text']);
      node.pendingRuns.at(-1)!.complete({ status: 'SUCCEEDED', completedAt: 5000 });
    }
    revision++;
    await wake.receive({ ...row, id: 'stale' });
    expect(node.runtime.startRun).toHaveBeenCalledTimes(5);
  } finally {
    // Release the fixture even when an assertion fails before the simulated completion.
    node.pendingRuns.at(-1)?.complete({ status: 'SUCCEEDED', completedAt: 6000 });
    await node.service.dispose();
    node.database.close();
  }
});

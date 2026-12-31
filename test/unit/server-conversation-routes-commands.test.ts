import {
  headers,
  type RuntimeModels,
  template,
  model,
  conversationSnapshot,
  routeFixture,
  connectHostedNode
} from './support/server-conversation-routes-fixture.js';
import { parseComposerTags } from '../../packages/protocol/src/index.js';
import { InboundChannel } from '../../packages/server-core/src/inbound-channel.js';
import { PersonalAgentWake } from '../../packages/server-core/src/personal-agent-wake.js';
import { directoryFixture } from './support/conversation-directory.js';
import { projectPreparedExecution } from '../../mar-node/src/service/node-prepared-execution.js';
import Fastify from '../../ee/server/node_modules/fastify/fastify.js';
import { describe, expect, it, vi } from 'vitest';
import { registerConversationRoutes } from '../../ee/server/src/route/conversation-routes.js';
import {
  createConversation,
  modelOne as nodeModelOne,
  runtimeFixture
} from './support/conversation-runtime-fixture.js';

describe('Server conversation routes', () => {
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
      new InboundChannel({ conversations: { ...fixture, collaborationRevision: async () => 3 } }),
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
      marctl: true,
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
it('publishes a recovered receipt while another input holds the conversation', async () => {
  const check = vi
    .fn()
    .mockRejectedValueOnce(new Error('ECONNRESET'))
    .mockResolvedValue({ allowed: true });
  const node = await runtimeFixture({ personalAgentTool: check });
  try {
    const chat = await createConversation(node);
    const ops = node.service.operations();
    const target = {
      conversationId: chat.id,
      __requestUserId: 7,
      __marAgentModels: [nodeModelOne]
    };
    const send = (id: string) =>
      ops['conversation.runtime.message']!({
        ...target,
        __marAgentModel: nodeModelOne,
        clientMessageId: id,
        prompt: id,
        attachmentIds: [],
        ...(id === 'receipt'
          ? { __personalAgentRevision: 3, __workWake: { kind: 'review', messageId: 'original' } }
          : {})
      });
    const queue = async () =>
      (
        (await ops['conversation.runtime.get']!(target)) as {
          queue: { version: number; items: { failed?: boolean }[] };
        }
      ).queue;
    await send('first');
    await send('receipt');
    await send('next');
    node.pendingRuns[0]!.complete({ status: 'SUCCEEDED', completedAt: 3000 });
    await vi.waitFor(() => expect(node.pendingRuns).toHaveLength(2));
    const failed = await queue();
    expect(failed.items).toMatchObject([{ failed: true }]);
    node.service.replayActiveConversations();
    const recovered = await queue();
    expect(recovered.items).toHaveLength(1);
    expect(recovered.items[0]).not.toHaveProperty('failed');
    expect(recovered.version).toBeGreaterThan(failed.version);
    node.service.replayActiveConversations();
    expect(await queue()).toEqual(recovered);
    expect(check).toHaveBeenCalledOnce();
    node.pendingRuns[1]!.complete({ status: 'SUCCEEDED', completedAt: 4000 });
    await vi.waitFor(() => expect(node.pendingRuns).toHaveLength(3));
    expect(node.runtime.startRun.mock.calls.map(([input]) => input.clientMessageId)).toEqual([
      'first',
      'next',
      'receipt'
    ]);
    expect(check).toHaveBeenCalledTimes(2);
  } finally {
    node.pendingRuns.at(-1)?.complete({ status: 'SUCCEEDED', completedAt: 5000 });
    await node.service.dispose();
    node.database.close();
  }
});
it.each([3, 2 ** 52 + 3])(
  'delivers work once, queues a busy approval and preserves its accepted snapshot across retries (grant %s)',
  async (revision) => {
    const check = vi.fn().mockResolvedValue({ allowed: true });
    const node = await runtimeFixture({ personalAgentTool: check });
    try {
      const chat = await createConversation(node);
      const fixture = routeFixture();
      let loseReply = true;
      connectHostedNode(fixture, node, () => loseReply);
      fixture.models.runtimeConfigurationsForUser.mockResolvedValue([nodeModelOne]);
      let live = true;
      const read = vi.fn(async (): Promise<unknown> => ({
        status: 'FAILED',
        text: 'target result'
      }));
      const wake = new PersonalAgentWake(
        { execute: async () => [live ? [{ id: 1 }] : []] } as never,
        new InboundChannel({
          conversations: { ...fixture, collaborationRevision: async () => revision }
        }),
        async () => revision,
        read
      );
      const origin = {
        userId: 7,
        sourceNode: 'node-1',
        conversationId: chat.id,
        revision,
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
        marctl: true,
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
      // A disconnect delays the first queued receipt. The next loses its grant before it can run.
      await wake.receive({ ...row, id: 'another' });
      check
        .mockRejectedValueOnce(new Error('PERSONAL_AGENT_SERVER_UNAVAILABLE'))
        .mockResolvedValueOnce({ allowed: false })
        .mockRejectedValueOnce(new Error(revision === 3 ? 'INTERNAL_ERROR' : 'ECONNRESET'))
        .mockResolvedValueOnce({ allowed: true });
      node.pendingRuns[0]!.complete({ status: 'SUCCEEDED', completedAt: 3000 });
      await vi.waitFor(() =>
        expect(
          node.workbenchEvents.filter(
            (e) => (e.payload as { kind: string }).kind === 'notification'
          )
        ).toHaveLength(1)
      );
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2));
      expect(check.mock.calls[1]![0].command.subscriptionId).toBe('another');
      expect(node.runtime.startRun).toHaveBeenCalledOnce();
      expect(check.mock.calls[0]![0]).toMatchObject({
        revision,
        conversationId: chat.id,
        userId: 7,
        command: { action: 'receipt.check', subscriptionId: approval.id }
      });
      node.service.replayActiveConversations();
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(3));
      expect(check.mock.calls[2]![0]).toEqual(check.mock.calls[0]![0]);
      // A failed authorization read is not a denial or permission to execute.
      await vi.waitFor(async () => {
        expect(
          await node.service.operations()['conversation.runtime.get']!({
            conversationId: chat.id,
            __requestUserId: 7,
            __marAgentModels: [nodeModelOne]
          })
        ).toMatchObject({ queue: { items: [{ failed: true }] } });
      });
      expect(node.runtime.startRun).toHaveBeenCalledOnce();
      node.service.replayActiveConversations();
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(4));
      expect(check.mock.calls[3]![0]).toEqual(check.mock.calls[0]![0]);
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
      await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(4));
      expect(node.runtime.startRun).toHaveBeenCalledTimes(2);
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
      live = false;
      await wake.receive({ ...row, id: 'revoked' });
      expect(node.runtime.startRun).toHaveBeenCalledTimes(5);
      live = true;
      revision++;
      await wake.receive({ ...row, id: 'stale' });
      expect(node.runtime.startRun).toHaveBeenCalledTimes(5);
    } finally {
      // Release the fixture even when an assertion fails before the simulated completion.
      node.pendingRuns.at(-1)?.complete({ status: 'SUCCEEDED', completedAt: 6000 });
      await node.service.dispose();
      node.database.close();
    }
  }
);

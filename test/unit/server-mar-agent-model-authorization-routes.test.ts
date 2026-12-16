import Fastify from '../../ee/server/node_modules/fastify/fastify.js';
import { describe, expect, it, vi } from 'vitest';
import type {
  MarAgentModelSummary,
  MarAgentRuntimeModelConfiguration,
  ServerWorkbenchCapabilities
} from '../../packages/protocol/src/index.js';
import { hashOpaque } from '../../ee/server/src/database.js';
import type { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import type { NodeControl } from '../../ee/server/src/node-control.js';
import type { ResourceAccessService } from '../../ee/server/src/rbac/resource-access-service.js';
import { registerNodeRoutes } from '../../ee/server/src/route/node-routes.js';
import { registerResourceGrantRoutes } from '../../ee/server/src/route/resource-grant-routes.js';
import { registerRunControlRoutes } from '../../ee/server/src/route/run-control-routes.js';
import { registerSessionRunRoutes } from '../../ee/server/src/route/session-run-routes.js';
import { MarAgentRunner } from '../../mar-node/src/runner/mar-agent-runner.js';
import type { EnvironmentSecretService } from '../../ee/server/src/service/environment-secret-service.js';
import type { MarAgentModelService } from '../../ee/server/src/service/mar-agent-model-service.js';
import type { MarAgentRuntimeModelService } from '../../ee/server/src/service/mar-agent-runtime-model-service.js';
import type { NodeUpgradeService } from '../../packages/server-core/src/node-upgrade-service.js';

const csrfToken = 'csrf-token';
const headers = {
  cookie: 'mar_user_session=session-id',
  'x-csrf-token': csrfToken
};

describe('Server MAR Agent model authorization routes', () => {
  it('filters the Runner Profile model directory for the current user', async () => {
    const fixture = routeFixture();
    const app = Fastify();
    registerNodeRoutes({
      app,
      database: fixture.database,
      nodeControl: fixture.nodeControl,
      nodeUpgrades: {} as NodeUpgradeService,
      publicOrigin: undefined,
      capabilities: {} as ServerWorkbenchCapabilities,
      secrets: fixture.secrets,
      resources: {
        canUseNode: vi.fn(async () => false),
        canAccessNodeContainer: vi.fn(async () => false),
        nodeOwnership: vi.fn(async () => ({ ownerType: 'PERSONAL' as const, ownerUserId: 8 })),
        canManageNode: vi.fn(async () => false),
        canRegisterWorkspace: vi.fn(async () => false),
        canManageNodeSecrets: vi.fn(async () => false),
        assertCanManageNode: vi.fn(async () => {
          throw new Error('NODE_ACCESS_DENIED');
        })
      },
      mutations: {
        changeNodeOwnership: vi.fn(async () => {
          throw new Error('NODE_ACCESS_DENIED');
        })
      },
      marAgentModels: fixture.models
    });

    const response = await app.inject({
      method: 'GET',
      url: '/api/runner-profiles?nodeId=node-1',
      headers: { cookie: headers.cookie }
    });

    expect(response.statusCode).toBe(200);
    expect(fixture.models.listForUser).toHaveBeenCalledWith(8);
    expect(fixture.nodeControl.requestNode).toHaveBeenCalledWith(
      'node-1',
      'runner.profiles.list',
      expect.objectContaining({
        marAgentModels: [
          expect.objectContaining({ id: 'coding-id', contextGcMode: 'with_thought' })
        ]
      }),
      expect.objectContaining({ userId: 8, sessionHash: 'session-hash' }),
      undefined
    );
    expect(
      fixture.nodeControl.requestNode.mock.calls[0]?.[2]?.marAgentModels[0]
    ).not.toHaveProperty('access');

    fixture.nodeControl.requestNode.mockClear();
    await app.inject({
      method: 'GET',
      url: '/api/runner-profiles?nodeId=node-1&cacheOnly=true',
      headers: { cookie: headers.cookie }
    });
    expect(fixture.nodeControl.requestNode).toHaveBeenCalledWith(
      'node-1',
      'runner.profiles.list',
      expect.objectContaining({ waitForRefresh: false }),
      expect.objectContaining({ userId: 8, sessionHash: 'session-hash' }),
      undefined
    );

    fixture.nodeControl.requestNode.mockClear();
    await app.inject({
      method: 'GET',
      url: '/api/runner-profiles?nodeId=node-1&waitForRefresh=true',
      headers: { cookie: headers.cookie }
    });
    expect(fixture.nodeControl.requestNode).toHaveBeenCalledWith(
      'node-1',
      'runner.profiles.list',
      expect.objectContaining({ waitForRefresh: true }),
      expect.objectContaining({ userId: 8, sessionHash: 'session-hash' }),
      120_000
    );
    await app.close();
  });

  it('authorizes child configuration with request-scoped summaries and rejects a later revocation', async () => {
    const fixture = routeFixture();
    const [summary] = await fixture.models.listForUser(8);
    const authorized = { ...summary!, conversationModel: true, subagentModel: true };
    fixture.models.listForUser.mockClear();
    fixture.models.listForUser.mockResolvedValue([authorized]);
    const runner = new MarAgentRunner();
    runner.configureModels([authorized]);
    const update = vi.fn((modelId: string) => ({ session: { id: 'child', modelId } }));
    fixture.nodeControl.requestNode.mockImplementation(
      async (_nodeId: string, operation: string, data: Record<string, unknown>) => {
        expect(operation).toBe('session.config.update');
        runner.assertChildModel(data.modelId as string, runner.prepareExecutionContext(data));
        return update(data.modelId as string);
      }
    );
    const app = Fastify();
    registerSessionRunRoutes({
      app,
      ...fixture,
      marAgentModels: fixture.models,
      publicOrigin: undefined
    });
    try {
      const request = {
        method: 'PATCH' as const,
        url: '/api/agent-sessions/child/config',
        headers,
        payload: {
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          modelId: authorized.id,
          effort: 'high',
          access: 'full-access',
          marAgentModels: [authorized]
        }
      };
      const accepted = await app.inject(request);
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json()).toEqual({ session: { id: 'child', modelId: authorized.id } });
      expect(fixture.models.listForUser).toHaveBeenCalledWith(8);
      expect(fixture.secrets.resolve).toHaveBeenCalledWith(8, 'node-1', 'workspace-1');
      const { access: _access, ...summary } = authorized;
      const nodeSummary = { ...summary, contextGcMode: 'with_thought' };
      expect(fixture.nodeControl.requestNode).toHaveBeenLastCalledWith(
        'node-1',
        'session.config.update',
        {
          sessionId: 'child',
          modelId: authorized.id,
          effort: 'high',
          access: 'full-access',
          secretEnvironment: {},
          marAgentModels: [nodeSummary]
        },
        { userId: 8, sessionHash: 'session-hash', workspaceId: 'workspace-1' },
        undefined
      );
      expect(nodeSummary).not.toHaveProperty('credential');
      expect(fixture.models.runtimeForUser).not.toHaveBeenCalled();
      expect(fixture.models.runtimeConfigurationsForUser).not.toHaveBeenCalled();

      fixture.models.listForUser.mockResolvedValue([]);
      const revoked = await app.inject(request);
      expect(revoked.statusCode).toBe(400);
      expect(revoked.json()).toMatchObject({
        error: { code: 'MAR_AGENT_SUBAGENT_MODEL_UNAVAILABLE' }
      });
      expect(update).toHaveBeenCalledOnce();
      expect(fixture.models.listForUser).toHaveBeenCalledTimes(2);
      expect(fixture.nodeControl.requestNode.mock.lastCall?.[2]).toMatchObject({
        marAgentModels: []
      });
    } finally {
      await app.close();
    }
  });

  it('does not update configuration when the authorized model catalog cannot be loaded', async () => {
    const fixture = routeFixture();
    fixture.models.listForUser.mockRejectedValue(new Error('MAR_AGENT_MODEL_FORBIDDEN'));
    const app = Fastify();
    registerSessionRunRoutes({
      app,
      ...fixture,
      marAgentModels: fixture.models,
      publicOrigin: undefined
    });
    try {
      const response = await app.inject({
        method: 'PATCH',
        url: '/api/agent-sessions/child/config',
        headers,
        payload: {
          nodeId: 'node-1',
          modelId: 'coding-id',
          effort: 'high',
          access: 'full-access'
        }
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'MAR_AGENT_MODEL_FORBIDDEN' } });
      expect(fixture.nodeControl.requestNode).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('passes only the current user runtime model set to the parent Agent and Subagents', async () => {
    const fixture = routeFixture();
    const app = Fastify();
    registerSessionRunRoutes({
      app,
      database: fixture.database,
      nodeControl: fixture.nodeControl,
      secrets: fixture.secrets,
      marAgentModels: fixture.models,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/agent-sessions/start',
      headers,
      payload: {
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        runner: 'mar-agent',
        cwd: '/workspace',
        modelId: 'coding-id',
        effort: 'high',
        access: 'on-request',
        clientMessageId: 'message-1',
        content: 'Implement the change.'
      }
    });

    expect(response.statusCode).toBe(201);
    expect(fixture.models.runtimeForUser).toHaveBeenCalledWith(8, 'coding-id');
    expect(fixture.models.runtimeConfigurationsForUser).toHaveBeenCalledWith(8);
    expect(fixture.nodeControl.requestNode).toHaveBeenCalledWith(
      'node-1',
      'session.start',
      expect.objectContaining({ workspaceId: 'workspace-1' }),
      expect.objectContaining({
        userId: 8,
        sessionHash: 'session-hash',
        workspaceId: 'workspace-1',
        preparedExecution: expect.objectContaining({
          model: expect.objectContaining({
            selected: expect.objectContaining({ id: 'coding-id' }),
            catalog: [
              expect.objectContaining({ id: 'coding-id' }),
              expect.objectContaining({ id: 'review-id' })
            ]
          })
        })
      }),
      undefined
    );
    const [, , body, authorization] = fixture.nodeControl.requestNode.mock.calls[0]!;
    expect(body).not.toHaveProperty('marAgentModels');
    expect(JSON.stringify(authorization)).not.toContain('restricted-id');
    await app.close();
  });

  it('uses the unified runtime bundle for starts and commands with workspace authorization', async () => {
    const fixture = routeFixture();
    const runtimeModels = {
      prepare: vi.fn(async () => ({
        runtimeScopeId: 'scope-1',
        model: {
          ...runtimeModel('coding-id'),
          apiKey: undefined,
          credential: {
            type: 'RUNTIME_TICKET',
            credentialId: 'credential-1',
            ticket: {
              credentialId: 'credential-1',
              nodeId: 'node-1',
              workspaceId: 'workspace-1',
              runtimeScopeId: 'scope-1',
              allowedModelIds: ['coding-id'],
              issuedAt: 10,
              expiresAt: 900_010,
              nonce: 'nonce-1',
              signature: 'a'.repeat(64)
            }
          }
        },
        models: [runtimeModel('review-id')]
      }))
    } as unknown as MarAgentRuntimeModelService & {
      prepare: ReturnType<typeof vi.fn>;
    };
    const app = Fastify();
    registerSessionRunRoutes({
      app,
      database: fixture.database,
      nodeControl: fixture.nodeControl,
      secrets: fixture.secrets,
      marAgentModels: fixture.models,
      marAgentRuntimeModels: runtimeModels,
      publicOrigin: undefined
    });
    registerRunControlRoutes({
      authorizeNodeRequest: async () => true,
      app,
      database: fixture.database,
      nodeControl: fixture.nodeControl,
      secrets: fixture.secrets,
      marAgentModels: fixture.models,
      marAgentRuntimeModels: runtimeModels,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/agent-sessions/start',
      headers,
      payload: {
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        runner: 'mar-agent',
        cwd: '/workspace',
        modelId: 'coding-id',
        clientMessageId: 'message-1',
        content: 'Implement the change.'
      }
    });

    expect(response.statusCode).toBe(201);
    expect(runtimeModels.prepare).toHaveBeenCalledWith({
      userId: 8,
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      selectedModelId: 'coding-id'
    });
    expect(fixture.nodeControl.requestNode).toHaveBeenCalledWith(
      'node-1',
      'session.start',
      expect.objectContaining({ workspaceId: 'workspace-1', modelId: 'coding-id' }),
      expect.objectContaining({
        workspaceId: 'workspace-1',
        preparedExecution: expect.objectContaining({
          model: expect.objectContaining({
            runtimeScopeId: 'scope-1',
            selected: expect.objectContaining({
              credential: expect.objectContaining({ type: 'RUNTIME_TICKET' })
            })
          })
        })
      }),
      undefined
    );
    expect(fixture.models.runtimeForUser).not.toHaveBeenCalled();

    runtimeModels.prepare.mockClear();
    fixture.nodeControl.requestNode.mockClear();
    const command = await app.inject({
      method: 'POST',
      url: '/api/agent-sessions/session-1/commands',
      headers,
      payload: {
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        modelId: 'coding-id',
        commandId: 'compact',
        input: '/compact'
      }
    });

    expect(command.statusCode).toBe(202);
    expect(runtimeModels.prepare).toHaveBeenCalledWith({
      connectorsEnabled: false,
      userId: 8,
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      selectedModelId: 'coding-id'
    });
    expect(fixture.nodeControl.requestNode).toHaveBeenCalledWith(
      'node-1',
      'session.command.execute',
      expect.objectContaining({
        sessionId: 'session-1',
        commandId: 'compact',
        input: '/compact'
      }),
      expect.objectContaining({
        workspaceId: 'workspace-1',
        preparedExecution: expect.objectContaining({
          model: expect.objectContaining({
            runtimeScopeId: 'scope-1',
            selected: expect.objectContaining({
              credential: expect.objectContaining({ type: 'RUNTIME_TICKET' })
            })
          })
        })
      }),
      undefined
    );
    await app.close();
  });

  it('rejects revoked or disabled models before forwarding sessions, messages and commands', async () => {
    const fixture = routeFixture();
    fixture.models.runtimeForUser.mockRejectedValue(new Error('MAR_AGENT_MODEL_FORBIDDEN'));
    const app = Fastify();
    registerSessionRunRoutes({
      app,
      database: fixture.database,
      nodeControl: fixture.nodeControl,
      secrets: fixture.secrets,
      marAgentModels: fixture.models,
      publicOrigin: undefined
    });
    registerRunControlRoutes({
      authorizeNodeRequest: async () => true,
      app,
      database: fixture.database,
      nodeControl: fixture.nodeControl,
      secrets: fixture.secrets,
      marAgentModels: fixture.models,
      publicOrigin: undefined
    });

    const requests = [
      {
        method: 'POST' as const,
        url: '/api/agent-sessions/start',
        payload: {
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          runner: 'mar-agent',
          cwd: '/workspace',
          modelId: 'restricted-id',
          clientMessageId: 'message-1',
          content: 'Start.'
        }
      },
      {
        method: 'POST' as const,
        url: '/api/agent-sessions/session-1/messages',
        payload: {
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          modelId: 'restricted-id',
          clientMessageId: 'message-2',
          content: 'Continue.'
        }
      },
      {
        method: 'POST' as const,
        url: '/api/agent-sessions/session-1/commands',
        payload: {
          nodeId: 'node-1',
          modelId: 'restricted-id',
          commandId: 'compact',
          input: '/compact'
        }
      }
    ];
    for (const request of requests) {
      const { modelId, ...payload } = request.payload;
      for (const legacy of [
        { ...payload, model: modelId },
        { ...request.payload, model: modelId }
      ]) {
        const rejected = await app.inject({ ...request, payload: legacy, headers });
        expect(rejected.statusCode).toBe(400);
      }
      const response = await app.inject({ ...request, headers });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({
        error: { code: 'MAR_AGENT_MODEL_FORBIDDEN', message: expect.any(String) }
      });
    }
    expect(fixture.nodeControl.requestNode).not.toHaveBeenCalled();

    fixture.models.runtimeForUser.mockRejectedValue(new Error('MAR_AGENT_MODEL_DISABLED'));
    const disabled = await app.inject({ ...requests[0], headers });
    expect(disabled.statusCode).toBe(409);
    expect(disabled.json()).toMatchObject({
      error: { code: 'MAR_AGENT_MODEL_DISABLED', message: expect.any(String) }
    });
    expect(fixture.nodeControl.requestNode).not.toHaveBeenCalled();
    await app.close();
  });

  it('rejects Hosted Conversation image IDs on the ordinary Run image route', async () => {
    const fixture = routeFixture();
    const app = Fastify();
    registerRunControlRoutes({
      authorizeNodeRequest: async () => true,
      app,
      database: fixture.database,
      nodeControl: fixture.nodeControl,
      secrets: fixture.secrets,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'GET',
      url: `/api/agent-runs/${encodeURIComponent('native-history:conversation:conversation-1')}/images/0?nodeId=node-1`,
      headers: { cookie: headers.cookie }
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'RUN_IMAGE_INVALID' } });
    expect(fixture.nodeControl.requestNode).not.toHaveBeenCalled();
    await app.close();
  });

  it('does not revalidate Terminal authorizations when revoking a model grant', async () => {
    const fixture = routeFixture();
    const resources = {
      removeGrant: vi.fn(async () => 'MODEL' as const)
    } as unknown as ResourceAccessService;
    const app = Fastify();
    registerResourceGrantRoutes({
      app,
      database: fixture.database,
      directory: {
        listManagedResources: async () => {
          throw new Error('UNEXPECTED_DIRECTORY_QUERY');
        },
        listManagedResourcePage: async () => {
          throw new Error('UNEXPECTED_DIRECTORY_QUERY');
        }
      },
      grants: resources as never,
      nodeControl: fixture.nodeControl,
      nodeUpgrades: {} as NodeUpgradeService,
      publicOrigin: undefined
    });

    const response = await app.inject({
      method: 'DELETE',
      url: '/api/resource-grants/model-grant-1',
      headers
    });

    expect(response.statusCode).toBe(204);
    expect(fixture.nodeControl.revalidateDataAuthorizations).not.toHaveBeenCalled();
    await app.close();
  });
});

function routeFixture() {
  const coding = runtimeModel('coding-id');
  const review = runtimeModel('review-id');
  const summary: MarAgentModelSummary = {
    id: coding.id,
    name: coding.name,
    protocol: coding.protocol,
    baseUrl: coding.baseUrl,
    modelId: coding.modelId,
    contextWindowTokens: coding.contextWindowTokens,
    maxOutputTokens: coding.maxOutputTokens,
    inputCapabilities: coding.inputCapabilities,
    outputCapabilities: coding.outputCapabilities,
    reasoningEfforts: coding.reasoningEfforts,
    titleGeneration: coding.titleGeneration,
    codeMode: coding.codeMode,
    contextGcMode: 'auto',
    hostedWebSearch: coding.hostedWebSearch,
    responsesPreviousResponseId: coding.responsesPreviousResponseId,
    enabled: coding.enabled,
    sortOrder: 0,
    access: 'PUBLIC'
  };
  const database = {
    findCurrentUserSession: vi.fn(() => ({
      userId: 8,
      username: 'member',
      isAdmin: false,
      sessionHash: 'session-hash',
      mustChangePassword: false,
      csrfTokenHash: hashOpaque(csrfToken)
    })),
    audit: vi.fn(async () => undefined)
  } as unknown as MysqlServerDatabase;
  const nodeControl = {
    requestNode: vi.fn(async () => ({ sessionId: 'session-1', runId: 'run-1' })),
    revalidateDataAuthorizations: vi.fn(async () => undefined)
  } as unknown as NodeControl & {
    requestNode: ReturnType<typeof vi.fn>;
    revalidateDataAuthorizations: ReturnType<typeof vi.fn>;
  };
  const secrets = {
    resolve: vi.fn(async () => ({}))
  } as unknown as EnvironmentSecretService;
  const models = {
    listForUser: vi.fn(async () => [summary]),
    runtimeForUser: vi.fn(async () => coding),
    runtimeConfigurationsForUser: vi.fn(async () => [coding, review])
  } as unknown as MarAgentModelService & {
    listForUser: ReturnType<typeof vi.fn>;
    runtimeForUser: ReturnType<typeof vi.fn>;
    runtimeConfigurationsForUser: ReturnType<typeof vi.fn>;
  };
  return { database, nodeControl, secrets, models };
}

function runtimeModel(id: string): MarAgentRuntimeModelConfiguration {
  return {
    id,
    name: id,
    protocol: 'OPENAI_RESPONSES',
    baseUrl: 'https://models.example.test',
    credential: { type: 'INLINE_API_KEY', value: `${id}-secret` },
    modelId: id,
    contextWindowTokens: 128_000,
    maxOutputTokens: 8_192,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: ['high'],
    contextGcMode: 'auto',
    hostedWebSearch: false,
    responsesPreviousResponseId: false,
    enabled: true
  };
}

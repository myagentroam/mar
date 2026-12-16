import { describe, expect, it, vi } from 'vitest';
import { prepareSessionExecutionContext } from '../../src/session-execution-context.js';
import { GitExecutionForwarding } from '../../src/git-execution-forwarding.js';

describe('shared execution preparation', () => {
  it('projects only workspace instructions even when the complete settings service is supplied', async () => {
    const work = { common: 'Work rule', marAgent: 'Agent rule' };
    const instructions = {
      get: vi.fn(async () => ({ ...work, conversation: 'Private chat rule' })),
      forWorkspace: vi.fn(async () => work)
    };
    const context = await prepareSessionExecutionContext({
      user: { userId: 7 },
      nodeId: 'node',
      workspaceId: 'workspace',
      serverUrl: undefined,
      credentials: undefined,
      secrets: { resolve: () => ({}) },
      instructions
    });
    expect(context.personalInstructions).toEqual(work);
    expect(instructions.get).not.toHaveBeenCalled();
    expect(instructions.forWorkspace).toHaveBeenCalledWith(7);
  });

  it('loads current user resources and the same Git configuration as manual forwarding', async () => {
    let revision = 1;
    const getRuntime = vi.fn(async (userId: number) => ({
      credentials: [
        {
          id: `git-${revision}`,
          name: 'Git',
          protocol: 'HTTPS' as const,
          host: 'git.example.test',
          port: 443,
          pathPrefix: '',
          username: `user-${userId}`,
          commitName: 'Test User',
          commitEmail: 'test@example.test',
          secret: `secret-${revision}`
        }
      ]
    }));
    const resolve = vi.fn(async () => ({ RESOURCE_SECRET: `resource-${revision}` }));
    const environment = vi.fn(async () => ({ MAR_CTL_USER_TOKEN: `delegation-${revision}` }));
    const forWorkspace = vi.fn(async () => `instructions-${revision}`);
    const runtimeForUser = vi.fn(async (_userId: number, modelId: string) => ({
      id: modelId,
      credential: `model-${revision}`,
      contextGcMode: 'auto'
    }));
    const options = {
      user: { userId: 7 },
      nodeId: 'node',
      workspaceId: 'workspace',
      serverUrl: 'https://server.example.test',
      secrets: { resolve },
      credentials: { environment } as never,
      instructions: { forWorkspace },
      git: { getRuntime },
      model: {
        sessionId: 'session',
        selectedModelId: 'selected',
        marAgentModels: {
          runtimeForUser,
          runtimeConfigurationsForUser: async () => []
        }
      }
    };
    const first = await prepareSessionExecutionContext(options);
    revision++;
    const second = await prepareSessionExecutionContext({
      ...options,
      searchBackendAvailable: false
    });
    expect(first).not.toHaveProperty('searchBackendAvailable');
    expect(first.secretEnvironment).toMatchObject({ RESOURCE_SECRET: 'resource-1' });
    expect(second).toMatchObject({
      secretEnvironment: { RESOURCE_SECRET: 'resource-2', MAR_CTL_USER_TOKEN: 'delegation-2' },
      personalInstructions: 'instructions-2',
      searchBackendAvailable: false,
      marAgentModel: { id: 'selected', credential: 'model-2' },
      gitConfiguration: { credentials: [{ id: 'git-2', secret: 'secret-2' }] }
    });
    expect(resolve).toHaveBeenLastCalledWith(7, 'node', 'workspace');
    expect(forWorkspace).toHaveBeenLastCalledWith(7);
    expect(runtimeForUser).toHaveBeenLastCalledWith(7, 'selected');
    expect(environment).toHaveBeenLastCalledWith(
      { userId: 7 },
      options.serverUrl,
      { nodeId: 'node', workspaceId: 'workspace' },
      { type: 'delegation' },
      undefined
    );
    const forwarding = new GitExecutionForwarding({ getRuntime });
    expect(
      await forwarding.prepare('node', 'session.message', { sessionId: 'session' }, 7)
    ).toEqual({ sessionId: 'session', gitConfiguration: second.gitConfiguration });
  });

  it('does not substitute old resources when current preparation is denied', async () => {
    const getRuntime = vi.fn();
    await expect(
      prepareSessionExecutionContext({
        user: { userId: 7 },
        nodeId: 'node',
        workspaceId: 'workspace',
        serverUrl: undefined,
        secrets: {
          resolve: async () => {
            throw new Error('RESOURCE_ACCESS_DENIED');
          }
        },
        credentials: undefined,
        instructions: undefined,
        git: { getRuntime }
      })
    ).rejects.toThrow('RESOURCE_ACCESS_DENIED');
    expect(getRuntime).not.toHaveBeenCalled();
  });

  it('starts independent execution preparation after resource admission, without serial waits', async () => {
    const secrets = Promise.withResolvers<Record<string, string>>();
    const instructions = Promise.withResolvers<string>();
    const credentials = Promise.withResolvers<Record<string, string>>();
    const forWorkspace = vi.fn(() => instructions.promise);
    const environment = vi.fn(() => credentials.promise);
    const getRuntime = vi.fn(async () => ({ credentials: [] }));
    const runtimeForUser = vi.fn(async () => ({ id: 'selected', contextGcMode: 'auto' }));
    const pending = prepareSessionExecutionContext({
      user: { userId: 7 },
      nodeId: 'node',
      workspaceId: 'workspace',
      serverUrl: 'https://server.example.test',
      secrets: { resolve: () => secrets.promise },
      credentials: { environment } as never,
      instructions: { forWorkspace },
      git: { getRuntime },
      model: {
        selectedModelId: 'selected',
        marAgentModels: { runtimeForUser, runtimeConfigurationsForUser: async () => [] }
      }
    });
    try {
      expect(environment).not.toHaveBeenCalled();
      expect(forWorkspace).not.toHaveBeenCalled();
      expect(getRuntime).not.toHaveBeenCalled();
      expect(runtimeForUser).not.toHaveBeenCalled();
      secrets.resolve({});
      await Promise.resolve();
      expect(environment).toHaveBeenCalledOnce();
      expect(forWorkspace).toHaveBeenCalledOnce();
      expect(getRuntime).toHaveBeenCalledOnce();
      expect(runtimeForUser).toHaveBeenCalledOnce();
    } finally {
      secrets.resolve({});
      credentials.resolve({});
      instructions.resolve('current instructions');
      await pending;
    }
    await expect(pending).resolves.toMatchObject({
      personalInstructions: 'current instructions',
      marAgentModel: { id: 'selected' }
    });
  });
});

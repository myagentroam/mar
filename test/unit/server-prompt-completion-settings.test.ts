import Fastify from '../../ee/server/node_modules/fastify/fastify.js';
import type { FastifyReply } from '../../ee/server/node_modules/fastify/fastify.js';
import { hashOpaque } from '../../ee/server/src/database.js';
import { describe, expect, it, vi } from 'vitest';
import { PromptCompletionSettings } from '../../packages/server-core/src/prompt-completion-settings.js';
import { registerPromptCompletionSettingsRoutes } from '../../packages/server-core/src/prompt-completion-settings-routes.js';

import {
  createPromptCompletionReadiness,
  serverWorkbenchCapabilities
} from '../../packages/server-core/src/runner-capabilities.js';
import { registerRunnerRoutes } from '../../packages/server-core/src/runner-routes.js';

const csrfToken = 'prompt-completion-csrf';
const publicOrigin = 'http://localhost';

describe('Server prompt completion settings', () => {
  it('projects deployment readiness separately from member eligibility to a signed-in member', async () => {
    const app = Fastify();
    const pool = { execute: vi.fn() };
    const database = routeDatabase(pool, { userId: 7, username: 'member', isAdmin: false });
    const capabilities = serverWorkbenchCapabilities('1.0.0');
    const canUseEnabledModel = vi.fn(async () => false);
    registerRunnerRoutes({
      app,
      database: database as never,
      databaseError: databaseError(),
      capabilities,
      promptCompletionReadiness: createPromptCompletionReadiness(
        pool as never,
        { ...managedModels([]), canUseEnabledModel } as never
      ),
      nodeControl: {} as never,
      secrets: {} as never,
      publicOrigin
    });
    const url = '/api/workbench-capabilities';
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    expect(pool.execute).not.toHaveBeenCalled();
    const configured = { modelId: 'private-model', reasoningEffort: 'high' };
    for (const [enabled, eligible] of [
      [true, false],
      [false, false],
      [true, true],
      [null, false]
    ] as const) {
      canUseEnabledModel.mockResolvedValue(eligible);
      pool.execute.mockResolvedValueOnce([
        enabled === null ? [] : [{ setting_value: { ...configured, enabled } }]
      ]);
      const response = await app.inject({ method: 'GET', url, headers: memberHeaders() });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toContain('no-store');
      expect(response.json()).toEqual({
        ...capabilities,
        promptCompletionConfigured: enabled === true,
        promptCompletionEligible: eligible
      });
    }
    expect(canUseEnabledModel).toHaveBeenCalledWith(7, 'private-model');
    await app.close();
  });

  it('defaults the global setting to enabled but unrunnable until a model is configured', async () => {
    const pool = settingsPool();
    const settings = new PromptCompletionSettings(pool as never, managedModels([]) as never);

    await expect(settings.readConfiguration()).resolves.toEqual({
      enabled: true,
      modelId: null,
      reasoningEffort: null
    });
  });

  it('requires an enabled model the actor can manage and a supported effort when enabling', async () => {
    const settings = new PromptCompletionSettings(
      settingsPool() as never,
      managedModels([model({ reasoningEfforts: ['low', 'high'] })]) as never
    );

    await expect(
      settings.writeConfiguration(7, { enabled: true, modelId: null, reasoningEffort: null })
    ).rejects.toThrow('MAR_AGENT_PROMPT_COMPLETION_MODEL_REQUIRED');
    await expect(
      settings.writeConfiguration(7, {
        enabled: true,
        modelId: 'hidden-model',
        reasoningEffort: 'high'
      })
    ).rejects.toThrow('MAR_AGENT_PROMPT_COMPLETION_MODEL_UNAVAILABLE');
    const disabledModelSettings = new PromptCompletionSettings(
      settingsPool() as never,
      managedModels([model({ enabled: false })]) as never
    );
    await expect(
      disabledModelSettings.writeConfiguration(7, {
        enabled: true,
        modelId: 'managed-model',
        reasoningEffort: 'high'
      })
    ).rejects.toThrow('MAR_AGENT_PROMPT_COMPLETION_MODEL_UNAVAILABLE');
    await expect(
      settings.writeConfiguration(7, {
        enabled: true,
        modelId: 'managed-model',
        reasoningEffort: 'medium'
      })
    ).rejects.toThrow('MAR_AGENT_PROMPT_COMPLETION_EFFORT_INVALID');
  });

  it('persists only the configuration DTO and returns no model credentials', async () => {
    const pool = settingsPool();
    const settings = new PromptCompletionSettings(
      pool as never,
      managedModels([
        model({
          credential: { type: 'INLINE_API_KEY', value: 'not-for-the-response' },
          reasoningEfforts: ['low', 'high']
        })
      ]) as never,
      () => 123
    );

    await expect(
      settings.writeConfiguration(7, {
        enabled: true,
        modelId: 'managed-model',
        reasoningEffort: 'high'
      })
    ).resolves.toEqual({ enabled: true, modelId: 'managed-model', reasoningEffort: 'high' });
    expect(pool.execute).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO system_settings'),
      [
        'mar_agent_prompt_completion',
        JSON.stringify({
          enabled: true,
          modelId: 'managed-model',
          reasoningEffort: 'high'
        }),
        123
      ]
    );
  });

  it('does not expose browser preferences and keeps global configuration admin-only', async () => {
    const pool = settingsPool();
    const database = routeDatabase(pool, {
      userId: 7,
      username: 'member',
      isAdmin: false
    });
    const app = Fastify();
    registerPromptCompletionSettingsRoutes({
      app,
      database: database as never,
      databaseError: databaseError(),
      models: managedModels([]) as never,
      publicOrigin
    });

    const get = await app.inject({
      method: 'GET',
      url: '/api/prompt-completion/preferences',
      headers: memberHeaders()
    });
    const put = await app.inject({
      method: 'PUT',
      url: '/api/prompt-completion/preferences',
      headers: memberHeaders(),
      payload: { work: true }
    });
    const adminOnly = await app.inject({
      method: 'GET',
      url: '/api/admin/mar-agent/prompt-completion',
      headers: memberHeaders()
    });
    const adminOnlyWrite = await app.inject({
      method: 'PUT',
      url: '/api/admin/mar-agent/prompt-completion',
      headers: memberHeaders(),
      payload: { enabled: false, modelId: null, reasoningEffort: null }
    });

    expect(get.statusCode).toBe(404);
    expect(put.statusCode).toBe(404);
    expect(pool.execute).not.toHaveBeenCalled();
    expect(adminOnly.statusCode).toBe(403);
    expect(adminOnlyWrite.statusCode).toBe(403);
    expect(database.findCurrentUserSession).toHaveBeenCalledWith('member-session');
    await app.close();
  });

  it('requires origin and CSRF for global configuration writes', async () => {
    const pool = settingsPool();
    const database = routeDatabase(pool, {
      userId: 1,
      username: 'admin',
      isAdmin: true
    });
    const app = Fastify();
    const onChanged = vi.fn();
    registerPromptCompletionSettingsRoutes({
      app,
      onChanged,
      database: database as never,
      databaseError: databaseError(),
      models: managedModels([model({ reasoningEfforts: ['high'] })]) as never,
      publicOrigin
    });

    const crossOrigin = await app.inject({
      method: 'PUT',
      url: '/api/admin/mar-agent/prompt-completion',
      headers: {
        cookie: 'mar_user_session=admin-session',
        origin: 'http://attacker.example',
        'x-csrf-token': csrfToken
      },
      payload: { enabled: true, modelId: 'managed-model', reasoningEffort: 'high' }
    });
    const noCsrf = await app.inject({
      method: 'PUT',
      url: '/api/admin/mar-agent/prompt-completion',
      headers: { cookie: 'mar_user_session=admin-session', origin: publicOrigin },
      payload: { enabled: true, modelId: 'managed-model', reasoningEffort: 'high' }
    });
    const valid = await app.inject({
      method: 'PUT',
      url: '/api/admin/mar-agent/prompt-completion',
      headers: adminHeaders(),
      payload: { enabled: true, modelId: 'managed-model', reasoningEffort: 'high' }
    });

    expect(crossOrigin.statusCode).toBe(403);
    expect(noCsrf.statusCode).toBe(403);
    expect(valid.statusCode).toBe(200);
    expect(valid.json()).toEqual({
      configuration: { enabled: true, modelId: 'managed-model', reasoningEffort: 'high' }
    });
    expect(onChanged).toHaveBeenCalledExactlyOnceWith(true);
    const disable = () =>
      app.inject({
        method: 'PUT',
        url: '/api/admin/mar-agent/prompt-completion',
        headers: adminHeaders(),
        payload: { enabled: false, modelId: 'managed-model', reasoningEffort: 'high' }
      });
    pool.execute.mockRejectedValueOnce(new Error('write failed'));
    expect((await disable()).statusCode).not.toBe(200);
    expect(onChanged).toHaveBeenCalledOnce();
    expect((await disable()).statusCode).toBe(200);
    expect(onChanged.mock.calls).toEqual([[true], [false]]);
    expect(database.findCurrentUserSession).toHaveBeenCalledWith('admin-session');
    await app.close();
  });
});
function settingsPool() {
  const execute = vi.fn(async (sql: string) => {
    if (sql.includes('FROM system_settings')) return [[], []];
    return [[], []];
  });
  return { execute };
}

function managedModels(values: readonly Record<string, unknown>[]) {
  return { listManagedForUser: vi.fn(async () => values) };
}

function model(overrides: Record<string, unknown> = {}) {
  return {
    id: 'managed-model',
    enabled: true,
    reasoningEfforts: ['high'],
    defaultReasoningEffort: 'high',
    ...overrides
  };
}

function routeDatabase(raw: unknown, user: { userId: number; username: string; isAdmin: boolean }) {
  const sessions = {
    'admin-session': { ...user, userId: 1, isAdmin: true },
    'member-session': { ...user, userId: 7, isAdmin: false }
  };
  return {
    raw,
    findCurrentUserSession: vi.fn((sessionId: string) => {
      const current = sessions[sessionId as keyof typeof sessions];
      return current === undefined
        ? undefined
        : {
            ...current,
            sessionHash: `${sessionId}-hash`,
            mustChangePassword: false,
            csrfTokenHash: hashOpaque(csrfToken)
          };
    })
  };
}

function databaseError() {
  return (reply: FastifyReply, error: unknown): FastifyReply =>
    reply.code(400).send({ error: { code: error instanceof Error ? error.message : 'ERROR' } });
}

function memberHeaders() {
  return {
    cookie: 'mar_user_session=member-session',
    origin: publicOrigin,
    'x-csrf-token': csrfToken
  };
}

function adminHeaders() {
  return {
    cookie: 'mar_user_session=admin-session',
    origin: publicOrigin,
    'x-csrf-token': csrfToken
  };
}

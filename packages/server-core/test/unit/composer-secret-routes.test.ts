import Fastify from 'fastify';
import { it, expect, vi } from 'vitest';
import { SESSION_COOKIE_NAME } from '../../src/auth.js';
import { hashOpaque } from '../../src/session-token.js';
import { registerTerminalRoutes } from '../../src/terminal-routes.js';
import { registerComposerSecretRoutes } from '../../src/composer-secret-routes.js';
import { databaseError } from '../../src/domain-errors.js';

it('projects only authorized names and scopes and a non-revealing creation receipt', async () => {
  const app = Fastify();
  const item = {
    name: 'TMPKEY_0011223344556677',
    temporaryId: '878642b7-170f-4b96-85a8-80ed3f7f53d3',
    expiresAt: Date.now() + 86400000
  } as const;
  let active = false;
  const remove = vi.fn(async () => {
    active = false;
  });
  registerComposerSecretRoutes({
    app,
    databaseError,
    publicOrigin: undefined,
    database: {
      findCurrentUserSession: () => ({
        userId: 1,
        username: 'test',
        sessionHash: 'session',
        isAdmin: false,
        mustChangePassword: false,
        csrfTokenHash: hashOpaque('csrf')
      })
    },
    authorizeChat: async (_, __, id) => id === 'chat',
    resolver: {
      composerSecrets: {
        remove,
        create: async (_, __, base, draft) => {
          if (Object.hasOwn(base, draft.name ?? '')) throw new Error('SECRET_ALREADY_EXISTS');
          active = true;
          return item;
        },
        list: async (_, target, base) => [
          ...(active && 'workspaceId' in target ? [item] : []),
          ...Object.keys(base)
            .sort()
            .map((name) => ({ name, scope: base[name] }))
        ]
      },
      resolveComposerScopes: async (_, workspace) => {
        if (!workspace) return { PERSONAL: 'PERSONAL' } as const;
        if (workspace.workspaceId !== 'workspace') throw new Error('WORKSPACE_FORBIDDEN');
        return {
          ORG: 'ORGANIZATION',
          NODE: 'NODE',
          WORK: 'WORKSPACE',
          PERSONAL: 'PERSONAL'
        } as const;
      }
    }
  });
  const submit = (target: object, create?: object, csrf = 'csrf') =>
    app.inject({
      method: 'POST',
      url: '/api/composer-secrets',
      headers: { cookie: SESSION_COOKIE_NAME + '=session', 'x-csrf-token': csrf },
      payload: { target, create }
    });
  try {
    const work = { nodeId: 'n', workspaceId: 'workspace' },
      chat = { nodeId: 'n', conversationId: 'chat' };
    expect((await submit(work, undefined, 'wrong')).statusCode).toBe(403);
    expect((await submit({ ...work, workspaceId: 'other' })).statusCode).toBe(403);
    expect((await submit({ ...chat, conversationId: 'other' })).statusCode).toBe(404);
    const available = [
      { name: 'NODE', scope: 'NODE' },
      { name: 'ORG', scope: 'ORGANIZATION' },
      { name: 'PERSONAL', scope: 'PERSONAL' },
      { name: 'WORK', scope: 'WORKSPACE' }
    ];
    expect((await submit(work)).json()).toEqual(available);
    const created = await submit(work, { value: 'fixture-only' });
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain('fixture-only');
    expect((await submit(work)).json()).toEqual([created.json(), ...available]);
    expect((await submit(chat)).json()).toEqual([{ name: 'PERSONAL', scope: 'PERSONAL' }]);
    expect((await submit(chat, { name: 'PERSONAL', value: 'fixture-only' })).statusCode).toBe(409);
    const response = await app.inject({
      method: 'POST',
      url: '/api/composer-secrets',
      headers: { cookie: SESSION_COOKIE_NAME + '=session', 'x-csrf-token': 'csrf' },
      payload: { target: work, remove: item.temporaryId }
    });
    expect(response.statusCode).toBe(200);
    expect(remove).toHaveBeenCalledWith(1, work, item.temporaryId);
    expect((await submit(work)).json()).toEqual(available);
  } finally {
    await app.close();
  }
});

it('opens new workspace terminals with current leases, not node-only terminals', async () => {
  const app = Fastify();
  const requestNode = vi.fn().mockResolvedValue({ terminal: { id: 'test' } });
  const leases = vi.fn().mockResolvedValueOnce({ TEMP: 'fixture-only' }).mockResolvedValueOnce({});
  const resolve = vi.fn(async () => ({ BASE: 'yes' }));
  registerTerminalRoutes({
    app,
    databaseError,
    publicOrigin: undefined,
    database: {
      findCurrentUserSession: () => ({
        userId: 1,
        username: 'test',
        sessionHash: 's',
        isAdmin: false,
        mustChangePassword: false,
        csrfTokenHash: hashOpaque('csrf')
      })
    },
    secrets: { resolve, composerSecrets: { resolve: leases } },
    nodeControl: { requestNode, createTerminalTicket: vi.fn(), closeTerminal: vi.fn() }
  });
  try {
    for (const workspaceId of ['workspace', undefined, 'workspace']) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/terminals',
        headers: { cookie: SESSION_COOKIE_NAME + '=session', 'x-csrf-token': 'csrf' },
        payload: { nodeId: 'n', workspaceId }
      });
      expect(response.statusCode).toBe(201);
      expect(response.body).not.toContain('fixture-only');
    }
    expect(resolve).toHaveBeenCalledTimes(3);
    expect(leases).toHaveBeenCalledTimes(2);
    expect(leases).toHaveBeenCalledWith(
      1,
      { nodeId: 'n', workspaceId: 'workspace' },
      { BASE: 'yes' }
    );
    expect(resolve).toHaveBeenNthCalledWith(1, 1, 'n', 'workspace');
    expect(resolve).toHaveBeenNthCalledWith(2, 1, 'n', undefined);
    const base = { BASE: 'yes', MAR_USERNAME: 'test' };
    expect(requestNode.mock.calls.map((call) => call[2].secretEnvironment)).toEqual([
      { ...base, TEMP: 'fixture-only' },
      base,
      base
    ]);
  } finally {
    await app.close();
  }
});

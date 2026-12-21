import Fastify from 'fastify';
import { it, expect } from 'vitest';
import { SESSION_COOKIE_NAME } from '../../src/auth.js';
import { hashOpaque } from '../../src/session-token.js';
import { ComposerSecrets } from '../../src/composer-secrets.js';
import { registerComposerSecretRoutes } from '../../src/composer-secret-routes.js';
import { databaseError } from '../../src/domain-errors.js';

it('projects only authorized names and a non-revealing creation receipt', async () => {
  const app = Fastify();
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
      composerSecrets: new ComposerSecrets(),
      resolvePersonal: async () => ({ PERSONAL: 'private' }),
      resolve: async (_, __, workspaceId) => {
        if (workspaceId !== 'workspace') throw new Error('WORKSPACE_FORBIDDEN');
        return { ORG: 'private', NODE: 'private', WORK: 'private', PERSONAL: 'private' };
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
    const available = ['NODE', 'ORG', 'PERSONAL', 'WORK'].map((name) => ({ name }));
    expect((await submit(work)).json()).toEqual(available);
    const created = await submit(work, { value: 'fixture-only' });
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain('fixture-only');
    expect((await submit(work)).json()).toEqual([created.json(), ...available]);
    expect((await submit(chat)).json()).toEqual([{ name: 'PERSONAL' }]);
    expect((await submit(chat, { name: 'PERSONAL', value: 'fixture-only' })).statusCode).toBe(409);
  } finally {
    await app.close();
  }
});

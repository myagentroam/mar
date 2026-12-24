import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { SESSION_COOKIE_NAME } from '../../src/auth.js';
import { hashOpaque } from '../../src/session-token.js';
import { registerWorkbenchOperator } from '../../src/workbench-operator.js';

it.each([
  'newer request',
  'transport replaced',
  'session removed',
  'node offline',
  'route isolation',
  'refresh overlap',
  'refresh while checking',
  'same route retry'
])('scopes operator registration: %s', async (reason) => {
  const app = Fastify();
  const target = { nodeId: 'node', conversationId: 'chat' };
  const check = Promise.withResolvers<boolean>();
  const started = Promise.withResolvers<void>();
  const authorize = vi
    .fn(async () => true)
    .mockImplementationOnce(() => {
      started.resolve();
      return check.promise;
    });
  let closePage!: (id: string) => void;
  const send = vi.fn<(node: string, type: string, data: unknown) => boolean>(() => true);
  const deliver = vi.fn(async () => 'delivered' as const);
  const api = registerWorkbenchOperator(app, {
    routeKey: Buffer.alloc(32),
    publicOrigin: 'http://localhost',
    database: {
      findCurrentUserSession: () => ({
        userId: 1,
        username: 'test',
        isAdmin: false,
        mustChangePassword: false,
        sessionHash: hashOpaque('session'),
        csrfTokenHash: hashOpaque('csrf')
      })
    },
    pages: {
      ownsActiveConnection: () => true,
      onPageClosed: (fn) => {
        closePage = fn;
        return () => true;
      },
      sendDirectConnection: deliver
    },
    send,
    authorize
  });
  const bind = async (fields: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/workbench/operator',
      headers: {
        origin: 'http://localhost',
        cookie: SESSION_COOKIE_NAME + '=session',
        'x-csrf-token': 'csrf'
      },
      payload: { target, connectionId: 'page', ...fields }
    });
  try {
    if (reason === 'refresh overlap' || reason === 'same route retry') {
      check.resolve(true);
      const terminalId = randomUUID(),
        decisionId = randomUUID();
      const first = await bind({ terminalId, decisionId });
      const id = first.json().bindingId;
      const destination = reason === 'refresh overlap' ? 'new-page' : 'page';
      expect(
        (await bind({ terminalId: randomUUID(), decisionId, connectionId: 'other' })).statusCode
      ).toBe(409);
      const current = await bind({ terminalId, decisionId, connectionId: destination });
      expect(current.statusCode).toBe(200);
      expect(current.json().bindingId).not.toBe(id);
      expect(api.owns(id, 'page')).toBe(false);
      if (destination !== 'page') closePage('page');
      expect(api.owns(current.json().bindingId, destination)).toBe(true);
      expect(send.mock.calls[1]?.[2]).toMatchObject({ reason: 'disconnected' });
      expect(deliver).toHaveBeenCalledWith('page', {
        type: 'operator.stop',
        bindingId: id,
        reason: 'replaced'
      });
      return;
    }
    if (reason === 'refresh while checking') {
      const terminalId = randomUUID();
      const old = bind({ terminalId });
      await started.promise;
      const next = await bind({ terminalId, connectionId: 'new-page' });
      check.resolve(true);
      expect((await old).statusCode).not.toBe(200);
      expect(api.owns(next.json().bindingId, 'new-page')).toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
      return;
    }
    if (reason === 'route isolation') {
      check.resolve(true);
      const terminalId = randomUUID(),
        decisionId = randomUUID();
      const route = async (overrides: Record<string, unknown> = {}) => {
        closePage('page');
        const result = await bind({ terminalId, decisionId, ...overrides });
        expect(result.statusCode).toBe(200);
        const [, type, data] = send.mock.lastCall!;
        const frame = data as { bindingId: string };
        expect(type).toBe('operator.bind');
        expect(frame.bindingId).not.toBe(result.json().bindingId);
        return frame.bindingId;
      };
      const original = await route();
      expect(await route()).toBe(original);
      expect(await route({ terminalId: randomUUID() })).not.toBe(original);
      expect(await route({ decisionId: randomUUID() })).not.toBe(original);
      expect(await route({ target: { ...target, conversationId: 'other' } })).not.toBe(original);
      return;
    }
    const old = bind();
    await started.promise;
    const next = reason === 'newer request' ? await bind() : undefined;
    if (reason === 'transport replaced') closePage('page');
    if (reason === 'session removed') api.removed(target);
    if (reason === 'node offline') api.disconnect('node');
    check.resolve(true);
    const response = await old;
    expect(response.statusCode).not.toBe(200);
    if (next) {
      expect(next.statusCode).toBe(200);
      expect(api.owns(next.json().bindingId, 'page')).toBe(true);
    }
    expect(send).toHaveBeenCalledTimes(next ? 1 : 0);
  } finally {
    check.resolve(false);
    await app.close();
  }
});

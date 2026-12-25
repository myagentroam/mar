import type { Pool } from 'mysql2/promise';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from '../../ee/server/node_modules/fastify/fastify.js';
import { describe, expect, it, vi } from 'vitest';
import { openServerDatabase, SQLITE_TEST_PASSWORD } from '../../ee/server/src/database.js';
import { registerAuthRoutes } from '../../ee/server/src/route/auth-routes.js';
import { hashOpaque } from '../../packages/server-core/src/session-token.js';
import { deliverInitialAdminPassword } from '../../ee/server/src/composition/initial-admin-password.js';
import { readInitialAdminPassword } from '../support/initial-admin-password.js';
import { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';

function transactionalDatabase() {
  const connection = {
    beginTransaction: vi.fn(async () => undefined),
    execute: vi.fn(async (sql: string) => {
      expect(sql).toEqual(expect.any(String));
      if (sql.startsWith('SELECT id FROM users WHERE id=1')) return [[{ id: 1 }], []];
      if (sql.startsWith('SELECT session_hash')) return [[], []];
      return [{ affectedRows: 1 }, []];
    }),
    commit: vi.fn(async () => undefined),
    rollback: vi.fn(async () => undefined),
    release: vi.fn()
  };
  const database = new MysqlServerDatabase(
    { getConnection: async () => connection } as unknown as Pool,
    () => 1_000
  );
  return { database, connection };
}

describe('authentication persistence composition', () => {
  it('restricts the bootstrap file to the owner and refuses to replace it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'admin-handoff-'));
    try {
      await deliverInitialAdminPassword(directory, 'first-test-value');
      await expect(
        deliverInitialAdminPassword(directory, 'second-test-value')
      ).rejects.toMatchObject({ code: 'EEXIST' });
      expect(readInitialAdminPassword(directory)).toBe('first-test-value');
      if (process.platform !== 'win32') {
        expect((await stat(join(directory, 'initial-admin-password'))).mode & 0o777).toBe(0o600);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['reset-user', 'reset-admin', 'delete-user'] as const)(
    'invalidates the shared projection after enterprise %s commits',
    async (operation) => {
      const { database, connection } = transactionalDatabase();
      const session = {
        id: 7,
        username: 'fixture',
        role: 'MEMBER',
        is_fixed_admin: false,
        must_change_password: false,
        session_hash: hashOpaque('fixture-cookie'),
        csrf_token_hash: hashOpaque('fixture-csrf'),
        created_at: 1_000,
        expires_at: 10_000
      };
      Object.assign(database.raw, { execute: vi.fn(async () => [[session], []]) });
      await database.initialize();
      expect(database.findCurrentUserSession('fixture-cookie')?.userId).toBe(7);
      connection.commit.mockClear();
      connection.execute.mockImplementation(async (sql: string) => {
        if (sql.startsWith('SELECT id FROM users')) return [[{ id: 7 }], []] as never;
        if (sql.startsWith('SELECT session_hash')) return [[session], []] as never;
        if (sql.startsWith('SELECT setting_value'))
          return [[{ setting_value: { version: 3, credentials: [] } }], []] as never;
        if (sql.startsWith('SELECT u.id,u.username'))
          return [[{ ...session, enabled: 0, access_invalid_before: 1000 }], []] as never;
        if (sql.startsWith('SELECT username')) return [[session], []] as never;
        if (sql.startsWith('SELECT id FROM workspace_automations')) return [[], []] as never;
        if (sql.startsWith('SELECT id FROM nodes')) return [[], []] as never;
        return [{ affectedRows: 1 }, []];
      });
      vi.spyOn(database, 'auditWithConnection').mockResolvedValue();
      if (operation === 'reset-user') await database.resetUserPassword(7, 'fixture-password');
      else if (operation === 'reset-admin') await database.resetPassword('fixture-password');
      else {
        const confirmation = await database.userDeletionSummary(7);
        connection.commit.mockClear();
        await database.deleteUser(7, undefined, confirmation);
      }
      expect(connection.commit).toHaveBeenCalledOnce();
      expect(database.findCurrentUserSession('fixture-cookie')).toBeUndefined();
    }
  );

  it('invalidates only revoked login scopes in terminal and Workbench', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'core-auth-adapter-'));
    const database = openServerDatabase(join(directory, 'server.sqlite'), { now: () => 1_000 });
    const app = Fastify();
    const nodeControl = {
      invalidateLoginSession: vi.fn(),
      closeUserSessions: vi.fn()
    };
    try {
      registerAuthRoutes({
        app,
        store: database,
        audit: { record: (event) => database.audit(event) },
        nodeControl,
        now: () => 1_000,
        loginRate: new Map(),
        secureCookies: false,
        publicOrigin: undefined
      });
      const login = () =>
        app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { username: 'admin', password: SQLITE_TEST_PASSWORD }
        });
      const first = await login();
      expect(first.statusCode).toBe(200);
      const firstToken = String(first.headers['set-cookie']).split(';')[0]!.split('=')[1]!;
      const userId = database.findCurrentUserSession(firstToken)?.userId;
      expect(first.json().userId).toBe(userId);
      expect(userId).toEqual(expect.any(Number));
      const me = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: `mar_user_session=${firstToken}` }
      });
      expect(me.json().userId).toBe(userId);
      // Equal timestamps use the existing database tie-break; assert the actual evicted hash.
      const issued = [hashOpaque(firstToken)];
      for (let index = 0; index < 5; index++) {
        const session = await login();
        expect(session.statusCode).toBe(200);
        issued.push(
          hashOpaque(String(session.headers['set-cookie']).split(';')[0]!.split('=')[1]!)
        );
      }
      expect(nodeControl.invalidateLoginSession).toHaveBeenCalledOnce();
      expect(nodeControl.invalidateLoginSession.mock.calls[0]![0]).not.toBe(firstToken);
      expect(nodeControl.invalidateLoginSession.mock.calls[0]![0]).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      const latest = await login();
      issued.push(hashOpaque(String(latest.headers['set-cookie']).split(';')[0]!.split('=')[1]!));
      const evicted = new Set(nodeControl.invalidateLoginSession.mock.calls.flat());
      const active = issued.filter((hash) => !evicted.has(hash));
      expect(active).toHaveLength(5);
      nodeControl.invalidateLoginSession.mockClear();
      const changed = await app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: {
          cookie: String(latest.headers['set-cookie']).split(';')[0]!,
          'x-csrf-token': latest.json().csrfToken
        },
        payload: { currentPassword: SQLITE_TEST_PASSWORD, password: SQLITE_TEST_PASSWORD }
      });
      expect(changed.statusCode).toBe(200);
      expect(changed.json().userId).toBe(userId);
      expect(nodeControl.closeUserSessions).not.toHaveBeenCalled();
      expect(nodeControl.invalidateLoginSession.mock.calls.flat().sort()).toEqual(active.sort());
      const cookie = String(changed.headers['set-cookie']).split(';')[0]!;
      const logout = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { cookie, 'x-csrf-token': changed.json().csrfToken }
      });
      expect(logout.statusCode).toBe(204);
      const memberId = database.createUser({
        username: 'account-b',
        email: null,
        nickname: null,
        password: 'account-b-password'
      });
      const member = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'account-b', password: 'account-b-password' }
      });
      expect(member.statusCode).toBe(200);
      expect(member.json().userId).toBe(memberId);
      expect(memberId).not.toBe(userId);
      const memberMe = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: String(member.headers['set-cookie']).split(';')[0]! }
      });
      expect(memberMe.json().userId).toBe(memberId);
      expect(nodeControl.invalidateLoginSession).toHaveBeenLastCalledWith(
        hashOpaque(cookie.split('=')[1]!)
      );
    } finally {
      await app.close();
      database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('hands password-change audit off only after the business transaction commits', async () => {
    const { database, connection } = transactionalDatabase();
    const audit = vi.spyOn(database, 'audit').mockResolvedValue();
    await database.changePassword(7, 'new-test-password', 'password_changed', '127.0.0.1');
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'password_changed',
        actorUserId: 7,
        ipAddress: '127.0.0.1'
      })
    );
    expect(audit.mock.invocationCallOrder[0]).toBeGreaterThan(
      connection.commit.mock.invocationCallOrder[0]!
    );
    expect(connection.rollback).not.toHaveBeenCalled();
    expect(connection.release).toHaveBeenCalledOnce();
  });

  it('does not dispatch a password-reset audit if the SQLite transaction rolls back', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'auth-reset-rollback-'));
    const database = openServerDatabase(join(directory, 'server.sqlite'));
    try {
      const userId = database.createUser({
        username: 'reset-target',
        email: null,
        nickname: null,
        password: 'old-test-password'
      });
      const session = database.createUserSession(userId, {
        ipAddress: '127.0.0.1',
        userAgent: 'reset-rollback-test'
      });
      const audit = vi.spyOn(database, 'audit');
      const exec = database.raw.exec.bind(database.raw);
      const failure = vi.spyOn(database.raw, 'exec').mockImplementation((sql) => {
        if (sql === 'COMMIT') throw new Error('TEST_COMMIT_FAILED');
        exec(sql);
      });
      try {
        expect(() => database.resetUserPassword(userId, 'new-test-password', 1)).toThrow(
          'TEST_COMMIT_FAILED'
        );
      } finally {
        failure.mockRestore();
      }
      expect(audit).not.toHaveBeenCalled();
      expect(database.findCurrentUserSession(session.sessionId)?.userId).toBe(userId);
      expect(database.verifyUserPassword(userId, 'old-test-password')).toBe(true);

      expect(database.resetUserPassword(userId, 'new-test-password', 1)).toEqual([
        hashOpaque(session.sessionId)
      ]);
      expect(database.findCurrentUserSession(session.sessionId)).toBeUndefined();
      expect(audit).toHaveBeenCalledOnce();
    } finally {
      database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not roll back password changes when asynchronous audit writing fails', async () => {
    const { database, connection } = transactionalDatabase();
    vi.spyOn(database, 'audit').mockRejectedValue(new Error('AUDIT_WRITE_FAILED'));
    await expect(
      database.changePassword(7, 'new-test-password', 'password_changed', '127.0.0.1')
    ).resolves.toEqual([]);
    expect(connection.commit).toHaveBeenCalledOnce();
    expect(connection.rollback).not.toHaveBeenCalled();
    expect(connection.release).toHaveBeenCalledOnce();
  });
});

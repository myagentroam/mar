import { verifyPassword } from '../../src/password.js';
import type { Pool } from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import { MysqlAuthenticationStorage } from '../../src/mysql-authentication.js';
import { hashOpaque } from '../../src/session-token.js';

function fixture() {
  const row = {
    id: 1,
    username: 'admin',
    nickname: null as string | null,
    role: 'ADMIN',
    is_fixed_admin: 1,
    must_change_password: 0,
    session_hash: hashOpaque('cookie'),
    csrf_token_hash: hashOpaque('csrf'),
    created_at: 1_000,
    expires_at: 10_000
  };
  const connection = {
    beginTransaction: vi.fn(async () => undefined),
    execute: vi.fn(async (sql: string, _values?: readonly unknown[]): Promise<unknown[]> =>
      sql.startsWith('SELECT') ? [[row], []] : [{ affectedRows: 1 }, []]
    ),
    commit: vi.fn(async () => undefined),
    rollback: vi.fn(async () => undefined),
    release: vi.fn()
  };
  const pool = {
    execute: vi.fn(async (_sql: string, _values?: readonly unknown[]): Promise<unknown[]> => [
      [row],
      []
    ]),
    getConnection: vi.fn(async () => connection)
  };
  const audit = vi.fn(async () => undefined);
  const now = vi.fn(() => 1_000);
  const store = new MysqlAuthenticationStorage(pool as unknown as Pool, {
    now,
    auditPasswordChange: audit,
    acceptsSession: (identity) => identity.isFixedAdmin
  });
  return { store, pool, connection, audit, row, now };
}

describe('shared MySQL authentication storage', () => {
  it('delivers a fresh credential only on insert and persists only its hash', async () => {
    const { store, connection } = fixture();
    connection.execute.mockResolvedValueOnce([[], []]);
    const deliver = vi.fn(async (password: string) => {
      expect(connection.commit).not.toHaveBeenCalled();
      const hash = connection.execute.mock.calls[1]?.[1]?.[0];
      expect(verifyPassword(password, String(hash))).toBe(true);
    });
    await store.initializeAdmin(deliver);
    await store.initializeAdmin(deliver);
    expect(deliver).toHaveBeenCalledOnce();
    expect(connection.execute).toHaveBeenCalledTimes(3);
  });

  it('rolls back a new administrator if the local password cannot be delivered', async () => {
    const { store, connection } = fixture();
    connection.execute.mockResolvedValueOnce([[], []]);
    await expect(
      store.initializeAdmin(async () => {
        throw new Error('EEXIST');
      })
    ).rejects.toThrow('EEXIST');
    expect(connection.rollback).toHaveBeenCalledOnce();
    expect(connection.commit).not.toHaveBeenCalled();
  });

  it('resolves a recipient nickname with an account-name fallback', async () => {
    const { store, pool, row } = fixture();
    pool.execute.mockResolvedValueOnce([[{ ...row, username: 'owner', nickname: ' 张三 ' }], []]);
    expect(await store.userDisplayName(7)).toBe('张三');
    expect(pool.execute).toHaveBeenCalledWith(
      'SELECT username,nickname FROM users WHERE id=?',
      [7]
    );
    pool.execute.mockResolvedValueOnce([[{ ...row, username: 'owner', nickname: ' ' }], []]);
    expect(await store.userDisplayName(7)).toBe('owner');
    pool.execute.mockResolvedValueOnce([[], []]);
    expect(await store.userDisplayName(8)).toBeUndefined();
  });

  it('restores admitted sessions and invalidates only the target user', async () => {
    const { store, pool, row } = fixture();
    await store.reloadSessions();
    expect(store.findCurrentUserSession('cookie')?.userId).toBe(1);
    store.invalidateUserSessions(2);
    expect(store.findCurrentUserSession('cookie')?.userId).toBe(1);
    store.invalidateUserSessions(1);
    expect(store.findCurrentUserSession('cookie')).toBeUndefined();
    pool.execute.mockResolvedValue([[{ ...row, is_fixed_admin: 0 }], []]);
    await store.reloadSessions();
    expect(store.findCurrentUserSession('cookie')).toBeUndefined();
  });

  it('commits password and revocation before handing audit off', async () => {
    const { store, audit, connection, row } = fixture();
    await store.reloadSessions();
    await expect(
      store.changePassword(1, 'fixture-password', 'password_changed', '127.0.0.1')
    ).resolves.toEqual([row.session_hash]);
    expect(audit).toHaveBeenCalledWith(connection, {
      eventType: 'password_changed',
      actorUserId: 1,
      ipAddress: '127.0.0.1'
    });
    expect(audit.mock.invocationCallOrder[0]).toBeGreaterThan(
      connection.commit.mock.invocationCallOrder[0]!
    );
    expect(store.findCurrentUserSession('cookie')).toBeUndefined();
    expect(connection.release).toHaveBeenCalledOnce();
  });

  it('invalidates the projection without rollback when audit writing fails', async () => {
    const { store, audit, connection, row } = fixture();
    await store.reloadSessions();
    audit.mockRejectedValue(new Error('AUDIT_WRITE_FAILED'));
    await expect(
      store.changePassword(1, 'fixture-password', 'password_changed', '127.0.0.1')
    ).resolves.toEqual([row.session_hash]);
    expect(connection.commit).toHaveBeenCalledOnce();
    expect(connection.rollback).not.toHaveBeenCalled();
    expect(store.findCurrentUserSession('cookie')).toBeUndefined();
    expect(connection.release).toHaveBeenCalledOnce();
  });

  it('does not replace restored state with partially loaded data after a read failure', async () => {
    const { store, pool } = fixture();
    await store.reloadSessions();
    pool.execute.mockRejectedValueOnce(new Error('DATABASE_UNAVAILABLE'));
    await expect(store.reloadSessions()).rejects.toThrow('DATABASE_UNAVAILABLE');
    expect(store.findCurrentUserSession('cookie')?.userId).toBe(1);
  });

  it('expires restored sessions without issuing an access-time write', async () => {
    const { store, pool, row } = fixture();
    pool.execute.mockResolvedValue([[{ ...row, expires_at: 1_000 }], []]);
    await store.reloadSessions();
    pool.execute.mockClear();
    expect(store.findCurrentUserSession('cookie')).toBeUndefined();
    expect(pool.execute).not.toHaveBeenCalled();
  });

  it('coalesces activity, persists no later than day 90 and refuses activity at the deadline', async () => {
    const { store, pool, connection, row, now } = fixture();
    const day = 86_400_000;
    now.mockReturnValue(row.created_at + 89 * day);
    const originalExpiry = now() + 30 * 60_000;
    const absoluteExpiry = row.created_at + 90 * day;
    pool.execute.mockResolvedValueOnce([[{ ...row, expires_at: originalExpiry }], []]);
    await store.reloadSessions();
    connection.execute.mockResolvedValueOnce([[{ expires_at: originalExpiry }], []]);
    await expect(
      Promise.all([
        store.renewLoginSession(row.session_hash),
        store.renewLoginSession(row.session_hash)
      ])
    ).resolves.toEqual([true, true]);
    expect(connection.beginTransaction).toHaveBeenCalledOnce();
    expect(connection.execute).toHaveBeenCalledWith(
      expect.stringContaining('revoked_at IS NULL FOR UPDATE'),
      [row.session_hash]
    );
    expect(connection.execute).toHaveBeenCalledWith(expect.stringContaining('SET expires_at=?'), [
      absoluteExpiry,
      row.session_hash
    ]);
    now.mockReturnValue(originalExpiry);
    expect(store.isSessionHashActive(1, row.session_hash)).toBe(true);
    now.mockReturnValue(absoluteExpiry);
    await expect(store.renewLoginSession(row.session_hash)).resolves.toBe(false);
    expect(connection.beginTransaction).toHaveBeenCalledOnce();
  });

  it.each(['revoked', 'expired'] as const)(
    'refuses to renew a login %s while waiting for the row lock',
    async (outcome) => {
      const { store, connection, row, now } = fixture();
      await store.reloadSessions();
      let finish!: (value: unknown[]) => void;
      const lockRequested = new Promise<void>((requested) => {
        connection.execute.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
              requested();
            })
        );
      });
      const renewal = store.renewLoginSession(row.session_hash);
      await lockRequested;
      if (outcome === 'revoked') store.invalidateLoginSessions([row.session_hash]);
      else now.mockReturnValue(row.expires_at);
      finish([[row], []]);
      await expect(renewal).resolves.toBe(false);
      expect(connection.execute).toHaveBeenCalledTimes(1);
      expect(store.isSessionHashActive(1, row.session_hash)).toBe(false);
    }
  );

  it('does not retire a renewed login at its old deadline, but retires it at the new deadline', async () => {
    vi.useFakeTimers();
    try {
      const { store, row, now } = fixture();
      const renewedAt = row.expires_at + 7 * 86_400_000 - 1;
      await store.reloadSessions();
      const expired = vi.fn();
      store.startSessionExpiration(expired);
      now.mockReturnValue(row.expires_at - 1);
      await expect(store.renewLoginSession(row.session_hash)).resolves.toBe(true);
      now.mockReturnValue(row.expires_at);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(expired).not.toHaveBeenCalled();
      now.mockReturnValue(renewedAt);
      await vi.advanceTimersByTimeAsync(renewedAt - row.expires_at);
      expect(expired).toHaveBeenCalledExactlyOnceWith(row.session_hash);
      expect(store.isSessionHashActive(1, row.session_hash)).toBe(false);
      store.stopSessionExpiration();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['commits', 'fails'] as const)(
    'waits at the idle deadline without admitting new requests when renewal %s',
    async (outcome) => {
      vi.useFakeTimers();
      try {
        const { store, connection, row, now } = fixture();
        await store.reloadSessions();
        const expired = vi.fn();
        store.startSessionExpiration(expired);
        const writeFailure = new Error('DATABASE_UNAVAILABLE');
        let finishCommit!: () => void;
        const committing = new Promise<void>((started) => {
          connection.commit.mockImplementationOnce(
            () =>
              new Promise((resolve, reject) => {
                finishCommit = () =>
                  outcome === 'commits' ? resolve(undefined) : reject(writeFailure);
                started();
              })
          );
        });
        now.mockReturnValue(row.expires_at - 1);
        const renewal = store.renewLoginSession(row.session_hash);
        await committing;
        now.mockReturnValue(row.expires_at);
        await vi.advanceTimersByTimeAsync(9_000);
        expect(store.isSessionHashActive(1, row.session_hash)).toBe(false);
        expect(expired).not.toHaveBeenCalled();

        if (outcome === 'fails') {
          const rejected = expect(renewal).rejects.toThrow(writeFailure);
          finishCommit();
          await rejected;
          expect(expired).toHaveBeenCalledExactlyOnceWith(row.session_hash);
          expect(store.isSessionHashActive(1, row.session_hash)).toBe(false);
          return;
        }
        finishCommit();
        await expect(renewal).resolves.toBe(true);
        expect(store.isSessionHashActive(1, row.session_hash)).toBe(true);
        const renewedAt = row.expires_at - 1 + 7 * 86_400_000;
        now.mockReturnValue(renewedAt);
        await vi.advanceTimersByTimeAsync(renewedAt - row.expires_at);
        expect(expired).toHaveBeenCalledExactlyOnceWith(row.session_hash);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('invalidates the projection rather than leaving a rejected access-time write unhandled', async () => {
    const { store, pool } = fixture();
    await store.reloadSessions();
    pool.execute.mockRejectedValueOnce(new Error('DATABASE_UNAVAILABLE'));
    expect(store.findCurrentUserSession('cookie')?.userId).toBe(1);
    await Promise.resolve();
    expect(store.findCurrentUserSession('cookie')).toBeUndefined();
  });
});

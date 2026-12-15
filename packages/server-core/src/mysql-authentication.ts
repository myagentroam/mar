import { emitAuditAfterCommit, commitMysqlAudits, discardMysqlAudits } from './audit.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { LOGIN_SESSION_MAX_AGE_SECONDS } from './auth.js';
import { withMysqlTransaction } from './mysql-reference-store.js';
import { hashPassword, verifyPassword, generateInitialAdminPassword } from './password.js';
import type { CurrentUserSession } from './session.js';
import {
  BROWSER_CACHE_CLEANUP_DEFAULT_DAYS,
  browserSettingsSnapshotSchema,
  type BrowserSettingsSnapshot
} from '@myagentroam/protocol';
import type {
  UserSession,
  UserSessionSummary,
  UserLocale,
  AuthenticationAuditEvent
} from './auth-contracts.js';

export interface MysqlAuthenticationOptions {
  readonly now?: () => number;
  readonly acceptsSession: (identity: {
    readonly userId: number;
    readonly isFixedAdmin: boolean;
  }) => boolean;
  readonly auditPasswordChange: (
    connection: Pick<PoolConnection, 'execute'>,
    event: {
      readonly eventType: 'password_changed';
      readonly actorUserId: number;
      readonly ipAddress?: string;
    }
  ) => Promise<void>;
}

const SESSION_IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_ABSOLUTE_TTL_MS = LOGIN_SESSION_MAX_AGE_SECONDS * 1000;
const SESSION_RENEWAL_INTERVAL_MS = 60_000;
const MAX_ACTIVE_USER_SESSIONS = 5;

interface LoginSessionProjection {
  current: CurrentUserSession;
  readonly absoluteExpiresAt: number;
  expiresAt: number;
  renewal?: Promise<boolean>;
  committingRenewal?: true;
  expirationTimer?: ReturnType<typeof setTimeout>;
}

/** Owns login persistence, its in-process projection, and expiration. The host owns access cleanup. */
export class MysqlAuthenticationStorage {
  private readonly sessionProjection = new Map<string, LoginSessionProjection>();
  private onSessionExpired: ((sessionHash: string) => void) | undefined;
  private readonly now: () => number;
  constructor(
    private readonly raw: Pool,
    private readonly options: MysqlAuthenticationOptions
  ) {
    this.now = options.now ?? Date.now;
  }

  async userDisplayName(userId: number): Promise<string | undefined> {
    const [rows] = await this.raw.execute<RowDataPacket[]>(
      'SELECT username,nickname FROM users WHERE id=?',
      [userId]
    );
    const user = rows[0];
    if (user === undefined) return undefined;
    const nickname = typeof user['nickname'] === 'string' ? user['nickname'].trim() : '';
    return nickname.length > 0 ? nickname : String(user['username']);
  }

  invalidateUserSessions(userId: number): void {
    for (const [hash, projection] of this.sessionProjection)
      if (projection.current.userId === userId) this.dropSession(hash);
  }

  /** Capture only the login identities revoked by the caller's transaction under the user lock. */
  async revokeUserLoginSessions(
    connection: Pick<PoolConnection, 'execute'>,
    userId: number
  ): Promise<readonly string[]> {
    const [sessions] = await connection.execute<RowDataPacket[]>(
      'SELECT session_hash FROM user_sessions WHERE user_id=? AND revoked_at IS NULL FOR UPDATE',
      [userId]
    );
    await connection.execute(
      'UPDATE user_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL',
      [this.now(), userId]
    );
    return sessions.map((row) => String(row['session_hash']));
  }

  invalidateLoginSessions(hashes: readonly string[]): void {
    for (const hash of hashes) this.dropSession(hash);
  }

  startSessionExpiration(onExpired: (sessionHash: string) => void): void {
    this.onSessionExpired = onExpired;
    for (const projection of this.sessionProjection.values()) this.armExpiration(projection);
  }

  stopSessionExpiration(): void {
    this.onSessionExpired = undefined;
    for (const projection of this.sessionProjection.values()) {
      clearTimeout(projection.expirationTimer);
      delete projection.expirationTimer;
    }
  }

  private armExpiration(projection: LoginSessionProjection): void {
    if (!this.onSessionExpired || projection.expirationTimer !== undefined) return;
    // An existing timer can check the renewed deadline when it wakes; no timer churn on activity.
    projection.expirationTimer = setTimeout(
      () => {
        delete projection.expirationTimer;
        if (this.activeSession(projection.current.sessionHash) === projection)
          this.armExpiration(projection);
      },
      Math.max(0, Math.min(SESSION_IDLE_TTL_MS, projection.expiresAt - this.now()))
    );
    projection.expirationTimer.unref();
  }

  private dropSession(sessionHash: string): void {
    const projection = this.sessionProjection.get(sessionHash);
    if (projection) clearTimeout(projection.expirationTimer);
    this.sessionProjection.delete(sessionHash);
  }

  private activeSession(sessionHash: string, now = this.now()): LoginSessionProjection | undefined {
    const projection = this.sessionProjection.get(sessionHash);
    if (!projection || projection.expiresAt > now) return projection;
    // Don't admit new work past the old deadline, but let a validated renewal settle before
    // irreversibly closing existing access. Waiting for the row lock alone does not defer expiry.
    if (!projection.committingRenewal || projection.absoluteExpiresAt <= now)
      this.retireSession(sessionHash);
    return undefined;
  }

  private retireSession(sessionHash: string): void {
    this.dropSession(sessionHash);
    this.onSessionExpired?.(sessionHash);
  }

  /** Publish only for the inserting transaction. A failed local handoff must roll back the row. */
  async initializeAdmin(deliver?: (password: string) => Promise<void>): Promise<void> {
    await withMysqlTransaction(this.raw, async (connection) => {
      const [rows] = await connection.execute<RowDataPacket[]>('SELECT id FROM users WHERE id=1');
      if (rows.length) return;
      const timestamp = this.now();
      const password = generateInitialAdminPassword();
      await connection.execute(
        `INSERT INTO users
         (id, username, password_hash, must_change_password, enabled, is_fixed_admin, created_at, updated_at)
         VALUES (1, 'admin', ?, TRUE, TRUE, TRUE, ?, ?)`,
        [hashPassword(password), timestamp, timestamp]
      );
      await deliver?.(password);
    });
  }

  async locale(userId: number): Promise<UserLocale> {
    return readMysqlUserLocale(this.raw, userId);
  }

  async setLocale(userId: number, locale: UserLocale): Promise<void> {
    await writeMysqlUserLocale(this.raw, userId, locale, this.now);
  }

  async browserUseEnabled(userId: number): Promise<boolean> {
    const [rows] = await this.raw.execute<RowDataPacket[]>(
      'SELECT browser_use_enabled FROM users WHERE id=? AND enabled=TRUE',
      [userId]
    );
    return rows[0]?.['browser_use_enabled'] === 1;
  }

  async setBrowserUseEnabled(userId: number, enabled: boolean): Promise<void> {
    await this.raw.execute(
      'UPDATE users SET browser_use_enabled=?,updated_at=? WHERE id=? AND enabled=TRUE',
      [enabled ? 1 : 0, this.now(), userId]
    );
  }

  async browserSettings(userId: number): Promise<BrowserSettingsSnapshot> {
    const [rows] = await this.raw.execute<RowDataPacket[]>(
      'SELECT browser_settings FROM users WHERE id=? AND enabled=TRUE',
      [userId]
    );
    if (!rows[0]) throw new Error('USER_NOT_FOUND');
    const value: unknown = rows[0]['browser_settings'];
    return value == null
      ? { revision: 0, cacheCleanupDays: BROWSER_CACHE_CLEANUP_DEFAULT_DAYS }
      : browserSettingsSnapshotSchema.parse(typeof value === 'string' ? JSON.parse(value) : value);
  }

  async setBrowserCacheCleanupDays(userId: number, days: number): Promise<void> {
    await this.raw.execute(
      `UPDATE users SET browser_settings=JSON_SET(COALESCE(browser_settings, JSON_OBJECT()),
        '$.cacheCleanupDays', ?, '$.revision',
        COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(browser_settings, '$.revision')) AS UNSIGNED), 0) + 1),
        updated_at=? WHERE id=? AND enabled=TRUE`,
      [days, this.now(), userId]
    );
  }

  async verifyUserPassword(userId: number, password: string): Promise<boolean> {
    const [rows] = await this.raw.execute<RowDataPacket[]>(
      'SELECT password_hash FROM users WHERE id=? AND enabled=TRUE',
      [userId]
    );
    return typeof rows[0]?.['password_hash'] === 'string'
      ? verifyPassword(password, rows[0]['password_hash'])
      : false;
  }

  async createUserSession(
    userId: number,
    metadata: { readonly ipAddress: string; readonly userAgent: string }
  ): Promise<UserSession> {
    const connection = await this.raw.getConnection();
    try {
      await connection.beginTransaction();
      const timestamp = this.now();
      const [identityRows] = await connection.execute<RowDataPacket[]>(
        'SELECT id,is_fixed_admin FROM users WHERE id=? AND enabled=TRUE FOR UPDATE',
        [userId]
      );
      const identity = identityRows[0];
      if (
        !identity ||
        !this.options.acceptsSession({ userId, isFixedAdmin: Boolean(identity['is_fixed_admin']) })
      )
        throw new Error('USER_NOT_FOUND');
      const [activeRows] = await connection.execute<RowDataPacket[]>(
        `SELECT session_hash FROM user_sessions
         WHERE user_id=? AND revoked_at IS NULL AND expires_at>?
         ORDER BY last_accessed_at, created_at, session_hash FOR UPDATE`,
        [userId, timestamp]
      );
      const evicted = activeRows
        .slice(0, Math.max(0, activeRows.length - MAX_ACTIVE_USER_SESSIONS + 1))
        .map((row) => String(row['session_hash']));
      if (evicted.length > 0) {
        await connection.query('UPDATE user_sessions SET revoked_at=? WHERE session_hash IN (?)', [
          timestamp,
          evicted
        ]);
      }
      const sessionId = randomToken();
      const csrfToken = randomToken();
      const expiresAt = timestamp + SESSION_IDLE_TTL_MS;
      await connection.execute(
        `INSERT INTO user_sessions
         (session_hash, public_id, user_id, csrf_token_hash, created_at, last_accessed_at,
          expires_at, ip_address, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          sha256(sessionId),
          randomUUID(),
          userId,
          sha256(csrfToken),
          timestamp,
          timestamp,
          expiresAt,
          metadata.ipAddress,
          metadata.userAgent
        ]
      );
      const sessionHash = sha256(sessionId);
      const [userRows] = await connection.execute<RowDataPacket[]>(
        'SELECT username,role,is_fixed_admin,must_change_password FROM users WHERE id=?',
        [userId]
      );
      const user = userRows[0];
      if (!user) throw new Error('USER_NOT_FOUND');
      await connection.commit();
      commitMysqlAudits(connection);
      this.invalidateLoginSessions(evicted);
      const projection: LoginSessionProjection = {
        expiresAt,
        absoluteExpiresAt: timestamp + SESSION_ABSOLUTE_TTL_MS,
        current: {
          userId,
          username: String(user['username']),
          isAdmin: Boolean(user['is_fixed_admin']) || user['role'] === 'ADMIN',
          sessionHash,
          mustChangePassword: Boolean(user['must_change_password']),
          csrfTokenHash: sha256(csrfToken)
        }
      };
      this.sessionProjection.set(sessionHash, projection);
      this.armExpiration(projection);
      return {
        sessionId,
        csrfToken,
        expiresAt,
        evictedSessionHashes: evicted
      };
    } catch (error) {
      discardMysqlAudits(connection);
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  findCurrentUserSession(sessionId: string): CurrentUserSession | undefined {
    const sessionHash = sha256(sessionId);
    const projection = this.activeSession(sessionHash);
    if (!projection) return undefined;
    void this.raw
      .execute('UPDATE user_sessions SET last_accessed_at=? WHERE session_hash=?', [
        this.now(),
        sessionHash
      ])
      .catch(() => {
        if (this.sessionProjection.get(sessionHash) === projection) this.retireSession(sessionHash);
      });
    return projection.current;
  }

  isSessionHashActive(userId: number, sessionHash: string): boolean {
    const projection = this.activeSession(sessionHash);
    return (
      projection !== undefined &&
      projection.current.userId === userId &&
      !projection.current.mustChangePassword
    );
  }

  async renewLoginSession(sessionHash: string): Promise<boolean> {
    const now = this.now();
    const projection = this.activeSession(sessionHash, now);
    if (!projection || projection.current.mustChangePassword) return false;
    if (projection.renewal) return projection.renewal;
    const expiresAt = Math.min(now + SESSION_IDLE_TTL_MS, projection.absoluteExpiresAt);
    if (
      expiresAt <= projection.expiresAt ||
      (expiresAt < projection.absoluteExpiresAt &&
        expiresAt - projection.expiresAt < SESSION_RENEWAL_INTERVAL_MS)
    )
      return true;
    projection.renewal = this.persistLoginRenewal(projection).finally(() => {
      delete projection.renewal;
      delete projection.committingRenewal;
      if (this.sessionProjection.get(sessionHash) === projection && this.activeSession(sessionHash))
        this.armExpiration(projection);
    });
    return projection.renewal;
  }

  private async persistLoginRenewal(projection: LoginSessionProjection): Promise<boolean> {
    const { sessionHash } = projection.current;
    const expiresAt = await withMysqlTransaction(this.raw, async (connection) => {
      const [rows] = await connection.execute<RowDataPacket[]>(
        'SELECT expires_at FROM user_sessions WHERE session_hash=? AND revoked_at IS NULL FOR UPDATE',
        [sessionHash]
      );
      // Check the current clock after waiting on the row lock, not when the request was queued.
      const now = this.now();
      const persistedExpiry = Number(rows[0]?.['expires_at'] ?? 0);
      if (persistedExpiry <= now || this.activeSession(sessionHash, now) !== projection)
        return undefined;
      const nextExpiry = Math.min(
        Math.max(persistedExpiry, now + SESSION_IDLE_TTL_MS),
        projection.absoluteExpiresAt
      );
      projection.committingRenewal = true;
      if (nextExpiry > persistedExpiry)
        await connection.execute('UPDATE user_sessions SET expires_at=? WHERE session_hash=?', [
          nextExpiry,
          sessionHash
        ]);
      return nextExpiry;
    });
    // An explicit revocation while the transaction settled owns the projection; never restore it.
    if (this.sessionProjection.get(sessionHash) !== projection) return false;
    if (expiresAt === undefined || expiresAt <= this.now()) {
      this.retireSession(sessionHash);
      return false;
    }
    projection.expiresAt = expiresAt;
    return true;
  }

  async listActiveUserSessions(
    userId: number,
    currentSessionId: string
  ): Promise<readonly UserSessionSummary[]> {
    const [rows] = await this.raw.execute<RowDataPacket[]>(
      `SELECT public_id, session_hash, created_at, expires_at, ip_address, user_agent
       FROM user_sessions WHERE user_id=? AND revoked_at IS NULL AND expires_at>?
       ORDER BY last_accessed_at DESC, created_at DESC`,
      [userId, this.now()]
    );
    const currentHash = sha256(currentSessionId);
    return rows.map((row) => ({
      id: String(row['public_id']),
      createdAt: Number(row['created_at']),
      expiresAt: Number(row['expires_at']),
      ipAddress: String(row['ip_address']),
      userAgent: String(row['user_agent']),
      current: row['session_hash'] === currentHash
    }));
  }

  async revokeSession(sessionId: string): Promise<void> {
    const sessionHash = sha256(sessionId);
    this.dropSession(sessionHash);
    await this.raw.execute(
      'UPDATE user_sessions SET revoked_at=? WHERE session_hash=? AND revoked_at IS NULL',
      [this.now(), sessionHash]
    );
  }

  async revokeUserSessionByPublicId(userId: number, publicId: string): Promise<string | undefined> {
    const [rows] = await this.raw.execute<RowDataPacket[]>(
      'SELECT session_hash FROM user_sessions WHERE user_id=? AND public_id=? AND revoked_at IS NULL',
      [userId, publicId]
    );
    const hash = rows[0]?.['session_hash'];
    if (typeof hash !== 'string') return undefined;
    this.dropSession(hash);
    await this.raw.execute('UPDATE user_sessions SET revoked_at=? WHERE session_hash=?', [
      this.now(),
      hash
    ]);
    return hash;
  }

  async rotateCsrfToken(sessionId: string): Promise<string | undefined> {
    const token = randomToken();
    const [result] = await this.raw.execute<ResultSetHeader>(
      `UPDATE user_sessions SET csrf_token_hash=?
       WHERE session_hash=? AND revoked_at IS NULL AND expires_at>?`,
      [sha256(token), sha256(sessionId), this.now()]
    );
    if (result.affectedRows !== 1) return undefined;
    const hash = sha256(sessionId);
    const projection = this.sessionProjection.get(hash);
    if (projection) projection.current = { ...projection.current, csrfTokenHash: sha256(token) };
    return token;
  }

  async changePassword(
    userId: number,
    password: string,
    eventType: 'password_changed' = 'password_changed',
    ipAddress?: string
  ): Promise<readonly string[]> {
    const connection = await this.raw.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(
        'UPDATE users SET password_hash=?, must_change_password=FALSE, updated_at=? WHERE id=?',
        [hashPassword(password), this.now(), userId]
      );
      const hashes = await this.revokeUserLoginSessions(connection, userId);
      const event = {
        eventType,
        actorUserId: userId,
        ...(ipAddress === undefined ? {} : { ipAddress })
      } as const;
      emitAuditAfterCommit(
        { audit: () => this.options.auditPasswordChange(connection, event) },
        connection,
        event
      );
      await connection.commit();
      commitMysqlAudits(connection);
      this.invalidateLoginSessions(hashes);
      return hashes;
    } catch (error) {
      discardMysqlAudits(connection);
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async reloadSessions(): Promise<void> {
    const [rows] = await this.raw.execute<RowDataPacket[]>(
      `SELECT s.session_hash,s.csrf_token_hash,s.created_at,s.expires_at,u.id,u.username,u.role,u.is_fixed_admin,u.must_change_password
       FROM user_sessions s JOIN users u ON u.id=s.user_id
       WHERE s.revoked_at IS NULL AND s.expires_at>? AND u.enabled=TRUE`,
      [this.now()]
    );
    for (const hash of this.sessionProjection.keys()) this.dropSession(hash);
    for (const row of rows) {
      if (
        !this.options.acceptsSession({
          userId: Number(row['id']),
          isFixedAdmin: Boolean(row['is_fixed_admin'])
        })
      )
        continue;
      const sessionHash = String(row['session_hash']);
      const absoluteExpiresAt = Number(row['created_at']) + SESSION_ABSOLUTE_TTL_MS;
      const projection: LoginSessionProjection = {
        absoluteExpiresAt,
        expiresAt: Math.min(Number(row['expires_at']), absoluteExpiresAt),
        current: {
          userId: Number(row['id']),
          username: String(row['username']),
          isAdmin: Boolean(row['is_fixed_admin']) || row['role'] === 'ADMIN',
          sessionHash,
          mustChangePassword: Boolean(row['must_change_password']),
          csrfTokenHash: String(row['csrf_token_hash'])
        }
      };
      this.sessionProjection.set(sessionHash, projection);
      this.armExpiration(projection);
    }
  }
}
function randomToken(): string {
  return randomBytes(32).toString('base64url');
}
function sha256(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

export async function readMysqlUserLocale(
  connection: Pick<PoolConnection, 'execute'>,
  userId: number
): Promise<UserLocale> {
  const [rows] = await connection.execute<RowDataPacket[]>('SELECT locale FROM users WHERE id=?', [
    userId
  ]);
  return rows[0]?.['locale'] === 'en-US' ? 'en-US' : 'zh-CN';
}

export async function writeMysqlUserLocale(
  connection: Pick<PoolConnection, 'execute'>,
  userId: number,
  locale: UserLocale,
  now: () => number = Date.now
): Promise<void> {
  await connection.execute('UPDATE users SET locale=?,updated_at=? WHERE id=?', [
    locale,
    now(),
    userId
  ]);
}

/** Authentication-only audit: never accepts credentials or arbitrary metadata. */
export async function recordMysqlAuthenticationAudit(
  connection: Pick<PoolConnection, 'execute'>,
  event: Omit<AuthenticationAuditEvent, 'ipAddress'> & { readonly ipAddress?: string },
  now: () => number = Date.now
): Promise<void> {
  await connection.execute(
    `INSERT INTO audit_events
     (id,event_type,occurred_at,result,actor_user_id,actor_username,authentication_method,actor_ip)
     VALUES (?,?,?,?,?,(SELECT username FROM users WHERE id=?),?,?)`,
    [
      randomUUID(),
      event.eventType,
      now(),
      event.eventType === 'login_failed' || event.eventType === 'login_rate_limited'
        ? 'FAILED'
        : 'SUCCESS',
      event.actorUserId ?? null,
      event.actorUserId ?? null,
      'PASSWORD',
      event.ipAddress ?? null
    ]
  );
}

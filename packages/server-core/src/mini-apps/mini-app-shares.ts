import { miniAppApiRevision } from '@myagentroam/protocol';
import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { isRateLimited, registerFailedLogin, type LoginRateRecord } from '../login-rate.js';
import { UserFieldCipher } from '../user-field-cipher.js';
import { withMysqlTransaction } from '../mysql-reference-store.js';
import {
  type MiniAppAccess,
  miniAppPointers,
  MiniAppSnapshotConflict,
  readMiniAppManifest
} from './mini-app-access.js';
export const miniAppShareSchema = {
  mini_app_shares: `CREATE TABLE \`mini_app_shares\` (
  \`id\` char(36) NOT NULL,
  \`app_id\` char(36) NOT NULL,
  \`user_id\` bigint unsigned NOT NULL,
  \`passcode\` varbinary(64) NOT NULL,
  \`expires_at\` bigint NOT NULL,
  PRIMARY KEY (\`id\`),
  KEY \`mini_app_share_owner\` (\`user_id\`,\`app_id\`),
  KEY \`mini_app_share_expiry\` (\`expires_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`
};
interface Share extends RowDataPacket {
  id: string;
  app_id: string;
  user_id: number;
  expires_at: number;
  passcode: Buffer;
}
/** The password is recoverable only by the sharing account. Visitors receive a
 * runtime, never an account session or a reusable management credential. */
export class MiniAppShares {
  private readonly attempts = new Map<string, LoginRateRecord>();
  private readonly cipher: UserFieldCipher;
  constructor(
    private readonly pool: Pool,
    key: Buffer,
    private readonly now: () => number,
    private readonly access: MiniAppAccess
  ) {
    this.cipher = new UserFieldCipher(key, 'mar:mini-app-shares:v1', 'APP_SHARE');
  }
  async create(user: number, app: string, expected: string, days: number, publicAccess: boolean) {
    return withMysqlTransaction(this.pool, async (db) => {
      const row = await this.access.require(db, user, app, 'share', true);
      if (row.enabled === 0) throw Error('APP_DISABLED');
      if (row.published_id !== expected) throw new MiniAppSnapshotConflict(miniAppPointers(row));
      const { apiRevision, app: main } = await readMiniAppManifest(db, app, expected);
      if (!main) throw Error('APP_ENTRY_UNAVAILABLE');
      if (apiRevision !== miniAppApiRevision) throw Error('ADAPTATION_REQUIRED');
      const id = randomUUID(),
        password = publicAccess ? null : String(randomInt(1000000)).padStart(6, '0'),
        expiresAt = this.now() + days * 86400000;
      await db.execute(
        'INSERT INTO mini_app_shares(id,app_id,user_id,passcode,expires_at) VALUES (?,?,?,?,?)',
        [id, app, user, this.cipher.seal(user, id, password ?? 'public'), expiresAt]
      );
      return { id, password, publicAccess, expiresAt };
    });
  }
  async list(user: number, app: string) {
    await this.access.require(this.pool, user, app, 'share');
    const [rows] = await this.pool.execute<Share[]>(
      'SELECT * FROM mini_app_shares WHERE user_id=? AND app_id=? AND expires_at>? ORDER BY expires_at DESC',
      [user, app, this.now()]
    );
    return rows.map((row) => {
      const access = this.cipher.open(user, row.id, row.passcode);
      return {
        id: row.id,
        publicAccess: access === 'public',
        password: access === 'public' ? null : access,
        expiresAt: Number(row.expires_at)
      };
    });
  }
  async revoke(user: number, app: string, id: string) {
    const [result] = await this.pool.execute<import('mysql2/promise').ResultSetHeader>(
      'DELETE FROM mini_app_shares WHERE id=? AND user_id=? AND app_id=?',
      [id, user, app]
    );
    return result.affectedRows > 0;
  }
  async authenticate(app: string, id: string, password: string | undefined, ip: string) {
    const key = id + ':' + ip;
    const now = this.now();

    const [rows] = await this.pool.execute<Share[]>(
      'SELECT * FROM mini_app_shares WHERE id=? AND app_id=? AND expires_at>?',
      [id, app, now]
    );
    const row = rows[0];
    if (!row) throw Error('APP_SHARE_INVALID');
    const access = this.cipher.open(Number(row.user_id), id, row.passcode);
    if (access !== 'public' && isRateLimited(this.attempts, key, now))
      throw Error('APP_SHARE_RATE_LIMITED');
    if (
      access !== 'public' &&
      (!password ||
        !/^[0-9]{6}$/u.test(password) ||
        !timingSafeEqual(Buffer.from(access), Buffer.from(password)))
    ) {
      registerFailedLogin(this.attempts, key, now);
      throw Error('APP_SHARE_INVALID');
    }
    this.attempts.delete(key);
    return { userId: Number(row.user_id), shareExpiresAt: Number(row.expires_at) };
  }
  async active(id: string) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT 1 FROM mini_app_shares WHERE id=? AND expires_at>?',
      [id, this.now()]
    );
    return rows.length !== 0;
  }
}

import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { MiniAppSettingsRepository } from './mini-app-settings-repository.js';
import { withMysqlTransaction } from '../mysql-reference-store.js';

/** Membership changes and expiry lock the same user before retention rows.
 * A returning member may recover personal data, never old delegated access. */
export function createMiniAppMembership(
  pool: Pool,
  settings: MiniAppSettingsRepository,
  now: () => number
) {
  async function finish(db: PoolConnection, user: number, id: string, expired: boolean) {
    if (expired) {
      await db.execute('DELETE FROM mini_app_data WHERE user_id=? AND app_id=?', [user, id]);
      await db.execute('DELETE FROM mini_app_users WHERE user_id=? AND app_id=?', [user, id]);
    }
    await db.execute('DELETE FROM mini_app_retention WHERE user_id=? AND app_id=?', [user, id]);
  }
  async function move(db: PoolConnection, user: number, from: number, to: number) {
    const at = now();
    const [apps] = await db.execute<RowDataPacket[]>(
      'SELECT id FROM mini_apps WHERE organization_id=? AND deleted_at IS NULL ORDER BY id FOR UPDATE',
      [from]
    );
    for (const { id } of apps) {
      await db.execute('DELETE FROM mini_app_shares WHERE user_id=? AND app_id=?', [user, id]);
      await db.execute('DELETE FROM mini_app_bindings WHERE user_id=? AND app_id=?', [user, id]);
      await settings.clearSecrets(db, user, id);
      await db.execute(
        'INSERT INTO mini_app_retention(user_id,app_id,expires_at) SELECT user_id,app_id,? FROM mini_app_users WHERE user_id=? AND app_id=? ON DUPLICATE KEY UPDATE expires_at=?',
        [at + 30 * 86400000, user, id, at + 30 * 86400000]
      );
    }
    const [records] = await db.execute<RowDataPacket[]>(
      'SELECT r.app_id,r.expires_at FROM mini_app_retention r JOIN mini_apps a ON a.id=r.app_id WHERE r.user_id=? AND a.organization_id=? FOR UPDATE',
      [user, to]
    );
    for (const row of records) await finish(db, user, row.app_id, Number(row.expires_at) <= at);
    return apps.map((row) => String(row.id));
  }
  async function sweep() {
    const at = now();
    await pool.execute('DELETE FROM mini_app_shares WHERE expires_at<=? LIMIT 100', [at]);
    const [rows] = await pool.execute<RowDataPacket[]>(
      'SELECT user_id,app_id FROM mini_app_retention WHERE expires_at<=? ORDER BY expires_at LIMIT 32',
      [at]
    );
    for (const { user_id: user, app_id: id } of rows)
      await withMysqlTransaction(pool, async (db) => {
        await db.execute('SELECT id FROM users WHERE id=? FOR UPDATE', [user]);
        const [due] = await db.execute<RowDataPacket[]>(
          'SELECT 1 FROM mini_app_retention WHERE user_id=? AND app_id=? AND expires_at<=? FOR UPDATE',
          [user, id, at]
        );
        if (due.length) await finish(db, user, id, true);
      });
  }
  return { move, sweep };
}

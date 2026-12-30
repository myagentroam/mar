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
      await db.execute('DELETE FROM mini_app_indexes WHERE user_id=? AND app_id=?', [user, id]);
      await db.execute('DELETE FROM mini_app_collections WHERE user_id=? AND app_id=?', [user, id]);
      await db.execute('DELETE FROM mini_app_records WHERE user_id=? AND app_id=?', [user, id]);
      await db.execute('DELETE FROM mini_app_users WHERE user_id=? AND app_id=?', [user, id]);
    }
    await db.execute('DELETE FROM mini_app_retention WHERE user_id=? AND app_id=?', [user, id]);
  }
  async function reconcile(db: PoolConnection, user: number, lost: string[], gained: string[]) {
    const at = now();
    for (const id of lost) {
      await db.execute('DELETE FROM mini_app_shares WHERE user_id=? AND app_id=?', [user, id]);
      await db.execute('DELETE FROM mini_app_bindings WHERE user_id=? AND app_id=?', [user, id]);
      await settings.clearSecrets(db, user, id);
      await db.execute(
        'INSERT INTO mini_app_retention(user_id,app_id,expires_at) SELECT user_id,app_id,? FROM mini_app_users WHERE user_id=? AND app_id=? ON DUPLICATE KEY UPDATE expires_at=?',
        [at + 30 * 86400000, user, id, at + 30 * 86400000]
      );
    }
    if (!gained.length) return;
    const [records] = await db.query<RowDataPacket[]>(
      'SELECT app_id,expires_at FROM mini_app_retention WHERE user_id=? AND app_id IN (?) FOR UPDATE',
      [user, gained]
    );
    for (const row of records) await finish(db, user, row.app_id, Number(row.expires_at) <= at);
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
  return { reconcile, sweep };
}

// Compare effective entitlements, not publication state. Unpublishing is reversible;
// only losing the last path to an app starts retention and retires delegated access.
export function createMiniAppAccessChanges(
  entitlements: (
    db: PoolConnection,
    users: number[],
    apps: string[]
  ) => Promise<Map<number, Map<string, boolean>>>,
  membership: ReturnType<typeof createMiniAppMembership>,
  membersInSubtree: (
    db: PoolConnection,
    organization: number,
    users: number[]
  ) => Promise<number[]>,
  activeUsers: (appId?: string) => Set<number>,
  notify: (user: number, id: string, loss: 'all' | 'management' | undefined) => void
) {
  return async function prepare(
    db: PoolConnection,
    filter: { user?: number; appId?: string; organization?: number }
  ) {
    const { appId } = filter;
    const [apps] = await db.execute<RowDataPacket[]>(
      `SELECT id FROM mini_apps WHERE organization_id IS NOT NULL AND deleted_at IS NULL${appId ? ' AND id=?' : ''} ORDER BY id`,
      appId ? [appId] : []
    );
    if (!apps.length) return;
    const users = filter.user ? new Set([filter.user]) : activeUsers(appId);
    if (!filter.user) {
      const [stored] = await db.query<RowDataPacket[]>(
        `SELECT user_id FROM mini_app_users WHERE app_id IN (?)
         UNION SELECT user_id FROM mini_app_shares WHERE app_id IN (?)
         UNION SELECT user_id FROM mini_app_bindings WHERE app_id IN (?)
         UNION SELECT user_id FROM mini_app_records WHERE app_id IN (?)
         UNION SELECT user_id FROM mini_app_retention WHERE app_id IN (?)`,
        Array(5).fill(apps.map((a) => a.id))
      );
      for (const row of stored) users.add(Number(row.user_id));
    }
    if (!users.size) return;
    const candidates = filter.organization
      ? await membersInSubtree(db, filter.organization, [...users])
      : [...users];
    if (!candidates.length) return;
    const [actors] = await db.query<RowDataPacket[]>(
      'SELECT id FROM users WHERE id IN (?) ORDER BY id FOR UPDATE',
      [candidates]
    );
    if (!actors.length) return;
    const ids = actors.map((row) => Number(row.id));
    const snapshot = () =>
      entitlements(
        db,
        ids,
        apps.map((row) => row.id)
      );
    const previous = await snapshot();
    return async () => {
      const current = await snapshot();
      const changes: Array<() => void> = [];
      for (const [user, before] of previous) {
        const after = current.get(user)!;
        const lost: string[] = [],
          gained: string[] = [];
        for (const { id } of apps) {
          const prior = before.get(id),
            next = after.get(id);
          if (prior === next) continue;
          if (next === undefined) lost.push(id);
          if (prior === undefined) gained.push(id);
          const loss = next === undefined ? 'all' : prior ? 'management' : undefined;
          changes.push(() => notify(user, id, loss));
        }
        await membership.reconcile(db, user, lost, gained);
      }
      return () => changes.forEach((change) => change());
    };
  };
}
export type MiniAppAccessChanges = ReturnType<typeof createMiniAppAccessChanges>;

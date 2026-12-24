import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { MiniAppRevisionConflict } from './mini-app-access.js';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { withMysqlTransaction, lockMysqlUsers } from '../mysql-reference-store.js';

type Scope = { userId: number; appId: string };
const indicator = z.strictObject({
  text: z.string().max(24).optional(),
  status: z.enum(['neutral', 'info', 'success', 'warning', 'danger', 'error']).optional(),
  title: z.string().max(256).optional()
});
export const miniAppDataKey = z
  .string()
  .min(1)
  .refine((k) => Buffer.byteLength(k) <= 512 && !k.includes('\0') && k.isWellFormed());
export const miniAppListQuery = z.strictObject({
  prefix: z.string().refine((p) => Buffer.byteLength(p) <= 512 && p.isWellFormed()),
  order: z.enum(['asc', 'desc']).default('asc'),
  limit: z.coerce.number().int().positive().max(200).default(50),
  cursor: z.string().max(4096).optional(),
  includeValues: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true')
});
async function current(db: Pool | PoolConnection, scope: Scope, key: string) {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT d.value_json,d.updated_at,COALESCE(d.revision,u.absent_revision) AS revision FROM mini_app_users u LEFT JOIN mini_app_data d ON d.user_id=u.user_id AND d.app_id=u.app_id AND d.data_key=? WHERE u.user_id=? AND u.app_id=?`,
    [Buffer.from(key), scope.userId, scope.appId]
  );
  const row = rows[0];
  const raw = row?.value_json as Buffer | null | undefined;
  return {
    exists: raw != null,
    value: raw ? (JSON.parse(raw.toString()) as unknown) : null,
    revision: Number(row?.revision ?? 0),
    updatedAt: row?.updated_at == null ? null : Number(row.updated_at),
    bytes: raw?.length ?? 0
  };
}
async function lockMiniAppUser(db: PoolConnection, scope: Scope) {
  await lockMysqlUsers(db, [scope.userId]);
  const args = [scope.userId, scope.appId];
  const [app] = await db.execute<RowDataPacket[]>(
    'SELECT id FROM mini_apps WHERE id=? AND deleted_at IS NULL FOR SHARE',
    [scope.appId]
  );
  if (!app.length) throw Error('APP_NOT_FOUND');
  await db.execute(
    'INSERT INTO mini_app_users(user_id,app_id) VALUES(?,?) ON DUPLICATE KEY UPDATE user_id=user_id',
    args
  );
  const [rows] = await db.execute<RowDataPacket[]>(
    'SELECT revision,settings,settings_revision FROM mini_app_users WHERE user_id=? AND app_id=? FOR UPDATE',
    args
  );
  return rows[0]!;
}

/** One revision sequence per effective user and app. SQL NULL is a tombstone;
 * JSON null is stored as four UTF-8 bytes. No write reads outside the lock. */
export class MiniAppDataStore {
  constructor(
    private readonly pool: Pool,
    private readonly now: () => number,
    private readonly notify: (
      scope: Scope,
      change: { type: 'change'; operation: 'set' | 'delete'; key: string; revision: number }
    ) => void
  ) {}
  async get(scope: Scope, key: string) {
    const { exists, value, revision, updatedAt } = await current(this.pool, scope, key);
    return { exists, value, revision, updatedAt };
  }
  async write(scope: Scope, key: string, base: number, change: { value: unknown } | null) {
    if (change && key === '$indicator') indicator.parse(change.value);
    const raw = change ? Buffer.from(JSON.stringify(change.value)) : null;
    if (raw && raw.length > 512 * 1024) throw Error('APP_DATA_LIMIT');
    const result = await withMysqlTransaction(this.pool, async (db) => {
      const owner = await lockMiniAppUser(db, scope);
      const previous = await current(db, scope, key);
      if (previous.revision !== base) throw new MiniAppRevisionConflict(previous.revision);
      if (!raw && !previous.exists)
        return { revision: previous.revision, updatedAt: previous.updatedAt };
      const args = [scope.userId, scope.appId];
      const [usage] = await db.execute<RowDataPacket[]>(
        'SELECT COUNT(value_json) AS active, COUNT(*)-COUNT(value_json) AS dead, COALESCE(SUM(OCTET_LENGTH(value_json)),0) AS total FROM mini_app_data WHERE user_id=? AND app_id=?',
        args
      );
      if (
        raw &&
        ((!previous.exists && Number(usage[0]!.active) >= 10000) ||
          Number(usage[0]!.total) - previous.bytes + raw.length > 32 * 1024 * 1024)
      )
        throw Error('APP_DATA_LIMIT');
      const revision = Number(owner.revision) + 1,
        updatedAt = this.now();
      await db.execute(
        `INSERT INTO mini_app_data(user_id,app_id,data_key,value_json,revision,updated_at) VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE value_json=?,revision=?,updated_at=?`,
        [...args, Buffer.from(key), raw, revision, updatedAt, raw, revision, updatedAt]
      );
      if (!raw && Number(usage[0]!.dead) >= 1023) {
        await db.execute(
          'DELETE FROM mini_app_data WHERE user_id=? AND app_id=? AND value_json IS NULL ORDER BY revision LIMIT 512',
          args
        );
        await db.execute(
          'UPDATE mini_app_users SET revision=?,absent_revision=? WHERE user_id=? AND app_id=?',
          [revision + 1, revision + 1, ...args]
        );
      } else
        await db.execute('UPDATE mini_app_users SET revision=? WHERE user_id=? AND app_id=?', [
          revision,
          ...args
        ]);
      return { revision, updatedAt };
    });
    if (result.revision !== base)
      this.notify(scope, {
        type: 'change',
        operation: change ? 'set' : 'delete',
        key,
        revision: result.revision
      });
    return result;
  }
  async list(scope: Scope, q: z.output<typeof miniAppListQuery>) {
    return withMysqlTransaction(this.pool, async (db) => {
      const { prefix, order, includeValues, limit } = q;
      const context = [scope.userId, scope.appId, prefix, order, includeValues, limit];
      const encode = (key: string) =>
        Buffer.from(JSON.stringify([...context, key])).toString('base64url');
      let after: string | undefined;
      if (q.cursor !== undefined) {
        try {
          after = miniAppDataKey.parse(
            JSON.parse(Buffer.from(q.cursor, 'base64url').toString()).at(-1)
          );
          if (encode(after) !== q.cursor || !after.startsWith(prefix)) throw Error();
        } catch {
          throw Error('APP_REQUEST_INVALID');
        }
      }
      const desc = order === 'desc',
        pattern = Buffer.from(prefix);
      const args = [
        scope.userId,
        scope.appId,
        pattern.length,
        pattern,
        ...(after ? [Buffer.from(after)] : [])
      ];
      const [rows] = await db.execute<RowDataPacket[]>(
        `SELECT data_key,revision,updated_at,OCTET_LENGTH(value_json) AS bytes FROM mini_app_data WHERE user_id=? AND app_id=? AND LEFT(data_key,?)=? AND value_json IS NOT NULL ${after ? `AND data_key ${desc ? '<' : '>'} ?` : ''} ORDER BY data_key ${desc ? 'DESC' : 'ASC'} LIMIT ${limit + 1}`,
        args
      );
      const items = [];
      let total = 4096;
      for (const row of rows) {
        const key = row.data_key.toString() as string;
        const item = { key, revision: Number(row.revision), updatedAt: Number(row.updated_at) };
        total +=
          Buffer.byteLength(JSON.stringify(item)) + 16 + (includeValues ? Number(row.bytes) : 0);
        if (total > 1024 * 1024 || items.length === limit) break;
        items.push(item);
      }
      const nextCursor = items.length < rows.length ? encode(items.at(-1)!.key) : null;
      if (!includeValues || !items.length) return { items, nextCursor };
      const [values] = await db.execute<RowDataPacket[]>(
        `SELECT data_key,value_json,revision,updated_at FROM mini_app_data WHERE user_id=? AND app_id=? AND data_key IN (${items.map(() => '?').join(',')}) AND value_json IS NOT NULL ORDER BY data_key ${desc ? 'DESC' : 'ASC'}`,
        [scope.userId, scope.appId, ...items.map((i) => Buffer.from(i.key))]
      );
      return {
        items: values.map((row) => ({
          key: row.data_key.toString() as string,
          value: JSON.parse(row.value_json.toString()) as unknown,
          revision: Number(row.revision),
          updatedAt: Number(row.updated_at)
        })),
        nextCursor
      };
    });
  }
}

// Both runtime credentials and signed-in extension requests resolve a trusted scope
// before reaching the same key validation, revision checks and change notification.
export function registerMiniAppStoreRoutes(
  app: FastifyInstance,
  path: string,
  store: MiniAppDataStore,
  operation: (request: FastifyRequest, reply: FastifyReply) => Promise<Scope | undefined>
) {
  app.get(path, async (request, reply) => {
    const target = await operation(request, reply);
    if (!target) return;
    const query = z
      .union([z.strictObject({ key: miniAppDataKey }), miniAppListQuery])
      .parse(request.query);
    return 'key' in query ? store.get(target, query.key) : store.list(target, query);
  });
  app.route({
    method: ['PUT', 'DELETE'],
    url: path,
    handler: async (request, reply) => {
      const target = await operation(request, reply);
      if (!target) return;
      const { key } = z.strictObject({ key: miniAppDataKey }).parse(request.query);
      const base = z.number().int().safe().nonnegative();
      if (request.method === 'DELETE') {
        const { ifRevision } = z.strictObject({ ifRevision: base }).parse(request.body);
        return store.write(target, key, ifRevision, null);
      }
      const { ifRevision, value } = z
        .strictObject({ ifRevision: base, value: z.unknown().refine((v) => v !== undefined) })
        .parse(request.body);
      return store.write(target, key, ifRevision, { value });
    }
  });
}

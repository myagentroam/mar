import { indexWrites, defineCollection, queryCollection } from './mini-app-collections.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { MiniAppRevisionConflict } from './mini-app-access.js';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { withMysqlTransaction, lockMysqlUsers } from '../mysql-reference-store.js';

type Scope = { userId: number; appId: string; source?: string; snapshotId?: string };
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
  projection: z.enum(['true', 'false']).optional(),
  includeValues: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true')
});
const limits = { keys: 10000, bytes: 32 * 1024 * 1024 };
const revision = z.number().int().safe().nonnegative();
const precondition = {
  key: miniAppDataKey,
  ifRevision: revision,
  collectionVersion: z.number().int().positive().optional()
};
const mutations = z
  .array(
    z.discriminatedUnion('op', [
      z.strictObject({
        ...precondition,
        op: z.literal('set'),
        ttlSeconds: z.number().int().min(1).max(31536000).optional(),
        fields: z.array(z.string().min(1).max(64)).min(1).max(32).optional(),
        value: z.unknown().refine((v) => v !== undefined)
      }),
      z.strictObject({
        ...precondition,
        op: z.literal('expire'),
        ttlSeconds: z.number().int().min(1).max(31536000)
      }),
      z.strictObject({ ...precondition, op: z.literal('check') }),
      z.strictObject({ ...precondition, op: z.literal('delete') })
    ])
  )
  .min(1)
  .max(50)
  .refine((ops) => new Set(ops.map((o) => o.key)).size === ops.length);
function projected(row: RowDataPacket) {
  return {
    projection: row.projection === null ? null : (JSON.parse(row.projection.toString()) as unknown)
  };
}
async function usageRow(db: Pool | PoolConnection, scope: Scope) {
  const [rows] = await db.execute<RowDataPacket[]>(
    'SELECT active_keys,active_bytes,revision,absent_revision FROM mini_app_users WHERE user_id=? AND app_id=?',
    [scope.userId, scope.appId]
  );
  return rows[0];
}
async function metadata(db: PoolConnection, scope: Scope, keys: string[]) {
  const [rows] = await db.query<RowDataPacket[]>(
    'SELECT data_key,revision,created_revision,updated_at,expires_at,OCTET_LENGTH(value_json) AS bytes FROM mini_app_records WHERE user_id=? AND app_id=? AND data_key IN (?)',
    [scope.userId, scope.appId, keys.map((k) => Buffer.from(k))]
  );
  return new Map(rows.map((row) => [String(row.data_key), row]));
}
async function current(db: Pool | PoolConnection, scope: Scope, key: string, now: number) {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT IF(d.expires_at<=?,NULL,d.value_json) AS value_json,d.expires_at,d.created_revision,d.updated_at,COALESCE(d.revision,u.absent_revision) AS revision FROM mini_app_users u LEFT JOIN mini_app_records d ON d.user_id=u.user_id AND d.app_id=u.app_id AND d.data_key=? WHERE u.user_id=? AND u.app_id=?`,
    [now, Buffer.from(key), scope.userId, scope.appId]
  );
  const row = rows[0];
  const raw = row?.value_json as Buffer | null | undefined;
  return {
    expiresAt: row?.expires_at == null ? null : Number(row.expires_at),
    createdRevision: row?.created_revision == null ? null : Number(row.created_revision),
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
    'SELECT id,published_id FROM mini_apps WHERE id=? AND deleted_at IS NULL FOR SHARE',
    [scope.appId]
  );
  if (!app.length) throw Error('APP_NOT_FOUND');
  await db.execute(
    'INSERT INTO mini_app_users(user_id,app_id) VALUES(?,?) ON DUPLICATE KEY UPDATE user_id=user_id',
    args
  );
  const [rows] = await db.execute<RowDataPacket[]>(
    'SELECT revision,absent_revision,active_keys,active_bytes,dead_keys FROM mini_app_users WHERE user_id=? AND app_id=? FOR UPDATE',
    args
  );
  return Object.assign(rows[0]!, { publishedId: app[0]!.published_id });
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
    const { exists, value, revision, updatedAt, createdRevision, expiresAt } = await current(
      this.pool,
      scope,
      key,
      this.now()
    );
    return {
      exists,
      value,
      revision,
      updatedAt,
      ...(exists && expiresAt != null ? { expiresAt } : {}),
      ...(exists && createdRevision != null ? { createdRevision } : {})
    };
  }
  async write(scope: Scope, key: string, base: number, change: { value: unknown } | null) {
    const op = change
      ? { op: 'set', key, ifRevision: base, value: change.value }
      : { op: 'delete', key, ifRevision: base };
    return (await this.batch(scope, [op]))[0]!;
  }
  async define(scope: Scope, input: unknown) {
    if (scope.source !== 'published' || !scope.snapshotId) throw Error('RESOURCE_ACCESS_DENIED');
    return withMysqlTransaction(this.pool, async (db) => {
      const owner = await lockMiniAppUser(db, scope);
      if (owner.publishedId !== scope.snapshotId) throw Error('APP_NOT_PUBLISHED');
      return defineCollection(db, [scope.userId, scope.appId], input, this.now());
    });
  }
  async query(scope: Scope, input: unknown) {
    return withMysqlTransaction(this.pool, (db) =>
      queryCollection(db, [scope.userId, scope.appId], input, this.now())
    );
  }
  async batch(scope: Scope, ops: unknown) {
    return this.mutate(scope, ops, false);
  }
  private async mutate(scope: Scope, ops: unknown, sweep: boolean) {
    const input = mutations.parse(ops).map((op) => {
      if (op.op === 'expire' && op.key === '$indicator') throw Error('APP_REQUEST_INVALID');
      if (op.op === 'set' && op.key === '$indicator') indicator.parse(op.value);
      const raw = op.op === 'set' ? Buffer.from(JSON.stringify(op.value)) : null;
      if (raw && raw.length > 512 * 1024) throw Error('APP_DATA_LIMIT');
      // Projections are derived only from this revision. Ordinary writes clear them.
      let projection: Buffer | null = null;
      if (op.op === 'set' && op.fields) {
        const value = z.record(z.string(), z.unknown()).parse(op.value);
        projection = Buffer.from(
          JSON.stringify(
            Object.fromEntries(
              op.fields.filter((k) => Object.hasOwn(value, k)).map((k) => [k, value[k]])
            )
          )
        );
        if (projection.length > 2048) throw Error('APP_DATA_LIMIT');
      }
      return { op, raw, projection };
    });
    const changes: { operation: 'set' | 'delete'; key: string; revision: number }[] = [];
    const results = await withMysqlTransaction(this.pool, async (db) => {
      const owner = await lockMiniAppUser(db, scope);
      let revision = Number(owner.revision),
        absent = Number(owner.absent_revision),
        keys = Number(owner.active_keys),
        bytes = Number(owner.active_bytes),
        dead = Number(owner.dead_keys);
      const args = [scope.userId, scope.appId];
      const rows = await metadata(
        db,
        scope,
        input.map((i) => i.op.key)
      );
      const indexed = [];
      const values: (string | number | Buffer | null)[][] = [];
      const results = [];
      for (const item of input) {
        const { op } = item;
        let raw: Buffer | null = item.raw,
          projection = item.projection;
        const old = rows.get(op.key);
        const base = Number(old?.revision ?? absent);
        if (base !== op.ifRevision) throw new MiniAppRevisionConflict(base);
        const exists = old?.bytes != null;
        // Keep the authoritative JSON byte-for-byte. Retention is system metadata,
        // so even an owner at the byte ceiling can move an entry to retention.
        if (op.op === 'expire') {
          if (!exists || old?.expires_at != null) throw new MiniAppRevisionConflict(base);
          const [stored] = await db.execute<RowDataPacket[]>(
            'SELECT value_json,projection FROM mini_app_records WHERE user_id=? AND app_id=? AND data_key=?',
            [...args, Buffer.from(op.key)]
          );
          raw = stored[0]!.value_json as Buffer;
          projection = stored[0]!.projection;
        }
        if (op.op === 'check' || (!raw && !exists)) {
          results.push({ revision: base, updatedAt: old ? Number(old.updated_at) : null });
          continue;
        }
        bytes += (raw?.length ?? 0) - Number(old?.bytes ?? 0);
        keys += Number(!!raw) - Number(exists);
        dead += raw ? (old && !exists ? -1 : 0) : 1;
        const updatedAt = this.now();
        revision++;
        if (raw && old?.expires_at != null && Number(old.expires_at) <= updatedAt)
          throw new MiniAppRevisionConflict(base);
        const expiry =
          (op.op === 'set' || op.op === 'expire') && op.ttlSeconds
            ? updatedAt + op.ttlSeconds * 1000
            : null;
        indexed.push({
          key: Buffer.from(op.key),
          value:
            op.op === 'set' ? op.value : raw ? (JSON.parse(raw.toString()) as unknown) : undefined,
          revision,
          expiry,
          version: op.collectionVersion,
          retention: op.op === 'expire' ? op.ttlSeconds : undefined
        });
        // A new lifetime begins only on creation or recreation, never on an edit.
        const created = raw ? (exists ? old!.created_revision : revision) : null;
        values.push([
          ...args,
          Buffer.from(op.key),
          raw,
          revision,
          updatedAt,
          projection,
          expiry,
          created
        ]);
        results.push({ revision, updatedAt });
        changes.push({ operation: op.op === 'expire' ? 'set' : op.op, key: op.key, revision });
      }
      if (
        (keys > limits.keys && keys > Number(owner.active_keys)) ||
        (bytes > limits.bytes && bytes > Number(owner.active_bytes))
      )
        throw Error('APP_DATA_LIMIT');
      if (indexed.length) await indexWrites(db, [scope.userId, scope.appId], indexed, sweep);
      if (values.length)
        await db.execute(
          `INSERT INTO mini_app_records(user_id,app_id,data_key,value_json,revision,updated_at,projection,expires_at,created_revision) VALUES ${values.map(() => '(?,?,?,?,?,?,?,?,?)').join(',')} AS incoming ON DUPLICATE KEY UPDATE value_json=incoming.value_json,revision=incoming.revision,updated_at=incoming.updated_at,projection=incoming.projection,expires_at=incoming.expires_at,created_revision=incoming.created_revision`,
          values.flat()
        );
      if (changes.length && dead >= 1024) {
        await db.execute(
          'DELETE FROM mini_app_records WHERE user_id=? AND app_id=? AND value_json IS NULL ORDER BY revision LIMIT 512',
          args
        );
        dead -= 512;
        absent = ++revision;
      }
      if (changes.length)
        await db.execute(
          'UPDATE mini_app_users SET revision=?,absent_revision=?,active_keys=?,active_bytes=?,dead_keys=? WHERE user_id=? AND app_id=?',
          [revision, absent, keys, bytes, dead, ...args]
        );
      return results;
    });
    for (const change of changes) this.notify(scope, { type: 'change', ...change });
    return results;
  }
  // Selection never grants deletion: batch rechecks the observed revision under the owner lock.
  async sweep() {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT user_id,app_id,data_key,revision FROM mini_app_records WHERE expires_at<=? ORDER BY expires_at LIMIT 50',
      [this.now()]
    );
    for (const group of Map.groupBy(rows, (r) => r.user_id + ':' + r.app_id).values()) {
      const row = group[0]!;
      try {
        await this.mutate(
          { userId: Number(row.user_id), appId: row.app_id },
          group.map((r) => ({
            op: 'delete',
            key: r.data_key.toString(),
            ifRevision: Number(r.revision)
          })),
          true
        );
      } catch (e) {
        if (!(e instanceof MiniAppRevisionConflict)) throw e;
      }
    }
  }
  async usage(scope: Scope) {
    const row = await usageRow(this.pool, scope);
    return {
      keys: Number(row?.active_keys ?? 0),
      bytes: Number(row?.active_bytes ?? 0),
      revision: Number(row?.revision ?? 0),
      limits
    };
  }
  async getMany(scope: Scope, keys: string[]) {
    return withMysqlTransaction(this.pool, async (db) => {
      const owner = await usageRow(db, scope),
        rows = await metadata(db, scope, keys);
      let size = 4096;
      const page = [];
      for (const key of keys) {
        size += Number(rows.get(key)?.bytes ?? 0) + Buffer.byteLength(JSON.stringify(key)) + 128;
        if (size > 1024 * 1024) break;
        page.push(key);
      }
      const [values] = await db.query<RowDataPacket[]>(
        'SELECT data_key,value_json FROM mini_app_records WHERE user_id=? AND app_id=? AND data_key IN (?) AND value_json IS NOT NULL AND (expires_at IS NULL OR expires_at>?)',
        [scope.userId, scope.appId, page.map((k) => Buffer.from(k)), this.now()]
      );
      const data = new Map(
        values.map((r) => [r.data_key.toString(), JSON.parse(r.value_json.toString()) as unknown])
      );
      return {
        items: page.map((key) => {
          const row = rows.get(key);
          return {
            key,
            exists: data.has(key),
            ...(data.has(key) && row?.expires_at != null
              ? { expiresAt: Number(row.expires_at) }
              : {}),
            value: data.get(key) ?? null,
            revision: Number(row?.revision ?? owner?.absent_revision ?? 0),
            updatedAt: row ? Number(row.updated_at) : null
          };
        }),
        remaining: keys.length - page.length
      };
    });
  }
  async changes(
    scope: Scope,
    q: { since: number; until?: number | undefined; projection?: boolean | undefined }
  ) {
    return withMysqlTransaction(this.pool, async (db) => {
      const owner = await usageRow(db, scope),
        current = Number(owner?.revision ?? 0),
        until = q.until ?? current;
      if (q.since < Number(owner?.absent_revision ?? 0) || until > current || q.since > until)
        return { reset: true, items: [], revision: current };
      const [rows] = await db.execute<RowDataPacket[]>(
        `SELECT data_key,revision,value_json IS NOT NULL AND (expires_at IS NULL OR expires_at>?) AS present${q.projection ? ',projection' : ''} FROM mini_app_records WHERE user_id=? AND app_id=? AND revision>? AND revision<=? ORDER BY revision LIMIT 201`,
        [this.now(), scope.userId, scope.appId, q.since, until]
      );
      const items = [];
      let total = 4096;
      for (const row of rows) {
        if (items.length === 200) break;
        const item = {
          key: String(row.data_key),
          revision: Number(row.revision),
          exists: !!row.present,
          ...(q.projection && row.present ? projected(row) : {})
        };
        total += Buffer.byteLength(JSON.stringify(item)) + 1;
        if (total > 1024 * 1024) break;
        items.push(item);
      }
      return {
        reset: false,
        usage: {
          keys: Number(owner?.active_keys ?? 0),
          bytes: Number(owner?.active_bytes ?? 0),
          limits
        },
        items,
        revision: rows.length > items.length ? items.at(-1)!.revision : until,
        until
      };
    });
  }
  async list(scope: Scope, q: z.output<typeof miniAppListQuery>) {
    return withMysqlTransaction(this.pool, async (db) => {
      const { prefix, order, includeValues, limit } = q;
      const project = q.projection === 'true' && !includeValues;
      const context = [
        scope.userId,
        scope.appId,
        prefix,
        order,
        includeValues,
        limit,
        ...(project ? ['projection'] : [])
      ];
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
        pattern,
        Buffer.concat([pattern, Buffer.from([255])]),
        this.now(),
        ...(after ? [Buffer.from(after)] : [])
      ];
      const [rows] = await db.execute<RowDataPacket[]>(
        `SELECT data_key,revision,updated_at,${project ? 'projection' : includeValues ? 'OCTET_LENGTH(value_json) AS bytes' : '1'} FROM mini_app_records FORCE INDEX (PRIMARY) WHERE user_id=? AND app_id=? AND data_key>=? AND data_key<? AND value_json IS NOT NULL AND (expires_at IS NULL OR expires_at>?) ${after ? `AND data_key ${desc ? '<' : '>'} ?` : ''} ORDER BY data_key ${desc ? 'DESC' : 'ASC'} LIMIT ${limit + 1}`,
        args
      );
      const items = [];
      let total = 4096;
      for (const row of rows) {
        const key = row.data_key.toString() as string;
        const item = {
          key,
          revision: Number(row.revision),
          updatedAt: Number(row.updated_at),
          ...(project ? projected(row) : {})
        };
        total +=
          Buffer.byteLength(JSON.stringify(item)) + 16 + (includeValues ? Number(row.bytes) : 0);
        if (total > 1024 * 1024 || items.length === limit) break;
        items.push(item);
      }
      const nextCursor = items.length < rows.length ? encode(items.at(-1)!.key) : null;
      if (!includeValues || !items.length) return { items, nextCursor };
      const [values] = await db.execute<RowDataPacket[]>(
        `SELECT data_key,value_json,revision,updated_at FROM mini_app_records WHERE user_id=? AND app_id=? AND data_key IN (${items.map(() => '?').join(',')}) AND value_json IS NOT NULL ORDER BY data_key ${desc ? 'DESC' : 'ASC'}`,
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
  app.post(path, { bodyLimit: 1024 * 1024 }, async (request, reply) => {
    const target = await operation(request, reply);
    if (!target) return;
    const { action, input } = z
      .strictObject({
        action: z.enum(['define', 'query', 'batch', 'getMany', 'changes', 'usage']),
        input: z.unknown().optional()
      })
      .parse(request.body);
    switch (action) {
      case 'define':
        return store.define(target, input);
      case 'query':
        return store.query(target, input);
      case 'batch':
        return store.batch(target, input);
      case 'usage':
        return store.usage(target);
      case 'getMany':
        return store.getMany(target, z.array(miniAppDataKey).min(1).max(100).parse(input));
      case 'changes':
        return store.changes(
          target,
          z
            .strictObject({
              since: revision,
              until: revision.optional(),
              projection: z.boolean().optional()
            })
            .parse(input)
        );
    }
  });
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

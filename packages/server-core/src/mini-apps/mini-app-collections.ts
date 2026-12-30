// Derived data only. Mutation and build callers hold the same Store owner lock.
// A checkpoint and all rows through it commit together; later writes update both
// generations, so a crash never requires replaying an unbounded log.
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import {
  bounds,
  collectionQuery,
  definition,
  derive,
  invalid,
  type Definition
} from './mini-app-collection-keys.js';
type Owner = [number, string];
type RecordChange = {
  key: Buffer;
  value: unknown;
  revision: number;
  expiry: number | null;
  version?: number | undefined;
  retention?: number | undefined;
};
async function definitions(db: PoolConnection, owner: Owner) {
  const [rows] = await db.execute<RowDataPacket[]>(
    'SELECT spec,state,checkpoint,started_at FROM mini_app_collections WHERE user_id=? AND app_id=?',
    owner
  );
  return rows.map((r) => ({
    d: JSON.parse(r.spec.toString()) as Definition,
    ready: !!r.state,
    after: r.checkpoint as Buffer | null,
    started: Number(r.started_at)
  }));
}
async function replace(db: PoolConnection, owner: Owner, d: Definition, changes: RecordChange[]) {
  const id = [...owner, d.name, d.version];
  const rows = changes
    .filter((r) => r.value !== undefined)
    .map((r) => {
      const { projection, tuples } = derive(d, r.key, r.value, r.expiry);
      return [...id, r.key, r.revision, projection, r.expiry, ...tuples];
    });
  await db.query(
    'DELETE FROM mini_app_indexes WHERE user_id=? AND app_id=? AND collection_id=? AND generation=? AND data_key IN (?)',
    [...id, changes.map((r) => r.key)]
  );
  if (rows.length) {
    const slots = Object.keys(d.indexes).map((_, i) => 'sort_' + i);
    await db.query(
      `INSERT INTO mini_app_indexes(user_id,app_id,collection_id,generation,data_key,revision,projection,expires_at,${slots.join(',')}) VALUES ?`,
      [rows]
    );
  }
}
export async function indexWrites(
  db: PoolConnection,
  owner: Owner,
  changes: RecordChange[],
  sweep: boolean
) {
  const entries = await definitions(db, owner);
  if (
    changes.some(
      (r) =>
        r.retention !== undefined &&
        !entries.some((e) => e.ready && r.key.toString().startsWith(e.d.prefix))
    )
  )
    invalid();
  for (const { d, ready } of entries) {
    const group = changes.filter((r) => r.key.toString().startsWith(d.prefix));
    if (!group.length) continue;
    if (
      !sweep &&
      d.protectedWrites &&
      (ready || !entries.some((e) => e.ready && e.d.name === d.name)) &&
      group.some((r) => r.version !== d.version)
    )
      throw Error('APP_FORMAT_REQUIRED');
    if (group.some((r) => r.retention !== undefined && r.retention !== d.retentionSeconds))
      invalid();
    await replace(db, owner, d, group);
  }
}
async function removeGeneration(db: PoolConnection, owner: Owner, d: Definition) {
  for (const table of ['mini_app_indexes', 'mini_app_collections'])
    await db.execute(
      `DELETE FROM ${table} WHERE user_id=? AND app_id=? AND collection_id=? AND generation=?`,
      [...owner, d.name, d.version]
    );
}
export async function defineCollection(
  db: PoolConnection,
  owner: Owner,
  input: unknown,
  now: number
) {
  const d = definition(input),
    spec = Buffer.from(JSON.stringify(d));
  const entries = await definitions(db, owner);
  const same = entries.filter((e) => e.d.name === d.name),
    old = same.find((e) => e.ready);
  let pending = same.find((e) => !e.ready);
  const id = [...owner, d.name, d.version];
  if (
    entries.some(
      (e) =>
        e.d.name !== d.name && (e.d.prefix.startsWith(d.prefix) || d.prefix.startsWith(e.d.prefix))
    )
  )
    invalid();
  if (old?.d.version === d.version) {
    if (JSON.stringify(old.d) !== spec.toString()) invalid();
    return { ready: true };
  }
  if (
    old &&
    (old.d.version > d.version ||
      old.d.prefix !== d.prefix ||
      old.d.protectedWrites !== d.protectedWrites)
  )
    invalid();
  // A correction can supersede a failed build without dropping the live generation.
  if (pending && pending.d.version < d.version) {
    if (pending.d.prefix !== d.prefix || pending.d.protectedWrites !== d.protectedWrites) invalid();
    await removeGeneration(db, owner, pending.d);
    pending = undefined;
  }
  if (pending) {
    if (JSON.stringify(pending.d) !== spec.toString()) invalid();
  } else {
    if (
      entries.some((e) => !e.ready && e.d.name !== d.name) ||
      (!old && entries.filter((e) => e.ready).length >= 8)
    )
      invalid();
    if (old && now - old.started < 1000) throw Error('APP_INDEX_PENDING');
    await db.execute(
      'INSERT INTO mini_app_collections(user_id,app_id,collection_id,generation,spec,state,started_at) VALUES(?,?,?,?,?,0,?)',
      [...id, spec, now]
    );
  }
  const lower = Buffer.from(d.prefix),
    upper = Buffer.concat([lower, Buffer.from([255])]);
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT data_key,value_json,revision,expires_at FROM mini_app_records WHERE user_id=? AND app_id=? AND data_key${pending?.after ? '>' : '>='}? AND data_key<? AND value_json IS NOT NULL ORDER BY data_key LIMIT 32`,
    [...owner, pending?.after ?? lower, upper]
  );
  if (rows.length)
    await replace(
      db,
      owner,
      d,
      rows.map((r) => ({
        key: r.data_key,
        value: JSON.parse(r.value_json.toString()) as unknown,
        revision: Number(r.revision),
        expiry: r.expires_at
      }))
    );
  if (rows.length === 32) {
    await db.execute(
      'UPDATE mini_app_collections SET checkpoint=? WHERE user_id=? AND app_id=? AND collection_id=? AND generation=?',
      [rows.at(-1)!.data_key, ...id]
    );
    return { ready: false };
  }
  const [missing] = await db.execute<RowDataPacket[]>(
    `SELECT 1 FROM mini_app_records r LEFT JOIN mini_app_indexes i ON i.user_id=r.user_id AND i.app_id=r.app_id AND i.collection_id=? AND i.generation=? AND i.data_key=r.data_key AND i.revision=r.revision WHERE r.user_id=? AND r.app_id=? AND r.data_key>=? AND r.data_key<? AND r.value_json IS NOT NULL AND i.data_key IS NULL LIMIT 1`,
    [d.name, d.version, ...owner, lower, upper]
  );
  if (missing.length) {
    await db.execute(
      'UPDATE mini_app_collections SET checkpoint=NULL WHERE user_id=? AND app_id=? AND collection_id=? AND generation=?',
      id
    );
    return { ready: false };
  }
  if (old) await removeGeneration(db, owner, old.d);
  await db.execute(
    'UPDATE mini_app_collections SET state=1,checkpoint=NULL WHERE user_id=? AND app_id=? AND collection_id=? AND generation=?',
    id
  );
  return { ready: true };
}
export async function queryCollection(
  db: PoolConnection,
  owner: Owner,
  input: unknown,
  now: number
) {
  const q = collectionQuery.parse(input);
  const entries = (await definitions(db, owner)).filter((e) => e.d.name === q.name);
  if (!entries.length) invalid();
  const entry = entries.find((e) => e.ready);
  if (!entry) throw Error('APP_INDEX_PENDING');
  const d = entry.d;
  const { column, lo, hi, after, resume } = bounds(d, q, owner);
  const desc = q.order === 'desc';
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT data_key,revision,projection,expires_at,${column} AS position FROM mini_app_indexes FORCE INDEX (${column}) WHERE user_id=? AND app_id=? AND collection_id=? AND generation=? AND ${column}>=? AND ${column}<? ${after ? `AND ${column}${desc ? '<' : '>'}?` : ''} AND (expires_at IS NULL OR expires_at>?) ORDER BY ${column} ${desc ? 'DESC' : 'ASC'} LIMIT ${q.limit + 1}`,
    [...owner, d.name, d.version, lo, hi, ...(after ? [after] : []), now]
  );
  const items = [];
  let bytes = 4096;
  for (const r of rows) {
    const item = {
      key: String(r.data_key),
      revision: Number(r.revision),
      projection: JSON.parse(r.projection.toString()) as Record<string, unknown>,
      expiresAt: r.expires_at === null ? null : Number(r.expires_at)
    };
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > 1024 * 1024 || items.length === q.limit) break;
    items.push(item);
  }
  return {
    version: d.version,
    items,
    nextCursor: items.length < rows.length ? resume(rows[items.length - 1]!.position) : null
  };
}

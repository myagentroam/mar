// The codec owns scalar ordering, not SQL. Every component is self-delimiting;
// 0xff is above every valid next component and every UTF-8 key byte.
import { createHash } from 'node:crypto';
import { z } from 'zod';
const name = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,31}$/u);
const text = z.string().refine((s) => s.isWellFormed() && !s.includes('\0'));
const scalar = z.union([text, z.boolean(), z.number().int().safe(), z.null()]);
const spec = z.strictObject({
  name,
  version: z.number().int().positive().max(4294967295),
  prefix: text.refine((p) => !!p && Buffer.byteLength(p) <= 512 && !'$indicator'.startsWith(p)),
  fields: z.record(name, z.enum(['integer', 'string', 'boolean'])),
  summary: z.array(name).max(32),
  indexes: z.record(name, z.array(name).min(1).max(4)),
  retentionSeconds: z.number().int().positive().max(31536000).optional(),
  protectedWrites: z.boolean().default(false)
});
export type Definition = z.infer<typeof spec>;
export function invalid(): never {
  throw Error('APP_COLLECTION_INVALID');
}
export function definition(input: unknown) {
  const d = spec.parse(input);
  const indexes = Object.entries(d.indexes).sort(([a], [b]) => (a < b ? -1 : 1));
  if (
    !indexes.length ||
    indexes.length > 8 ||
    Object.keys(d.fields).length > 32 ||
    indexes.some(([, fields]) => fields.some((k) => !Object.hasOwn(d.fields, k)))
  )
    invalid();
  return {
    ...d,
    fields: Object.fromEntries(Object.entries(d.fields).sort()),
    indexes: Object.fromEntries(indexes)
  };
}
function encode(d: Definition, k: string, v: unknown): Buffer {
  if (v === undefined) return Buffer.from([1]);
  if (v === null) return Buffer.from([2]);
  switch (d.fields[k]) {
    case 'boolean':
      if (typeof v === 'boolean') return Buffer.from([v ? 4 : 3]);
      break;
    case 'integer':
      if (typeof v === 'number' && Number.isSafeInteger(v)) {
        const b = Buffer.alloc(9);
        b[0] = 3;
        b.writeBigUInt64BE(BigInt(v) + (1n << 63n), 1);
        return b;
      }
      break;
    case 'string':
      if (typeof v === 'string' && text.safeParse(v).success && Buffer.byteLength(v) <= 512)
        return Buffer.from('\x03' + v + '\0');
      break;
  }
  return invalid();
}
export function derive(d: Definition, key: Buffer, value: unknown, expiry: number | null) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const obj: Record<string, unknown> = d.retentionSeconds
    ? { ...value, _expires: expiry }
    : (value as Record<string, unknown>);
  const encoded = new Map(
    Object.keys(d.fields).map((k) => [k, encode(d, k, Object.hasOwn(obj, k) ? obj[k] : undefined)])
  );
  const projection = Buffer.from(
    JSON.stringify(
      Object.fromEntries(d.summary.filter((k) => Object.hasOwn(obj, k)).map((k) => [k, obj[k]]))
    )
  );
  const tuples = Object.values(d.indexes).map((fields) =>
    Buffer.concat([...fields.map((k) => encoded.get(k)!), key])
  );
  if (
    projection.length > 2048 ||
    tuples.some((t) => t.length > 1536) ||
    tuples.reduce((n, b) => n + b.length, projection.length) > 4096
  )
    throw Error('APP_DATA_LIMIT');
  return { projection, tuples };
}
export const collectionQuery = z.strictObject({
  name,
  index: name,
  equals: z.array(scalar).max(4).default([]),
  range: z.strictObject({ gte: scalar.optional(), lt: scalar.optional() }).optional(),
  order: z.enum(['asc', 'desc']).default('asc'),
  limit: z.number().int().min(1).max(200).default(50),
  cursor: z.string().max(2200).optional()
});
export function bounds(
  d: Definition,
  { cursor, ...q }: z.infer<typeof collectionQuery>,
  identity: unknown[]
) {
  const slot = Object.keys(d.indexes).indexOf(q.index);
  if (slot < 0) invalid();
  const fields = d.indexes[q.index]!;
  const next = fields[q.equals.length];
  if (q.equals.length > fields.length || (q.range && (!next || !Object.keys(q.range).length)))
    invalid();
  const prefix = Buffer.concat(q.equals.map((v, i) => encode(d, fields[i]!, v)));
  const edge = (v: unknown, upper: boolean) =>
    Buffer.concat([
      prefix,
      v === undefined ? Buffer.from(upper ? [255] : []) : encode(d, next!, v)
    ]);
  const lo = edge(q.range?.gte, false),
    hi = edge(q.range?.lt, true);
  const tag =
    createHash('sha256')
      .update(JSON.stringify([identity, d.version, q]))
      .digest('base64url') + '.';
  const after = cursor === undefined ? null : Buffer.from(cursor.slice(tag.length), 'base64url');
  const resume = (key: Buffer) => tag + key.toString('base64url');
  if (
    after &&
    (!after.length ||
      after.length > 1536 ||
      resume(after) !== cursor ||
      after.compare(lo) < 0 ||
      after.compare(hi) >= 0)
  )
    throw Error('APP_CURSOR_INVALID');
  return { column: 'sort_' + slot, lo, hi, after, resume };
}

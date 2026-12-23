import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { lockMysqlUsers, withMysqlTransaction } from '../mysql-reference-store.js';
import type { MiniAppAccess } from './mini-app-access.js';
export const miniAppChatSchema = z.strictObject({
  nodeId: z.string().min(1).max(255),
  conversationId: z.string().min(1).max(255)
});
export const miniAppRequestId = z
  .string()
  .min(1)
  .refine((v) => v.isWellFormed() && Buffer.byteLength(v) <= 256);
export const miniAppSendSchema = z.strictObject({
  requestId: miniAppRequestId,
  text: z.string().trim().min(1),
  data: z.unknown().optional(),
  callback: z.boolean()
});
type Scope = { userId: number; appId: string };
type Message = z.infer<typeof miniAppSendSchema>;
export type MiniAppDispatch = Scope &
  z.infer<typeof miniAppChatSchema> & { deliveryId: string; deadline: number; callback: boolean };
type Outcome = {
  status: 'success' | 'failed' | 'cancelled' | 'missing_callback' | 'unknown';
  data?: unknown;
  error?: string | undefined;
};
interface Row extends RowDataPacket {
  user_id: number;
  app_id: string;
  node_id: string;
  conversation_id: string;
  delivery_id: string;
  deadline: number;
  callback: number;
  request_id: Buffer;
  digest: string;
  status: string;
  receipt: Outcome | null;
  finished_at: number | null;
  result_digest: string | null;
}
const day = 86400000;
function digest(value: unknown) {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > 128 * 1024) throw Error('APP_PAYLOAD_LIMIT');
  return createHash('sha256').update(json).digest('hex');
}
function dispatch(r: Row): MiniAppDispatch {
  return {
    userId: Number(r.user_id),
    appId: r.app_id,
    nodeId: r.node_id,
    conversationId: r.conversation_id,
    deliveryId: r.delivery_id,
    deadline: Number(r.deadline),
    callback: !!r.callback
  };
}
async function lookup(db: Pool | PoolConnection, scope: Scope, requestId: string) {
  const [rows] = await db.execute<Row[]>(
    'SELECT * FROM mini_app_deliveries WHERE user_id=? AND app_id=? AND request_id=?',
    [scope.userId, scope.appId, Buffer.from(requestId)]
  );
  return rows[0];
}
function confirmed(row: Row) {
  if (row.status === 'registered') throw Error('ACCEPTANCE_UNCONFIRMED');
  if (row.status === 'rejected') throw Error('ACCEPTANCE_REJECTED');
  if (row.status === 'lost') throw Error('ACCEPTANCE_UNRECOVERABLE');
}
/** The insert winner alone may dispatch. Probe and completion paths never receive a message body. */
export class MiniAppDeliveries {
  constructor(
    private readonly pool: Pool,
    private readonly now: () => number,
    private readonly sendOnce: (target: MiniAppDispatch, message: Message) => Promise<void>,
    private readonly notify: (
      scope: Scope,
      event: { type: 'resync' } | { type: 'receipt'; receipt: Outcome & { requestId: string } }
    ) => void,
    private readonly access: MiniAppAccess
  ) {}
  async send(scope: Scope & { source?: 'preview' | 'share' | 'published' }, input: Message) {
    const { userId, appId } = scope;
    const hash = digest(input);
    const winner = await withMysqlTransaction(this.pool, async (db) => {
      await lockMysqlUsers(db, [userId]);
      const preview = scope.source === 'preview';
      const app = await this.access.require(db, userId, appId, preview ? 'manage' : 'use', true);
      if (!preview && app.enabled === 0) throw Error('APP_DISABLED');
      const old = await lookup(db, scope, input.requestId);
      if (old) {
        if (hash !== old.digest) throw Error('REQUEST_ID_CONFLICT');
        confirmed(old);
        return;
      }
      const [links] = await db.execute<RowDataPacket[]>(
        'SELECT node_id,conversation_id FROM mini_app_bindings WHERE user_id=? AND app_id=?',
        [userId, appId]
      );
      const link = links[0];
      if (!link) throw Error('APP_CHAT_REQUIRED');
      const deliveryId = randomUUID(),
        deadline = this.now() + 30000;
      await db.execute(
        `INSERT INTO mini_app_deliveries(delivery_id,user_id,app_id,request_id,digest,callback,node_id,conversation_id,deadline,status) VALUES (?,?,?,?,?,?,?,?,?,'registered')`,
        [
          deliveryId,
          userId,
          appId,
          Buffer.from(input.requestId),
          hash,
          input.callback,
          link.node_id,
          link.conversation_id,
          deadline
        ]
      );
      return {
        deliveryId,
        userId,
        appId,
        nodeId: link.node_id,
        conversationId: link.conversation_id,
        deadline,
        callback: input.callback
      };
    });
    if (winner) {
      try {
        await this.sendOnce(winner, input);
        await this.settle(winner, 'accepted');
      } catch {
        const row = await lookup(this.pool, scope, input.requestId);
        if (!row) throw Error('ACCEPTANCE_UNCONFIRMED');
        confirmed(row);
      }
    }
    return { requestId: input.requestId, accepted: true };
  }
  async get(scope: Scope, requestId: string) {
    const row = await lookup(this.pool, scope, requestId);
    if (!row) throw Error('APP_REQUEST_NOT_FOUND');
    confirmed(row);
    if (row.finished_at !== null && this.now() - Number(row.finished_at) >= day)
      throw Error('APP_RECEIPT_EXPIRED');
    return { requestId, ...(row.receipt ?? { status: row.status }) };
  }
  async settle(
    target: Pick<MiniAppDispatch, 'userId' | 'nodeId' | 'conversationId' | 'deliveryId'>,
    fact: 'accepted' | 'drained' | 'rejected' | 'lost' | Outcome
  ) {
    const event = await withMysqlTransaction(this.pool, async (db) => {
      const [rows] = await db.execute<Row[]>(
        'SELECT * FROM mini_app_deliveries WHERE delivery_id=? FOR UPDATE',
        [target.deliveryId]
      );
      const row = rows[0];
      if (
        !row ||
        Number(row.user_id) !== target.userId ||
        row.node_id !== target.nodeId ||
        row.conversation_id !== target.conversationId
      )
        throw Error('APP_REQUEST_NOT_FOUND');
      const receipt = typeof fact === 'object' ? fact : null;
      const hash = receipt ? digest(receipt) : null;
      if (receipt && !row.callback) throw Error('APP_CALLBACK_INVALID');
      if (row.finished_at !== null) {
        if (receipt && row.result_digest !== hash) throw Error('APP_CALLBACK_CONFLICT');
        return;
      }
      // Acceptance completes the caller's wait, not the Node's durable queue.
      // Keep the original target recoverable until the Node has drained the input.
      if (fact === 'drained' && !row.callback && row.status === 'accepted') {
        await db.execute('UPDATE mini_app_deliveries SET finished_at=? WHERE delivery_id=?', [
          this.now(),
          target.deliveryId
        ]);
        return;
      }
      if (!receipt && row.status !== 'registered') return;
      const status =
        typeof fact === 'object'
          ? fact.status
          : fact === 'drained'
            ? 'accepted'
            : fact === 'accepted' && row.callback
              ? 'pending'
              : fact;
      await db.execute(
        'UPDATE mini_app_deliveries SET status=?,receipt=?,result_digest=?,finished_at=? WHERE delivery_id=?',
        [
          status,
          receipt ? JSON.stringify(receipt) : null,
          hash,
          status === 'pending' || fact === 'accepted' ? null : this.now(),
          target.deliveryId
        ]
      );
      return {
        scope: { userId: target.userId, appId: row.app_id },
        change: receipt
          ? {
              type: 'receipt' as const,
              receipt: { requestId: row.request_id.toString(), ...receipt }
            }
          : { type: 'resync' as const }
      };
    });
    if (event) this.notify(event.scope, event.change);
  }
  async unfinishedNodes() {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      'SELECT DISTINCT node_id FROM mini_app_deliveries WHERE finished_at IS NULL'
    );
    return rows.map((row) => String(row.node_id));
  }
  async reconcile(
    probe: (
      target: MiniAppDispatch
    ) => Promise<'accepted' | 'drained' | 'rejected' | 'lost' | Outcome | undefined>,
    nodeId?: string
  ) {
    let after = '';
    let failed = false;
    for (;;) {
      const [rows] = await this.pool.execute<Row[]>(
        `SELECT * FROM mini_app_deliveries WHERE finished_at IS NULL AND delivery_id>? ${nodeId ? 'AND node_id=?' : ''} ORDER BY delivery_id LIMIT 64`,
        nodeId ? [after, nodeId] : [after]
      );
      if (!rows.length) break;
      for (const row of rows) {
        const target = dispatch(row);
        try {
          const fact = await probe(target);
          if (fact) await this.settle(target, fact);
        } catch {
          failed = true;
        }
      }
      after = rows.at(-1)!.delivery_id;
    }
    if (!nodeId) await this.prune();
    if (failed) throw Error('APP_RECONCILIATION_INCOMPLETE');
  }
  async prune() {
    await this.pool.execute(
      'UPDATE mini_app_deliveries SET receipt=NULL WHERE finished_at<? AND receipt IS NOT NULL',
      [this.now() - day]
    );
    await this.pool.execute('DELETE FROM mini_app_deliveries WHERE finished_at<?', [
      this.now() - 7 * day
    ]);
  }
}

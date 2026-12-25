import { createHash, randomUUID } from 'node:crypto';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';

type Registration = {
  userId: number;
  producer: string;
  receiver: string;
  identity: readonly unknown[];
  /** Resolve provisional identities under the same owner lock as the insert. */
  matches?: (row: Subscription) => boolean;
  context: object;
  expiresAt?: number;
};
export interface Subscription extends RowDataPacket {
  id: string;
  user_id: number;
  producer: string;
  receiver: string;
  context: unknown;
  expires_at: number;
  bound: number;
  signaled: number;
  lease_until: number;
}
const key = (identity: readonly unknown[]) =>
  createHash('sha256').update(JSON.stringify(identity)).digest('hex');
/** Durable one-shot rendezvous. Producers signal by opaque ID; only receivers understand context. */
export class WorkSubscriptions {
  private timer: NodeJS.Timeout | undefined;
  private drain: Promise<void> | undefined;
  private running = false;
  private rescan = false;
  constructor(
    private readonly pool: Pool,
    private readonly receivers: Readonly<
      Record<string, (row: Subscription) => Promise<void | 'deferred'>>
    >
  ) {}
  async register(input: Registration) {
    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      const [owners] = await connection.execute<RowDataPacket[]>(
        'SELECT id FROM users WHERE id=? AND enabled=1 FOR UPDATE',
        [input.userId]
      );
      if (!owners.length) throw new Error('USER_NOT_FOUND');
      const now = Date.now();
      const [active] = await connection.execute<Subscription[]>(
        'SELECT * FROM work_subscriptions WHERE user_id=? AND expires_at>? FOR UPDATE',
        [input.userId, now]
      );
      const identity = key(input.identity);
      const existing =
        active.find((row) => row.identity_key === identity) ??
        active.find(
          (row) =>
            row.receiver === input.receiver &&
            row.producer === input.producer &&
            input.matches?.(row)
        );
      if (existing) {
        await connection.commit();
        return {
          notifyId: existing.id,
          expiresAt: Number(existing.expires_at),
          created: false,
          bound: !!existing.bound,
          settled: existing.bound === 2
        };
      }
      if (active.filter((row) => row.bound !== 2).length >= 100)
        throw new Error('RATE_LIMIT_EXCEEDED');
      const notifyId = randomUUID();
      const expiresAt = Math.min(input.expiresAt ?? Infinity, now + 86400000);
      if (expiresAt <= now) throw new Error('APPROVAL_NOT_FOUND');
      await connection.execute(
        'DELETE FROM work_subscriptions WHERE user_id=? AND identity_key=? AND expires_at<=?',
        [input.userId, identity, now]
      );
      await connection.execute(
        'INSERT INTO work_subscriptions (id,user_id,producer,receiver,identity_key,context,expires_at) VALUES(?,?,?,?,?,?,?)',
        [
          notifyId,
          input.userId,
          input.producer,
          input.receiver,
          identity,
          JSON.stringify(input.context),
          expiresAt
        ]
      );
      await connection.commit();
      return { notifyId, expiresAt, created: true, bound: false };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }
  async bind(id: string, context: object, identity: readonly unknown[]) {
    const [result] = await this.pool.execute<ResultSetHeader>(
      'UPDATE work_subscriptions SET context=?,identity_key=?,bound=1 WHERE id=? AND bound=0 AND expires_at>?',
      [JSON.stringify(context), key(identity), id, Date.now()]
    );
    if (!result.affectedRows) {
      const [rows] = await this.pool.execute<Subscription[]>(
        'SELECT bound FROM work_subscriptions WHERE id=? AND identity_key=? AND bound<>0 AND expires_at>?',
        [id, key(identity), Date.now()]
      );
      if (!rows.length) throw new Error('SUBSCRIPTION_EXPIRED');
      if (rows[0]!.bound === 2) return { settled: true };
    }
    this.kick();
    return { settled: false };
  }
  async signal(producer: string, id: string) {
    await this.pool.execute(
      'UPDATE work_subscriptions SET signaled=1 WHERE producer=? AND id=? AND signaled=0 AND bound<>2 AND expires_at>?',
      [producer, id, Date.now()]
    );
    this.kick();
  }
  async list(userId: number, receiver: string) {
    const [rows] = await this.pool.execute<Subscription[]>(
      'SELECT * FROM work_subscriptions WHERE user_id=? AND receiver=? AND bound<>2 AND expires_at>?',
      [userId, receiver, Date.now()]
    );
    return rows;
  }
  async cancel(userId: number, id: string) {
    const [result] = await this.pool.execute<ResultSetHeader>(
      'DELETE FROM work_subscriptions WHERE id=? AND user_id=? AND bound<>2 AND (lease_until=0 OR signaled=2)',
      [id, userId]
    );
    return !!result.affectedRows;
  }
  start() {
    this.running = true;
    this.kick();
  }
  async close() {
    this.running = false;
    clearTimeout(this.timer);
    await this.drain;
  }
  private kick() {
    if (!this.running) return;
    // Coalesce arrivals during a pass; the timer is for retries, not new work.
    if (this.drain) {
      this.rescan = true;
      return;
    }
    this.rescan = false;
    clearTimeout(this.timer);
    this.drain = this.deliver()
      .catch(() => {})
      .finally(() => {
        this.drain = undefined;
        if (this.rescan) this.kick();
        else if (this.running) this.timer = setTimeout(() => this.kick(), 5000).unref();
      });
  }
  private async deliver() {
    const now = Date.now();
    await this.pool.execute('DELETE FROM work_subscriptions WHERE expires_at<=? LIMIT 100', [now]);
    const [rows] = await this.pool.execute<Subscription[]>(
      'SELECT * FROM work_subscriptions WHERE bound=1 AND signaled IN (1,2) AND lease_until<=? AND expires_at>? ORDER BY expires_at LIMIT 32',
      [now, now]
    );
    let claimedAny = false;
    for (const row of rows) {
      if (!this.running) return;
      const receive = this.receivers[row.receiver];
      if (!receive) continue;
      const lease = Date.now() + 120000;
      const [claimed] = await this.pool.execute<ResultSetHeader>(
        'UPDATE work_subscriptions SET lease_until=?,signaled=1 WHERE id=? AND lease_until=? AND bound=1 AND expires_at>?',
        [lease, row.id, row.lease_until, Date.now()]
      );
      if (!claimed.affectedRows) continue;
      claimedAny = true;
      try {
        // Only explicit non-admission releases cancellation during backoff (signaled=2).
        // A previous ambiguous claim stays protected even if a retry finds a busy chat.
        if ((await receive(row)) === 'deferred') {
          const cancellable = Number(row.lease_until) === 0 || row.signaled === 2;
          await this.pool.execute(
            'UPDATE work_subscriptions SET signaled=?,lease_until=? WHERE id=? AND lease_until=?',
            [cancellable ? 2 : 1, Date.now() + 10000, row.id, lease]
          );
          continue;
        }
        await this.pool.execute(
          'UPDATE work_subscriptions SET bound=2 WHERE id=? AND lease_until=?',
          [row.id, lease]
        );
      } catch {
        await this.pool.execute(
          'UPDATE work_subscriptions SET lease_until=? WHERE id=? AND lease_until=?',
          [Date.now() + 10000, row.id, lease]
        );
      }
    }
    if (claimedAny && rows.length === 32) this.rescan = true;
  }
}

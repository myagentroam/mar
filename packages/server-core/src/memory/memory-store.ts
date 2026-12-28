import type { MemoryReady } from '@myagentroam/protocol';
import { MemoryError } from './memory-error.js';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { lockMysqlUsers, withMysqlTransaction } from '../mysql-reference-store.js';
import { MemoryCipher } from './memory-cipher.js';
import { cueLimit, type MemoryCue, type MemoryCueChanges } from './memory-cues.js';

export type MemoryOwner = { userId: number; nodeId: string; conversationId: string };
export type MemorySnapshot = { personalEnabled: boolean; revision: number; summary: string };
export const memoryQuietMs = 5 * 60_000;
export interface MemorySource extends MemoryOwner {
  progressId: string;
  position: string;
  upper: string;
  updatedAt?: number;
}
const owner = 'user_id=? AND node_id=? AND conversation_id=?';
function args(s: MemoryOwner) {
  return [s.userId, s.nodeId, s.conversationId];
}

/** Summary and cue bodies are authenticated at rest. Only normalized search terms and routing metadata are indexed in clear text. */
export class MemoryStore {
  readonly #cipher: MemoryCipher;
  constructor(
    private readonly pool: Pool,
    key: Buffer
  ) {
    this.#cipher = new MemoryCipher(key);
  }
  async prepareSource(userId: number, s: Omit<MemoryOwner, 'userId'>) {
    const owner = [userId, s.nodeId, s.conversationId];
    const [result] = await this.pool.execute<ResultSetHeader>(
      'INSERT INTO conversation_memory_sources (user_id,node_id,conversation_id,progress_id,updated_at) SELECT user_id,node_id,conversation_id,?,? FROM conversation_directory WHERE user_id=? AND node_id=? AND conversation_id=? ON DUPLICATE KEY UPDATE updated_at=conversation_memory_sources.updated_at',
      [randomUUID(), Date.now(), ...owner]
    );
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT progress_id,position,upper_bound,source_version FROM conversation_memory_sources WHERE user_id=? AND node_id=? AND conversation_id=?',
      owner
    );
    const row = rows[0];
    if (!row) return undefined;
    // Pending is cleared before inference. Only the committed cursor proves consumption.
    return {
      progressId: row.progress_id as string,
      consumedMemoryVersion:
        row.position === row.upper_bound ? Number(row.source_version) : undefined
    };
  }
  async reportSource(node: string, change: MemoryReady) {
    // Start a settled batch at its first new input: rollback can erase the previous
    // upper bound. Later reports extend the batch without moving a partial cursor.
    // PA reports settle normally for history retirement, but never schedule learning.
    const { progressId, clientMessageId } = change.memory;
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE conversation_memory_sources s LEFT JOIN personal_agents pa
       ON pa.user_id=s.user_id AND pa.node_id=s.node_id AND pa.conversation_id=s.conversation_id
       SET s.position=IF(pa.user_id IS NOT NULL,NULL,IF(s.position IS NULL OR s.position=s.upper_bound,?,s.position)),
       s.upper_bound=IF(pa.user_id IS NULL,?,NULL),s.pending=(pa.user_id IS NULL),s.source_version=?,s.updated_at=?
       WHERE s.user_id=? AND s.node_id=? AND s.conversation_id=? AND s.progress_id=? AND s.source_version<?`,
      [
        '#start:' + clientMessageId,
        clientMessageId,
        change.version,
        Date.now(),
        change.userId,
        node,
        change.conversationId,
        progressId,
        change.version
      ]
    );
    return result.affectedRows === 1;
  }
  async pendingSources(before: number): Promise<MemorySource[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT user_id userId,node_id nodeId,conversation_id conversationId,progress_id progressId,position,upper_bound AS high,updated_at updatedAt FROM conversation_memory_sources WHERE pending=1 AND updated_at<=? ORDER BY updated_at LIMIT 12`,
      [before]
    );
    return rows.map((row) => ({
      userId: Number(row.userId),
      nodeId: row.nodeId,
      conversationId: row.conversationId,
      progressId: row.progressId,
      position: row.position,
      upper: row.high,
      updatedAt: Number(row.updatedAt)
    }));
  }
  async deferSource(s: MemorySource) {
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE conversation_memory_sources SET updated_at=? WHERE ${owner} AND progress_id=? AND pending=1 AND position=? AND upper_bound=?`,
      [Date.now(), ...args(s), s.progressId, s.position, s.upper]
    );
    return result.affectedRows === 1;
  }
  // Consume scheduling eligibility, not the read position. Failed inference is not retried until new input.
  async claimSource(s: MemorySource) {
    const [claim] = await this.pool.execute<ResultSetHeader>(
      'UPDATE conversation_memory_sources SET pending=0 WHERE user_id=? AND node_id=? AND conversation_id=? AND progress_id=? AND pending=1 AND position=? AND upper_bound=?',
      [s.userId, s.nodeId, s.conversationId, s.progressId, s.position, s.upper]
    );
    return claim.affectedRows === 1;
  }
  async read(user: number): Promise<MemorySnapshot & { groupingReviewed?: boolean }> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT enabled,revision,summary,grouping_reviewed_revision=revision AS grouping_reviewed FROM conversation_memory WHERE user_id=?',
      [user]
    );
    const row = rows[0];
    return row
      ? {
          personalEnabled: Boolean(row.enabled),
          revision: Number(row.revision),
          ...(row.grouping_reviewed ? { groupingReviewed: true } : {}),
          summary: this.#cipher.open(user, 'summary', row.summary)
        }
      : { personalEnabled: true, revision: 0, summary: '' };
  }
  async setPersonal(user: number, enabled: boolean) {
    await withMysqlTransaction(this.pool, async (db) => {
      await lockMysqlUsers(db, [user], true);
      await db.execute(
        'INSERT INTO conversation_memory (user_id,revision,summary,enabled) VALUES (?,0,?,?) ON DUPLICATE KEY UPDATE enabled=VALUES(enabled)',
        [user, this.#cipher.seal(user, 'summary', ''), enabled]
      );
      if (!enabled)
        await db.execute('DELETE FROM conversation_memory_sources WHERE user_id=?', [user]);
    });
  }
  async commit(
    user: number,
    expected: MemorySnapshot,
    next: string | null,
    signal: AbortSignal,
    apply?: (connection: PoolConnection) => Promise<void>
  ): Promise<MemorySnapshot> {
    return withMysqlTransaction(this.pool, async (db) => {
      await lockMysqlUsers(db, [user], true);
      const [rows] = await db.execute<RowDataPacket[]>(
        'SELECT enabled,revision FROM conversation_memory WHERE user_id=? FOR UPDATE',
        [user]
      );
      if (rows[0] && !rows[0].enabled) throw new MemoryError('MEMORY_DISABLED');
      if (Number(rows[0]?.revision ?? 0) !== expected.revision)
        throw new MemoryError('MEMORY_CONFLICT');
      signal.throwIfAborted();
      await apply?.(db);
      signal.throwIfAborted();
      if (next === null || next === expected.summary) return expected;
      const revision = expected.revision + 1;
      await db.execute(
        'INSERT INTO conversation_memory (user_id,revision,summary) VALUES (?,?,?) ON DUPLICATE KEY UPDATE revision=VALUES(revision),summary=VALUES(summary)',
        [user, revision, this.#cipher.seal(user, 'summary', next)]
      );
      // The write may have waited on MySQL past the task deadline. Roll back before COMMIT.
      signal.throwIfAborted();
      return { personalEnabled: true, summary: next, revision };
    });
  }
  async index(user: number) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT c.id,c.node_id,c.conversation_id,c.occurred_at,c.reviewed_at,d.conversation_id IS NOT NULL AS attached,JSON_ARRAYAGG(t.term) AS terms FROM conversation_memory_cues c JOIN conversation_memory_terms t ON t.user_id=c.user_id AND t.cue_id=c.id LEFT JOIN conversation_directory d ON d.user_id=c.user_id AND d.node_id=c.node_id AND d.conversation_id=c.conversation_id WHERE c.user_id=? GROUP BY c.user_id,c.id,d.conversation_id`,
      [user]
    );
    return rows.map((r) => ({
      id: String(r.id),
      nodeId: String(r.node_id),
      conversationId: String(r.conversation_id),
      attached: Boolean(r.attached),
      occurredAt: Number(r.occurred_at),
      reviewedAt: Number(r.reviewed_at),
      keywords: (typeof r.terms === 'string' ? JSON.parse(r.terms) : r.terms) as string[]
    }));
  }
  async bodies<T extends Omit<MemoryCue, 'content' | 'messages'>>(
    user: number,
    items: readonly T[]
  ): Promise<(T & MemoryCue)[]> {
    if (!items.length) return [];
    const [rows] = await this.pool.query<RowDataPacket[]>(
      'SELECT id,body FROM conversation_memory_cues WHERE user_id=? AND id IN (?)',
      [user, items.map((c) => c.id)]
    );
    const selected = new Map(rows.map((r) => [String(r.id), r.body]));
    return items.flatMap((c) => {
      const body = selected.get(c.id);
      if (!body) return [];
      const { content, messages, ranges } = JSON.parse(this.#cipher.open(user, c.id, body));
      return [{ ...c, content, messages, ranges }];
    });
  }
  async saveBatch(
    db: PoolConnection,
    s: MemorySource,
    position: string,
    candidates: MemoryCue[],
    change: MemoryCueChanges & { groupingReviewed?: boolean }
  ) {
    const [rows] = await db.execute<RowDataPacket[]>(
      `SELECT position,progress_id FROM conversation_memory_sources WHERE ${owner} FOR UPDATE`,
      args(s)
    );
    if (rows[0]?.progress_id !== s.progressId || rows[0]?.position !== s.position)
      throw new MemoryError('MEMORY_CONFLICT');
    // commit holds the verified summary revision lock. A content change
    // advances revision, making the previous decision inapplicable.
    if (change.groupingReviewed)
      await db.execute(
        'UPDATE conversation_memory SET grouping_reviewed_revision=revision WHERE user_id=?',
        [s.userId]
      );
    // Another source may have added cues without changing the summary revision.
    // The user lock held by commit serializes this capacity check with all cue writers.
    let additions = change.create;
    const growth = additions.length - change.retire.length;
    if (growth > 0) {
      const [counts] = await db.execute<RowDataPacket[]>(
        'SELECT COUNT(*) AS total FROM conversation_memory_cues WHERE user_id=?',
        [s.userId]
      );
      const slots = Math.max(0, cueLimit - Number(counts[0]!.total) + change.retire.length);
      additions = additions.slice(0, slots);
    }
    const now = Date.now();
    if (candidates.length) {
      const ids = candidates.map((c) => c.id);
      const [present] = await db.query<RowDataPacket[]>(
        'SELECT id FROM conversation_memory_cues WHERE user_id=? AND id IN (?) FOR UPDATE',
        [s.userId, ids]
      );
      if (present.length !== ids.length) throw new MemoryError('MEMORY_CONFLICT');
      await db.query(
        'UPDATE conversation_memory_cues SET reviewed_at=? WHERE user_id=? AND id IN (?)',
        [now, s.userId, ids]
      );
    }
    const removed = [...change.retire, ...change.update.map((c) => c.id)];
    if (removed.length) {
      for (const [table, col] of [
        ['terms', 'cue_id'],
        ['cues', 'id']
      ] as const)
        await db.query(
          `DELETE FROM conversation_memory_${table} WHERE user_id=? AND ${col} IN (?)`,
          [s.userId, removed]
        );
    }
    for (const item of [
      ...change.update,
      ...additions.map((c) => ({
        ...c,
        nodeId: s.nodeId,
        conversationId: s.conversationId
      }))
    ]) {
      // An ID denotes immutable content. Rewrites invalidate stale candidate
      // batches and lookups ranked with the previous terms.
      const id = randomUUID();
      const body = this.#cipher.seal(
        s.userId,
        id,
        JSON.stringify({ content: item.content, messages: item.messages, ranges: item.ranges })
      );
      await db.execute(
        'INSERT INTO conversation_memory_cues (user_id,node_id,conversation_id,id,body,occurred_at,reviewed_at,term_count) VALUES (?,?,?,?,?,?,?,?)',
        [
          s.userId,
          item.nodeId,
          item.conversationId,
          id,
          body,
          item.occurredAt,
          now,
          item.keywords.length
        ]
      );
      await db.query('INSERT INTO conversation_memory_terms (user_id,term,cue_id) VALUES ?', [
        item.keywords.map((term) => [s.userId, term, id])
      ]);
    }
    // Requeue continuations behind already eligible sources. Never shorten the
    // quiet period of a newer settlement received while inference was running.
    await db.execute(
      `UPDATE conversation_memory_sources SET position=?,pending=(upper_bound<>?),updated_at=GREATEST(updated_at,?) WHERE ${owner}`,
      [position, position, Date.now() - memoryQuietMs, ...args(s)]
    );
  }
}

export async function removeMemorySource(db: Pick<PoolConnection, 'execute'>, s: MemoryOwner) {
  // Deletion ends learning for this source. Derived cues remain owned by the user.
  await db.execute(`DELETE FROM conversation_memory_sources WHERE ${owner}`, args(s));
}

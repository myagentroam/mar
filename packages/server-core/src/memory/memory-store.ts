import type { MemoryReady } from '@myagentroam/protocol';
import { MemoryError } from './memory-error.js';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { lockMysqlUsers, withMysqlTransaction } from '../mysql-reference-store.js';
import { parseProfile } from './memory-profile.js';
import { MemoryCipher } from './memory-cipher.js';
import { cueLimit, type MemoryCue, type MemoryCueChanges } from './memory-cues.js';

export type MemoryOwner = { userId: number; nodeId: string; conversationId: string };
export type MemorySnapshot = { personalEnabled: boolean; revision: number; summary: string };
export type ProjectMemory = { id: string; name: string; summary: string; revision: number };
export const memoryQuietMs = 5 * 60_000;
export interface MemorySource extends MemoryOwner {
  progressId: string;
  position: string;
  upper: string;
  updatedAt?: number;
  projectId?: string;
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
  async projectFor(s: MemoryOwner) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT p.id,p.name FROM conversation_directory d JOIN conversation_projects p ON p.owner_user_id=d.user_id AND p.id=d.project_id WHERE d.user_id=? AND d.node_id=? AND d.conversation_id=?',
      args(s)
    );
    return rows[0] ? { id: String(rows[0].id), name: String(rows[0].name) } : undefined;
  }
  async readProject(user: number, id: string): Promise<ProjectMemory> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT name,memory_revision,memory_summary FROM conversation_projects WHERE owner_user_id=? AND id=?',
      [user, id]
    );
    return this.projectSnapshot(user, id, rows[0]);
  }
  private projectSnapshot(user: number, id: string, row: RowDataPacket | undefined): ProjectMemory {
    if (!row || row.name == null) throw new MemoryError('CONVERSATION_PROJECT_NOT_FOUND');
    const value =
      row.memory_summary === null
        ? ''
        : this.#cipher.open(user, 'project:' + id, row.memory_summary);
    return {
      id,
      name: row.name,
      revision: Number(row.memory_revision),
      summary: parseProfile(value, '', true) ? value : ''
    };
  }
  // Called under the user lock, before source/cue writes. Even a no-op checks the snapshot.
  async writeProject(
    db: PoolConnection,
    user: number,
    expected: ProjectMemory,
    next: string | null
  ) {
    const [rows] = await db.execute<RowDataPacket[]>(
      'SELECT memory_revision FROM conversation_projects WHERE owner_user_id=? AND id=? FOR UPDATE',
      [user, expected.id]
    );
    if (!rows.length || Number(rows[0]!.memory_revision) !== expected.revision)
      throw new MemoryError('MEMORY_CONFLICT');
    // A successful first review may legitimately find nothing to remember.
    if (next === null || (next === expected.summary && expected.revision !== 0)) return expected;
    await db.execute(
      'UPDATE conversation_projects SET memory_revision=memory_revision+1,memory_summary=? WHERE owner_user_id=? AND id=?',
      [this.#cipher.seal(user, 'project:' + expected.id, next), user, expected.id]
    );
    return { ...expected, revision: expected.revision + 1, summary: next };
  }
  private async lockMemory(db: PoolConnection, user: number) {
    await lockMysqlUsers(db, [user], true);
    const [rows] = await db.execute<RowDataPacket[]>(
      'SELECT enabled,revision FROM conversation_memory WHERE user_id=? FOR UPDATE',
      [user]
    );
    if (rows[0] && !rows[0].enabled) throw new MemoryError('MEMORY_DISABLED');
    return Number(rows[0]?.revision ?? 0);
  }
  // Manual project maintenance does not depend on the personal document revision.
  async commitProject(
    user: number,
    expected: ProjectMemory,
    next: string | null,
    signal: AbortSignal
  ) {
    return withMysqlTransaction(this.pool, async (db) => {
      await this.lockMemory(db, user);
      signal.throwIfAborted();
      const updated = await this.writeProject(db, user, expected, next);
      signal.throwIfAborted();
      return { personalEnabled: true, summary: updated.summary, revision: updated.revision };
    });
  }
  async prepareSource(userId: number, s: Omit<MemoryOwner, 'userId'>) {
    const owner = [userId, s.nodeId, s.conversationId];
    await this.pool.execute<ResultSetHeader>(
      'INSERT INTO conversation_memory_sources (user_id,node_id,conversation_id,progress_id,updated_at) SELECT user_id,node_id,conversation_id,?,? FROM conversation_directory WHERE user_id=? AND node_id=? AND conversation_id=? ON DUPLICATE KEY UPDATE updated_at=conversation_memory_sources.updated_at',
      [randomUUID(), Date.now(), ...owner]
    );
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      // A separate project lookup could expose edits made after this conversation moved.
      `SELECT s.progress_id,s.position,s.upper_bound,s.source_version,d.project_id,
              p.name,p.memory_revision,p.memory_summary
       FROM conversation_memory_sources s JOIN conversation_directory d USING(user_id,node_id,conversation_id)
       LEFT JOIN conversation_projects p ON p.owner_user_id=d.user_id AND p.id=d.project_id
       WHERE s.user_id=? AND s.node_id=? AND s.conversation_id=?`,
      owner
    );
    const row = rows[0];
    if (!row) return undefined;
    // Only the committed cursor proves consumption, never the scheduling flag.
    return {
      ...(row.project_id
        ? { project: this.projectSnapshot(userId, String(row.project_id), row) }
        : {}),
      progressId: row.progress_id as string,
      consumedMemoryVersion:
        row.position === row.upper_bound ? Number(row.source_version) : undefined
    };
  }
  async currentSource(s: MemoryOwner, progressId: string) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT 1 FROM conversation_memory_sources WHERE ${owner} AND progress_id=?`,
      [...args(s), progressId]
    );
    return !!rows.length;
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
      `SELECT user_id userId,node_id nodeId,conversation_id conversationId,d.project_id,progress_id progressId,position,upper_bound AS high,s.updated_at updatedAt FROM conversation_memory_sources s JOIN conversation_directory d USING(user_id,node_id,conversation_id) WHERE pending=1 AND s.updated_at<=? ORDER BY s.updated_at LIMIT 12`,
      [before]
    );
    return rows.map((row) => ({
      ...(row.project_id ? { projectId: String(row.project_id) } : {}),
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
  // Claim only the trigger. A failed first pass keeps revision zero and the
  // original position, so a subsequent settlement extends that same batch.
  async claimSource(s: MemorySource) {
    const [claim] = await this.pool.execute<ResultSetHeader>(
      'UPDATE conversation_memory_sources SET pending=0 WHERE user_id=? AND node_id=? AND conversation_id=? AND progress_id=? AND pending=1 AND position=? AND upper_bound=?',
      [s.userId, s.nodeId, s.conversationId, s.progressId, s.position, s.upper]
    );
    return claim.affectedRows === 1;
  }
  async read(user: number): Promise<MemorySnapshot> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT enabled,revision,summary FROM conversation_memory WHERE user_id=?',
      [user]
    );
    const row = rows[0];
    if (!row) return { personalEnabled: true, revision: 0, summary: '' };
    const personalEnabled = Boolean(row.enabled),
      revision = Number(row.revision);
    // Never confuse a failed decryption with a retired document format.
    const summary = this.#cipher.open(user, 'summary', row.summary);
    // Only expose editable documents. A read never mutates the snapshot; a
    // later successful edit replaces unsupported content at the same revision guard.
    return { personalEnabled, revision, summary: parseProfile(summary) ? summary : '' };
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
      const revisionBefore = await this.lockMemory(db, user);
      if (revisionBefore !== expected.revision) throw new MemoryError('MEMORY_CONFLICT');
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
  async index(user: number, projectId?: string) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT c.id,c.node_id,c.conversation_id,c.occurred_at,c.reviewed_at,d.project_id AS source_project,d.conversation_id IS NOT NULL AS attached,JSON_ARRAYAGG(t.term) AS terms FROM conversation_memory_cues c JOIN conversation_memory_terms t ON t.user_id=c.user_id AND t.cue_id=c.id LEFT JOIN conversation_directory d ON d.user_id=c.user_id AND d.node_id=c.node_id AND d.conversation_id=c.conversation_id WHERE c.user_id=? AND c.project_id <=> ? GROUP BY c.user_id,c.id,d.conversation_id,d.project_id`,
      [user, projectId ?? null]
    );
    return rows.map((r) => ({
      id: String(r.id),
      nodeId: String(r.node_id),
      conversationId: String(r.conversation_id),
      attached: Boolean(r.attached),
      sourceProject: r.source_project ? String(r.source_project) : undefined,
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
    change: MemoryCueChanges,
    project?: {
      id: string;
      candidates: MemoryCue[];
      change: MemoryCueChanges;
      historyIds: string[];
    }
  ) {
    // Match conversation moves: lock directory bindings before the source cursor.
    // The active cursor cannot protect other chats used for initial context.
    // Lock only their immutable cue identities and current project bindings.
    if (project?.historyIds.length) {
      const [history] = await db.query<RowDataPacket[]>(
        `SELECT c.id FROM conversation_memory_cues c JOIN conversation_directory d USING(user_id,node_id,conversation_id)
         WHERE c.user_id=? AND c.id IN (?) AND c.project_id IS NULL AND d.project_id=? FOR UPDATE`,
        [s.userId, project.historyIds, project.id]
      );
      if (history.length !== project.historyIds.length) throw new MemoryError('MEMORY_CONFLICT');
    }
    const [rows] = await db.execute<RowDataPacket[]>(
      `SELECT position,progress_id FROM conversation_memory_sources WHERE ${owner} FOR UPDATE`,
      args(s)
    );
    if (rows[0]?.progress_id !== s.progressId || rows[0]?.position !== s.position)
      throw new MemoryError('MEMORY_CONFLICT');
    await this.saveCues(db, s, candidates, change);
    if (project) await this.saveCues(db, s, project.candidates, project.change, project.id);
    // Requeue continuations behind already eligible sources. Never shorten the
    // quiet period of a newer settlement received while inference was running.
    await db.execute(
      `UPDATE conversation_memory_sources SET position=?,pending=(upper_bound<>?),updated_at=GREATEST(updated_at,?) WHERE ${owner}`,
      [position, position, Date.now() - memoryQuietMs, ...args(s)]
    );
  }
  private async saveCues(
    db: PoolConnection,
    s: MemorySource,
    candidates: MemoryCue[],
    change: MemoryCueChanges,
    projectId?: string
  ) {
    // Another source may have added cues without changing the summary revision.
    // The user lock held by commit serializes this capacity check with all cue writers.
    const additions = change.create;
    const growth = additions.length - change.retire.length;
    if (growth > 0) {
      const [counts] = await db.execute<RowDataPacket[]>(
        'SELECT COUNT(*) AS total FROM conversation_memory_cues WHERE user_id=? AND project_id <=> ?',
        [s.userId, projectId ?? null]
      );
      if (Number(counts[0]!.total) + growth > cueLimit) throw new MemoryError('MEMORY_CONFLICT');
    }
    const now = Date.now();
    if (candidates.length) {
      const ids = candidates.map((c) => c.id);
      const [present] = await db.query<RowDataPacket[]>(
        'SELECT id FROM conversation_memory_cues WHERE user_id=? AND id IN (?) AND project_id <=> ? FOR UPDATE',
        [s.userId, ids, projectId ?? null]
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
        'INSERT INTO conversation_memory_cues (user_id,node_id,conversation_id,id,body,occurred_at,reviewed_at,term_count,project_id) VALUES (?,?,?,?,?,?,?,?,?)',
        [
          s.userId,
          item.nodeId,
          item.conversationId,
          id,
          body,
          item.occurredAt,
          now,
          item.keywords.length,
          projectId ?? null
        ]
      );
      await db.query('INSERT INTO conversation_memory_terms (user_id,term,cue_id) VALUES ?', [
        item.keywords.map((term) => [s.userId, term, id])
      ]);
    }
  }
}

export async function removeMemorySource(db: Pick<PoolConnection, 'execute'>, s: MemoryOwner) {
  // Deletion ends learning for this source. Derived cues remain owned by the user.
  await db.execute(`DELETE FROM conversation_memory_sources WHERE ${owner}`, args(s));
}

// Only project deletion removes its cues. Invalidate pending sources before ungrouping chats.
export async function clearProjectMemory(db: PoolConnection, user: number, id: string) {
  await db.execute(
    'DELETE s FROM conversation_memory_sources s JOIN conversation_directory d USING(user_id,node_id,conversation_id) WHERE d.user_id=? AND d.project_id=?',
    [user, id]
  );
  await db.execute(
    'DELETE c,t FROM conversation_memory_cues c LEFT JOIN conversation_memory_terms t ON t.user_id=c.user_id AND t.cue_id=c.id WHERE c.user_id=? AND c.project_id=?',
    [user, id]
  );
}

import type { Conversation, ConversationPinMove } from '@myagentroam/protocol';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { withMysqlTransaction } from './mysql-reference-store.js';
import { lockDirectory, asSafeNumber } from './conversation-directory-store-common.js';

type PinRow = RowDataPacket & {
  id: string;
  node_id: string | null;
  template_id: string | null;
  pinned_at: number | string;
};

/** Keep the directory cursor's descending integer keys. Only a dense gap needs
 * neighboring keys shifted; replies and creation timestamps are never touched. */
function place(rows: PinRow[], move: ConversationPinMove, now: number) {
  const index = (ref: ConversationPinMove['source']) =>
    rows.findIndex((row) =>
      typeof ref === 'string' ? row.id === ref : row.id === ref.id && row.node_id === ref.nodeId
    );
  const from = index(move.source),
    to = index(move.target);
  if (from < 0 || to < 0 || from === to) throw new Error('CONVERSATION_STATE_INVALID');
  const dest = to + Number(move.position === 'after') - Number(from < to);
  if (from === dest) return [];
  const source = rows.splice(from, 1)[0]!;
  rows.splice(dest, 0, source);
  const upper = dest === 0 ? now + 1 : asSafeNumber(rows[dest - 1]!.pinned_at);
  const lower = dest + 1 === rows.length ? -1 : asSafeNumber(rows[dest + 1]!.pinned_at);
  if (upper > lower + 1)
    return [{ row: source, rank: dest === 0 ? now : lower + Math.floor((upper - lower) / 2) }];
  // Equal legacy timestamps or adjacent ranks: preserve all unaffected slots.
  const ranks = rows.map((row) => asSafeNumber(row.pinned_at));
  ranks[dest] = upper - 1;
  for (let i = dest + 1; i < rows.length && ranks[i]! >= ranks[i - 1]!; i++)
    ranks[i] = ranks[i - 1]! - 1;
  if (ranks.at(-1)! < 0) {
    ranks[rows.length - 1] = 0;
    for (let i = rows.length - 2; i >= 0; i--) ranks[i] = Math.max(ranks[i]!, ranks[i + 1]! + 1);
  }
  return rows.flatMap((row, i) =>
    ranks[i] === Number(row.pinned_at) ? [] : [{ row, rank: ranks[i]! }]
  );
}

/** Resolve template access before taking write locks. Locked rows with new or
 * inaccessible bindings cannot participate, including dense-key neighbors. */
export async function pinBindings(pool: Pool, userId: number, projectId: string | null) {
  const [rows] = await pool.execute<(RowDataPacket & { node_id: string; template_id: string })[]>(
    'SELECT DISTINCT node_id,template_id FROM conversation_directory WHERE user_id=? AND project_id <=> ? AND pinned_at IS NOT NULL',
    [userId, projectId]
  );
  return rows;
}

/** Resolve both endpoints against the locked owner/scope, not the client's loaded page. */
export function moveDirectoryPin(
  pool: Pool,
  userId: number,
  move: ConversationPinMove,
  bindings: ReadonlyMap<string, string>,
  authorized: ReadonlySet<string>,
  now: number
) {
  return withMysqlTransaction(pool, async (connection) => {
    const [rows] =
      move.kind === 'project'
        ? await connection.execute<PinRow[]>(
            'SELECT id,pinned_at,NULL AS node_id,NULL AS template_id FROM conversation_projects WHERE owner_user_id=? AND pinned_at IS NOT NULL ORDER BY pinned_at DESC,id DESC FOR UPDATE',
            [userId]
          )
        : await connection.execute<PinRow[]>(
            'SELECT conversation_id AS id,node_id,template_id,pinned_at FROM conversation_directory WHERE user_id=? AND project_id <=> ? AND pinned_at IS NOT NULL ORDER BY pinned_at DESC,node_id DESC,conversation_id DESC FOR UPDATE',
            [userId, move.projectId]
          );
    const visible = rows.filter((row) => {
      if (row.node_id === null) return true;
      const template = bindings.get(row.node_id + '\0' + row.id);
      if (template !== undefined && template !== row.template_id)
        throw new Error('CONVERSATION_NOT_AUTHORIZED');
      return authorized.has(row.node_id + '\0' + row.template_id);
    });
    const changed: Conversation[] = [];
    for (const { row, rank } of place(visible, move, now)) {
      if (row.node_id === null) {
        await connection.execute(
          'UPDATE conversation_projects SET pinned_at=? WHERE owner_user_id=? AND id=?',
          [rank, userId, row.id]
        );
        continue;
      }
      const current = await lockDirectory(connection, userId, row.node_id, row.id);
      if (!current) throw new Error('CONVERSATION_NOT_FOUND');
      const directoryVersion = current.directoryVersion + 1;
      await connection.execute(
        'UPDATE conversation_directory SET pinned_at=?,directory_version=? WHERE user_id=? AND node_id=? AND conversation_id=?',
        [rank, directoryVersion, userId, row.node_id, row.id]
      );
      changed.push({ ...current.item, pinnedAt: rank, directoryVersion });
    }
    return changed;
  });
}

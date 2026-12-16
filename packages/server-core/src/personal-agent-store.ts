import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { PersonalAgentChange } from '@myagentroam/protocol';
import { lockDirectory } from './conversation-directory-store-common.js';
import { removeMemorySource } from './memory/memory-store.js';
import { withMysqlTransaction, lockMysqlUsers } from './mysql-reference-store.js';

export async function readBinding(
  db: Pick<Pool, 'execute'>,
  userId: number,
  lock = false
): Promise<PersonalAgentChange> {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT revision,node_id,conversation_id FROM personal_agents WHERE user_id=?${lock ? ' FOR UPDATE' : ''}`,
    [userId]
  );
  const row = rows[0];
  return {
    revision: Number(row?.revision ?? 0),
    target: row?.node_id ? { nodeId: row.node_id, conversationId: row.conversation_id } : null
  };
}

/** One owner revision fences both stale browser writes and previous execution scopes. */
export async function changeBinding(
  pool: Pool,
  userId: number,
  change: PersonalAgentChange,
  templateId?: string
) {
  return withMysqlTransaction(pool, async (db) => {
    const { target } = change;
    await lockMysqlUsers(db, [userId], true);
    if (target) {
      const row = await lockDirectory(db, userId, target.nodeId, target.conversationId);
      if (!row || row.item.templateId !== templateId) throw new Error('CONVERSATION_NOT_FOUND');
    }
    const before = await readBinding(db, userId, true);
    if (before.revision !== change.revision) throw new Error('PERSONAL_AGENT_REVISION_CONFLICT');
    if (
      before.target?.nodeId === target?.nodeId &&
      before.target?.conversationId === target?.conversationId
    )
      return false;
    await db.execute(
      `INSERT INTO personal_agents(user_id,revision,node_id,conversation_id) VALUES (?,1,?,?)
   ON DUPLICATE KEY UPDATE revision=revision+1,node_id=VALUES(node_id),conversation_id=VALUES(conversation_id)`,
      [userId, target?.nodeId ?? null, target?.conversationId ?? null]
    );
    // Rotate both progress IDs: late settlements and already claimed batches must not cross the switch.
    for (const address of [before.target, target])
      if (address) await removeMemorySource(db, { userId, ...address });
    return true;
  });
}

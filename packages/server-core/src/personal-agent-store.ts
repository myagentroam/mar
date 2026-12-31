import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { PersonalAgentChange } from '@myagentroam/protocol';
import { lockDirectory } from './conversation-directory-store-common.js';
import { updateLockedConversation } from './conversation-entry-store.js';
import { WorkSubscriptions } from './work-subscriptions.js';
import { removeMemorySource } from './memory/memory-store.js';
import { withMysqlTransaction, lockMysqlUsers } from './mysql-reference-store.js';

export interface PersonalAgentStoredBinding {
  readonly revision: number;
  readonly target: PersonalAgentChange['target'];
  readonly autoHandle: boolean;
  readonly autoRevision: number;
}

export async function readBinding(
  db: Pick<Pool, 'execute'>,
  userId: number,
  lock = false
): Promise<PersonalAgentStoredBinding> {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT revision,node_id,conversation_id,auto_handle,auto_revision
     FROM personal_agents WHERE user_id=?${lock ? ' FOR UPDATE' : ''}`,
    [userId]
  );
  const row = rows[0];
  return {
    revision: Number(row?.revision ?? 0),
    target:
      row?.node_id && row.conversation_id
        ? { nodeId: row.node_id, conversationId: row.conversation_id }
        : null,
    autoHandle: Number(row?.auto_handle ?? 0) === 1,
    autoRevision: Number(row?.auto_revision ?? 0)
  };
}

/** Binding and auto-handle revisions fence their own writes; rebinding disables auto handling. */
export async function changeBinding(
  pool: Pool,
  userId: number,
  change: PersonalAgentChange,
  now: number,
  templateId?: string
) {
  return withMysqlTransaction(pool, async (db) => {
    const { target } = change;
    await lockMysqlUsers(db, [userId], true);
    const row = target
      ? await lockDirectory(db, userId, target.nodeId, target.conversationId)
      : null;
    if (target && (!row || row.item.templateId !== templateId))
      throw new Error('CONVERSATION_NOT_FOUND');
    const before = await readBinding(db, userId, true);
    if (before.revision !== change.revision) throw new Error('PERSONAL_AGENT_REVISION_CONFLICT');
    if (change.autoHandle !== undefined && before.autoRevision !== change.autoRevision)
      throw new Error('PERSONAL_AGENT_AUTO_REVISION_CONFLICT');
    const targetUnchanged =
      before.target?.nodeId === target?.nodeId &&
      before.target?.conversationId === target?.conversationId;
    const targetChanged = !targetUnchanged;
    const autoHandle = targetChanged ? false : (change.autoHandle ?? before.autoHandle);
    const autoChanged = autoHandle !== before.autoHandle;
    if (autoHandle && !before.target) throw new Error('PERSONAL_AGENT_AUTO_TARGET_REQUIRED');
    if (!targetChanged && !autoChanged) return null;
    await db.execute(
      `INSERT INTO personal_agents
       (user_id,revision,node_id,conversation_id,auto_handle,auto_revision)
       VALUES (?,?,?,?,?,?)
       ON DUPLICATE KEY UPDATE revision=VALUES(revision),node_id=VALUES(node_id),
         conversation_id=VALUES(conversation_id),auto_handle=VALUES(auto_handle),
         auto_revision=VALUES(auto_revision)`,
      [
        userId,
        before.revision + Number(targetChanged),
        target?.nodeId ?? null,
        target?.conversationId ?? null,
        Number(autoHandle),
        before.autoRevision + Number(autoChanged)
      ]
    );
    // Hold the entry lock through binding and naming so a concurrent manual rename always wins.
    const renamed =
      targetChanged && row && (row.item.titleSource !== 'CUSTOM' || row.item.agentCollaboration)
        ? await updateLockedConversation(
            db,
            userId,
            row,
            {
              ...(row.item.titleSource !== 'CUSTOM' ? { title: 'MAR Assistant' } : {}),
              agentCollaboration: false
            },
            now
          )
        : null;
    if (targetChanged) {
      if (before.target)
        await WorkSubscriptions.retireSource(
          db,
          userId,
          before.target.nodeId,
          before.target.conversationId
        );
      // Late settlements and claimed batches must not cross a binding change.
      for (const address of [before.target, target])
        if (address) await removeMemorySource(db, { userId, ...address });
    }
    return { renamed };
  });
}

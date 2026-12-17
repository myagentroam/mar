import { conversationAutomationScope } from '@myagentroam/protocol';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';

/** Directory writes and automation binding serialize on the same owner row, before task locks. */
export async function lockConversationTarget(
  connection: PoolConnection,
  userId: number,
  nodeId: string,
  id: string,
  templateId: string
) {
  const [rows] = await connection.execute<RowDataPacket[]>(
    'SELECT template_id FROM conversation_directory WHERE user_id=? AND node_id=? AND conversation_id=? FOR SHARE',
    [userId, nodeId, id]
  );
  if (rows[0]?.['template_id'] !== templateId) throw new Error('CONVERSATION_TEMPLATE_CONFLICT');
}

/** A deleted target cannot be rebound. A template change requires an explicit resume. */
export async function pauseConversationTasks(
  connection: Pick<PoolConnection, 'execute'>,
  target: { userId: number; nodeId: string; conversationId: string },
  deleted: boolean
) {
  const address = [
    target.nodeId,
    conversationAutomationScope(target.userId),
    target.userId,
    target.conversationId
  ];
  const [targets] = await connection.execute<RowDataPacket[]>(
    'SELECT id FROM workspace_automations WHERE node_id=? AND workspace_id=? AND owner_user_id=? AND session_id=? FOR UPDATE',
    address
  );
  if (!targets.length) return;
  await connection.execute(
    `UPDATE workspace_automations SET enabled=0,next_run_at=NULL,revision=revision+1,
    session_id=IF(?,NULL,session_id) WHERE node_id=? AND workspace_id=? AND owner_user_id=? AND session_id=?`,
    [deleted, ...address]
  );
  await connection.execute(
    `UPDATE workspace_automation_runs SET status='SKIPPED',code='SCHEDULE_TASK_CHANGED' WHERE task_id IN (${targets.map(() => '?').join(',')}) AND status IN ('CLAIMED','WAITING')`,
    targets.map((t) => t['id'])
  );
}

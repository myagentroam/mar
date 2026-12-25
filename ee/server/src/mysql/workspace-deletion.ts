import type { PoolConnection, ResultSetHeader } from 'mysql2/promise';
import { removeResourceAutomations } from '@myagentroam/server-core/automation-store';
import { retireConversationTemplates } from '@myagentroam/server-core/conversation-template-deletion';

/** Remove a locked registration in the caller's workspace or account transaction. */
export async function deleteWorkspaceRegistration(
  connection: PoolConnection,
  nodeId: string,
  workspaceId: string,
  now: number
): Promise<void> {
  await retireConversationTemplates(connection, { workspaceId }, now);
  await connection.execute(
    "DELETE FROM environment_secrets WHERE scope='WORKSPACE' AND node_id=? AND workspace_id=?",
    [nodeId, workspaceId]
  );
  await connection.execute(
    "DELETE FROM resource_grants WHERE resource_type='WORKSPACE' AND node_id=? AND workspace_id=?",
    [nodeId, workspaceId]
  );
  await connection.execute(
    'DELETE FROM connector_workspace_overrides WHERE node_id=? AND workspace_id=?',
    [nodeId, workspaceId]
  );
  await connection.execute('DELETE FROM session_shares WHERE workspace_id=? AND node_id=?', [
    workspaceId,
    nodeId
  ]);
  await removeResourceAutomations(connection, { nodeId, workspaceId });
  await connection.execute(
    "DELETE FROM temporary_secrets WHERE kind='workspace' AND target_id=? AND node_id=?",
    [workspaceId, nodeId]
  );
  const [result] = await connection.execute<ResultSetHeader>(
    'DELETE FROM workspaces WHERE workspace_id=? AND node_id=?',
    [workspaceId, nodeId]
  );
  if (result.affectedRows !== 1) throw new Error('WORKSPACE_NOT_FOUND');
  await connection.execute(
    `INSERT INTO workspace_tombstones (workspace_id,deleted_at) VALUES (?,?)
         ON DUPLICATE KEY UPDATE deleted_at=VALUES(deleted_at)`,
    [workspaceId, now]
  );
}

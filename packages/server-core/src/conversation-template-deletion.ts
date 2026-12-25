import type { PoolConnection, ResultSetHeader } from 'mysql2/promise';

/** Retire templates and pending publications together, retaining version history. */
export async function retireConversationTemplates(
  connection: PoolConnection,
  target: { templateId: string } | { nodeId: string } | { workspaceId: string },
  now: number
): Promise<number> {
  const [column, id] =
    'templateId' in target
      ? (['id', target.templateId] as const)
      : 'workspaceId' in target
        ? (['source_workspace_id', target.workspaceId] as const)
        : (['source_node_id', target.nodeId] as const);
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE conversation_templates SET status='DELETED',deleted_at=?,updated_at=?
     WHERE ${column}=? AND status<>'DELETED'`,
    [now, now, id]
  );
  if (result.affectedRows > 0) {
    await connection.execute(
      `UPDATE conversation_template_publish_jobs
       SET status='FAILED',error_code='CONVERSATION_TEMPLATE_NOT_FOUND',
           error_summary='The conversation template was deleted.',updated_at=?
       WHERE template_id IN (SELECT id FROM conversation_templates WHERE ${column}=?)
         AND status IN ('QUEUED','RUNNING')`,
      [now, id]
    );
  }
  return result.affectedRows;
}

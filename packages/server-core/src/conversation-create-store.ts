import type { Pool } from 'mysql2/promise';
import { lockMysqlUsers, withMysqlTransaction } from './mysql-reference-store.js';
import { lockProject, type IntentRow } from './conversation-directory-store-common.js';

/** Owns request-id keyed create intent persistence independently of Node execution. */
export class ConversationCreateStore {
  constructor(private readonly pool: Pool) {}

  async prepareCreate(
    userId: number,
    nodeId: string,
    request: {
      readonly clientRequestId: string;
      readonly templateId: string;
      readonly projectId?: string | undefined;
    },
    now: number
  ): Promise<void> {
    await withMysqlTransaction(this.pool, async (connection) => {
      await lockMysqlUsers(connection, [userId]);
      const [existingRows] = await connection.execute<IntentRow[]>(
        `SELECT template_id,project_id,conversation_id FROM conversation_create_intents
         WHERE user_id=? AND node_id=? AND client_request_id=? FOR UPDATE`,
        [userId, nodeId, request.clientRequestId]
      );
      const existing = existingRows[0];
      if (existing !== undefined) {
        if (
          existing.template_id !== request.templateId ||
          existing.project_id !== (request.projectId ?? null)
        )
          throw new Error('CONVERSATION_CREATE_INTENT_CONFLICT');
        // Retries share one intent, but a rejection settles only its own attempt.
        if (existing.conversation_id === null)
          await connection.execute(
            `UPDATE conversation_create_intents SET pending_attempts=pending_attempts+1
             WHERE user_id=? AND node_id=? AND client_request_id=?`,
            [userId, nodeId, request.clientRequestId]
          );
        return;
      }
      if (request.projectId !== undefined) {
        const project = await lockProject(connection, userId, request.projectId, 'SHARE');
        if (project === null) throw new Error('CONVERSATION_PROJECT_NOT_FOUND');
      }
      await connection.execute(
        `INSERT INTO conversation_create_intents
         (user_id,node_id,client_request_id,template_id,project_id,conversation_id,created_at)
         VALUES (?,?,?,?,?,NULL,?)`,
        [
          userId,
          nodeId,
          request.clientRequestId,
          request.templateId,
          request.projectId ?? null,
          now
        ]
      );
    });
  }

  async cancelCreate(userId: number, nodeId: string, clientRequestId: string): Promise<void> {
    const key = [userId, nodeId, clientRequestId];
    await withMysqlTransaction(this.pool, async (connection) => {
      await connection.execute(
        `UPDATE conversation_create_intents SET pending_attempts=pending_attempts-1
         WHERE user_id=? AND node_id=? AND client_request_id=? AND conversation_id IS NULL`,
        key
      );
      await connection.execute(
        `DELETE FROM conversation_create_intents
         WHERE user_id=? AND node_id=? AND client_request_id=? AND pending_attempts=0 AND conversation_id IS NULL`,
        key
      );
    });
  }
}

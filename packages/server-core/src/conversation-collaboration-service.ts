import { sourceGrant, sourceKey, revisionSql } from './collaboration-grant.js';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import {
  personalAgentReadOnly,
  type WorkOrigin,
  type PersonalAgentRequest
} from '@myagentroam/protocol';
import { type NodeOperationScope } from './node-access-contracts.js';

import type { WorkspaceOperations } from './workspace-operations.js';
/** Source authorization is separate from the target relay's existing live Workspace check. */
export class ConversationCollaborationService {
  constructor(
    private readonly pool: Pool,
    private readonly authorizeConversation: (
      userId: number,
      nodeId: string,
      templateId: string
    ) => Promise<boolean>,
    private readonly work: WorkspaceOperations
  ) {}
  async revision(userId: number, target: { nodeId: string; conversationId: string }) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${revisionSql} AS revision ${sourceGrant} WHERE ${sourceKey}`,
      [userId, target.nodeId, target.conversationId]
    );
    return rows[0]?.revision == null ? undefined : Number(rows[0].revision);
  }
  private async sourceAllowed(
    {
      userId,
      sourceNode,
      conversationId,
      revision
    }: Pick<WorkOrigin, 'userId' | 'sourceNode' | 'conversationId' | 'revision'>,
    changedTemplate?: string
  ) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT d.template_id ${sourceGrant} JOIN users u ON u.id=d.user_id AND u.enabled=TRUE
  WHERE ${sourceKey} AND ${revisionSql}=?`,
      [userId, sourceNode, conversationId, revision]
    );
    const row = rows[0];
    if (!row) return false;
    if (changedTemplate && changedTemplate !== row.template_id) return true;
    return this.authorizeConversation(userId, sourceNode, row.template_id);
  }
  revalidate(scope: NodeOperationScope | { templateId: string }) {
    return this.work.revalidate(scope, this.sourceAllowed.bind(this));
  }
  async invoke(
    sourceNode: string,
    { userId, revision, conversationId, command, source, messageId }: PersonalAgentRequest
  ) {
    const originKey = { userId, sourceNode, conversationId, revision };
    if (command.action === 'receipt.check') {
      if (!(await this.sourceAllowed(originKey))) return { allowed: false };
      return { allowed: await this.work.receiptAllowed(originKey, command.subscriptionId) };
    }
    if (!(await this.sourceAllowed(originKey))) throw new Error('RESOURCE_ACCESS_DENIED');
    if (source === 'SCHEDULED' && !personalAgentReadOnly(command))
      throw new Error('RESOURCE_ACCESS_DENIED');
    return this.work.execute({ ...originKey, messageId: messageId ?? '' }, command);
  }
}

import { createHash, randomBytes } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import {
  personalAgentViewSchema,
  personalAgentListSchema,
  personalAgentApprovalSchema,
  personalAgentTurnSchema,
  type PersonalAgentRequest
} from '@myagentroam/protocol';
import { z } from 'zod';
import { NodeRequestError } from './node-request-error.js';
import { relayHistorySearch, relayHistoryWindow } from './marctl-history.js';
import type { UserNodeAuthorization } from './node-access-contracts.js';

interface Directory {
  nodes(userId: number): Promise<{ id: string; name: string; connected: boolean }[]>;
  workspaces(
    userId: number,
    nodeId: string
  ): Promise<readonly { id: string; displayName?: string }[]>;
  authorizeConversation(userId: number, nodeId: string, templateId: string): Promise<boolean>;
  requestNode(
    nodeId: string,
    operation: string,
    data: unknown,
    actor: UserNodeAuthorization
  ): Promise<unknown>;
}
function readProjection<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new Error('NODE_RESPONSE_INVALID');
  return result.data;
}

/** Source authorization is separate from the target relay's existing live Workspace check. */
export class PersonalAgentService {
  constructor(
    private readonly pool: Pool,
    private readonly directory: Directory
  ) {}
  async revision(userId: number, target: { nodeId: string; conversationId: string }) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT revision FROM personal_agents WHERE user_id=? AND node_id=? AND conversation_id=?',
      [userId, target.nodeId, target.conversationId]
    );
    return rows[0] ? Number(rows[0].revision) : undefined;
  }
  async invoke(
    sourceNode: string,
    { userId, revision, conversationId, command, source }: PersonalAgentRequest
  ) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT d.template_id FROM personal_agents p JOIN users u ON u.id=p.user_id AND u.enabled=TRUE
  JOIN conversation_directory d ON d.user_id=p.user_id AND d.node_id=p.node_id AND d.conversation_id=p.conversation_id
  WHERE p.user_id=? AND p.node_id=? AND p.conversation_id=? AND p.revision=?`,
      [userId, sourceNode, conversationId, revision]
    );
    if (
      !rows[0] ||
      !(await this.directory.authorizeConversation(userId, sourceNode, rows[0].template_id))
    )
      throw new Error('RESOURCE_ACCESS_DENIED');
    if (command.action === 'nodes' || command.action === 'workspaces') {
      const nodes = await this.directory.nodes(userId);
      if (command.action === 'nodes')
        return { nodes: nodes.slice(0, 100), truncated: nodes.length > 100 };
      const workspaces = [];
      for (const node of nodes) {
        if (command.nodeId !== undefined && node.id !== command.nodeId) continue;
        for (const item of await this.directory.workspaces(userId, node.id)) {
          const name = item.displayName ?? item.id;
          if (command.query && !name.toLowerCase().includes(command.query.toLowerCase())) continue;
          if (workspaces.length === 100) return { workspaces, truncated: true };
          workspaces.push({
            nodeId: node.id,
            workspaceId: item.id,
            name,
            connected: node.connected
          });
        }
      }
      return { workspaces, truncated: false };
    }
    const { nodeId, workspaceId } = command;
    const sessionHash = createHash('sha256')
      .update(JSON.stringify(['personal-agent', userId, sourceNode, conversationId, revision]))
      .digest('base64url');
    const call = (operation: string, data: Record<string, unknown>) =>
      this.directory.requestNode(
        nodeId,
        operation,
        { ...data, workspaceId, registeredOnly: true },
        {
          userId,
          sessionHash,
          workspaceId,
          preparedExecution: { dispatchHints: { personalAgentRevision: revision } }
        }
      );
    const sessionView = (raw: unknown, sessionId: string) => {
      const found = readProjection(personalAgentViewSchema, raw);
      if (found.workspaceId !== workspaceId || found.session.id !== sessionId)
        throw new Error('NODE_RESPONSE_INVALID');
      return found;
    };
    // Only a valid ordinary view of the requested session identifies an older Node.
    const lookup = async <T extends { workspaceId: string; sessionId: string }>(
      schema: z.ZodType<T>,
      address: { sessionId: string } & Record<string, unknown>
    ) => {
      const raw = await call('session.get', { view: 'marctl', ...address });
      if (typeof raw === 'object' && raw !== null && 'view' in raw && raw.view === 'marctl') {
        sessionView(raw, address.sessionId);
        throw new Error('CAPABILITY_VERSION_UNSUPPORTED');
      }
      const result = readProjection(schema, raw);
      if (result.workspaceId !== workspaceId || result.sessionId !== address.sessionId)
        throw new Error('NODE_RESPONSE_INVALID');
      return result;
    };
    switch (command.action) {
      case 'approval.show':
      case 'approval.decide': {
        if (source !== 'MANUAL') throw new Error('RESOURCE_ACCESS_DENIED');
        const { sessionId, runId, approvalId } = command;
        // The registered target checks its own Runner before projecting this one approval.
        const item = await lookup(personalAgentApprovalSchema, { sessionId, runId, approvalId });
        if (item.runId !== runId || item.approvalId !== approvalId)
          throw new Error('NODE_RESPONSE_INVALID');
        if (command.action === 'approval.show') return item;
        if (command.decision === 'approve' && item.details.input == null && !item.details.command)
          throw new Error('NODE_OPERATION_UNSUPPORTED');
        const decision = command.decision === 'approve' ? 'APPROVED' : 'REJECTED';
        // Transport loss after dispatch is not a rejection. Never retry this write.
        const receipt = await call('run.approval.decide', {
          sessionId,
          runId,
          approvalId,
          decision
        }).catch((error: unknown) => {
          if (error instanceof NodeRequestError && error.source === 'transport')
            throw new NodeRequestError(
              {
                error: 'APPROVAL_DECISION_OUTCOME_UNKNOWN',
                message:
                  'The approval decision could not be confirmed. Check work history before taking further action.',
                details: error.publicMessage
              },
              error.upstreamRequestId
            );
          throw error;
        });
        const result = z
          .object({
            approval: z.object({ id: z.literal(approvalId), status: z.literal(decision) })
          })
          .safeParse(receipt);
        // A malformed acknowledgement cannot tell us whether the write took effect.
        if (!result.success) throw new Error('APPROVAL_DECISION_OUTCOME_UNKNOWN');
        return { sessionId, runId, approvalId, decision: result.data.approval.status };
      }
      case 'list':
        return readProjection(
          personalAgentListSchema,
          await call('session.list', {
            view: 'marctl',
            limit: 20,
            query: command.query,
            cursor: command.cursor
          })
        );
      case 'view':
        return sessionView(
          await call('session.get', { view: 'marctl', sessionId: command.sessionId }),
          command.sessionId
        );
      case 'history':
        if (command.messageRef === undefined) {
          const { sessionId, turnId, clientMessageId } = command;
          const value = await lookup(personalAgentTurnSchema, {
            sessionId,
            turnId,
            clientMessageId
          });
          if (
            (turnId !== undefined && (!('turnId' in value) || value.turnId !== turnId)) ||
            (clientMessageId !== undefined && value.clientMessageId !== clientMessageId)
          )
            throw new Error('NODE_RESPONSE_INVALID');
          return value;
        }
        return relayHistoryWindow(
          {
            action: 'history.window',
            sessionId: command.sessionId,
            messageRef: command.messageRef
          },
          command.sessionId,
          call
        );
      case 'search':
        return relayHistorySearch(
          {
            action: 'search',
            sessionId: command.sessionId,
            query: command.query,
            scan: { id: randomBytes(16).toString('hex') }
          },
          { userId, workspaceId, sessionHash, caller: { type: 'delegation' } },
          call
        );
    }
  }
}

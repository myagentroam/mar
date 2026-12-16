import { createHash, randomBytes } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { personalAgentTurnSchema, type PersonalAgentRequest } from '@myagentroam/protocol';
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
const list = z.object({
  view: z.literal('marctl'),
  sessions: z.array(z.record(z.unknown())).max(20),
  nextCursor: z.string().nullable().optional()
});
const detail = z.object({
  view: z.literal('marctl'),
  workspaceId: z.string(),
  activeTurnId: z.string().nullable().optional(),
  session: z.record(z.unknown())
});
function readProjection<T>(schema: z.ZodType<T>, raw: unknown) {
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
    switch (command.action) {
      case 'approval.show':
      case 'approval.decide': {
        if (source !== 'MANUAL') throw new Error('RESOURCE_ACCESS_DENIED');
        const { sessionId, runId, approvalId } = command;
        // The registered target checks its own Runner before projecting this one approval.
        const item = z
          .object({
            view: z.literal('approval'),
            sessionId: z.literal(sessionId),
            workspaceId: z.literal(workspaceId),
            runId: z.literal(runId),
            approvalId: z.literal(approvalId),
            expiresAt: z.number(),
            details: z.record(z.unknown())
          })
          .safeParse(await call('session.get', { view: 'marctl', sessionId, runId, approvalId }));
        if (!item.success) throw new Error('CAPABILITY_VERSION_UNSUPPORTED');
        if (command.action === 'approval.show') return item.data;
        if (
          command.decision === 'approve' &&
          item.data.details.input == null &&
          !item.data.details.command
        )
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
          list,
          await call('session.list', {
            view: 'marctl',
            limit: 20,
            query: command.query,
            cursor: command.cursor
          })
        );
      case 'view': {
        const found = readProjection(
          detail,
          await call('session.get', { view: 'marctl', sessionId: command.sessionId })
        );
        if (found.workspaceId !== workspaceId || found.session.id !== command.sessionId)
          throw new Error('NODE_RESPONSE_INVALID');
        return found;
      }
      case 'history':
        if (command.messageRef === undefined) {
          const { sessionId, turnId, clientMessageId } = command;
          const result = personalAgentTurnSchema.safeParse(
            await call('session.get', { view: 'marctl', sessionId, turnId, clientMessageId })
          );
          if (!result.success) throw new Error('CAPABILITY_VERSION_UNSUPPORTED');
          const value = result.data;
          if (
            value.workspaceId !== workspaceId ||
            value.sessionId !== sessionId ||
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

import { createHash, randomBytes } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import {
  personalAgentReadOnly,
  personalAgentViewSchema,
  personalAgentListSchema,
  personalAgentHistoryPageSchema,
  personalAgentApprovalSchema,
  personalAgentTurnSchema,
  type PersonalAgentRequest
} from '@myagentroam/protocol';
import { z } from 'zod';
import { NodeRequestError } from './node-request-error.js';
import { relayHistorySearch, relayHistoryWindow } from './marctl-history.js';
import type { UserNodeAuthorization } from './node-access-contracts.js';

import { watchReceipt } from './personal-agent-wake.js';
import { personalAgentWork, type WorkInputs } from './personal-agent-work.js';
import { readPersonalOverview, type OverviewSources } from './personal-agent-overview.js';
import { listPersonalAgentSessions } from './personal-agent-directory.js';
import { personalAgentQuestions } from './personal-agent-questions.js';
import { assertNotificationAction } from './personal-agent-notification.js';
interface Directory {
  overview?: OverviewSources;
  openTerminal(
    user: UserNodeAuthorization,
    target: Extract<PersonalAgentRequest['command'], { action: 'terminal' }>['target']
  ): Promise<{ terminalId: string; ticket: string }>;
  inputs: WorkInputs;
  wake: () => import('./personal-agent-wake.js').PersonalAgentWake;
  nodes(
    userId: number
  ): Promise<{ id: string; name: string; connected: boolean; canUseNode: boolean }[]>;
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
function readProjection<T>(
  schema: z.ZodType<T>,
  raw: unknown,
  failure = 'NODE_RESPONSE_INVALID'
): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new Error(failure);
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
    { userId, revision, conversationId, command, source, messageId, wake }: PersonalAgentRequest
  ) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT d.template_id,p.auto_handle,p.auto_revision FROM personal_agents p JOIN users u ON u.id=p.user_id AND u.enabled=TRUE
  JOIN conversation_directory d ON d.user_id=p.user_id AND d.node_id=p.node_id AND d.conversation_id=p.conversation_id
  WHERE p.user_id=? AND p.node_id=? AND p.conversation_id=? AND p.revision=?`,
      [userId, sourceNode, conversationId, revision]
    );
    if (
      !rows[0] ||
      !(await this.directory.authorizeConversation(userId, sourceNode, rows[0].template_id))
    )
      throw new Error('RESOURCE_ACCESS_DENIED');
    if (source === 'SCHEDULED' && !personalAgentReadOnly(command))
      throw new Error('RESOURCE_ACCESS_DENIED');
    if (wake?.kind === 'notification') {
      if (!rows[0].auto_handle || Number(rows[0].auto_revision) !== wake.autoRevision)
        throw new Error('RESOURCE_ACCESS_DENIED');
      assertNotificationAction(wake, command);
    }
    if (
      command.action === 'overview' ||
      command.action === 'runs' ||
      command.action === 'notifications'
    ) {
      if (!this.directory.overview) throw new Error('CAPABILITY_VERSION_UNSUPPORTED');
      return readPersonalOverview(this.directory.overview, userId, command);
    }
    const origin = { sourceNode, conversationId, userId, revision, messageId: messageId ?? '' };
    const sessionHash = createHash('sha256')
      .update(JSON.stringify(['personal-agent', userId, sourceNode, conversationId, revision]))
      .digest('base64url');
    if (command.action === 'terminal') {
      return this.directory
        .openTerminal({ userId, sessionHash }, command.target)
        .catch((error: unknown) => {
          if (error instanceof NodeRequestError)
            throw error.unconfirmedWrite('REMOTE_OPERATION_OUTCOME_UNKNOWN');
          throw error;
        });
    }
    const workCall =
      (nodeId: string, workspaceId: string) => (operation: string, data: Record<string, unknown>) =>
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
    if (command.action === 'recent')
      return listPersonalAgentSessions(userId, command, this.directory, workCall);
    if (command.action === 'subscriptions')
      return this.directory.wake().list(origin, (node) => this.directory.workspaces(userId, node));
    if (command.action === 'unsubscribe')
      return this.directory
        .wake()
        .cancel(origin, command.subscriptionId, (producer, sessionId, workspaceId, expiresAt) =>
          workCall(producer, workspaceId)('session.work.subscribe', {
            sessionId,
            cancel: true,
            binding: { notifyId: command.subscriptionId, expiresAt }
          })
        );
    if (command.action === 'nodes' || command.action === 'workspaces') {
      const nodes = await this.directory.nodes(userId);
      if (command.action === 'nodes') {
        const { query } = command;
        const exact = query === undefined ? undefined : nodes.find((node) => node.id === query);
        if (exact) return { nodes: [exact], truncated: false };
        const matches = query === undefined ? nodes : nodes.filter((node) => node.name === query);
        return { nodes: matches.slice(0, 100), truncated: matches.length > 100 };
      }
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
    const call = workCall(nodeId, workspaceId);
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
    const view = async (sessionId: string) =>
      sessionView(await call('session.get', { view: 'marctl', sessionId }), sessionId);
    switch (command.action) {
      case 'questions':
      case 'question.answer':
        return personalAgentQuestions(
          command,
          call,
          wake?.kind === 'notification' ? wake.attention : undefined
        );
      case 'start':
      case 'send':
      case 'stop':
      case 'goal.get':
      case 'goal.set':
      case 'goal.clear':
        if ((command.action === 'start' || command.action === 'send') && !messageId)
          throw new Error('CAPABILITY_VERSION_UNSUPPORTED');
        return personalAgentWork(
          command,
          // This trusted channel has no browser login. Work credentials use the enabled account.
          { nodeId, workspaceId, user: { userId, sessionHash, channel: true } },
          this.directory.inputs,
          origin,
          this.directory.wake(),
          call,
          view
        );
      case 'subscribe': {
        const { sessionId, turnId, reason } = command;
        const turn = await lookup(personalAgentTurnSchema, { sessionId, turnId });
        if (!('turnId' in turn) || turn.turnId !== turnId || !turn.clientMessageId)
          throw new Error('RUN_STATE_CONFLICT');
        if (turn.status !== 'RUNNING' && turn.status !== 'PREPARING') return turn;
        const target = {
          origin,
          workspaceId,
          sessionId,
          turnId,
          clientMessageId: turn.clientMessageId,
          ...(reason ? { reason } : {})
        };
        const receiver = this.directory.wake();
        const binding = await receiver.register(nodeId, target);
        if (binding.created) {
          try {
            const result = await call('session.work.subscribe', {
              sessionId,
              turnId,
              clientMessageId: turn.clientMessageId,
              binding
            });
            const receipt = readProjection(
              z.union([
                z.object({ settled: z.literal(true), bound: z.literal(false).optional() }),
                z.object({ bound: z.literal(true), settled: z.literal(false).optional() })
              ]),
              result
            );
            if (receipt.settled) {
              await receiver.subscriptions.cancel(userId, binding.notifyId);
              return { sessionId, turnId, settled: true };
            }
            return await receiver.bind(binding, nodeId, target);
          } catch (error) {
            await receiver.subscriptions.cancel(userId, binding.notifyId);
            throw error;
          }
        }
        return watchReceipt(binding);
      }
      case 'approval.show':
      case 'approval.decide': {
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
          if (error instanceof NodeRequestError)
            throw error.unconfirmedWrite('APPROVAL_DECISION_OUTCOME_UNKNOWN');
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
        return view(command.sessionId);
      case 'history':
        if (command.page) {
          const raw = await call('session.turns.list', {
            sessionId: command.sessionId,
            unit: 'SEGMENT',
            cursor: command.cursor,
            limit: 10
          });
          if (
            typeof raw === 'object' &&
            raw !== null &&
            !('view' in raw) &&
            'unit' in raw &&
            raw.unit === 'SEGMENT' &&
            'segments' in raw &&
            Array.isArray(raw.segments)
          )
            throw new Error('CAPABILITY_VERSION_UNSUPPORTED');
          const page = readProjection(personalAgentHistoryPageSchema, raw);
          if (page.workspaceId !== workspaceId || page.sessionId !== command.sessionId)
            throw new Error('NODE_RESPONSE_INVALID');
          return page;
        }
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

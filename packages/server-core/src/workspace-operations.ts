import { executeWorkspaceSession } from './workspace-session-commands.js';
import type { SessionDependencies } from './workspace-session.js';
import { listWorkResources, type WorkDirectory } from './work-directory.js';
import { createHash, randomBytes } from 'node:crypto';
import {
  personalAgentViewSchema,
  personalAgentListSchema,
  personalAgentHistoryPageSchema,
  personalAgentApprovalSchema,
  personalAgentTurnSchema,
  type WorkOrigin,
  type PersonalAgentRequest
} from '@myagentroam/protocol';
import { z } from 'zod';
import { NodeRequestError } from './node-request-error.js';
import { relayHistorySearch, relayHistoryWindow } from './marctl-history.js';
import {
  matchesNodeOperation,
  type NodeOperationScope,
  type UserNodeAuthorization
} from './node-access-contracts.js';

import { watchReceipt } from './personal-agent-wake.js';
import { personalAgentWork, type WorkInputs } from './personal-agent-work.js';
import { readPersonalOverview, type OverviewSources } from './personal-agent-overview.js';
import { listPersonalAgentSessions } from './personal-agent-directory.js';
import { personalAgentQuestions } from './personal-agent-questions.js';

interface Directory extends WorkDirectory {
  sessions: SessionDependencies;
  overview?: OverviewSources;
  openComputer?(
    user: UserNodeAuthorization,
    nodeId: string
  ): Promise<{ terminalId: string; ticket: string }>;
  openTerminal(
    user: UserNodeAuthorization,
    target: Extract<PersonalAgentRequest['command'], { action: 'terminal' }>['target']
  ): Promise<{ terminalId: string; ticket: string }>;
  inputs: WorkInputs;
  wake: () => import('./personal-agent-wake.js').PersonalAgentWake;
  canUseWorkspace(userId: number, nodeId: string, workspaceId: string): Promise<boolean>;

  requestNode(
    nodeId: string,
    operation: string,
    data: unknown,
    actor: UserNodeAuthorization,
    timeoutMs?: number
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

/** Target operations are independent of HTTP and of the source conversation lifecycle. */
export class WorkspaceOperations {
  constructor(private readonly directory: Directory) {}
  /** Revalidate outstanding collaboration receipts independently from global PA events. */
  async revalidate(
    scope: NodeOperationScope | { templateId: string },
    sourceAllowed: (origin: WorkOrigin, template?: string) => Promise<boolean>
  ) {
    const template = 'templateId' in scope ? scope.templateId : undefined;
    const resources = 'templateId' in scope ? {} : scope;
    return this.directory
      .wake()
      .subscriptions.revalidate(
        ['pa.completion', 'pa.approval', 'session.completion'],
        resources.userId,
        undefined,
        async (row) => {
          const { origin, workspaceId } = row.context as {
            origin: WorkOrigin;
            workspaceId: string;
          };
          const userId = origin.userId;
          if (origin.sourceWorkspace) {
            if (template) return true;
            if (
              matchesNodeOperation(resources, {
                userId,
                nodeId: origin.sourceNode,
                workspaceId: origin.sourceWorkspace
              }) &&
              !(await this.directory.canUseWorkspace(
                userId,
                origin.sourceNode,
                origin.sourceWorkspace
              ))
            )
              return false;
          } else if (
            (template || matchesNodeOperation(resources, { userId, nodeId: origin.sourceNode })) &&
            !(await sourceAllowed(origin, template))
          )
            return false;
          return (
            !!template ||
            !matchesNodeOperation(resources, { userId, nodeId: row.producer, workspaceId }) ||
            this.directory.canUseWorkspace(userId, row.producer, workspaceId)
          );
        }
      );
  }
  async receiptAllowed(origin: Omit<WorkOrigin, 'messageId'>, subscriptionId: string) {
    const target = await this.directory.wake().receiptTarget(origin, subscriptionId);
    return (
      !!target &&
      (await this.directory.canUseWorkspace(origin.userId, target.nodeId, target.workspaceId))
    );
  }
  // Only the authenticated CLI route supplies the source. A terminal cannot receive a wake.
  invokeWorkspace(
    source: { nodeId: string; workspaceId: string; sessionId?: string; userId: number },
    command: PersonalAgentRequest['command']
  ) {
    return this.execute(
      {
        sourceNode: source.nodeId,
        sourceWorkspace: source.workspaceId,
        userId: source.userId,
        conversationId: source.sessionId ?? '',
        revision: 1,
        messageId: 'clientMessageId' in command ? (command.clientMessageId ?? '') : ''
      },
      command
    );
  }
  async readWorkspaceReceipt(origin: WorkOrigin, command: PersonalAgentRequest['command']) {
    if (
      !origin.sourceWorkspace ||
      command.action !== 'history' ||
      !(await this.directory.canUseWorkspace(origin.userId, command.nodeId, command.workspaceId))
    )
      throw Error('RESOURCE_ACCESS_DENIED');
    return this.execute(origin, command);
  }
  async deliverWorkspaceReceipt(origin: WorkOrigin, id: string, prompt: string) {
    const {
      sourceNode: nodeId,
      sourceWorkspace: workspaceId,
      conversationId: sessionId,
      userId
    } = origin;
    if (
      !workspaceId ||
      !sessionId ||
      !(await this.directory.canUseWorkspace(userId, nodeId, workspaceId))
    )
      throw Error('RESOURCE_ACCESS_DENIED');
    const sessionHash = createHash('sha256')
      .update(JSON.stringify(['work-receipt', userId, nodeId, workspaceId, sessionId]))
      .digest('base64url');
    const user = { userId, sessionHash, channel: true };
    const raw = await this.directory.requestNode(
      nodeId,
      'session.get',
      { workspaceId, sessionId, registeredOnly: true, view: 'marctl' },
      {
        ...user,
        workspaceId,
        preparedExecution: { dispatchHints: { personalAgentRevision: origin.revision } }
      }
    );
    const { session, workspaceId: actual } = readProjection(personalAgentViewSchema, raw);
    if (actual !== workspaceId || session.id !== sessionId) throw Error('RESOURCE_ACCESS_DENIED');
    // Leave busy work on the durable lease. Never steer a user's active turn.
    if (session.runId || session.queuedCount) throw Error('CONVERSATION_RUN_ACTIVE');
    await this.directory.inputs.submitMessage(
      { user, nodeId, workspaceId, sessionId },
      {
        content: prompt,
        clientMessageId: id,
        deliveryIntent: 'QUEUE',
        ...(session.runner === 'mar-agent' && session.modelId ? { modelId: session.modelId } : {})
      },
      { receiptValid: () => this.directory.wake().subscriptions.stillBound(id) }
    );
  }
  async execute(origin: WorkOrigin, command: PersonalAgentRequest['command']) {
    const { userId, sourceNode, conversationId, revision, messageId } = origin;
    if (command.action === 'receipt.check') throw Error('RESOURCE_ACCESS_DENIED');
    if (
      command.action === 'overview' ||
      command.action === 'runs' ||
      command.action === 'notifications'
    ) {
      if (!this.directory.overview) throw new Error('CAPABILITY_VERSION_UNSUPPORTED');
      return readPersonalOverview(this.directory.overview, userId, command);
    }

    const sessionHash = createHash('sha256')
      .update(
        JSON.stringify([
          origin.sourceWorkspace ?? 'personal-agent',
          userId,
          sourceNode,
          conversationId,
          revision
        ])
      )
      .digest('base64url');
    if (command.action === 'computer') {
      if (!this.directory.openComputer) throw Error('CAPABILITY_VERSION_UNSUPPORTED');
      return this.directory.openComputer({ userId, sessionHash }, command.nodeId);
    }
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
      (nodeId: string, workspaceId: string) =>
      (operation: string, data: Record<string, unknown>, ...budget: [timeoutMs?: number]) =>
        this.directory.requestNode(
          nodeId,
          operation,
          { ...data, workspaceId, registeredOnly: true },
          {
            userId,
            sessionHash,
            workspaceId,
            preparedExecution: { dispatchHints: { personalAgentRevision: revision } }
          },
          ...budget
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
      return listWorkResources(this.directory, userId, command);
    }
    const { nodeId, workspaceId } = command;
    if (command.action === 'session') {
      return executeWorkspaceSession(
        this.directory.sessions,
        { userId, sessionHash },
        { nodeId, workspaceId },
        command.command,
        origin
      );
    }
    // No local parent exists. Use the same Workspace-scoped Agent Network owner as
    // explicit CLI targets. Only the closed command variants below can reach it.
    if (
      command.action === 'active' ||
      command.action === 'wait' ||
      (command.action === 'stop' && !command.runId)
    ) {
      const action = command.action === 'active' ? 'list' : command.action;
      const input =
        command.action === 'active'
          ? { query: command.query, limit: command.limit, scope: 'active' }
          : command.action === 'wait'
            ? {
                agentIds: [command.sessionId],
                waitMs: command.timeoutMs,
                mode: command.mode,
                waitFor: command.waitFor
              }
            : { agentId: command.sessionId };
      return executeWorkspaceSession(
        this.directory.sessions,
        { userId, sessionHash },
        { nodeId, workspaceId },
        { action: 'network', command: { operation: action, input } },
        origin
      );
    }
    const call = workCall(nodeId, workspaceId);
    const sessionView = (raw: unknown, sessionId: string) => {
      const found = readProjection(personalAgentViewSchema, raw);
      if (found.workspaceId !== workspaceId || found.session.id !== sessionId)
        throw new Error('NODE_RESPONSE_INVALID');
      return found;
    };
    const lookup = async <T extends { workspaceId: string; sessionId: string }>(
      schema: z.ZodType<T>,
      address: { sessionId: string } & Record<string, unknown>
    ) => {
      const raw = await call('session.get', { view: 'marctl', ...address });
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
        return personalAgentQuestions(command, call);
      case 'start':
      case 'send': {
        if (!messageId) throw Error('CAPABILITY_VERSION_UNSUPPORTED');
        // Flat messages remain a wire contract for already deployed hosted clients.
        const { action, nodeId, workspaceId, wake, reason, ...payload } = command;
        const input =
          'sessionId' in payload
            ? {
                agentId: payload.sessionId,
                content: payload.content,
                deliveryIntent: payload.deliveryIntent,
                clientMessageId: payload.clientMessageId
              }
            : payload;
        return executeWorkspaceSession(
          this.directory.sessions,
          { userId, sessionHash },
          { nodeId, workspaceId },
          { action: 'network', command: { operation: action, input } },
          origin,
          { command, origin, wake: this.directory.wake() }
        );
      }
      case 'stop':
      case 'goal.get':
      case 'goal.set':
      case 'goal.clear':
        return personalAgentWork(
          command,
          // This trusted channel has no browser login. Work credentials use the enabled account.
          { nodeId, workspaceId, user: { userId, sessionHash, channel: true } },
          this.directory.inputs,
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
            limit: command.limit ?? 20,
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

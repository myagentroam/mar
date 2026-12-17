import type { ToolApprovalDecision, ToolApprovalRequest } from '@myagentroam/agent';
import { conversationItemFromEvent } from '../../session/runtime/conversation-projection.js';

/** Execution-local reply ports. The SDK alone owns permissions, deadlines and withdrawal. */
export class ConversationApprovals {
  readonly #requests = new Map<
    string,
    { expiresAt: number; resolve: (decision: ToolApprovalDecision) => void }
  >();
  constructor(
    private readonly emit: (
      runId: string,
      item: NonNullable<ReturnType<typeof conversationItemFromEvent>>
    ) => void,
    private readonly now: () => number
  ) {}

  pending(id: string) {
    const entry = this.#requests.get(id);
    return !!entry && this.now() < entry.expiresAt;
  }
  decide(id: string, decision: ToolApprovalDecision) {
    const entry = this.#requests.get(id);
    if (!entry || this.now() >= entry.expiresAt) return false;
    entry.resolve(decision);
    return true;
  }
  readonly request = async (request: ToolApprovalRequest, signal: AbortSignal) => {
    signal.throwIfAborted();
    const { approvalId, expiresAt, source, input, reason } = request;
    const runId = source.executionId;
    const publish = (eventType: string, payload: object) =>
      this.emit(
        runId,
        conversationItemFromEvent({
          runId,
          sequence: 1,
          createdAt: this.now(),
          eventType,
          payload: { approvalId, ...payload }
        })!
      );
    const reply = Promise.withResolvers<ToolApprovalDecision>();
    const cancel = () => {
      this.#requests.delete(approvalId);
      reply.reject(signal.reason);
      publish(
        signal.reason?.code === 'MAR_AGENT_APPROVAL_EXPIRED'
          ? 'approval.expired'
          : 'approval.withdrawn',
        {}
      );
    };
    this.#requests.set(approvalId, {
      expiresAt,
      resolve: (decision) => {
        this.#requests.delete(approvalId);
        signal.removeEventListener('abort', cancel);
        reply.resolve(decision);
        publish('approval.decided', { decision });
      }
    });
    signal.addEventListener('abort', cancel, { once: true });
    try {
      publish('approval.request', {
        expiresAt,
        payload: { toolName: source.toolName, source, input, reason }
      });
      return await reply.promise;
    } finally {
      signal.removeEventListener('abort', cancel);
      this.#requests.delete(approvalId);
    }
  };
}

import {
  automationDispatchSchema,
  automationFenceResultSchema,
  automationReceiptSchema,
  type AutomationDispatch,
  type AutomationPrepare,
  type ExecutionPrepareRequest
} from '@myagentroam/protocol';
import {
  claimedWebhookContext,
  type AutomationClaim,
  type AutomationScope,
  type AutomationStore
} from './automation-store.js';
import type { ExecutionPreparer } from './scheduled-run-authorization-channel.js';

export interface AutomationDispatchInput {
  readonly claim: AutomationClaim;
  /** The dispatch bridge calls begin only at Node's final admission gate, not at send time. */
  readonly begin: () => Promise<void>;
  readonly signal: AbortSignal;
}

export type AutomationExecutionPreparer = (
  nodeId: string,
  request: ExecutionPrepareRequest & { targetKind: AutomationDispatch['target']['kind'] }
) => ReturnType<ExecutionPreparer>;

type Connection = object;
interface PendingDispatch {
  readonly nodeId: string;
  readonly connection: Connection;
  readonly payload: AutomationDispatch | undefined;
  readonly input: AutomationDispatchInput;
  preparation: Promise<unknown> | undefined;
  authorized: boolean;
  beginning: Promise<void> | undefined;
}

/** Binds Node preparation and commit requests to a single live Server dispatch. No timer or task writes. */
export class AutomationDispatchBridge {
  readonly #pending = new Map<string, PendingDispatch>();

  constructor(
    private readonly options: {
      readonly connection: (nodeId: string) => Connection | undefined;
      readonly send: (
        nodeId: string,
        connection: Connection,
        payload: AutomationDispatch,
        signal: AbortSignal
      ) => Promise<unknown>;
      readonly authorize: AutomationExecutionPreparer;
      readonly conversation?: (
        input: AutomationDispatchInput,
        authorize: () => void
      ) => Promise<unknown>;
      readonly fence?: (nodeId: string, executionId: string) => Promise<unknown>;
    }
  ) {}

  async fenceAdmissions(
    store: Pick<AutomationStore, 'pendingAdmissions' | 'settleAdmissionFence'>,
    scope: AutomationScope,
    taskId: string,
    revision: number
  ): Promise<void> {
    // Only reconcile unresolved transport/restart outcomes. Live admissions
    // finish normally or cause the mutation itself to return a retryable conflict.
    for (const id of await store.pendingAdmissions(scope, taskId, revision)) {
      const outcome = await this.options.fence?.(scope.nodeId, id).catch(() => undefined);
      const result = automationFenceResultSchema.safeParse(outcome);
      if (!result.success || result.data.executionId !== id)
        throw new Error('SCHEDULE_ADMISSION_IN_PROGRESS');
      await store.settleAdmissionFence(scope, taskId, result.data);
    }
    // The write transaction checks again: a permit acquired during this sweep
    // must not be silently crossed, even when these Node replies were valid.
  }

  readonly dispatch = async (input: AutomationDispatchInput) => {
    const { id, task, delivery } = input.claim;
    const connection = this.options.connection(task.nodeId);
    if (connection === undefined) throw new Error('NODE_OFFLINE');
    if (this.#pending.has(id)) throw new Error('SCHEDULE_DISPATCH_IN_PROGRESS');
    const payload = task.conversation
      ? undefined
      : automationDispatchSchema.parse({
          executionId: id,
          taskId: task.id,
          revision: task.revision,
          workspaceId: task.workspaceId,
          ownerUserId: task.ownerUserId,
          objective: task.objective,
          ...claimedWebhookContext(input.claim),
          source: delivery === undefined ? 'timed' : 'webhook',
          target:
            task.sessionId === null
              ? { ...task.newSession, kind: 'newSession' }
              : { kind: 'existing', sessionId: task.sessionId, runner: task.runner }
        });
    const pending: PendingDispatch = {
      nodeId: task.nodeId,
      connection,
      payload,
      input,
      preparation: undefined,
      authorized: false,
      beginning: undefined
    };
    this.#pending.set(id, pending);
    try {
      const receipt = automationReceiptSchema.safeParse(
        payload
          ? await this.options.send(task.nodeId, connection, payload, input.signal)
          : await this.options.conversation?.(input, () => {
              this.#find(task.nodeId, connection, id);
              pending.authorized = true;
            })
      );
      if (!receipt.success || receipt.data.executionId !== id || pending.beginning === undefined)
        throw new Error('SCHEDULE_RECEIPT_INVALID');
      await pending.beginning;
      const { sessionId } = receipt.data;
      return {
        ...(receipt.data.state === 'QUEUED'
          ? { queueItemId: receipt.data.queueItemId }
          : { runId: receipt.data.runId }),
        ...(sessionId === undefined ? {} : { sessionId })
      };
    } finally {
      this.#pending.delete(id);
      // A transport timeout can race the durable gate. Settle it before classifying retry safety.
      await Promise.allSettled([pending.preparation, pending.beginning]);
    }
  };

  async prepare(nodeId: string, connection: Connection, request: AutomationPrepare) {
    const pending = this.#find(nodeId, connection, request.executionId);
    if (pending.preparation !== undefined) throw new Error('SCHEDULE_DISPATCH_INVALID');
    const { payload } = pending;
    if (!payload) throw new Error('SCHEDULE_DISPATCH_INVALID');
    if (
      request.runner !== payload.target.runner ||
      (payload.target.kind === 'existing' && request.sessionId !== payload.target.sessionId) ||
      (payload.target.kind === 'newSession' &&
        payload.target.model.kind === 'fixed' &&
        request.modelId !== payload.target.model.modelId)
    )
      throw new Error('SCHEDULE_SESSION_MISMATCH');
    const preparation = this.options.authorize(nodeId, {
      targetKind: payload.target.kind,
      workspaceId: payload.workspaceId,
      userId: payload.ownerUserId,
      sessionId: request.sessionId,
      runner: request.runner,
      modelId: request.modelId
    });
    pending.preparation = preparation;
    const resources = await preparation;
    this.#find(nodeId, connection, request.executionId);
    pending.authorized = true;
    return resources;
  }

  async begin(nodeId: string, connection: Connection, executionId: string): Promise<void> {
    const pending = this.#find(nodeId, connection, executionId);
    if (!pending.authorized || pending.beginning !== undefined)
      throw new Error('SCHEDULE_DISPATCH_INVALID');
    pending.beginning = (async () => {
      // Preparation already authorized this dispatch. The final gate only orders
      // task revision and admission; it does not request execution resources again.
      await pending.input.begin();
      this.#find(nodeId, connection, executionId);
    })();
    await pending.beginning;
  }

  #find(nodeId: string, connection: Connection, id: string): PendingDispatch {
    const pending = this.#pending.get(id);
    if (
      pending?.nodeId !== nodeId ||
      pending.connection !== connection ||
      this.options.connection(nodeId) !== connection ||
      pending.input.signal.aborted
    )
      throw new Error('SCHEDULE_DISPATCH_INVALID');
    return pending;
  }
}

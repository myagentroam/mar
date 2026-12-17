import {
  automationReceiptSchema,
  conversationAutomationScope,
  type AutomationExecutionFact,
  type AutomationFenceResult,
  type AutomationDispatch,
  type AutomationPrepare,
  type AutomationReceipt,
  type AutomationTerminalNotification,
  type ExecutionPrepareResponse
} from '@myagentroam/protocol';
import { nodeLog } from '../operational.js';
import { safeErrorCode } from '../util/safe-error.js';
import type { DatabaseSync } from 'node:sqlite';
import type { ScheduledExecutionService } from './scheduled-execution-service.js';
import type { NodeAgentRun, NodeQueueItem } from '../runtime-model.js';
import type { RunnerExecutionStatus } from '../runner/contracts.js';

type Context = Extract<ExecutionPrepareResponse, { context: unknown }>['context'];
interface AutomationAdmissionOptions {
  readonly database: () => DatabaseSync;
  readonly execution: Pick<ScheduledExecutionService, 'prepare' | 'submit'>;
  readonly prepare: (input: AutomationPrepare, signal: AbortSignal) => Promise<Context>;
  readonly permit: (executionId: string, signal: AbortSignal) => Promise<void>;
  readonly checkAvailability: (dispatch: AutomationDispatch) => void;
  readonly publishFact?: (fact: AutomationExecutionFact) => void;
  readonly notifyTerminal?: (notification: AutomationTerminalNotification) => void;
}

/** Owns durable once-only admission and Webhook arrival order. Session owns queueing and Runs. */
export class AutomationExecutionAdmission {
  readonly #pending = new Map<
    string,
    { readonly signal: AbortSignal; readonly result: Promise<AutomationReceipt> }
  >();
  readonly #webhookTails = new Map<string, Promise<void>>();

  constructor(private readonly options: AutomationAdmissionOptions) {}

  async execute(dispatch: AutomationDispatch, signal: AbortSignal): Promise<AutomationReceipt> {
    const { executionId } = dispatch;
    for (;;) {
      signal.throwIfAborted();
      const pending = this.#pending.get(executionId);
      if (pending === undefined) {
        const result = this.#admit(dispatch, signal).finally(() =>
          this.#pending.delete(executionId)
        );
        this.#pending.set(executionId, { signal, result });
        return result;
      }
      if (dispatch.source !== 'timed' || !pending.signal.aborted) return pending.result;
      // A timed retry can arrive before the cancelled request releases its resources.
      // Join that cleanup, then re-enter through the same receipt/fence check with a live signal.
      await pending.result.catch(() => undefined);
    }
  }

  async drain(): Promise<void> {
    await Promise.allSettled(Array.from(this.#pending.values(), ({ result }) => result));
  }

  hasPendingAdmissions(): boolean {
    return this.#pending.size !== 0;
  }

  fence(executionId: string): AutomationFenceResult {
    const database = this.options.database();
    // This insert and the Session's pre-enqueue reservation compete for the same key.
    // Once a reservation wins, the queue insertion and receipt are synchronous on Node.
    const marker = JSON.stringify({ state: 'FENCED' });
    database
      .prepare('INSERT OR IGNORE INTO automation_execution_receipts (id,receipt) VALUES (?,?)')
      .run(executionId, marker);
    const { receipt } = database
      .prepare('SELECT receipt FROM automation_execution_receipts WHERE id=?')
      .get(executionId) as { receipt: string | null };
    if (receipt === marker) return { executionId, state: 'FENCED' };
    if (receipt === null) return { executionId, state: 'UNKNOWN' };
    return automationReceiptSchema.parse(JSON.parse(receipt));
  }

  // Both target kinds compete with the same durable fence immediately before launching work.
  #reserve(executionId: string, queued?: { sessionId: string; queueItemId: string }) {
    // Hosted FIFO acceptance already has its item ID. Never leave a bare reservation
    // when the provisional item is rolled back because its receipt could not be written.
    const receipt: AutomationReceipt | null = queued
      ? { executionId, state: 'QUEUED', ...queued }
      : null;
    const reservation = this.options
      .database()
      .prepare(
        'INSERT INTO automation_execution_receipts (id,receipt) VALUES (?,?) ON CONFLICT(id) DO NOTHING'
      )
      .run(executionId, receipt === null ? null : JSON.stringify(receipt));
    if (Number(reservation.changes) !== 1) throw new Error('SCHEDULE_TASK_CHANGED');
  }

  #recordReceipt(receipt: AutomationReceipt) {
    this.options
      .database()
      .prepare('UPDATE automation_execution_receipts SET receipt=? WHERE id=?')
      .run(JSON.stringify(receipt), receipt.executionId);
  }

  async beginConversation(executionId: string, signal: AbortSignal) {
    await this.options.permit(executionId, signal);
    signal.throwIfAborted();
    return (queued?: { sessionId: string; queueItemId: string }) => {
      this.#reserve(executionId, queued);
    };
  }
  // A Session already owns this work. Reporting cannot undo a committed start or removal.
  #report(fact: AutomationExecutionFact | AutomationTerminalNotification) {
    try {
      if ('kind' in fact) this.options.publishFact?.(fact);
      else this.options.notifyTerminal?.(fact);
    } catch (error) {
      nodeLog('automation.report.failed', {
        kind: 'kind' in fact ? fact.kind : 'notification',
        executionId: fact.executionId,
        errorCode: safeErrorCode(error, 'SCHEDULE_REPORT_FAILED')
      });
    }
  }

  removeConversationQueueItem(executionId: string, userId: number, queueItemId: string) {
    this.#report({
      kind: 'queueRemoved',
      executionId,
      workspaceId: conversationAutomationScope(userId),
      queueItemId,
      at: Date.now()
    });
  }

  observeConversation(
    executionId: string,
    userId: number,
    sessionId: string,
    runId: string,
    at: number,
    status?: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED'
  ) {
    const address = {
      executionId,
      workspaceId: conversationAutomationScope(userId),
      sessionId,
      runId,
      at
    };
    if (status === undefined) {
      // The durable reservation already prevents replay. Still report the Run if enriching it fails.
      try {
        this.#recordReceipt({ executionId, state: 'SUBMITTED', sessionId, runId });
      } catch (error) {
        nodeLog('automation.receipt.update.failed', {
          executionId,
          errorCode: safeErrorCode(error, 'SCHEDULE_RECEIPT_FAILED')
        });
      }
      this.#report({ ...address, kind: 'started' });
    } else
      this.#report({
        ...address,
        kind: 'finished',
        state: status === 'INTERRUPTED' ? 'CANCELLED' : status
      });
  }

  observe(
    run: NodeAgentRun,
    at: number,
    sessionId: string | undefined,
    status?: RunnerExecutionStatus,
    code?: string,
    session?: AutomationTerminalNotification['session']
  ): boolean {
    if (run.source !== 'SCHEDULED') return false;
    const executionId = run.clientMessageId;
    if (!this.#hasReservation(executionId)) return false;
    const address = {
      executionId,
      workspaceId: run.workspaceId,
      runId: run.id,
      at,
      ...(sessionId === undefined ? {} : { sessionId })
    };
    if (status === undefined) this.#report({ ...address, kind: 'started' });
    else
      this.#report({
        ...address,
        kind: 'finished',
        state:
          status === 'SUCCEEDED'
            ? 'SUCCEEDED'
            : status === 'CANCELLED' || status === 'INTERRUPTED'
              ? 'CANCELLED'
              : 'FAILED',
        ...(code === undefined ? {} : { code })
      });
    if (
      status === 'SUCCEEDED' ||
      status === 'FAILED' ||
      status === 'CANCELLED' ||
      status === 'INTERRUPTED'
    )
      this.#report({
        executionId,
        workspaceId: run.workspaceId,
        runId: run.id,
        outcome: status,
        ...(session === undefined ? {} : { session })
      });
    return true;
  }

  queuedInputRemoved(item: NodeQueueItem): boolean {
    if (item.source !== 'SCHEDULED' || !this.#hasReservation(item.clientMessageId)) return false;
    this.#report({
      kind: 'queueRemoved',
      executionId: item.clientMessageId,
      workspaceId: item.workspaceId,
      queueItemId: item.id,
      at: Date.now()
    });
    return true;
  }

  #hasReservation(id: string): boolean {
    return (
      this.options
        .database()
        .prepare('SELECT 1 FROM automation_execution_receipts WHERE id=?')
        .get(id) !== undefined
    );
  }

  async #admit(dispatch: AutomationDispatch, signal: AbortSignal): Promise<AutomationReceipt> {
    const { source, target, workspaceId } = dispatch;
    if (source !== 'webhook' || target.kind !== 'existing') return this.#execute(dispatch, signal);
    // Register before asynchronous preparation. The Session's FIFO starts only at admission.
    const key = JSON.stringify([workspaceId, target.sessionId]);
    const previous = this.#webhookTails.get(key);
    const { promise, resolve } = Promise.withResolvers<void>();
    // A cancelled waiter can finish immediately, but its successor still depends on its predecessor.
    const tail = previous === undefined ? promise : previous.then(() => promise);
    this.#webhookTails.set(key, tail);
    void tail.then(() => {
      if (this.#webhookTails.get(key) === tail) this.#webhookTails.delete(key);
    });
    try {
      if (previous !== undefined) {
        const cancelled = Promise.withResolvers<never>();
        const onAbort = () => cancelled.reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          await Promise.race([previous, cancelled.promise]);
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      }
      signal.throwIfAborted();
      return await this.#execute(dispatch, signal, resolve);
    } finally {
      resolve();
    }
  }

  async #execute(
    dispatch: AutomationDispatch,
    signal: AbortSignal,
    onAccepted?: () => void
  ): Promise<AutomationReceipt> {
    const { executionId, target } = dispatch;
    const database = this.options.database();
    const previous = database
      .prepare('SELECT receipt FROM automation_execution_receipts WHERE id=?')
      .get(executionId) as { receipt: string | null } | undefined;
    if (previous !== undefined) {
      if (previous.receipt === null) throw new Error('SCHEDULE_SUBMISSION_OUTCOME_UNKNOWN');
      const receipt = automationReceiptSchema.safeParse(JSON.parse(previous.receipt));
      if (!receipt.success) throw new Error('SCHEDULE_TASK_CHANGED');
      return receipt.data;
    }
    signal.throwIfAborted();
    this.options.checkAvailability(dispatch);
    const task = {
      id: dispatch.taskId,
      revision: dispatch.revision,
      workspaceId: dispatch.workspaceId,
      ownerUserId: dispatch.ownerUserId,
      objective: dispatch.objective,
      webhookContext: dispatch.webhookContext,
      runner: target.runner,
      sessionId: target.kind === 'existing' ? target.sessionId : null,
      newSession: target.kind === 'newSession' ? target : null
    };
    let preparedModel: string | null;
    const context = await this.options.execution.prepare(task, (request) => {
      preparedModel = request.modelId;
      return this.options.prepare(
        {
          executionId,
          sessionId: request.sessionId,
          runner: request.runner,
          modelId: request.modelId
        },
        signal
      );
    });
    let receipt: AutomationReceipt | undefined;
    try {
      await this.options.execution.submit(
        task,
        executionId,
        context,
        () => this.#reserve(executionId),
        dispatch.source === 'webhook',
        {
          permit: () => this.options.permit(executionId, signal),
          check: (session) => {
            signal.throwIfAborted();
            this.options.checkAvailability(dispatch);
            if (
              session.workspaceId !== task.workspaceId ||
              session.runner !== task.runner ||
              session.modelId !== preparedModel
            )
              throw new Error('SCHEDULE_SESSION_CHANGED');
          },
          accepted: (result) => {
            receipt = {
              executionId,
              ...(target.kind === 'existing' ? { sessionId: target.sessionId } : {}),
              ...('runId' in result
                ? { state: 'SUBMITTED', runId: result.runId }
                : { state: 'QUEUED', queueItemId: result.queueItemId })
            };
            this.#recordReceipt(receipt);
            // A durable admission is enough to let the next Webhook reach the Session.
            onAccepted?.();
          }
        }
      );
      if (receipt === undefined) throw new Error('SCHEDULE_SUBMISSION_OUTCOME_UNKNOWN');
      return receipt;
    } catch (error) {
      // Session already owns admitted work; a downstream failure cannot erase that fact.
      if (receipt !== undefined) return receipt;
      context.release?.();
      throw error;
    }
  }
}

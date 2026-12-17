import { TextDeltaBuffer } from './text-delta-buffer.js';
import { isDeepStrictEqual } from 'node:util';
import type { NodeConversationTurn } from '../runtime-model.js';
import { runConversationItemId } from '../session/runtime/conversation-projection.js';
import { sessionGroup } from '../session/session-presentation-service.js';
import type { RunEvent, WorkbenchEventCategory } from '@myagentroam/protocol';
import {
  permissionStopSchema,
  runPerformanceSchema,
  runPerformanceUsageSchema
} from '@myagentroam/protocol';
import type { NodeAgentSession } from '../session/contracts.js';
import type { RunnerExecutionStatus } from '../runner/contracts.js';
import { NodeMetrics, nodeLog } from '../operational.js';
import { NodeRuntimeState } from '../runtime-state.js';
import { isPlainRecord } from '../util/records.js';
import { isTerminalRunStatus } from '../session/runtime/type-guards.js';
import { sessionActivityStatus } from './session-recent-activity.js';
import type {
  ExecutionTerminalInput,
  ExecutionTerminalResult
} from './continuous-run-coordinator.js';

// Compare projected public content, not event arrival, revisions or bookkeeping timestamps.
function advancesVisibleResponse(
  event: RunEvent,
  previous: NodeConversationTurn | undefined,
  current: NodeConversationTurn | undefined
): boolean {
  if (!current || !isPlainRecord(event.payload)) return false;
  if (event.eventType === 'text.delta')
    return typeof event.payload.text === 'string' && !!event.payload.text.trim();
  if (event.eventType !== 'conversation.item' || typeof event.payload.itemId !== 'string')
    return false;
  const id = runConversationItemId(event.runId, event.payload.itemId);
  const item = current.items.find((candidate) => candidate.id === id);
  if (!item || !isPlainRecord(item.payload)) return false;
  const before = previous?.items.find((candidate) => candidate.id === id);
  const prior = isPlainRecord(before?.payload) ? before.payload : undefined;
  switch (item.kind) {
    case 'assistant_message':
      return (
        typeof item.payload.text === 'string' &&
        !!item.payload.text.trim() &&
        item.payload.text !== prior?.text
      );
    case 'reasoning':
      return (
        Array.isArray(item.payload.sections) &&
        item.payload.sections.some(
          (section) =>
            isPlainRecord(section) && typeof section.text === 'string' && section.text.trim()
        ) &&
        !isDeepStrictEqual(item.payload.sections, prior?.sections)
      );
    case 'command_execution':
    case 'tool_call':
    case 'file_change':
    case 'plan':
    case 'todo_list':
      return before?.status !== item.status || !isDeepStrictEqual(prior, item.payload);
    default:
      return false;
  }
}

export interface RunEventServiceOptions {
  readonly workSignals?: import('../service/work-signals.js').WorkSignals;
  readonly runtime: NodeRuntimeState;
  readonly metrics: NodeMetrics;
  readonly isBootstrapSession: (sessionId: string) => boolean;
  readonly presentSession: (session: NodeAgentSession) => unknown;
  readonly rejectBootstrap: (sessionId: string, code: string) => void;
  readonly emitWorkbench: (category: WorkbenchEventCategory, payload: unknown) => void;
  readonly cleanupAttachments: (runId: string) => void;
  readonly resetConversationWatch?: (sessionId: string) => void;
  readonly refreshAttachments?: (sessionId: string) => void;
  readonly expireImages: (runId: string) => void;
  readonly scheduleContextRefresh: (sessionId: string) => void;
  readonly refreshWorkspaceSessions: (workspaceId: string) => Promise<void>;
  readonly invalidateSessionNavigation?: (workspaceId: string) => void;
  readonly dispatchQueue: (sessionId: string, delayMs?: number) => Promise<void>;
  readonly executionStarted?: (executionId: string) => void;
  readonly onRunStarted?: (run: import('../runtime-model.js').NodeAgentRun, at: number) => void;
  readonly acceptExecutionTerminal: (input: ExecutionTerminalInput) => ExecutionTerminalResult;
  readonly publishGoalUpdate: (update: NonNullable<ExecutionTerminalResult['goalUpdate']>) => void;
  readonly publishQueueChange: (sessionId: string) => void;
  readonly releaseExecution: (executionId: string) => void;
  readonly onTerminalRun?: (
    run: import('../runtime-model.js').NodeAgentRun,
    status: RunnerExecutionStatus,
    at: number,
    reason?: string
  ) => void;
  readonly observeAgentEvent?: (input: {
    readonly run: import('../runtime-model.js').NodeAgentRun;
    readonly executionId: string;
    readonly eventType: string;
    readonly payload: unknown;
    readonly terminalStatus?: RunnerExecutionStatus;
    readonly runTerminal?: true;
  }) => void;
}

/**
 * Projects normalized execution and request facts. Runtime owns lifecycle, metrics and
 * request ordering; this service owns text coalescing timers, never native usage or attribution.
 */
export class RunEventService {
  private readonly pendingText = new TextDeltaBuffer<string | undefined>(
    (previous, next) => previous === next,
    (runId, itemId, text) =>
      this.emitNow(runId, 'text.delta', { text, ...(itemId === undefined ? {} : { itemId }) })
  );

  constructor(private readonly options: RunEventServiceOptions) {}

  emit(
    runId: string,
    eventType: string,
    payload: unknown,
    status?: RunnerExecutionStatus,
    uncommittedClientMessageId?: string
  ): void {
    if (eventType === 'run.usage') {
      this.emitRequestUsage(runId, payload);
      return;
    }
    if (eventType === 'run.performance') {
      const run = this.options.runtime.getRun(runId);
      if (run === undefined || !isPlainRecord(payload)) return;
      // Only Node can observe public progress; Runner timing must not supply this clock.
      const { lastVisibleResponseAt: _ignored, ...metrics } = payload;
      const parsed = runPerformanceSchema.safeParse({ ...metrics, runId: run.id });
      if (parsed.success && this.options.runtime.updateRunPerformance(runId, parsed.data)) {
        this.pendingText.flush(runId);
        this.options.emitWorkbench('conversation', {
          sessionId: run.sessionId,
          performance: parsed.data
        });
      }
      return;
    }
    if (
      eventType === 'text.delta' &&
      status === undefined &&
      isPlainRecord(payload) &&
      typeof payload.text === 'string'
    ) {
      this.pendingText.enqueue(
        runId,
        typeof payload.itemId === 'string' ? payload.itemId : undefined,
        payload.text
      );
      return;
    }
    this.pendingText.flush(runId);
    this.emitNow(runId, eventType, payload, status, uncommittedClientMessageId);
  }

  /** Projects normalized request facts before accounting; ordering belongs to Runtime. */
  private emitRequestUsage(id: string, payload: unknown): void {
    if (
      !isPlainRecord(payload) ||
      payload.purpose !== 'conversation' ||
      payload.agentRole !== 'root' ||
      typeof payload.requestId !== 'string' ||
      payload.requestId.length === 0 ||
      payload.requestId.length > 256 ||
      typeof payload.revision !== 'number' ||
      !Number.isSafeInteger(payload.revision) ||
      payload.revision < 1 ||
      !['running', 'succeeded', 'failed', 'cancelled', 'interrupted'].some(
        (state) => state === payload.state
      )
    )
      return;
    const parsed =
      payload.state === 'running'
        ? undefined
        : runPerformanceUsageSchema.safeParse({
            inputTokens: payload.inputTokens,
            outputTokens: payload.outputTokens,
            cacheReadTokens: payload.cacheReadTokens
          });
    const usage = parsed?.success ? parsed.data : undefined;
    if (
      !this.options.runtime.updateRunRequestUsage(
        id,
        {
          requestId: payload.requestId,
          revision: payload.revision
        },
        usage
      )
    )
      return;
    const run = this.options.runtime.getRun(id)!;
    this.pendingText.flush(id);
    this.options.emitWorkbench('conversation', {
      sessionId: run.sessionId,
      performance: { runId: run.id, usage }
    });
  }

  clear(): void {
    this.pendingText.clear();
  }

  flushPendingText(runId: string): void {
    this.pendingText.flush(runId);
  }

  private emitNow(
    executionId: string,
    eventType: string,
    payload: unknown,
    executionStatus?: RunnerExecutionStatus,
    uncommittedClientMessageId?: string
  ): void {
    const run = this.options.runtime.getRun(executionId);
    if (run === undefined) return;
    // A Runner's startup acknowledgement is not a separate public Run state.
    const status = executionStatus === 'STARTING' ? 'RUNNING' : executionStatus;
    // Normalized Item updates can enter or exit sleep without transitioning the Run itself.
    const activityBefore =
      this.options.invalidateSessionNavigation &&
      status === undefined &&
      eventType === 'conversation.item'
        ? sessionActivityStatus(this.options.runtime, run.sessionId)
        : undefined;
    const runId = run.id;
    const targetTurn = this.options.runtime.conversationTurnForExecution(executionId);
    const currentTurn = this.options.runtime.conversationTurnForRun(runId);
    const targetsCurrentTurn =
      targetTurn === undefined || currentTurn === undefined || targetTurn.id === currentTurn.id;
    const terminalExecution = status !== undefined && isTerminalRunStatus(status);
    const currentExecutionId = this.options.runtime.currentExecutionId(runId);
    const terminalCurrentExecution =
      terminalExecution &&
      (currentExecutionId === executionId ||
        (currentExecutionId === undefined && executionId === runId));
    const event: RunEvent = {
      runId,
      sequence: this.options.runtime.lastRunSequence(runId) + 1,
      eventType,
      payload
    };
    if (eventType !== 'text.delta') {
      const errorCode =
        (eventType === 'run.failed' || eventType === 'run.rejected') &&
        isPlainRecord(payload) &&
        typeof payload.code === 'string'
          ? payload.code
          : undefined;
      nodeLog('run.event', {
        runId,
        eventType,
        status,
        ...(errorCode === undefined ? {} : { errorCode })
      });
    }
    if (status === 'FAILED') this.options.metrics.runnerFailed();
    let recorded: ReturnType<NodeRuntimeState['appendRunEvent']> = undefined;
    let finalStatus: ExecutionTerminalResult['finalStatus'];
    let observedTerminalStatus: RunnerExecutionStatus | undefined;
    let manuallyInterrupted = false;
    let removedVisibleInput = false;
    if (terminalExecution) {
      const parsedStop = isPlainRecord(payload)
        ? permissionStopSchema.safeParse(payload.permissionStop)
        : undefined;
      const result = this.options.acceptExecutionTerminal({
        executionId,
        sequence: event.sequence,
        eventType,
        payload,
        status,
        ...(uncommittedClientMessageId === undefined ? {} : { uncommittedClientMessageId }),
        ...(parsedStop?.success ? { permissionStop: parsedStop.data } : {})
      });
      recorded = result.recorded;
      if (recorded === undefined) return;
      finalStatus = result.finalStatus;
      removedVisibleInput = result.removedVisibleInput === true;
      // An accepted current Execution can settle while its Run retains the queue and lease.
      observedTerminalStatus = finalStatus;
      if (observedTerminalStatus === undefined && currentExecutionId === executionId)
        observedTerminalStatus = status === 'CANCELLED' ? 'INTERRUPTED' : status;
      manuallyInterrupted = result.manuallyInterrupted;
      if (result.queueChangedSessionId !== undefined)
        this.options.publishQueueChange(result.queueChangedSessionId);
      if (result.goalUpdate !== undefined) this.options.publishGoalUpdate(result.goalUpdate);
    } else {
      try {
        recorded = this.options.runtime.appendRunEvent({
          runId: executionId,
          sequence: event.sequence,
          eventType,
          payload,
          ...(status === undefined ? {} : { status })
        });
      } catch {
        /* A stale Runner callback may race process-local Run cleanup. */
      }
    }
    // If the approval owner already settled this request, there is no new Item to publish.
    if (eventType === 'approval.withdrawn' && recorded === undefined) return;
    if (eventType === 'run.started' || eventType === 'run.running') {
      this.options.executionStarted?.(executionId);
      if (
        recorded !== undefined &&
        targetsCurrentTurn &&
        (executionId === currentExecutionId || executionId === run.id)
      )
        this.options.onRunStarted?.(run, recorded.createdAt);
    }
    if (!terminalExecution) this.options.refreshAttachments?.(run.sessionId);
    const currentRun = status === undefined ? undefined : this.options.runtime.getRun(runId);
    // A late Runner acknowledgement must not override the Run's public stop state.
    const publicStatus = terminalExecution
      ? finalStatus
      : recorded === undefined
        ? undefined
        : currentRun?.status;
    if (recorded !== undefined && targetsCurrentTurn)
      this.options.observeAgentEvent?.({
        run,
        executionId,
        eventType,
        payload,
        ...(observedTerminalStatus === undefined ? {} : { terminalStatus: observedTerminalStatus }),
        ...(finalStatus === undefined ? {} : { runTerminal: true })
      });
    let delegated = false;
    if (
      recorded &&
      this.options.workSignals &&
      (terminalExecution || eventType === 'approval.request')
    ) {
      const turn = targetTurn ?? currentTurn;
      const item = turn?.items.find((entry) => entry.id === turn.userItemId);
      if (item && isPlainRecord(item.payload) && typeof item.payload.clientMessageId === 'string') {
        const target = {
          workspaceId: run.workspaceId,
          sessionId: run.sessionId,
          clientMessageId: item.payload.clientMessageId
        };
        if (terminalExecution)
          delegated = this.options.workSignals.observe(
            target,
            'terminal',
            typeof item.payload.text === 'string' ? item.payload.text : undefined
          );
        else if (isPlainRecord(payload)) {
          const approval = this.options.runtime
            .listApprovals(runId)
            .find((entry) => entry.id === payload.approvalId && entry.status === 'PENDING');
          if (approval)
            delegated = this.options.workSignals.observe(
              target,
              { runId, approvalId: approval.id, expiresAt: approval.expiresAt },
              typeof item.payload.text === 'string' ? item.payload.text : undefined
            );
        }
      }
    }
    const notificationPayload = delegated
      ? undefined
      : this.notificationPayload(
          runId,
          eventType,
          payload,
          finalStatus,
          manuallyInterrupted || !targetsCurrentTurn
        );
    if (publicStatus !== undefined) {
      this.options.emitWorkbench('run', { run: currentRun });
      const session =
        currentRun === undefined
          ? undefined
          : this.options.runtime.getAgentSession(currentRun.sessionId);
      if (session !== undefined)
        this.options.emitWorkbench('session', { session: this.options.presentSession(session) });
    }
    const createdTurn =
      targetsCurrentTurn && targetTurn === undefined && currentTurn === undefined
        ? this.options.runtime.conversationTurnForRun(runId)
        : undefined;
    const projectedTurn =
      this.options.runtime.conversationTurnForExecution(executionId) ??
      this.options.runtime.conversationTurnForRun(runId);
    const previousTurn = targetTurn ?? currentTurn;
    // Piggyback on the content frame so streaming does not double Watch traffic.
    let visibleResponse;
    if (recorded && targetsCurrentTurn && !terminalExecution) {
      const started =
        (eventType === 'run.started' || eventType === 'run.running') && publicStatus === 'RUNNING';
      if (started || advancesVisibleResponse(event, previousTurn, projectedTurn)) {
        const observation = { runId, lastVisibleResponseAt: started ? null : recorded.createdAt };
        if (this.options.runtime.updateRunPerformance(executionId, observation))
          visibleResponse = observation;
      }
    }
    // An item-only event cannot move an earlier row or correct its membership.
    const correctedLayout =
      projectedTurn !== undefined &&
      previousTurn?.id === projectedTurn.id &&
      previousTurn.items.some((previous, index) => {
        const item = projectedTurn.items[index];
        return (
          previous.id !== item?.id ||
          previous.processGroup?.id !== item.processGroup?.id ||
          previous.processGroup?.isStart !== item.processGroup?.isStart
        );
      });
    if (removedVisibleInput) {
      // Ordinary refreshes merge history and would keep the discarded provisional Turn.
      this.options.resetConversationWatch?.(run.sessionId);
    } else if (targetsCurrentTurn) {
      const content =
        createdTurn === undefined && !correctedLayout
          ? {
              event: {
                ...event,
                ...(publicStatus === undefined ? {} : { status: publicStatus }),
                createdAt: recorded?.createdAt ?? Date.now()
              }
            }
          : { turn: createdTurn ?? projectedTurn };
      this.options.emitWorkbench(
        'conversation',
        visibleResponse ? { ...content, visibleResponse } : content
      );
    } else {
      const projectedTurn = this.options.runtime.conversationTurnForExecution(executionId);
      if (projectedTurn !== undefined)
        this.options.emitWorkbench('conversation', { turn: projectedTurn });
    }
    if (
      recorded !== undefined &&
      activityBefore !== undefined &&
      sessionActivityStatus(this.options.runtime, run.sessionId) !== activityBefore
    )
      this.options.invalidateSessionNavigation?.(run.workspaceId);
    const occurredAt = recorded?.createdAt ?? Date.now();
    const terminalNotification =
      notificationPayload !== undefined && terminalCurrentExecution && finalStatus !== undefined;
    if (notificationPayload !== undefined && !terminalNotification) {
      this.emitNotification(runId, event, notificationPayload, occurredAt);
    }
    if (!terminalExecution) return;
    // A completed reply has already been delivered through its own stream event. Only a
    // continuing Run, an exceptional termination, or a pending item needs a final Turn update.
    if (
      !removedVisibleInput &&
      targetsCurrentTurn &&
      createdTurn === undefined &&
      (finalStatus !== 'SUCCEEDED' ||
        targetTurn?.items.some(
          (item) => item.status === 'PENDING' || item.status === 'IN_PROGRESS'
        ))
    ) {
      const turn = this.options.runtime.conversationTurnForRun(runId);
      if (turn !== undefined) this.options.emitWorkbench('conversation', { turn });
    }
    this.options.cleanupAttachments(executionId);
    this.options.expireImages(executionId);
    this.options.releaseExecution(executionId);
    if (!terminalCurrentExecution) return;
    if (finalStatus === undefined) {
      void this.options.dispatchQueue(run.sessionId, status === 'FAILED' ? 15_000 : 0);
      return;
    }
    if (run.source === 'SCHEDULED') {
      const reason =
        isPlainRecord(payload) &&
        typeof payload.code === 'string' &&
        /^[A-Z][A-Z0-9_]{0,127}$/u.test(payload.code)
          ? payload.code
          : undefined;
      this.options.onTerminalRun?.(run, finalStatus, recorded!.createdAt, reason);
    }
    if (this.options.isBootstrapSession(run.sessionId)) {
      this.options.rejectBootstrap(run.sessionId, 'SESSION_START_FAILED');
      return;
    }
    this.options.scheduleContextRefresh(run.sessionId);
    if (run.source !== 'SCHEDULED')
      this.options.onTerminalRun?.(run, finalStatus, recorded!.createdAt);
    const idleSnapshot = this.options.refreshWorkspaceSessions(run.workspaceId);
    this.options.runtime.removeTerminalRun(runId);
    this.options.refreshAttachments?.(run.sessionId);
    if (terminalNotification)
      void idleSnapshot
        .catch(() => undefined)
        .then(() => this.emitNotification(runId, event, notificationPayload!, occurredAt));
  }

  private emitNotification(
    runId: string,
    event: RunEvent,
    payload: Record<string, unknown>,
    occurredAt: number
  ): void {
    nodeLog('run.event', { runId, eventType: 'notification' });
    this.options.emitWorkbench('conversation', {
      event: {
        runId,
        sequence: event.sequence,
        eventType: 'notification',
        payload: { ...payload, occurredAt },
        createdAt: occurredAt
      }
    });
  }

  private notificationPayload(
    runId: string,
    eventType: string,
    payload: unknown,
    status?: RunnerExecutionStatus,
    suppressTerminal = false
  ): Record<string, unknown> | undefined {
    if (eventType === 'notification') return undefined;
    const run = this.options.runtime.getRun(runId);
    if (run === undefined) return undefined;
    if (run.suppressNotifications === true) return undefined;
    if (run.source === 'SCHEDULED' && eventType === 'approval.request') return undefined;
    const session = this.options.runtime.getAgentSession(run.sessionId);
    if (session === undefined) return undefined;
    const base = {
      targetType: 'WORKSPACE_SESSION',
      userId: run.initiatedByUserId,
      workspaceId: run.workspaceId,
      sessionId: run.sessionId,
      sessionTitle: session.customTitle ?? session.runnerTitle ?? session.id,
      sessionGroup: sessionGroup(session),
      runId
    };
    if (!Number.isSafeInteger(base.userId)) return undefined;
    if (status !== undefined && isTerminalRunStatus(status)) {
      if (run.source === 'SCHEDULED') return undefined;
      if (suppressTerminal) return undefined;
      return {
        ...base,
        notificationId: `run:${run.workspaceId}:${runId}`,
        kind: 'RUN_TERMINAL',
        outcome: status
      };
    }
    if (eventType === 'approval.request' && isPlainRecord(payload)) {
      const approvalId = payload.approvalId;
      if (typeof approvalId !== 'string') return undefined;
      return {
        ...base,
        notificationId: `approval:${run.workspaceId}:${runId}:${approvalId}`,
        kind: 'APPROVAL_REQUIRED',
        attentionId: approvalId,
        attentionExpiresAt: this.options.runtime.getApproval(approvalId)?.expiresAt
      };
    }
    if (eventType !== 'conversation.item' || !isPlainRecord(payload)) return undefined;
    if (payload.kind === 'plan' && typeof payload.itemId === 'string')
      return {
        ...base,
        notificationId: `plan:${run.workspaceId}:${runId}:${payload.itemId}`,
        kind: 'PLAN_READY'
      };
    if (
      payload.kind === 'user_input_request' &&
      payload.status === 'PENDING' &&
      typeof payload.itemId === 'string' &&
      isPlainRecord(payload.payload) &&
      Array.isArray(payload.payload.questions) &&
      payload.payload.questions.length > 0
    )
      return {
        ...base,
        notificationId: `user-input:${run.workspaceId}:${runId}:${payload.itemId}`,
        kind: 'USER_INPUT_REQUIRED',
        attentionId: payload.itemId
      };
    return undefined;
  }
}

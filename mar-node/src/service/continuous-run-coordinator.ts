import { executionEnvironment } from '../mcp/secret-environment.js';
import { hasMarctlContext } from '../marctl-guidance.js';
import type { RunnerExecutionContext } from '../runner/execution-context.js';
import type { OrchestrationInputSource } from '../orchestration/input-source.js';
import type {
  ComposerAttachmentFile,
  PermissionStop,
  PreparedExecution
} from '@myagentroam/protocol';
import type { ConnectorBindingIdentity, RunnerExecutionStatus } from '../runner/contracts.js';
import type { GoalState } from './goal-runtime.js';
import type { NodeMcpInstallation, ResolvedMcpServer } from '../mcp/model.js';
import type { NodeAgentRun, NodeMessageAttachmentInput, NodeQueueItem } from '../runtime-model.js';
import type { NodeRuntimeState } from '../runtime-state.js';
import type { NodeAgentSession } from '../session/contracts.js';
import { withNonImageAttachmentPrompt } from '../session/attachments.js';
import { safeErrorCode } from '../util/safe-error.js';
import { withSessionPrompt } from '../runner/personal-instructions.js';
import { prepareComposerResourceInput, withSendDelivery } from './composer-message-input.js';
import { nodeLog } from '../operational.js';
import type { ConnectorVersionReference } from '../connectors/sync.js';
import { CONNECTOR_EXECUTION_RESOURCES } from '../runner/contracts.js';

function releaseConnectorReferences(references: readonly ConnectorVersionReference[]): void {
  void Promise.allSettled(references.map((reference) => reference.release()));
}

export interface PreparedExecutionInput<TAttachment = unknown> {
  readonly orchestrationSource?: OrchestrationInputSource;
  readonly restartMessage?: {
    readonly content: string;
    readonly attachments: readonly NodeMessageAttachmentInput[];
    readonly initiatedByUserId?: number;
  };
  readonly runId: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly input: string;
  readonly prepareSteerInput?: () => string;
  readonly steering?: boolean;
  readonly precedingInput?: string;
  readonly precedingExecutionId?: string;
  readonly clientMessageId?: string;
  readonly attachments: readonly TAttachment[];
  readonly attachmentPaths: readonly string[];
  readonly attachmentFiles?: readonly ComposerAttachmentFile[];
  readonly cwd: string;
  readonly workspacePath?: string;
  readonly externalSessionId: string | null;
  readonly modelId: string | null;
  readonly effort: string | null;
  readonly access: string | null;
  readonly collaborationMode: 'default' | 'plan';
  readonly serviceTier?: 'fast';
  readonly secretEnvironment: Readonly<Record<string, string>>;
  readonly marctl?: NonNullable<PreparedExecution['marctl']>;
  readonly personalInstructions?: string;
  readonly intelligentUi?: boolean;
  readonly goal?: { readonly id: string; readonly revision: number; readonly epoch: number };
  readonly executionContext: RunnerExecutionContext;
  readonly connectorBindings?: readonly ConnectorBindingIdentity[];
  readonly usageGrant?: import('@myagentroam/protocol').ModelUsageGrant;
  readonly computerUse?: unknown;
}

interface AcceptedMessage {
  readonly runId: string;
  readonly sessionId: string;
  readonly clientMessageId: string;
  readonly content: string;
  readonly awaitInitialInputCommit?: boolean;
  readonly queueBehindExisting?: boolean;
  readonly goalInput?: true;
  readonly source?: 'SCHEDULED';
  readonly suppressNotifications?: boolean;
  readonly initiatedByUserId?: number;
  readonly attachments?: readonly NodeMessageAttachmentInput[];
}

type AcceptedSubmission = {
  readonly run?: NodeAgentRun;
  readonly queueItem?: NodeQueueItem;
  readonly created: boolean;
};

interface EnqueueDisposition {
  readonly externalInput?: boolean;
  readonly queuePauseVersion?: number;
  readonly onNativeAccepted?: () => void;
  readonly submissionId: string;
  readonly intent: 'SEND' | 'QUEUE' | 'REPLACE_CURRENT';
  readonly queueBefore: { readonly paused: boolean; readonly itemIds: readonly string[] };
  readonly activeRunId?: string;
  readonly steerTarget?: {
    readonly turnId: string | undefined;
    readonly executionId: string | undefined;
  };
}

interface NativeSteerAdmission {
  sessionId: string;
  readonly queueControlVersion: number | undefined;
  readonly task: Promise<boolean>;
}

export interface ExecutionTerminalInput {
  readonly executionId: string;
  readonly sequence: number;
  readonly eventType: string;
  readonly payload: unknown;
  readonly status: Exclude<RunnerExecutionStatus, 'STARTING' | 'RUNNING'>;
  readonly permissionStop?: PermissionStop;
  readonly uncommittedClientMessageId?: string;
}

export interface ExecutionTerminalResult {
  readonly recorded: ReturnType<NodeRuntimeState['appendRunEvent']>;
  readonly finalStatus?: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
  readonly manuallyInterrupted: boolean;
  readonly removedVisibleInput?: true;
  readonly goalUpdate?: { readonly session: NodeAgentSession; readonly goal: GoalState };
  readonly queueChangedSessionId?: string;
}

export interface ExecutionStop {
  readonly sessionId: string;
  readonly kind: 'permission' | 'unexpected-interruption';
}

export interface ContinuousRunCoordinatorOptions {
  readonly temporaryEnvironment?: import('../mcp/secret-environment.js').TemporaryEnvironmentReader;
  readonly resolveExecutionDirectory?: (session: NodeAgentSession) => Promise<string>;
  readonly supportsNativeSteer?: (runner: RunnerExecutionContext['runner']) => boolean;
  readonly steer?: (
    prepared: PreparedExecutionInput<unknown>,
    item: NodeQueueItem,
    executionId: string
  ) => Promise<import('../runner/contracts.js').RunnerSteerResult>;
  readonly runtime: NodeRuntimeState;
  readonly queueItemRemoved?: (item: NodeQueueItem) => void;
  readonly emitQueue: (workspaceId: string, sessionId: string) => void;
  readonly emitConversation: (turn: unknown) => void;
  readonly clearImages: (id: string) => void;
  readonly cleanupAttachments: (id: string) => void;
  readonly migrateAssets: (previousId: string, nextId: string) => void;
  readonly emitRun: (
    runId: string,
    eventType: string,
    payload: unknown,
    status?: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED'
  ) => void;
  readonly control: (operation: string, payload: Record<string, unknown>) => void;
  readonly stopped: () => boolean;
  readonly markInterrupted: (executionId: string) => void;
  readonly mcps: (workspaceId: string) => readonly NodeMcpInstallation[];
  readonly retainEnvironment?: (environment: Readonly<Record<string, string>>) => () => void;
  readonly mintMarctlExecutionCredential?: (input: {
    readonly parentToken: string;
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly executionId: string;
    readonly userId: number;
  }) => Promise<string>;
  readonly afterExecutionStarted?: (input: PreparedExecutionInput<unknown>) => Promise<void>;
  readonly prepareOrchestrationInput?: (
    run: NodeAgentRun,
    input: PreparedExecutionInput<unknown>
  ) => void;
  readonly afterExecutionSteered?: (input: PreparedExecutionInput<unknown>) => Promise<void>;
  readonly afterExecutionStartFailed?: (
    input: PreparedExecutionInput<unknown>,
    error: unknown
  ) => void;
  readonly marctlGuideMcp?: (scope: {
    userId: number;
    workspaceId: string;
    sessionId: string;
  }) => Promise<ResolvedMcpServer>;
  readonly goalMcp?: (
    input: PreparedExecutionInput<unknown>
  ) => Promise<ResolvedMcpServer | undefined>;
  readonly scheduleMcp?: (
    input: PreparedExecutionInput<unknown>
  ) => Promise<ResolvedMcpServer | undefined>;
  readonly marMcp?: (
    input: PreparedExecutionInput<unknown>
  ) => Promise<ResolvedMcpServer | undefined>;
  readonly goalExecutionPrompt?: (sessionId: string, input: string) => string;
  readonly goalCurrent?: (input: Pick<PreparedExecutionInput, 'sessionId' | 'goal'>) => boolean;
  readonly revokeExecutionMcps?: (executionId: string) => void;
  readonly goalActive?: (sessionId: string) => boolean;
  readonly executionTerminating: (
    executionId: string,
    status: RunnerExecutionStatus,
    stop?: ExecutionStop
  ) =>
    | {
        readonly goalUpdate?: { readonly session: NodeAgentSession; readonly goal: GoalState };
        readonly queueChangedSessionId?: string;
      }
    | undefined;
  readonly keepRunActive: (sessionId: string) => boolean;
}

/** Owns prepared inputs through queue dispatch and settles Node send receipts from Runner facts. */
export class ContinuousRunCoordinator<TAttachment> {
  private readonly initialInputReceipts = new Map<
    string,
    PromiseWithResolvers<string | undefined>
  >();
  private readonly preparedInputs = new Map<string, PreparedExecutionInput<TAttachment>>();
  private readonly environmentLeases = new Map<string, () => void>();
  private readonly connectorLeases = new Map<string, readonly ConnectorVersionReference[]>();
  // A completed handoff needs no wait; the entry still prevents duplicate dispatch.
  private readonly executionDispatches = new Map<string, PromiseWithResolvers<boolean> | null>();
  private readonly startedExecutions = new Set<string>();
  private readonly scheduledSessions = new Map<string, NodeJS.Timeout>();
  private readonly immediateQueueItems = new Set<string>();
  private readonly queueExecutionAdmissions = new Map<
    string,
    Promise<{ readonly run: NodeAgentRun; readonly delivery: string }>
  >();
  private readonly steerInFlight = new Map<string, NativeSteerAdmission>();
  private readonly deferredQueueResumes = new Map<string, number>();
  private suspended = false;

  constructor(private readonly options: ContinuousRunCoordinatorOptions) {}

  // Register before publishing the preparing Run: Stop can settle it before Runner handoff.
  expectInitialInput(runId: string): Promise<string | undefined> {
    if (this.suspended) return Promise.resolve('MESSAGE_INPUT_NOT_CONFIRMED');
    const receipt = Promise.withResolvers<string | undefined>();
    this.initialInputReceipts.set(runId, receipt);
    return receipt.promise;
  }

  pendingInitialInput(runId: string): Promise<string | undefined> | undefined {
    return this.initialInputReceipts.get(runId)?.promise;
  }

  settleSdkInitialInput(
    executionId: string,
    outcome: 'committed' | 'handled' | 'unconfirmed',
    rewindBefore?: string,
    receivedAt?: number
  ): void {
    const run = this.options.runtime.getRun(executionId);
    if (!run || this.options.runtime.currentExecutionId(run.id) !== executionId) return;
    const publish =
      outcome === 'committed' &&
      this.options.runtime.confirmInitialInput(run.id, rewindBefore, receivedAt);
    this.settleInitialInput(
      run.id,
      outcome === 'unconfirmed' ? 'MESSAGE_INPUT_NOT_CONFIRMED' : undefined
    );
    // The SDK commit releases both the HTTP receipt and the staged Conversation item.
    if (publish) {
      try {
        this.publishCurrentTurn(run.id);
      } catch (error) {
        // A live delivery failure cannot change the SDK outcome; snapshots use Runtime state.
        nodeLog('run.initial-input.publish.failed', {
          runId: run.id,
          errorCode: safeErrorCode(error, 'CONVERSATION_PUBLICATION_FAILED')
        });
      }
    }
  }

  private settleInitialInput(runId: string, code: string | undefined): void {
    const receipt = this.initialInputReceipts.get(runId);
    if (receipt === undefined) return;
    if (code !== undefined) this.options.runtime.recordMessagePreparationFailure(runId, code);
    this.initialInputReceipts.delete(runId);
    receipt.resolve(code);
  }

  acceptExecutionTerminal(input: ExecutionTerminalInput): ExecutionTerminalResult {
    const run = this.options.runtime.getRun(input.executionId);
    if (run === undefined) return { recorded: undefined, manuallyInterrupted: false };
    const uncommittedClientMessageId =
      (input.status === 'CANCELLED' ? input.uncommittedClientMessageId : undefined) ??
      this.stoppedBeforeDispatch(run, input);
    // A requested replacement must hand off to its successor; only an unexpected stop pauses FIFO.
    const unexpectedInterruption =
      (input.status === 'INTERRUPTED' || input.status === 'CANCELLED') &&
      run.status !== 'CANCELLING' &&
      !this.options.runtime.isExecutionInterruptRequested(input.executionId);
    const stop: ExecutionStop | undefined =
      input.permissionStop !== undefined
        ? { kind: 'permission', sessionId: run.sessionId }
        : unexpectedInterruption
          ? { kind: 'unexpected-interruption', sessionId: run.sessionId }
          : undefined;
    let accepted: ReturnType<NodeRuntimeState['acceptExecutionTerminal']>;
    try {
      accepted = this.options.runtime.acceptExecutionTerminal({
        runId: input.executionId,
        sequence: input.sequence,
        eventType: input.eventType,
        payload: input.payload,
        status: input.status,
        pauseQueue: stop !== undefined
      });
    } catch {
      return { recorded: undefined, manuallyInterrupted: false };
    }
    const { recorded, interrupted: manuallyInterrupted } = accepted;
    if (recorded === undefined || !accepted.current) return { recorded, manuallyInterrupted };
    if (this.initialInputReceipts.has(run.id))
      this.settleInitialInput(
        run.id,
        uncommittedClientMessageId !== undefined && run.status === 'CANCELLING'
          ? 'MESSAGE_SEND_CANCELLED'
          : safeErrorCode(input.payload, 'MESSAGE_INPUT_NOT_CONFIRMED')
      );
    if (stop?.kind === 'unexpected-interruption') this.retireInterruptedGoalQueue(run.sessionId);
    const goalResult = this.options.executionTerminating(input.executionId, input.status, stop);
    const queue = this.options.runtime.sessionQueue(run.sessionId);
    const nextItemId = this.nextQueueItem(run.sessionId);
    const next =
      nextItemId === undefined ? undefined : this.options.runtime.getQueueItem(nextItemId);
    // Automation approvals and occurrence identity belong to one Run, never to a manual turn.
    const automationBoundary = run.source === 'SCHEDULED' || next?.source === 'SCHEDULED';
    const continues =
      !automationBoundary &&
      run.status !== 'CANCELLING' &&
      stop === undefined &&
      ((!queue.paused && queue.itemIds.length > 0) || this.options.keepRunActive(run.sessionId));
    let finalStatus: ExecutionTerminalResult['finalStatus'];
    if (!continues) {
      finalStatus =
        input.status === 'CANCELLED' || manuallyInterrupted ? 'INTERRUPTED' : input.status;
      this.options.runtime.finishRun(run.id, finalStatus);
    }
    const removedVisibleInput =
      uncommittedClientMessageId !== undefined &&
      this.options.runtime.discardUncommittedInput(input.executionId, uncommittedClientMessageId);
    return {
      recorded,
      manuallyInterrupted,
      ...(finalStatus === undefined ? {} : { finalStatus }),
      ...(removedVisibleInput ? { removedVisibleInput: true } : {}),
      ...goalResult,
      ...(stop === undefined ? {} : { queueChangedSessionId: run.sessionId })
    };
  }

  private stoppedBeforeDispatch(
    run: NodeAgentRun,
    input: ExecutionTerminalInput
  ): string | undefined {
    // Only the dispatch owner can confirm a Stop before run.start. After handoff,
    // lack of visible output or a rewind boundary says nothing about SDK admission.
    const executionId = this.options.runtime.currentExecutionId(run.id);
    if (
      run.runner !== 'mar-agent' ||
      run.status !== 'CANCELLING' ||
      input.status !== 'INTERRUPTED' ||
      input.executionId !== (executionId ?? run.id) ||
      this.executionDispatches.get(input.executionId) === null ||
      this.options.runtime.isExecutionActive(input.executionId) ||
      this.options.runtime.conversationTurnForRun(run.id)?.status !== 'PREPARING'
    )
      return undefined;
    return executionId === undefined
      ? (run.clientMessageId ?? undefined)
      : this.preparedInputs.get(executionId)?.clientMessageId;
  }

  suspend(): void {
    this.suspended = true;
    // Shutdown drains requests before disposing the scheduler and its Runners.
    for (const runId of this.initialInputReceipts.keys())
      this.settleInitialInput(runId, 'MESSAGE_INPUT_NOT_CONFIRMED');
    for (const timer of this.scheduledSessions.values()) clearTimeout(timer);
    this.scheduledSessions.clear();
  }

  resumeScheduling(): void {
    this.suspended = false;
  }

  isImmediate(itemId: string): boolean {
    return this.immediateQueueItems.has(itemId);
  }

  restoreImmediate(itemId: string): void {
    this.immediateQueueItems.add(itemId);
  }

  accept(
    message: AcceptedMessage & { queueBehindExisting?: false },
    environment?: Readonly<Record<string, string>>,
    connectorReferences?: readonly ConnectorVersionReference[],
    onResourcesClaimed?: () => void
  ): AcceptedSubmission & { readonly run: NodeAgentRun };
  accept(
    message: AcceptedMessage,
    environment?: Readonly<Record<string, string>>,
    connectorReferences?: readonly ConnectorVersionReference[],
    onResourcesClaimed?: () => void
  ): AcceptedSubmission;
  accept(
    message: AcceptedMessage,
    environment: Readonly<Record<string, string>> = {},
    connectorReferences: readonly ConnectorVersionReference[] = [],
    onResourcesClaimed?: () => void
  ): AcceptedSubmission {
    const release = this.options.retainEnvironment?.(environment);
    let retained = false;
    // Once claimed, even failed or duplicate submissions are cleaned up here, not by the caller.
    const retain = (id: string) => {
      if (release !== undefined) this.environmentLeases.set(id, release);
      if (connectorReferences.length) this.connectorLeases.set(id, connectorReferences);
      retained = true;
    };
    try {
      onResourcesClaimed?.();
      const active = this.options.runtime.activeSessionRun(message.sessionId);
      const queue = this.options.runtime.sessionQueue(message.sessionId);
      if (
        active === undefined &&
        !(message.queueBehindExisting && (queue.paused || queue.itemIds.length > 0))
      ) {
        const created = this.options.runtime.createMessageRun({
          ...message,
          content: withSendDelivery(message.content, 'start')
        });
        if (created.created) retain(created.run.id);
        return created;
      }
      const created = this.options.runtime.createQueueItem({
        queueItemId: message.runId,
        sessionId: message.sessionId,
        clientMessageId: message.clientMessageId,
        content: message.content,
        ...(message.source === undefined ? {} : { source: message.source }),
        ...(message.goalInput === true ? { goalInput: true as const } : {}),
        ...(message.suppressNotifications === true ? { suppressNotifications: true } : {}),
        ...(message.initiatedByUserId === undefined
          ? {}
          : { initiatedByUserId: message.initiatedByUserId }),
        ...(message.attachments === undefined ? {} : { attachments: message.attachments })
      });
      if (created.created) {
        retain(created.item.id);
        this.options.emitQueue(created.item.workspaceId, created.item.sessionId);
      }
      return {
        ...(active === undefined ? {} : { run: active }),
        queueItem: created.item,
        created: created.created
      };
    } finally {
      if (!retained) {
        release?.();
        releaseConnectorReferences(connectorReferences);
      }
    }
  }

  /** Attach fresh, re-prepared leases to a restored queue item without promoting it to a Run. */
  attachConnectorReferencesToQueueItem(
    queueItemId: string,
    connectorReferences: readonly ConnectorVersionReference[],
    onResourcesClaimed?: () => void
  ): boolean {
    onResourcesClaimed?.();
    if (this.options.runtime.getQueueItem(queueItemId) === undefined) {
      releaseConnectorReferences(connectorReferences);
      throw new Error('MESSAGE_NOT_FOUND');
    }
    if (this.connectorLeases.has(queueItemId)) {
      releaseConnectorReferences(connectorReferences);
      return false;
    }
    if (connectorReferences.length > 0) this.connectorLeases.set(queueItemId, connectorReferences);
    return true;
  }

  prepare(submissionId: string, input: PreparedExecutionInput<TAttachment>): void {
    const run = this.options.runtime.getRun(submissionId);
    const item = this.options.runtime.getQueueItem(submissionId);
    if (run === undefined && item === undefined) throw new Error('MESSAGE_NOT_FOUND');
    if ((run?.sessionId ?? item?.sessionId) !== input.sessionId)
      throw new Error('MESSAGE_SESSION_MISMATCH');
    const release = this.options.retainEnvironment?.(input.secretEnvironment);
    this.environmentLeases.get(submissionId)?.();
    if (release !== undefined) this.environmentLeases.set(submissionId, release);
    this.preparedInputs.set(submissionId, input);
  }

  pending(submissionId: string): PreparedExecutionInput<TAttachment> | undefined {
    return this.preparedInputs.get(submissionId);
  }

  /** Dispatches awaiting Runner start (entry present, handoff not completed) are pending work. */
  hasPendingDispatches(): boolean {
    for (const dispatch of this.executionDispatches.values()) if (dispatch !== null) return true;
    return this.initialInputReceipts.size > 0 || this.queueExecutionAdmissions.size > 0;
  }

  failPreparation(submissionId: string, code: string): void {
    this.remove(submissionId);
    if (this.initialInputReceipts.has(submissionId)) this.settleInitialInput(submissionId, code);
    else this.options.runtime.recordMessagePreparationFailure(submissionId, code);
    const item = this.options.runtime.getQueueItem(submissionId);
    if (item !== undefined) {
      const sessionId = item.sessionId;
      this.deleteQueueItem(item.id);
      const active = this.options.runtime.activeSessionRun(sessionId);
      if (active === undefined || this.options.runtime.currentExecutionId(active.id) !== undefined)
        return;
      if (!this.isMessageRun(active)) {
        this.finishTerminalCommandRun(active);
        return;
      }
      if (this.options.runtime.sessionQueue(sessionId).itemIds.length > 0) {
        this.schedule(sessionId);
        return;
      }
      this.options.emitRun(active.id, 'run.rejected', { code }, 'FAILED');
      return;
    }
    const run = this.options.runtime.getRun(submissionId);
    if (run !== undefined) this.options.emitRun(run.id, 'run.rejected', { code }, 'FAILED');
  }

  settle(
    input: EnqueueDisposition
  ): 'STARTED' | 'QUEUED' | 'ACCEPTED' | Promise<'STARTED' | 'QUEUED' | 'ACCEPTED'> {
    const pending = this.preparedInputs.get(input.submissionId);
    if (
      this.options.resolveExecutionDirectory &&
      pending &&
      this.options.runtime.getQueueItem(input.submissionId)
    ) {
      const version = this.options.runtime.sessionQueue(pending.sessionId).version;
      return this.directoryForInput(input.submissionId, pending).then((cwd) => {
        if (cwd === undefined) return 'QUEUED';
        if (
          !this.inputCurrent(input.submissionId, pending) ||
          this.options.runtime.sessionQueue(pending.sessionId).version !== version
        ) {
          this.schedule(pending.sessionId);
          return 'QUEUED';
        }
        return this.settleReady(input);
      });
    }
    return this.settleReady(input);
  }

  private settleReady(
    input: EnqueueDisposition
  ): 'STARTED' | 'QUEUED' | 'ACCEPTED' | Promise<'STARTED' | 'QUEUED' | 'ACCEPTED'> {
    const pending = this.preparedInputs.get(input.submissionId);
    // Preparation can outlive the Goal. The submission owner will discard a stale receipt.
    if (pending !== undefined && !this.isGoalCurrent(pending)) return 'QUEUED';
    const item = this.options.runtime.getQueueItem(input.submissionId);
    const active = item && this.options.runtime.activeSessionRun(item.sessionId);
    const turn = active && this.options.runtime.conversationTurnForRun(active.id);
    if (
      input.steerTarget &&
      active &&
      active.id === input.activeRunId &&
      turn?.id === input.steerTarget.turnId &&
      this.options.runtime.currentExecutionId(active.id) === input.steerTarget.executionId
    ) {
      const attempt = this.tryNativeSteer(input.submissionId, active, input.onNativeAccepted);
      if (attempt)
        return attempt.task.then((accepted) =>
          accepted
            ? 'ACCEPTED'
            : !this.canApplyNativeSteerIntent(attempt) || this.suspended || this.options.stopped()
              ? 'QUEUED'
              : this.settleFallback(input)
        );
    }
    return this.settleFallback(input);
  }

  private settleFallback(
    input: EnqueueDisposition
  ): 'STARTED' | 'QUEUED' | 'ACCEPTED' | Promise<'STARTED' | 'QUEUED' | 'ACCEPTED'> {
    const prepared = this.preparedInputs.get(input.submissionId);
    const item = this.options.runtime.getQueueItem(input.submissionId);
    const sessionId = prepared?.sessionId ?? item?.sessionId;
    if (sessionId === undefined) throw new Error('SESSION_NOT_FOUND');
    const active = this.options.runtime.activeSessionRun(sessionId);
    const activeTurn = active && this.options.runtime.conversationTurnForRun(active.id);
    const steering =
      input.intent === 'REPLACE_CURRENT' &&
      input.steerTarget !== undefined &&
      active !== undefined &&
      active.id === input.activeRunId &&
      activeTurn?.id === input.steerTarget.turnId &&
      this.canSteer(active) &&
      this.options.runtime.currentExecutionId(active.id) === input.steerTarget.executionId;
    const pauseVersion = this.options.runtime.sessionQueuePauseVersion(sessionId);
    // A newer pause wins over any submission already admitted when it happened.
    if (pauseVersion !== undefined && pauseVersion !== input.queuePauseVersion) return 'QUEUED';
    const intent =
      input.steerTarget !== undefined && !steering
        ? 'SEND'
        : input.externalInput && input.queueBefore.paused && input.intent === 'QUEUE'
          ? 'SEND'
          : input.intent;
    if (active?.status === 'CANCELLING' && intent !== 'REPLACE_CURRENT') {
      if (input.externalInput && item && pauseVersion !== undefined)
        this.deferredQueueResumes.set(item.id, pauseVersion);
      return 'QUEUED';
    }
    if (steering) this.prepareSteering(input.submissionId);
    const executionEnded =
      active !== undefined &&
      this.options.runtime.currentExecutionId(active.id) === undefined &&
      activeTurn !== undefined &&
      (activeTurn.status === 'SUCCEEDED' ||
        activeTurn.status === 'FAILED' ||
        activeTurn.status === 'INTERRUPTED');
    const queueVersionBeforeSettle = this.options.runtime.sessionQueue(sessionId).version;
    const startsAcceptedRun = active !== undefined && input.submissionId === active.id;
    if (startsAcceptedRun || !input.queueBefore.paused || intent !== 'QUEUE')
      this.options.runtime.resumeSessionQueue(sessionId);
    if (
      intent === 'REPLACE_CURRENT' &&
      input.activeRunId !== undefined &&
      active?.id === input.activeRunId &&
      active.source !== 'SCHEDULED' &&
      (input.steerTarget === undefined || steering)
    ) {
      if (item !== undefined) this.immediateQueueItems.add(item.id);
      if (executionEnded) {
        if (item !== undefined) this.options.runtime.prioritizeQueueItem(item.id);
        this.publish(sessionId);
        this.scheduleImmediate(sessionId);
        return 'ACCEPTED';
      }
      if (
        this.options.runtime.currentExecutionId(active.id) === undefined &&
        !this.isMessageRun(active)
      ) {
        if (item !== undefined) this.options.runtime.prioritizeQueueItem(item.id);
        this.publish(sessionId);
        return 'QUEUED';
      }
      this.replace(input.submissionId, active.id);
      return 'ACCEPTED';
    }
    if (startsAcceptedRun) {
      if (this.options.runtime.sessionQueue(sessionId).version !== queueVersionBeforeSettle)
        this.publish(sessionId);
      this.schedule(sessionId);
      return 'STARTED';
    }
    if (
      item !== undefined &&
      prepared?.goal === undefined &&
      this.options.goalActive?.(sessionId)
    ) {
      if (this.options.runtime.sessionQueue(sessionId).version !== queueVersionBeforeSettle)
        this.publish(sessionId);
      return 'QUEUED';
    }
    if (active === undefined && item !== undefined) {
      if (input.queueBefore.paused && intent === 'SEND')
        this.options.runtime.prioritizeQueueItem(item.id);
      return this.startIdleQueue(sessionId).then((started) =>
        started === item.id ? 'STARTED' : 'QUEUED'
      );
    }
    if (executionEnded && item !== undefined) {
      if (input.queueBefore.paused && intent === 'SEND') {
        this.options.runtime.prioritizeQueueItem(item.id);
        this.publish(sessionId);
      }
      this.schedule(sessionId);
      return this.nextQueueItem(sessionId) === item.id ? 'STARTED' : 'QUEUED';
    }
    if (this.options.runtime.sessionQueue(sessionId).version !== queueVersionBeforeSettle)
      this.publish(sessionId);
    return 'QUEUED';
  }

  executeQueueItem(
    itemId: string
  ):
    | { readonly run: NodeAgentRun; readonly delivery: string }
    | Promise<{ readonly run: NodeAgentRun; readonly delivery: string }> {
    const inFlight = this.queueExecutionAdmissions.get(itemId);
    if (inFlight !== undefined) return inFlight;
    const pending = this.preparedInputs.get(itemId);
    if (this.options.resolveExecutionDirectory && pending) {
      const task = this.directoryForInput(itemId, pending, true)
        .then((cwd) => {
          if (cwd === undefined || !this.inputCurrent(itemId, pending))
            throw new Error('QUEUE_ITEM_INVALID');
          return this.executeQueueItemReady(itemId);
        })
        .finally(() => {
          if (this.queueExecutionAdmissions.get(itemId) === task)
            this.queueExecutionAdmissions.delete(itemId);
        });
      this.queueExecutionAdmissions.set(itemId, task);
      return task;
    }
    return this.executeQueueItemReady(itemId);
  }

  private executeQueueItemReady(
    itemId: string
  ):
    | { readonly run: NodeAgentRun; readonly delivery: string }
    | Promise<{ readonly run: NodeAgentRun; readonly delivery: string }> {
    const item = this.requirePreparedItem(itemId);
    const active = this.options.runtime.activeSessionRun(item.sessionId);
    if (active) {
      const attempt = this.tryNativeSteer(itemId, active);
      if (attempt)
        return attempt.task.then((accepted) =>
          accepted
            ? { run: active, delivery: 'ACCEPTED' }
            : !this.canApplyNativeSteerIntent(attempt) || this.suspended || this.options.stopped()
              ? { run: active, delivery: 'QUEUED' }
              : this.executeQueueItemFallback(itemId)
        );
    }
    return this.executeQueueItemFallback(itemId);
  }

  private tryNativeSteer(
    itemId: string,
    active: NodeAgentRun,
    onAccepted?: () => void
  ): NativeSteerAdmission | undefined {
    const previous = this.steerInFlight.get(itemId);
    if (previous) return previous;
    const steer = this.options.steer;
    if (
      active.source === 'SCHEDULED' ||
      this.options.runtime.getQueueItem(itemId)?.source === 'SCHEDULED' ||
      this.suspended ||
      this.options.stopped() ||
      !steer ||
      !this.canSteer(active)
    )
      return undefined;
    const executionId = this.options.runtime.currentExecutionId(active.id);
    if (!executionId) return undefined;
    const item = this.options.runtime.getQueueItem(itemId)!;
    const pending = this.preparedInputs.get(itemId)!;
    if (this.options.supportsNativeSteer?.(pending.executionContext.runner) === false)
      return undefined;
    this.prepareSteering(itemId);
    const prepared = this.preparedInputs.get(itemId)!;
    const queueControlVersion = this.options.runtime.sessionQueueControlVersion(item.sessionId);
    const release = this.options.runtime.reserveQueueItem(itemId);
    const dispatch = this.executionDispatches.get(executionId);
    const deliver = () =>
      steer(
        {
          ...prepared,
          input: withSendDelivery(prepared.input, 'continue', prepared.precedingInput)
        },
        { ...item, content: withSendDelivery(item.content, 'continue') },
        executionId
      );
    let attempt: ReturnType<NonNullable<ContinuousRunCoordinatorOptions['steer']>>;
    try {
      attempt = dispatch
        ? dispatch.promise.then((dispatched) =>
            dispatched ? deliver() : { status: 'notAccepted' as const }
          )
        : deliver();
    } catch (error) {
      release();
      throw error;
    }
    const task = attempt
      .then(async (result) => {
        const current = this.preparedInputs.get(itemId);
        if (result.status === 'notAccepted') {
          // Return ordinary input before releasing FIFO ownership. An eligible fallback can steer again.
          if (current?.steering && !pending.steering)
            this.preparedInputs.set(itemId, { ...current, input: pending.input, steering: false });
          return false;
        }
        const currentPrepared = current ?? prepared;
        onAccepted?.();
        this.options.runtime.consumeSteeredQueueItem(itemId, active.id);
        this.immediateQueueItems.delete(itemId);
        if (this.canApplyNativeSteerIntent(admission))
          this.options.runtime.resumeSessionQueue(admission.sessionId);
        this.options.clearImages(itemId);
        if (currentPrepared.goal !== undefined && this.isGoalCurrent(currentPrepared)) {
          const current = this.preparedInputs.get(executionId);
          if (current !== undefined)
            this.preparedInputs.set(executionId, { ...current, goal: currentPrepared.goal });
        }
        try {
          await this.options.afterExecutionSteered?.({
            ...currentPrepared,
            sessionId: admission.sessionId,
            runId: executionId
          });
        } catch (error) {
          nodeLog('queue.native_steer.continuation_failed', {
            level: 'warn',
            sessionId: admission.sessionId,
            executionId,
            code: safeErrorCode(error, 'NATIVE_STEER_CONTINUATION_FAILED')
          });
        }
        this.remove(itemId);
        // Publication is best effort after ownership transfers; it cannot undo SDK acceptance.
        for (const notify of [
          () => {
            if (result.status === 'accepted')
              this.options.emitRun(executionId, 'conversation.item', result.item);
          },
          () => this.publish(admission.sessionId)
        ]) {
          try {
            notify();
          } catch {
            nodeLog('queue.native_steer.notification_failed', {
              level: 'warn',
              sessionId: admission.sessionId,
              executionId
            });
          }
        }
        return true;
      })
      .finally(() => {
        release();
        this.steerInFlight.delete(itemId);
        this.schedule(admission.sessionId);
      });
    const admission: NativeSteerAdmission = {
      sessionId: item.sessionId,
      queueControlVersion,
      task
    };
    this.steerInFlight.set(itemId, admission);
    return admission;
  }

  private canApplyNativeSteerIntent(admission: NativeSteerAdmission): boolean {
    return (
      this.options.runtime.sessionQueueControlVersion(admission.sessionId) ===
      admission.queueControlVersion
    );
  }

  private async executeQueueItemFallback(itemId: string): Promise<{
    readonly run: NodeAgentRun;
    readonly delivery: string;
  }> {
    const item = this.requirePreparedItem(itemId);
    const active = this.options.runtime.activeSessionRun(item.sessionId);
    if (active !== undefined && (active.source === 'SCHEDULED' || item.source === 'SCHEDULED'))
      return { run: active, delivery: 'QUEUED' };
    if (active !== undefined && this.canSteer(active)) this.prepareSteering(item.id);
    this.immediateQueueItems.add(item.id);
    this.options.runtime.resumeSessionQueue(item.sessionId);
    this.options.runtime.prioritizeQueueItem(item.id);
    if (active !== undefined) {
      if (this.options.runtime.currentExecutionId(active.id) !== undefined)
        this.replace(item.id, active.id, false);
      else {
        this.publish(item.sessionId);
        if (this.isMessageRun(active)) this.scheduleImmediate(item.sessionId);
      }
      return { run: active, delivery: 'ACCEPTED' };
    }
    await this.startIdleQueue(item.sessionId, true);
    const started = this.options.runtime.activeSessionRun(item.sessionId);
    if (started === undefined) throw new Error('RUN_NOT_FOUND');
    return { run: started, delivery: 'STARTED' };
  }

  private canSteer(active: NodeAgentRun): boolean {
    const turn = this.options.runtime.conversationTurnForRun(active.id);
    return turn === undefined
      ? !this.isMessageRun(active)
      : this.options.runtime.currentExecutionId(active.id) !== undefined &&
          !['SUCCEEDED', 'FAILED', 'INTERRUPTED'].includes(turn.status);
  }

  private prepareSteering(itemId: string): void {
    const prepared = this.preparedInputs.get(itemId);
    if (prepared?.prepareSteerInput === undefined || prepared.steering) return;
    const input = prepareComposerResourceInput(
      prepared.prepareSteerInput(),
      prepared.cwd,
      prepared.workspacePath ?? prepared.cwd
    );
    this.preparedInputs.set(itemId, { ...prepared, input, steering: true });
  }

  updatePreparedInput(itemId: string, input: string, prepareSteerInput?: () => string): void {
    const pending = this.preparedInputs.get(itemId);
    if (pending === undefined) return;
    const resources = prepareComposerResourceInput(
      input,
      pending.cwd,
      pending.workspacePath ?? pending.cwd
    );
    this.preparedInputs.set(itemId, {
      ...pending,
      ...(prepareSteerInput === undefined ? {} : { prepareSteerInput }),
      ...(pending.restartMessage === undefined
        ? {}
        : {
            restartMessage: {
              ...pending.restartMessage,
              content: this.options.runtime.getQueueItem(itemId)?.content ?? input
            }
          }),
      input: withNonImageAttachmentPrompt(
        pending.precedingInput === undefined
          ? resources
          : `${pending.precedingInput}\n\n${resources}`,
        pending.attachmentPaths,
        pending.attachmentFiles
      )
    });
  }

  deleteQueueItem(itemId: string, publish = true): void {
    const item = this.options.runtime.getQueueItem(itemId);
    if (item === undefined) throw new Error('QUEUE_ITEM_INVALID');
    this.options.runtime.deleteQueueItem(item.id);
    this.options.queueItemRemoved?.(item);
    this.remove(item.id);
    this.options.clearImages(item.id);
    this.options.cleanupAttachments(item.id);
    if (publish) {
      this.options.emitQueue(item.workspaceId, item.sessionId);
      // Removing a preparing head can unblock an already-resumed idle queue.
      const queue = this.options.runtime.sessionQueue(item.sessionId);
      if (
        !queue.paused &&
        queue.itemIds.length > 0 &&
        this.options.runtime.activeSessionRun(item.sessionId) === undefined
      )
        this.schedule(item.sessionId);
    }
  }

  publishCurrentTurn(runId: string): void {
    const turn = this.options.runtime.conversationTurnForRun(runId);
    if (turn !== undefined) this.options.emitConversation(turn);
  }

  publish(sessionId: string): void {
    const session = this.options.runtime.getAgentSession(sessionId);
    if (session === undefined) throw new Error('SESSION_NOT_FOUND');
    this.options.emitQueue(session.workspaceId, session.id);
  }

  replace(itemId: string, activeRunId: string, prioritize = true): void {
    const item = this.requirePreparedItem(itemId);
    const active = this.options.runtime.getRun(activeRunId);
    if (active === undefined || item.sessionId !== active.sessionId)
      throw new Error('QUEUE_ITEM_INVALID');
    if (prioritize) this.options.runtime.prioritizeQueueItem(item.id);
    this.publish(item.sessionId);
    const executionId = this.options.runtime.currentExecutionId(active.id);
    if (executionId === undefined) throw new Error('RUN_EXECUTION_NOT_FOUND');
    if (!this.startedExecutions.has(executionId)) {
      const current = this.preparedInputs.get(executionId);
      const replacement = this.preparedInputs.get(item.id);
      if (
        current !== undefined &&
        replacement !== undefined &&
        !this.options.supportsNativeSteer?.(current.executionContext.runner) &&
        replacement.precedingExecutionId !== executionId
      )
        this.preparedInputs.set(item.id, {
          ...replacement,
          precedingExecutionId: executionId,
          precedingInput: current.input,
          input: `${current.input}\n\n${replacement.input}`
        });
    }
    this.options.markInterrupted(executionId);
    this.options.control('run.interrupt', { runId: executionId });
  }

  async resume(sessionId: string): Promise<void> {
    const session = this.options.runtime.getAgentSession(sessionId);
    if (!session) throw new Error('SESSION_NOT_FOUND');
    const version = this.options.runtime.sessionQueue(sessionId).version;
    if (this.options.resolveExecutionDirectory) {
      try {
        await this.options.resolveExecutionDirectory(session);
      } catch (error) {
        if (
          this.options.runtime.getAgentSession(sessionId)?.id === session.id &&
          this.options.runtime.sessionQueue(sessionId).version === version
        )
          this.pauseForDirectory(sessionId, error);
        throw error;
      }
      if (
        this.options.runtime.getAgentSession(sessionId)?.id !== session.id ||
        this.options.runtime.sessionQueue(sessionId).version !== version
      )
        return;
    }
    this.options.runtime.resumeSessionQueue(sessionId);
    if (this.suspended || this.options.stopped()) return;
    await this.startIdleQueue(sessionId, true);
  }

  schedule(sessionId: string, delayMs = 0): void {
    if (this.suspended) return;
    if (this.scheduledSessions.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.scheduledSessions.delete(sessionId);
      if (!this.options.stopped())
        void this.dispatch(sessionId).catch((error) =>
          nodeLog('queue.dispatch.failed', {
            sessionId,
            code: safeErrorCode(error, 'QUEUE_DISPATCH_FAILED')
          })
        );
    }, delayMs);
    this.scheduledSessions.set(sessionId, timer);
    timer.unref();
  }

  private scheduleImmediate(sessionId: string): void {
    const timer = this.scheduledSessions.get(sessionId);
    if (timer !== undefined) clearTimeout(timer);
    this.scheduledSessions.delete(sessionId);
    this.schedule(sessionId);
  }

  async dispatch(sessionId: string): Promise<void> {
    if (this.suspended || this.options.stopped()) return;
    if (this.hasNativeSteerInFlight(sessionId)) return;
    const active = this.options.runtime.activeSessionRun(sessionId);
    if (active?.status === 'CANCELLING') return;
    this.resumeDeferredQueue(sessionId);
    if (active === undefined) {
      await this.startIdleQueue(sessionId);
      return;
    }
    let executionId = this.options.runtime.currentExecutionId(active.id);
    // Immediate commands own a root Runner handle without a normal message Execution.
    if (executionId === undefined && this.options.runtime.isExecutionActive(active.id)) return;
    if (executionId !== undefined && this.executionDispatches.has(executionId)) return;
    let pending =
      executionId === undefined
        ? this.preparedInputs.get(active.id)
        : this.preparedInputs.get(executionId);
    let executionCwd = pending?.cwd;
    if (pending && this.options.resolveExecutionDirectory) {
      const key = executionId ?? active.id;
      executionCwd = await this.directoryForInput(key, pending);
      if (
        executionCwd === undefined ||
        !this.inputCurrent(key, pending) ||
        this.options.runtime.activeSessionRun(sessionId)?.id !== active.id ||
        this.options.runtime.currentExecutionId(active.id) !== executionId
      )
        return;
    }
    if (executionId === undefined && pending === undefined) {
      const itemId = this.nextQueueItem(sessionId);
      if (itemId === undefined) return;
      pending = this.preparedInputs.get(itemId);
      if (pending === undefined) return;
      const item = this.options.runtime.getQueueItem(itemId);
      if (item === undefined) return;
      if (this.options.resolveExecutionDirectory) {
        const version = this.options.runtime.sessionQueue(sessionId).version;
        executionCwd = await this.directoryForInput(itemId, pending);
        if (executionCwd === undefined) return;
        if (
          !this.inputCurrent(itemId, pending) ||
          this.options.runtime.activeSessionRun(sessionId)?.id !== active.id ||
          this.options.runtime.currentExecutionId(active.id) !== undefined ||
          this.options.runtime.sessionQueue(sessionId).version !== version ||
          this.nextQueueItem(sessionId) !== itemId
        ) {
          this.schedule(sessionId);
          return;
        }
      }
      if (!this.isGoalCurrent(pending)) {
        this.deleteQueueItem(item.id);
        this.schedule(sessionId);
        return;
      }
      this.prioritizeNextQueueItem(sessionId, itemId);
      // A Goal can advance to another Turn without starting another Run. Record the
      // actual dispatch decision in both the public Turn and the native history input.
      pending = {
        ...pending,
        input: withSendDelivery(pending.input, 'continue', pending.precedingInput)
      };
      if (
        this.options.runtime.claimNextQueueItem(
          sessionId,
          withNonImageAttachmentPrompt(
            withSendDelivery(item.content, 'continue'),
            pending.attachmentPaths,
            pending.attachmentFiles
          )
        ) === undefined
      )
        return;
      const execution = this.options.runtime.createExecution(active.id);
      executionId = execution.id;
      this.immediateQueueItems.delete(itemId);
      this.movePreparedInput(itemId, execution.id, pending);
      this.publish(sessionId);
      const turn = this.options.runtime.conversationTurnForExecution(execution.id);
      if (turn === undefined) throw new Error('RUN_TURN_NOT_FOUND');
      this.options.emitConversation(turn);
    } else if (executionId === undefined && pending !== undefined) {
      if (!this.isGoalCurrent(pending)) {
        this.rejectStaleGoal(active.id);
        return;
      }
      const execution = this.options.runtime.createExecution(active.id);
      executionId = execution.id;
      this.movePreparedInput(active.id, execution.id, pending);
    }
    if (executionId === undefined || pending === undefined) return;
    if (this.executionDispatches.has(executionId)) return;
    if (!this.isGoalCurrent(pending)) {
      this.rejectStaleGoal(executionId);
      return;
    }
    const dispatch = Promise.withResolvers<boolean>();
    this.executionDispatches.set(executionId, dispatch);
    let dispatched = false;
    let connectorReferences: readonly ConnectorVersionReference[] | undefined;
    try {
      // Capabilities belong to this Execution, never the Run or a claimed QueueItem.
      const executionInput: PreparedExecutionInput<unknown> = {
        ...pending,
        cwd: executionCwd ?? pending.cwd,
        runId: executionId
      };
      const { MAR_CTL_USER_TOKEN: parentToken, ...runnerEnvironment } = pending.secretEnvironment;
      // Only legacy and Node-originated inputs still derive a credential via Server.
      // A prepared dispatch already carries the usable token and must not exchange it.
      const mintCredential = async () => {
        if (parentToken === undefined) return undefined;
        const execution = this.options.runtime.executionSnapshot(executionId);
        if (
          !this.options.mintMarctlExecutionCredential ||
          !execution ||
          execution.sessionId !== pending.sessionId ||
          execution.runId !== active.id ||
          !Number.isSafeInteger(active.initiatedByUserId)
        )
          throw new Error('MARCTL_EXECUTION_AUTHORIZATION_INVALID');
        return this.options.mintMarctlExecutionCredential({
          parentToken,
          workspaceId: pending.workspaceId,
          sessionId: pending.sessionId,
          executionId,
          userId: active.initiatedByUserId!
        });
      };
      const owner = pending.restartMessage?.initiatedByUserId ?? active.initiatedByUserId;
      const [goalMcp, scheduleMcp, marMcp, executionToken, temporary] = await Promise.all([
        pending.goal === undefined ? undefined : this.options.goalMcp?.(executionInput),
        this.options.scheduleMcp?.(executionInput),
        this.options.marMcp?.(executionInput),
        pending.marctl?.token ?? mintCredential(),
        owner === undefined
          ? undefined
          : this.options.temporaryEnvironment?.({ userId: owner, workspaceId: pending.workspaceId })
      ]);
      const secretEnvironment = {
        ...executionEnvironment(runnerEnvironment, temporary),
        ...(executionToken === undefined ? {} : { MAR_CTL_USER_TOKEN: executionToken }),
        MAR_CTL_NODE_ID: this.options.runtime.getAgentSession(pending.sessionId)?.nodeId ?? '',
        MAR_CTL_WORKSPACE_ID: pending.workspaceId,
        MAR_CTL_SESSION_ID:
          this.options.runtime.getAgentSession(pending.sessionId)?.id ?? pending.sessionId,
        MAR_CTL_RUN_ID: active.id,
        MAR_CTL_RUNNER: pending.executionContext.runner
      };
      const cliMcp =
        active.initiatedByUserId !== undefined &&
        hasMarctlContext({ ...secretEnvironment, MAR_CTL_CONTEXT_REQUIRED: '1' })
          ? await this.options.marctlGuideMcp?.({
              userId: active.initiatedByUserId,
              workspaceId: pending.workspaceId,
              sessionId: pending.sessionId
            })
          : undefined;
      if (
        this.suspended ||
        this.options.stopped() ||
        !this.executionDispatches.has(executionId) ||
        this.options.runtime.activeSessionRun(pending.sessionId)?.id !== active.id ||
        this.options.runtime.currentExecutionId(active.id) !== executionId
      )
        return;
      if (this.options.runtime.isExecutionInterruptRequested(executionId)) {
        this.options.emitRun(
          executionId,
          'run.interrupted',
          { code: 'USER_INTERRUPTED' },
          'INTERRUPTED'
        );
        return;
      }
      if (!this.isGoalCurrent(pending)) {
        this.executionDispatches.delete(executionId);
        this.rejectStaleGoal(executionId);
        return;
      }
      const personalInstructions = withSessionPrompt(
        pending.personalInstructions,
        this.options.runtime.getAgentSession(pending.sessionId)?.sessionPrompt
      );
      this.options.prepareOrchestrationInput?.(active, executionInput);
      // A local Runner may publish a terminal event synchronously. Detach before dispatch
      // so terminal cleanup cannot release its pins; a thrown start leaves rollback here.
      connectorReferences = this.connectorLeases.get(executionId);
      this.connectorLeases.delete(executionId);
      this.options.control('run.start', {
        ...(pending.usageGrant === undefined ? {} : { usageGrant: pending.usageGrant }),
        runId: executionId,
        sessionId: pending.sessionId,
        workspaceId: pending.workspaceId,
        ...pending.executionContext,
        input:
          pending.goal === undefined
            ? pending.input
            : (this.options.goalExecutionPrompt?.(pending.sessionId, pending.input) ??
              pending.input),
        ...(pending.clientMessageId === undefined
          ? {}
          : { clientMessageId: pending.clientMessageId }),
        ...(pending.attachments.length === 0 ? {} : { attachments: pending.attachments }),
        cwd: executionCwd ?? pending.cwd,
        ...(pending.externalSessionId === null
          ? {}
          : { externalSessionId: pending.externalSessionId }),
        ...(pending.modelId === null ? {} : { model: pending.modelId }),
        ...(pending.effort === null ? {} : { effort: pending.effort }),
        ...(pending.access === null ? {} : { access: pending.access }),
        collaborationMode: pending.collaborationMode,
        ...(pending.serviceTier === undefined ? {} : { serviceTier: pending.serviceTier }),
        secretEnvironment,
        ...(personalInstructions === undefined ? {} : { personalInstructions }),
        ...(pending.intelligentUi === undefined ? {} : { intelligentUi: pending.intelligentUi }),
        ...(pending.computerUse === undefined ? {} : { computerUse: pending.computerUse }),
        mcpInstallations: this.options.mcps(pending.workspaceId),
        executionMcpServers: [goalMcp, scheduleMcp, marMcp, cliMcp].filter(
          (server): server is ResolvedMcpServer => server !== undefined
        ),
        ...(connectorReferences === undefined
          ? {}
          : {
              [CONNECTOR_EXECUTION_RESOURCES]: { references: connectorReferences }
            })
      } as Record<string | symbol, unknown>);
      dispatched = true;
    } catch (error) {
      if (connectorReferences !== undefined) releaseConnectorReferences(connectorReferences);
      this.options.emitRun(
        executionId,
        'run.rejected',
        { code: safeErrorCode(error, 'RUN_START_FAILED') },
        'FAILED'
      );
    } finally {
      if (dispatched && this.executionDispatches.get(executionId) === dispatch)
        this.executionDispatches.set(executionId, null);
      dispatch.resolve(dispatched);
      if (!dispatched) this.options.revokeExecutionMcps?.(executionId);
    }
  }

  executionStarted(executionId: string): void {
    if (this.startedExecutions.has(executionId)) return;
    const pending = this.preparedInputs.get(executionId);
    if (pending === undefined) return;
    this.startedExecutions.add(executionId);
    void this.options
      .afterExecutionStarted?.(pending as PreparedExecutionInput<unknown>)
      .catch((error) =>
        this.options.afterExecutionStartFailed?.(pending as PreparedExecutionInput<unknown>, error)
      );
  }

  hasExecutionStarted(executionId: string): boolean {
    return this.startedExecutions.has(executionId);
  }

  migrateSession(previousId: string, nextId: string): void {
    for (const [id, pending] of this.preparedInputs)
      if (pending.sessionId === previousId)
        this.preparedInputs.set(id, { ...pending, sessionId: nextId, externalSessionId: nextId });
    for (const admission of this.steerInFlight.values())
      if (admission.sessionId === previousId) admission.sessionId = nextId;
    const timer = this.scheduledSessions.get(previousId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.scheduledSessions.delete(previousId);
      this.schedule(nextId);
    }
  }

  remove(id: string): void {
    this.deferredQueueResumes.delete(id);
    this.immediateQueueItems.delete(id);
    this.environmentLeases.get(id)?.();
    this.environmentLeases.delete(id);
    const connectorReferences = this.connectorLeases.get(id);
    if (connectorReferences !== undefined) releaseConnectorReferences(connectorReferences);
    this.connectorLeases.delete(id);
    this.preparedInputs.delete(id);
    this.executionDispatches.get(id)?.resolve(false);
    this.executionDispatches.delete(id);
    this.startedExecutions.delete(id);
  }

  // Idle queues promote through a new Run ID before dispatch. All resources follow the input.
  private movePreparedInput(
    previousId: string,
    nextId: string,
    pending: PreparedExecutionInput<TAttachment>
  ): void {
    this.preparedInputs.delete(previousId);
    this.preparedInputs.set(nextId, { ...pending, runId: nextId });
    const lease = this.environmentLeases.get(previousId);
    this.environmentLeases.delete(previousId);
    if (lease !== undefined) this.environmentLeases.set(nextId, lease);
    const references = this.connectorLeases.get(previousId);
    this.connectorLeases.delete(previousId);
    if (references !== undefined) this.connectorLeases.set(nextId, references);
    this.options.migrateAssets(previousId, nextId);
  }

  removeGoalQueue(
    sessionId: string,
    preservedGoal?: { readonly id: string; readonly revision: number },
    preservedSubmissionId?: string,
    publish = true
  ): boolean {
    let changed = false;
    for (const [id, pending] of this.preparedInputs) {
      if (id === preservedSubmissionId) continue;
      // Native admission owns receiving items until its receipt settles.
      if (this.steerInFlight.has(id)) continue;
      if (pending.sessionId !== sessionId || pending.goal === undefined) continue;
      if (pending.goal.id === preservedGoal?.id && pending.goal.revision === preservedGoal.revision)
        continue;
      const item = this.options.runtime.getQueueItem(id);
      if (item !== undefined) {
        this.deleteQueueItem(id, publish);
        changed = true;
      }
    }
    return changed;
  }

  private retireInterruptedGoalQueue(sessionId: string): void {
    for (const id of this.options.runtime.sessionQueue(sessionId).itemIds) {
      const steer = this.steerInFlight.get(id);
      if (this.options.runtime.getQueueItem(id)?.goalInput === true) {
        // Ownership is known at admission, before preparation installs a Goal reference.
        if (steer === undefined) this.deleteQueueItem(id, false);
        continue;
      }
      const pending = this.preparedInputs.get(id);
      if (pending?.goal === undefined) continue;
      // User guidance remains ordinary FIFO work if a native receipt does not consume it.
      const { goal: _goal, ...ordinary } = pending;
      this.preparedInputs.set(id, ordinary);
    }
  }

  removePendingQueue(sessionId: string, preservedItemId?: string): void {
    for (const itemId of [...this.options.runtime.sessionQueue(sessionId).itemIds]) {
      if (itemId === preservedItemId) continue;
      this.deleteQueueItem(itemId);
    }
  }

  clear(): void {
    for (const runId of this.initialInputReceipts.keys())
      this.settleInitialInput(runId, 'MESSAGE_INPUT_NOT_CONFIRMED');
    for (const release of this.environmentLeases.values()) release();
    this.environmentLeases.clear();
    for (const references of this.connectorLeases.values()) releaseConnectorReferences(references);
    this.connectorLeases.clear();
    this.preparedInputs.clear();
    for (const dispatch of this.executionDispatches.values()) dispatch?.resolve(false);
    this.executionDispatches.clear();
    this.startedExecutions.clear();
    this.immediateQueueItems.clear();
    this.queueExecutionAdmissions.clear();
    this.deferredQueueResumes.clear();
    for (const timer of this.scheduledSessions.values()) clearTimeout(timer);
    this.scheduledSessions.clear();
  }

  runTerminated(sessionId: string): void {
    const queue = this.options.runtime.sessionQueue(sessionId);
    if (
      (!queue.paused && queue.itemIds.length > 0) ||
      [...this.deferredQueueResumes.keys()].some(
        (id) => this.options.runtime.getQueueItem(id)?.sessionId === sessionId
      )
    )
      this.schedule(sessionId);
  }

  private resumeDeferredQueue(sessionId: string): void {
    for (const [id, pauseVersion] of this.deferredQueueResumes) {
      const item = this.options.runtime.getQueueItem(id);
      if (item?.sessionId !== sessionId) continue;
      this.deferredQueueResumes.delete(id);
      if (this.options.runtime.sessionQueuePauseVersion(sessionId) !== pauseVersion) continue;
      this.options.runtime.resumeSessionQueue(sessionId);
      if (!this.options.goalActive?.(sessionId)) this.options.runtime.prioritizeQueueItem(id);
      this.publish(sessionId);
    }
  }

  private async startIdleQueue(
    sessionId: string,
    throwOnError = false
  ): Promise<string | undefined> {
    // A receiving item is still owned by its Runner until the receipt settles.
    if (this.hasNativeSteerInFlight(sessionId)) return;
    if (this.options.runtime.activeSessionRun(sessionId) !== undefined) {
      this.schedule(sessionId);
      return;
    }
    const itemId = this.nextQueueItem(sessionId);
    if (itemId === undefined) return;
    const pending = this.preparedInputs.get(itemId);
    // A resumed queue can still have an admitted item preparing at its head.
    if (pending === undefined) return;
    const item = this.options.runtime.getQueueItem(itemId);
    if (item === undefined) throw new Error('QUEUE_ITEM_INVALID');
    if (!this.isGoalCurrent(pending)) {
      this.deleteQueueItem(item.id);
      return this.startIdleQueue(sessionId, throwOnError);
    }
    if (this.options.resolveExecutionDirectory) {
      const version = this.options.runtime.sessionQueue(sessionId).version;
      const cwd = await this.directoryForInput(itemId, pending, throwOnError);
      if (cwd === undefined) return;
      if (
        !this.inputCurrent(itemId, pending) ||
        this.options.runtime.activeSessionRun(sessionId) !== undefined ||
        this.options.runtime.sessionQueue(sessionId).version !== version ||
        this.nextQueueItem(sessionId) !== itemId
      ) {
        this.schedule(sessionId);
        return;
      }
    }
    this.prioritizeNextQueueItem(sessionId, itemId);
    const { run, turn } = this.options.runtime.startRunFromQueueItem(
      itemId,
      withNonImageAttachmentPrompt(
        withSendDelivery(item.content, 'start'),
        pending.attachmentPaths,
        pending.attachmentFiles
      )
    );
    this.immediateQueueItems.delete(itemId);
    this.movePreparedInput(itemId, run.id, {
      ...pending,
      input: withSendDelivery(pending.input, 'start', pending.precedingInput)
    });
    this.options.emitQueue(run.workspaceId, sessionId);
    this.options.emitConversation(turn);
    this.schedule(sessionId);
    return itemId;
  }

  private inputCurrent(id: string, pending: PreparedExecutionInput<TAttachment>): boolean {
    const session = this.options.runtime.getAgentSession(pending.sessionId);
    return (
      !this.suspended &&
      !this.options.stopped() &&
      this.preparedInputs.get(id) === pending &&
      session?.id === pending.sessionId &&
      session.workspaceId === pending.workspaceId
    );
  }

  private async directoryForInput(
    id: string,
    pending: PreparedExecutionInput<TAttachment>,
    throwOnError = false
  ): Promise<string | undefined> {
    const session = this.options.runtime.getAgentSession(pending.sessionId);
    if (!session || !this.inputCurrent(id, pending)) return undefined;
    const version = this.options.runtime.sessionQueue(session.id).version;
    try {
      return await this.options.resolveExecutionDirectory!(session);
    } catch (error) {
      if (!this.inputCurrent(id, pending)) {
        if (
          this.options.runtime.getAgentSession(session.id) !== undefined &&
          this.preparedInputs.get(id) !== pending
        )
          this.schedule(session.id);
        return undefined;
      }
      if (this.options.runtime.getQueueItem(id)) {
        if (this.options.runtime.sessionQueue(session.id).version === version)
          this.pauseForDirectory(session.id, error);
        else this.schedule(session.id);
      } else {
        this.options.emitRun(
          pending.runId,
          'run.rejected',
          { code: safeErrorCode(error, 'QUEUE_DISPATCH_FAILED') },
          'FAILED'
        );
      }
      if (throwOnError) throw error;
      return undefined;
    }
  }

  private pauseForDirectory(sessionId: string, error: unknown): void {
    if (!this.options.runtime.sessionQueue(sessionId).paused)
      this.options.runtime.pauseSessionQueue(sessionId);
    nodeLog('queue.execution_directory.invalid', {
      sessionId,
      code: safeErrorCode(error, 'QUEUE_DISPATCH_FAILED')
    });
    const active = this.options.runtime.activeSessionRun(sessionId);
    if (active && this.options.runtime.currentExecutionId(active.id) === undefined)
      this.finishTerminalCommandRun(active);
    try {
      this.publish(sessionId);
    } catch {
      nodeLog('queue.execution_directory.publish_failed', { sessionId });
    }
  }

  private nextQueueItem(sessionId: string): string | undefined {
    const queue = this.options.runtime.sessionQueue(sessionId);
    if (queue.paused) return undefined;
    const immediate = queue.itemIds.find((id) => this.immediateQueueItems.has(id));
    if (immediate !== undefined) return immediate;
    if (this.options.goalActive?.(sessionId))
      return queue.itemIds.find((id) => this.preparedInputs.get(id)?.goal !== undefined);
    return queue.itemIds[0];
  }

  private prioritizeNextQueueItem(sessionId: string, itemId: string): void {
    if (this.options.runtime.sessionQueue(sessionId).itemIds[0] !== itemId)
      this.options.runtime.prioritizeQueueItem(itemId);
  }

  private requirePreparedItem(itemId: string): NodeQueueItem {
    const item = this.options.runtime.getQueueItem(itemId);
    if (item === undefined) throw new Error('QUEUE_ITEM_INVALID');
    if (!this.preparedInputs.has(itemId)) throw new Error('QUEUE_INPUT_LOST');
    return item;
  }

  isGoalCurrent(input: Pick<PreparedExecutionInput, 'sessionId' | 'goal'>): boolean {
    return input.goal === undefined || this.options.goalCurrent?.(input) !== false;
  }

  private hasNativeSteerInFlight(sessionId: string): boolean {
    return [...this.steerInFlight.values()].some((entry) => entry.sessionId === sessionId);
  }

  rejectStaleGoal(runId: string): void {
    this.remove(runId);
    // Invalidation is a deliberate handoff, not a Runner interruption of the newer Goal.
    this.options.markInterrupted(runId);
    this.options.emitRun(runId, 'run.completed', { code: 'GOAL_SUBMISSION_STALE' }, 'INTERRUPTED');
  }

  private isMessageRun(run: NodeAgentRun): boolean {
    return this.options.runtime.findMessageRun(run.sessionId, run.clientMessageId)?.id === run.id;
  }

  private finishTerminalCommandRun(run: NodeAgentRun): void {
    const status = this.options.runtime.conversationTurnForRun(run.id)?.status;
    if (status === 'SUCCEEDED') this.options.emitRun(run.id, 'run.completed', {}, 'SUCCEEDED');
    else if (status === 'FAILED') this.options.emitRun(run.id, 'run.failed', {}, 'FAILED');
    else if (status === 'INTERRUPTED')
      this.options.emitRun(run.id, 'run.completed', {}, 'INTERRUPTED');
  }
}

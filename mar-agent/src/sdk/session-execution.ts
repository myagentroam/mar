import type { ExtensionInputSource } from '../extensions/session-input.js';
import { AsyncQueue } from '../runtime/async-queue.js';
import { randomUUID } from 'node:crypto';
import { eventForPersistence } from '../runtime/event-projection.js';
import { ExecutionLoop } from '../runtime/execution.js';
import type { ModelProgressReporter } from '../runtime/model-progress.js';
import type { RoundToolScope } from '../tools/execution.js';
import { CompactCoordinator } from '../runtime/compaction/coordinator.js';
import { CompactRequests } from '../runtime/compaction/requests.js';
import { DEFAULT_COMPACTION_FOCUS } from '../runtime/compaction/history.js';
import type { ExecutionMode, ExecutionResult, AgentEvent } from './types.js';
import type {
  ModelAdapter,
  ModelTurnSession,
  ModelTurnSessionOptions
} from '../model/contracts.js';
import { AgentError } from '../error.js';
import type { SessionModelMessage } from '../session/model-request.js';
import type { SessionRecord } from '../session/record-contract.js';
import type { ExecutionToolSources } from './extension-tools.js';
import type { ExecutionHandle, SteerResult } from './types.js';
import {
  createExecutionModelResources,
  createModelTurnSession,
  type ResolvedModelConfiguration
} from './model-runtime.js';

export interface InternalExecutionOptions {
  readonly publishHostEvents?: boolean;
  readonly signal?: AbortSignal;
  readonly modelRunLifetime?: AbortSignal;
  readonly inputSource?: 'parent_agent' | 'extension';
  readonly extensionSource?: ExtensionInputSource;
  readonly automaticInput?: boolean;
  readonly inputCommitted?: (recordId: string) => void;
  readonly promptAdmitted?: boolean;
  readonly modelText?: string;
  readonly inputContext?: readonly string[];
  readonly modelContext?: readonly string[];
  readonly turnId?: string;
  readonly mcpExecutionScopeId?: string;
}

export interface InternalExecutionHandle extends ExecutionHandle {
  readonly persistedEvents: boolean;
  readonly turnId: string;
}

export interface SessionExecutionContext {
  readonly executionId: string;
  readonly modelId: string;
  readonly mode: ExecutionMode;
  readonly models: ReadonlyMap<string, ResolvedModelConfiguration>;
  readonly instruction: string | undefined;
  readonly steer?:
    | ((
        input: import('./types.js').SteerInput,
        source?: import('../extensions/session-input.js').ExtensionInputSource
      ) => Promise<import('./types.js').SteerResult>)
    | undefined;
  readonly compactRequests?: CompactRequests | undefined;
  readonly requestMessages?: { read(): readonly SessionModelMessage[] } | undefined;
  readonly appendedMessages?:
    { append(record: SessionRecord, message: SessionModelMessage): void } | undefined;
  readonly toolSources?: ExecutionToolSources | undefined;
}

export type ExecutionEventPayload<T = AgentEvent> = T extends AgentEvent
  ? Omit<T, 'eventId' | 'sequence' | 'timestamp' | 'sessionId' | 'executionId' | 'turnId'>
  : never;

export interface ExecutionEventPorts {
  persist(event: AgentEvent, payload: AgentEvent): Promise<void>;
  observe?(event: AgentEvent): void;
  publish?(event: AgentEvent): void | Promise<void>;
  hasRetainedLease?(): boolean;
}

interface ExecutionFinalization {
  readonly failed: boolean;
  readonly reason: unknown;
  releaseImageBytes(): void;
  revokeBindings(): void;
  closeToolSources(): void;
  detachAbort(): void;
  endParent(): void;
  deactivate(): void;
}

/** Resources and settlement of one Execution, independent of its Session identity. */
export class SessionExecution {
  private initialInputCommitted: boolean | undefined = false;
  private readonly initialInputReceipt = Promise.withResolvers<boolean | undefined>();

  private initialInputTimestamp?: string;

  recordInitialInputCommit(state: boolean | undefined, timestamp?: string): void {
    if (state && timestamp) this.initialInputTimestamp ??= timestamp;
    this.initialInputCommitted = state;
    // The append is authoritative even if a later event or model step stalls or fails.
    if (state === true) this.initialInputReceipt.resolve(true);
  }

  #observedTerminal:
    | Extract<
        AgentEvent,
        { type: 'execution.completed' | 'execution.failed' | 'execution.cancelled' }
      >
    | undefined;
  get observedTerminal() {
    return this.#observedTerminal;
  }
  #contextInvalid = false;
  #contextFailure: unknown;
  #bindings: Pick<
    { -readonly [K in keyof SessionExecutionContext]: SessionExecutionContext[K] },
    'steer' | 'compactRequests' | 'requestMessages' | 'appendedMessages' | 'toolSources'
  >;
  // The handle exists before its first input is committed. This only gates entry to the mailbox.
  readonly #steerReady = Promise.withResolvers<void>();
  readonly #startingSteers = new Set<Promise<SteerResult>>();
  readonly #steerAdmission = new AbortController();
  get steerAdmissionSignal(): AbortSignal {
    return this.#steerAdmission.signal;
  }
  private readonly steer: NonNullable<SessionExecutionContext['steer']> = async (input, source) => {
    if (input.expectedExecutionId !== this.executionId) return { status: 'notAccepted' };
    if (this.#bindings.steer) return this.#bindings.steer(input, source);
    const admitted = this.#steerReady.promise.then(
      (): Promise<SteerResult> | SteerResult =>
        this.#bindings.steer?.(input, source) ?? { status: 'notAccepted' }
    );
    this.#startingSteers.add(admitted);
    try {
      return await admitted;
    } finally {
      this.#startingSteers.delete(admitted);
    }
  };

  bindViews(
    views: Partial<
      Pick<SessionExecutionContext, 'requestMessages' | 'appendedMessages' | 'toolSources'>
    >
  ): void {
    Object.assign(this.#bindings, views);
  }

  async acceptSteer(steer: NonNullable<SessionExecutionContext['steer']>): Promise<void> {
    if (this.steerAdmissionSignal.aborted) return;
    this.#bindings = { ...this.#bindings, steer };
    this.#steerReady.resolve();
    // Guidance waiting for the first input must reach the mailbox before the first model request.
    await Promise.allSettled(this.#startingSteers);
  }

  closeSteerAdmission(): void {
    if (this.steerAdmissionSignal.aborted) return;
    // Keep the binding for retries of already accepted IDs until the Execution tears down.
    this.#steerReady.resolve();
    this.#steerAdmission.abort(new AgentError('MAR_AGENT_CANCELLED', 'Steer admission closed.'));
  }

  stopSteer(): void {
    delete this.#bindings.steer;
    this.closeSteerAdmission();
  }

  retireCompactRequests(reason: unknown): void {
    this.compactRequests.close(reason);
    delete this.#bindings.compactRequests;
  }

  revokeViews(reason: unknown): void {
    delete this.#bindings.requestMessages;
    this.retireCompactRequests(reason);
    delete this.#bindings.appendedMessages;
    this.stopSteer();
  }

  detachToolSources(): void {
    delete this.#bindings.toolSources;
  }

  invalidateContext(error: unknown): void {
    if (this.#contextInvalid) return;
    this.#contextInvalid = true;
    this.#contextFailure = error;
  }

  assertContextValid(): void {
    if (this.#contextInvalid) throw this.#contextFailure;
  }
  readonly controller = new AbortController();
  readonly events = new AsyncQueue<AgentEvent>();
  readonly compact = new CompactCoordinator();
  readonly compactRequests: CompactRequests;
  readonly context: SessionExecutionContext;
  // Synchronous admission observers can join before start runs the workflow.
  private readonly completion = Promise.withResolvers<ExecutionResult>();
  private readonly modelResources: ReturnType<typeof createExecutionModelResources>;
  private eventTail = Promise.resolve();
  private terminalAdmitted = false;
  private releaseLease: (() => Promise<void>) | undefined;
  private eventSequence = 0;
  private readonly missedOutput = new Set<string>();
  private persistedTerminal = false;
  private completionAdmitted = false;
  private appendedMessages: { readonly recordId: string; readonly message: SessionModelMessage }[] =
    [];
  private messageTarget: SessionModelMessage[] | undefined;
  private mainLoop: ExecutionLoop<RoundToolScope> | undefined;

  constructor(
    readonly sessionId: string,
    readonly executionId: string,
    readonly turnId: string,
    readonly kind: ExecutionMode | 'compact',
    readonly source: 'user' | 'subagent',
    readonly snapshot: {
      readonly modelId: string;
      readonly mode: ExecutionMode;
      readonly models: ReadonlyMap<string, ResolvedModelConfiguration>;
      readonly generation: number;
      readonly instruction: string | undefined;
    },
    activeAdapters: Parameters<typeof createExecutionModelResources>[0]
  ) {
    this.compactRequests = new CompactRequests(executionId, () =>
      this.compact.assertNotReentrant()
    );
    this.#bindings = { compactRequests: this.compactRequests };
    const bindings = () => this.#bindings;
    this.context = Object.freeze({
      executionId,
      modelId: snapshot.modelId,
      mode: snapshot.mode,
      models: snapshot.models,
      instruction: snapshot.instruction,
      get compactRequests() {
        return bindings().compactRequests;
      },
      ...(kind === 'compact' ? {} : { steer: this.steer }),
      get requestMessages() {
        return bindings().requestMessages;
      },
      get appendedMessages() {
        return bindings().appendedMessages;
      },
      get toolSources() {
        return bindings().toolSources;
      }
    });
    this.modelResources = createExecutionModelResources(activeAdapters);
  }

  openMainTurn(
    adapter: ModelAdapter,
    ownsAdapter: boolean,
    options?: ModelTurnSessionOptions,
    reportProgress?: ModelProgressReporter
  ): ModelTurnSession {
    return this.modelResources.openTurn(adapter, ownsAdapter, options, reportProgress);
  }

  async runMainLoop(options: ConstructorParameters<typeof ExecutionLoop<RoundToolScope>>[0]) {
    const loop = new ExecutionLoop<RoundToolScope>(options);
    this.mainLoop = loop;
    return loop.run();
  }

  async prepare(input: {
    acquireLease(): Promise<Parameters<SessionExecution['adoptLease']>[0]>;
    waitForInputs(): Promise<void>;
    bindCommittedInputs(): void;
  }): Promise<void> {
    this.controller.signal.throwIfAborted();
    this.adoptLease(await input.acquireLease());
    await input.waitForInputs();
    input.bindCommittedInputs();
  }

  get finalAnswer(): string | undefined {
    return this.mainLoop?.finalAnswer;
  }

  async withCompactTurn<T>(
    adapter: ModelAdapter,
    run: (turn: ModelTurnSession) => Promise<T>,
    reportProgress?: ModelProgressReporter
  ): Promise<T> {
    const turn = createModelTurnSession(adapter, undefined, reportProgress);
    let failed = false;
    try {
      return await run(turn);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (failed) {
        try {
          await turn.close();
        } catch {
          // A cleanup failure cannot replace the generation failure.
        }
      } else {
        await turn.close();
      }
    }
  }

  async closeModelTurns(reason: unknown): Promise<void> {
    let failed = false;
    let failure: unknown;
    try {
      await this.compact.close(reason);
    } catch (error) {
      failed = true;
      failure = error;
    }
    try {
      await this.modelResources.close();
    } catch (error) {
      if (!failed) failure = error;
      failed = true;
    }
    if (failed) throw failure;
  }

  appendCommittedMessage(recordId: string, message: SessionModelMessage): void {
    this.appendedMessages.push({ recordId, message });
    this.messageTarget?.push(message);
  }

  connectMessageProjection(
    messages: SessionModelMessage[],
    restoredIds: ReadonlySet<string>
  ): void {
    for (const pending of this.appendedMessages)
      if (!restoredIds.has(pending.recordId)) messages.push(pending.message);
    this.appendedMessages.length = 0;
    this.messageTarget = messages;
  }

  clearAppendedMessages(): void {
    this.appendedMessages.length = 0;
  }
  get appendBoundary(): number {
    return this.appendedMessages.length;
  }
  appendedAfter(boundary: number, restoredIds: ReadonlySet<string>): SessionModelMessage[] {
    return this.appendedMessages
      .slice(boundary)
      .filter((entry) => !restoredIds.has(entry.recordId))
      .map((entry) => entry.message);
  }

  orderEvent<T>(action: () => Promise<T>, advance = true): Promise<T> {
    const operation = this.eventTail.then(action);
    if (advance)
      this.eventTail = operation.then(
        () => undefined,
        () => undefined
      );
    return operation;
  }

  emit(
    event: ExecutionEventPayload,
    ports: ExecutionEventPorts,
    assertLive?: () => void
  ): Promise<void> {
    assertLive?.();
    const full = {
      ...event,
      eventId: randomUUID(),
      sequence: ++this.eventSequence,
      timestamp: new Date().toISOString(),
      sessionId: this.sessionId,
      executionId: this.executionId,
      turnId: this.turnId
    } as AgentEvent;
    return this.orderEvent(async () => {
      assertLive?.();
      if (full.type === 'tool.output' && this.terminalAdmitted) return;
      if (full.type === 'execution.completed') {
        this.controller.signal.throwIfAborted();
        this.completionAdmitted = true;
        // Handled first input never binds steer; release startup waiters before Host publication.
        this.closeSteerAdmission();
      }
      if (
        full.type === 'execution.completed' ||
        full.type === 'execution.failed' ||
        full.type === 'execution.cancelled'
      )
        this.terminalAdmitted = true;
      const persistent = eventForPersistence(full);
      let committedTerminal = false;
      const retainedToolEvent =
        this.terminalAdmitted &&
        (full.type === 'tool.started' ||
          full.type === 'tool.completed' ||
          full.type === 'tool.failed') &&
        full.parentCallId !== undefined &&
        ports.hasRetainedLease?.() === true;
      if (persistent !== undefined && (this.hasLease || retainedToolEvent)) {
        await ports.persist(full, persistent);
        if (
          full.type === 'execution.completed' ||
          full.type === 'execution.failed' ||
          full.type === 'execution.cancelled'
        )
          committedTerminal = this.persistedTerminal = true;
      }
      if (
        full.type === 'execution.completed' ||
        full.type === 'execution.failed' ||
        full.type === 'execution.cancelled'
      )
        this.#observedTerminal = structuredClone(full);
      if (full.type === 'tool.output') {
        const missed = this.missedOutput.has(full.callId);
        const deliver =
          missed && full.output.displayOutput
            ? {
                ...full,
                ...(full.outputTruncation === 'SOURCE' ||
                full.output.displayOutput.stdoutDroppedBytes > 0 ||
                full.output.displayOutput.stderrDroppedBytes > 0
                  ? {
                      outputTruncation:
                        full.outputTruncation === 'SOURCE' ? ('SOURCE' as const) : ('HEAD' as const)
                    }
                  : {}),
                output: {
                  ...full.output,
                  mode: 'snapshot' as const,
                  stdout: full.output.displayOutput.stdout,
                  stderr: full.output.displayOutput.stderr,
                  truncated:
                    full.output.truncated ||
                    full.output.displayOutput.stdoutDroppedBytes > 0 ||
                    full.output.displayOutput.stderrDroppedBytes > 0
                }
              }
            : full;
        if (this.events.pushIfWaiting(deliver)) this.missedOutput.delete(full.callId);
        else this.missedOutput.add(full.callId);
      } else {
        if (full.type === 'tool.completed' || full.type === 'tool.failed')
          this.missedOutput.delete(full.callId);
        this.events.push(full);
      }
      ports.observe?.(full);
      this.compactRequests.publish(full);
      try {
        await ports.publish?.(full);
      } catch (error) {
        if (!committedTerminal) throw error;
        try {
          process.emitWarning(
            new AgentError(
              'MAR_AGENT_HOST_EVENT_PUBLICATION_FAILED',
              `Host publication of ${full.type} failed for Execution ${this.executionId}.`,
              {
                details: {
                  sessionId: this.sessionId,
                  executionId: this.executionId,
                  eventId: full.eventId,
                  eventType: full.type
                }
              }
            )
          );
        } catch {
          // A diagnostic sink must not change a committed outcome.
        }
      }
    }, full.type !== 'tool.output');
  }

  adoptLease(release: () => Promise<void>): void {
    this.releaseLease = release;
  }

  get hasLease(): boolean {
    return this.releaseLease !== undefined;
  }

  async releaseSessionLease(): Promise<void> {
    const release = this.releaseLease;
    this.releaseLease = undefined;
    await release?.();
  }

  async finish(input: ExecutionFinalization): Promise<void> {
    let failed = false;
    let failure: unknown;
    const attemptSync = (action: () => void) => {
      try {
        action();
      } catch (error) {
        if (!failed) failure = error;
        failed = true;
      }
    };
    const attempt = async (action: () => void | Promise<void>) => {
      try {
        await action();
      } catch (error) {
        if (!failed) failure = error;
        failed = true;
      }
    };
    attemptSync(input.releaseImageBytes);
    attemptSync(input.revokeBindings);
    this.messageTarget = undefined;
    this.appendedMessages.length = 0;
    attemptSync(input.closeToolSources);
    attemptSync(input.detachAbort);
    await attempt(() => this.closeModelTurns(input.reason));
    await attempt(input.endParent);
    await attempt(() => this.releaseSessionLease());
    attemptSync(input.deactivate);
    this.events.close();
    if (failed && !input.failed) throw failure;
  }

  start(input: {
    readonly scope: (run: () => Promise<ExecutionResult>) => Promise<ExecutionResult>;
    readonly prepareProgram: () => Promise<
      | { readonly inputHandled: true }
      | {
          run(focus?: string, signal?: AbortSignal): Promise<void>;
          performManualCompact(
            run: (focus: string | undefined, signal: AbortSignal) => Promise<void>
          ): Promise<unknown>;
          finalAnswer(): string;
          permissionStop(): ExecutionResult['permissionStop'];
        }
    >;
    readonly beforeFailure: (error: unknown) => Promise<void>;
    readonly diagnostic: (error: unknown) => { code: string; message: string };
    readonly emit: (event: ExecutionEventPayload) => Promise<void>;
    readonly endParent: () => void;
    readonly finalize: (failed: boolean) => Promise<void>;
    readonly settle: (status: ExecutionResult['status']) => void;
  }): void {
    const result = input.scope(async () => {
      let failed = false;
      try {
        const program = await input.prepareProgram();
        if ('inputHandled' in program) {
          this.controller.signal.throwIfAborted();
          await input.emit({ type: 'execution.completed' });
          return {
            executionId: this.executionId,
            status: 'completed',
            finalAnswer: '',
            inputHandled: true
          };
        }
        if (this.kind === 'compact')
          await program.performManualCompact((focus, signal) =>
            program.run(focus ?? DEFAULT_COMPACTION_FOCUS, signal)
          );
        else await program.run();
        this.controller.signal.throwIfAborted();
        const permissionStop = program.permissionStop();
        const result = {
          finalAnswer: this.kind === 'compact' || permissionStop ? '' : program.finalAnswer(),
          ...(permissionStop ? { permissionStop } : {})
        };
        input.endParent();
        await input.emit({
          type: 'execution.completed',
          ...(result.permissionStop ? { permissionStop: result.permissionStop } : {})
        });
        return { executionId: this.executionId, status: 'completed', ...result };
      } catch (error) {
        failed = true;
        // Cleanup can release steer callers that interrupt this execution on fallback.
        const cancelled = this.controller.signal.aborted;
        await input.beforeFailure(error);
        input.endParent();
        const finalAnswer = this.kind === 'compact' ? '' : (this.finalAnswer ?? '');
        if (cancelled) {
          await input.emit({ type: 'execution.cancelled' }).catch(() => undefined);
          return {
            executionId: this.executionId,
            status: 'cancelled',
            finalAnswer,
            ...(this.kind === 'compact' || this.initialInputCommitted === undefined
              ? {}
              : { initialInputCommitted: this.initialInputCommitted })
          };
        }
        const diagnostic = input.diagnostic(error);
        await input.emit({ type: 'execution.failed', ...diagnostic }).catch(() => undefined);
        return {
          executionId: this.executionId,
          status: 'failed',
          finalAnswer,
          errorCode: diagnostic.code,
          errorMessage: diagnostic.message
        };
      } finally {
        await input.finalize(failed);
      }
    });
    const settle = (status: ExecutionResult['status']) => {
      this.initialInputReceipt.resolve(
        this.kind === 'compact' ? undefined : this.initialInputCommitted
      );
      input.settle(status);
    };
    void result.then(
      (outcome) => settle(outcome.status),
      () => settle('failed')
    );
    // Forward the result after registering settlement, even if no caller awaits it.
    void this.completion.promise.catch(() => undefined);
    this.completion.resolve(result);
  }

  join(): Promise<ExecutionResult> {
    return this.completion.promise;
  }

  handle(ports: ExecutionEventPorts): InternalExecutionHandle {
    const owner = this;
    return {
      get persistedEvents() {
        return owner.persistedTerminal;
      },
      get initialInputTimestamp() {
        return owner.initialInputTimestamp;
      },
      executionId: this.executionId,
      turnId: this.turnId,
      initialInputCommit: () => this.initialInputReceipt.promise,
      // Use the same ordered writer as native events, including its terminal fence.
      ...(this.kind === 'compact'
        ? {}
        : {
            publishArtifact: async (name: string, data: Readonly<Record<string, unknown>>) => {
              await this.emit(
                { type: 'host.artifact', name, data: structuredClone(data) },
                ports,
                () => {
                  if (!this.hasLease || this.terminalAdmitted || this.controller.signal.aborted)
                    throw new AgentError('MAR_AGENT_CANCELLED', 'Execution is not active.');
                }
              );
            }
          }),
      [Symbol.asyncIterator]: () => this.events[Symbol.asyncIterator](),
      result: () => {
        this.events.discardIfUnobserved();
        return this.join();
      },
      cancel: () => this.cancel(new AgentError('MAR_AGENT_CANCELLED', 'Execution was cancelled.'))
    };
  }

  cancel(reason?: unknown): void {
    if (this.completionAdmitted) return;
    this.closeSteerAdmission();
    this.controller.abort(reason);
  }
}

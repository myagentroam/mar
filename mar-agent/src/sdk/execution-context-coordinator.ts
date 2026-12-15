import { AgentError } from '../error.js';
import { compactPrepareWatermark, compactWatermark } from '../runtime/execution-policy.js';
import type { ExecutionCompactInput } from './execution-compaction-flight.js';
import type { ContextGcRuntime, ContextGcRuntimeInput } from '../runtime/context/gc-runtime.js';
import { modelContextUsage } from '../runtime/context/gc-admission.js';
import type { SessionModelMessage } from '../session/model-request.js';
import type { SessionRecord } from '../session/record-contract.js';
import { isAgentEvent } from '../session/record-projection.js';
import type { PreparedExecutionRound } from '../runtime/execution.js';
import type { RoundToolScope } from '../tools/execution.js';
import type { CompactCoordinator, CompactFlight } from '../runtime/compaction/coordinator.js';
import type { CompactRequests } from '../runtime/compaction/requests.js';
import type { SessionExecution } from './session-execution.js';
import type { ExecutionModelLifecycle } from './execution-model-lifecycle.js';
import type { createExecutionModelContext } from './execution-model-context.js';
import type { ResourceInputProjection } from './resource-input.js';
import type { ContextGcMode } from '../model/configuration.js';
import { THOUGHT_TOOL_NAME } from '../runtime/context/thought-contract.js';

type GcRound = {
  readonly request: Pick<PreparedExecutionRound<RoundToolScope>['request'], 'system'>;
  readonly toolScope: Pick<RoundToolScope, 'tools' | 'listedTools'>;
};
type GcUsage = ContextGcRuntimeInput['usage'] | undefined;
type NaturalTurnGc = { readonly usage: GcUsage };

/** Restore the preceding natural Turn's GC trigger without extending request calibration. */
export function previousNaturalTurnGc(
  records: readonly SessionRecord[],
  model: { readonly id: string; readonly contextWindowTokens: number }
): NaturalTurnGc | undefined {
  const terminalIndex = records.findLastIndex(
    (record) =>
      record.type === 'execution.started' ||
      record.type === 'execution.completed' ||
      record.type === 'execution.cancelled' ||
      record.type === 'execution.failed'
  );
  const terminal = records[terminalIndex];
  const event = terminal?.payload;
  if (
    terminal?.type !== 'execution.completed' ||
    !terminal.executionId ||
    !isAgentEvent(event) ||
    event.type !== 'execution.completed' ||
    event.permissionStop !== undefined
  )
    return undefined;

  let hasAnswer = false;
  let usage: GcUsage;
  let canUseUsage = true;
  for (let index = terminalIndex - 1; index >= 0; index--) {
    const record = records[index]!;
    if (record.type === 'context.gc.completed') canUseUsage = false;
    if (record.executionId !== terminal.executionId) continue;
    const payload = record.payload;
    if (record.type === 'execution.started') break;
    // A Compact base can replace the execution header in restored context records.
    if (record.type === 'execution.header' || record.type === 'compact.completed') {
      const header = payload as
        { mode?: string; modelId?: string; contextWindowTokens?: number } | undefined;
      if (!hasAnswer || header?.mode === 'compact') return undefined;
      return {
        usage:
          header?.modelId === model.id && header.contextWindowTokens === model.contextWindowTokens
            ? usage
            : undefined
      };
    }
    if (!isAgentEvent(payload)) continue;
    if (
      payload.type === 'message.completed' &&
      payload.phase === 'final_answer' &&
      typeof payload.text === 'string' &&
      payload.text.trim()
    )
      hasAnswer = true;
    if (
      canUseUsage &&
      !usage &&
      payload.type === 'usage.updated' &&
      payload.purpose !== 'compact'
    ) {
      const tokens = modelContextUsage(payload);
      if (tokens !== undefined) usage = { contextInputTokens: tokens };
    }
  }
  return undefined;
}

/** Owns scheduling at Execution boundaries; GC and Compact own their checkpoints and projection. */
export class ExecutionContextCoordinator {
  #boundary: number;
  #thoughtCallIds: readonly string[] = [];
  #naturalTurnGc: NaturalTurnGc | undefined;
  constructor(
    private readonly ports: {
      readonly initialBoundary: number;
      readonly messages: SessionModelMessage[];
      readonly resources: Pick<ResourceInputProjection, 'hasPendingImages' | 'historyView'>;
      readonly execution: Pick<SessionExecution, 'appendBoundary' | 'assertContextValid'>;
      readonly model: Pick<ExecutionModelLifecycle, 'tokens'>;
      readonly context: Pick<
        ReturnType<typeof createExecutionModelContext>,
        'syncCatalogWorldState' | 'recordEnvironment' | 'adoptGcCheckpoint'
      >;
      readonly compact: Pick<CompactCoordinator, 'pending' | 'speculative' | 'checkpoint'>;
      readonly requests: Pick<CompactRequests, 'drain'>;
      readonly signal: AbortSignal;
      readonly window: number;
      recentRolloutTokens(): number;
      readonly contextGcMode: ContextGcMode;
      readonly naturalTurnGc?: NaturalTurnGc | undefined;
      readonly gc: Pick<ContextGcRuntime, 'run' | 'skipRollout'>;
      readonly gcBase: Omit<
        ContextGcRuntimeInput,
        | 'system'
        | 'tools'
        | 'usage'
        | 'inlineMedia'
        | 'mediaOnly'
        | 'mediaView'
        | 'getActiveProcessIds'
      >;
      start(input?: ExecutionCompactInput): CompactFlight;
      wait(input?: ExecutionCompactInput): Promise<boolean>;
      preparedId(): string | undefined;
      canReclaim(): boolean;
      reservePreparation(): boolean;
      publishHistory<T>(action: () => Promise<T>): Promise<T>;
      onGc(): void;
      activeProcesses(): Promise<ReadonlySet<string>>;
    }
  ) {
    this.#boundary = ports.initialBoundary;
    this.#naturalTurnGc = ports.naturalTurnGc;
  }

  get boundary(): number {
    return this.#boundary;
  }
  setBoundary(value: number): void {
    this.#boundary = value;
  }
  #compactBlocksGc(): boolean {
    const { compact } = this.ports;
    return compact.pending || this.ports.preparedId() !== undefined;
  }
  #atPrepareWatermark(tokens: number | undefined): boolean {
    const { window } = this.ports;
    return (
      tokens !== undefined &&
      tokens < compactWatermark(window) &&
      tokens >= compactPrepareWatermark(window, this.ports.recentRolloutTokens())
    );
  }
  prepareDuringTools(): void {
    const { contextGcMode, model, signal } = this.ports;
    // Only GC-off can overlap the tool batch without skipping the preparation check.
    if (
      contextGcMode === 'off' &&
      !signal.aborted &&
      this.#atPrepareWatermark(model.tokens) &&
      !this.#compactBlocksGc() &&
      this.ports.reservePreparation()
    )
      this.ports.start({ async: true, speculative: true });
  }
  advanceBoundary(): void {
    if (!this.ports.resources.hasPendingImages(this.ports.messages.slice(this.#boundary)))
      this.#boundary = this.ports.messages.length;
  }
  drainRequests(): boolean {
    return this.ports.requests.drain((input) =>
      this.ports.start({
        ...(input.prompt === undefined ? {} : { focus: input.prompt }),
        async: input.async === true,
        manual: true
      })
    );
  }
  async prepareInputs(ports: {
    includeSessionContext: boolean;
    appendMailbox(): Promise<unknown>;
    appendSessionContext(): Promise<void>;
    refreshTools(): void;
    updateEnvironment(): void;
  }): Promise<void> {
    await ports.appendMailbox();
    if (ports.includeSessionContext) await ports.appendSessionContext();
    ports.refreshTools();
    await this.ports.context.syncCatalogWorldState(this.ports.messages.length);
    this.advanceBoundary();
    if (this.drainRequests()) await this.ports.compact.checkpoint(true);
    await this.ports.context.syncCatalogWorldState(this.ports.messages.length);
    ports.updateEnvironment();
    await this.ports.context.recordEnvironment();
  }
  async #installCompact(): Promise<true> {
    const { signal, execution } = this.ports;
    const canFallback = () => {
      signal.throwIfAborted();
      execution.assertContextValid();
      this.advanceBoundary();
    };
    const adopted =
      this.#compactBlocksGc() && (await this.ports.wait({ usePrepared: true }).catch(canFallback));
    if (!adopted && !(await this.ports.wait()))
      throw new AgentError(
        'MAR_AGENT_CONTEXT_LIMIT',
        'Provider usage reached the compaction threshold but no history can be compacted.'
      );
    return true;
  }
  async checkpoint(usage: GcUsage, thoughtCallIds: readonly string[] = []): Promise<void> {
    this.advanceBoundary();
    const blocking = this.drainRequests();
    if (blocking) await this.ports.compact.checkpoint(true);
    else
      await this.ports.compact.checkpoint(false).catch(() => {
        this.ports.signal.throwIfAborted();
        this.ports.execution.assertContextValid();
      });
    if (this.ports.contextGcMode === 'auto') {
      // Ordinary tool rounds only age GC admission; a fresh Thought is checked at dispatch.
      this.#thoughtCallIds = thoughtCallIds;
      if (thoughtCallIds.length === 0 && !this.#compactBlocksGc())
        this.ports.gc.skipRollout(usage, this.ports.window);
    }
  }
  invalidateNaturalTurnGc(): void {
    this.#naturalTurnGc = undefined;
  }
  /** Install before any further GC, or arbitrate the preparation gate at a closed rollout. */
  async prepareRequest(
    round: GcRound,
    messages: readonly SessionModelMessage[],
    latestUsage: GcUsage,
    getMedia: (hardOnly: boolean) => Promise<ContextGcRuntimeInput['inlineMedia']>
  ): Promise<boolean> {
    const pending = this.#thoughtCallIds;
    this.#thoughtCallIds = [];
    const naturalTurn = this.#naturalTurnGc;
    this.invalidateNaturalTurnGc();
    const { model, compact, window, signal, execution, contextGcMode } = this.ports;
    const tokens = model.tokens;
    const atInstall = tokens !== undefined && tokens >= compactWatermark(window);
    // Preserve the candidate's tail until installation. Check the rebuilt request for hard media pressure.
    if (atInstall && this.ports.canReclaim()) return this.#installCompact();
    const finishCompact = (wait: boolean) =>
      compact.checkpoint(wait).catch(() => {
        signal.throwIfAborted();
        execution.assertContextValid();
      });
    if (await finishCompact(false)) return true;

    const media = await getMedia(contextGcMode === 'off' || this.#compactBlocksGc());
    const thought =
      pending.length > 0 &&
      messages.some(
        (message) =>
          (message.role === 'tool_call' &&
            message.name === THOUGHT_TOOL_NAME &&
            message.callId !== undefined &&
            pending.includes(message.callId)) ||
          (message.role === 'tool' &&
            message.calls?.some(
              (call) => call.toolName === THOUGHT_TOOL_NAME && pending.includes(call.callId)
            ))
      );
    const hardLimit = media?.reason === 'HARD_LIMIT';
    // A foreground install owns its prefix; don't reproject it during generation for image pressure.
    if (hardLimit && compact.pending && !compact.speculative && (await finishCompact(true)))
      return true;
    // The existing per-generation reservation covers both the final check and the following flight.
    // A committed GC changes that generation, so the next measurement can make a fresh decision.
    const prepare =
      this.#atPrepareWatermark(tokens) &&
      !this.#compactBlocksGc() &&
      this.ports.reservePreparation();
    const beforePrepare = contextGcMode === 'auto' && prepare;
    if (thought || naturalTurn || hardLimit || beforePrepare) {
      const usage = naturalTurn && !thought && !beforePrepare ? naturalTurn.usage : latestUsage;
      const eligibleMedia =
        beforePrepare && media?.reason === 'SOFT_LIMIT'
          ? { ...media, reason: 'TEXT_GC' as const }
          : media;
      if (
        await this.#gc(
          round,
          usage,
          eligibleMedia,
          beforePrepare || thought || naturalTurn?.usage !== undefined,
          beforePrepare
        )
      )
        return true;
    }
    if (prepare && !this.#compactBlocksGc()) this.ports.start({ async: true, speculative: true });
    return false;
  }
  async #gc(
    round: GcRound,
    usage: GcUsage,
    media: ContextGcRuntimeInput['inlineMedia'],
    includeProcesses = false,
    beforePrepare = false
  ): Promise<boolean> {
    const hardLimit = media?.reason === 'HARD_LIMIT';
    if (!hardLimit && (this.ports.contextGcMode === 'off' || this.#compactBlocksGc())) return false;
    this.ports.signal.throwIfAborted();
    return this.ports.publishHistory(async () => {
      this.ports.signal.throwIfAborted();
      const mediaOnly = this.ports.contextGcMode === 'off' || this.#compactBlocksGc();
      if (mediaOnly && !hardLimit) return false;
      const appendBoundary = this.ports.execution.appendBoundary;
      const committed = await this.ports.gc.run({
        ...this.ports.gcBase,
        inlineMedia: media,
        ...(mediaOnly ? { mediaOnly: true } : {}),
        ...(beforePrepare && !mediaOnly ? { beforePrepare: true } : {}),
        mediaView: (messages) => this.ports.resources.historyView(messages),
        system: round.request.system,
        tools: round.toolScope.listedTools ?? round.toolScope.tools,
        usage: usage ?? {},
        ...(includeProcesses && !mediaOnly
          ? { getActiveProcessIds: () => this.ports.activeProcesses() }
          : {})
      });
      if (!committed) return false;
      this.#boundary = await this.ports.context.adoptGcCheckpoint(
        committed,
        appendBoundary,
        this.#boundary
      );
      this.advanceBoundary();
      this.ports.onGc();
      return true;
    });
  }
}

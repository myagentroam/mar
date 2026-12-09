import type { ModelEvent, ModelTurnSession } from '../model/contracts.js';
import type { SessionModelMessage, SessionModelRequest } from '../session/model-request.js';
import type { SessionRuntime } from './session-runtime.js';
import type { ResourceInputProjection } from './resource-input.js';
import type { AuthoritativeModelUsage } from '../runtime/context/usage.js';
import { compactPrepareWatermark, compactWatermark } from '../runtime/execution-policy.js';

/** Owns request publication, continuation accounting and provider usage for one Execution. */
export class ExecutionModelLifecycle {
  private dispatchedInputs = 0;
  private dispatchedLocal = 0;
  private readonly completedMedia = new WeakSet<readonly SessionModelMessage[]>();
  private contextTokens: number | undefined;
  private lastUsage: AuthoritativeModelUsage | undefined;

  constructor(
    private readonly ports: {
      modelId: string;
      contextWindowTokens: number;
      signal: AbortSignal;
      messages: SessionModelMessage[];
      turn: ModelTurnSession;
      runtime: Pick<SessionRuntime, 'recordRequest' | 'completeRequest'>;
      resources: Pick<ResourceInputProjection, 'complete'>;
      stream(
        start: (signal: AbortSignal) => AsyncIterable<ModelEvent>,
        signal: AbortSignal
      ): AsyncIterable<ModelEvent>;
      compactPending(): boolean;
      recentRolloutTokens(): number;
      startCompact(): void;
      updateBoundary(value: number): void;
      initialUsage: AuthoritativeModelUsage | undefined;
    }
  ) {
    this.lastUsage = ports.initialUsage;
    this.contextTokens = ports.initialUsage?.contextInputTokens;
  }

  get tokens(): number | undefined {
    return this.contextTokens;
  }
  get usage(): AuthoritativeModelUsage | undefined {
    return this.lastUsage;
  }
  invalidate(): void {
    this.contextTokens = undefined;
    this.lastUsage = undefined;
  }

  async *start(
    request: SessionModelRequest,
    onCompleted?: () => Promise<void>
  ): AsyncIterable<ModelEvent> {
    const snapshot = this.ports.runtime.recordRequest(this.ports.modelId, request);
    this.dispatchedInputs = request.messages.length;
    this.dispatchedLocal = this.ports.messages.length;
    const ports = this.ports;
    const completed = this.completedMedia;
    yield* ports.stream(async function* (signal) {
      for await (const event of ports.turn.start(request, signal)) {
        if (event.type === 'completed' && event.reason !== 'cancelled') {
          completed.add(request.messages);
          ports.runtime.completeRequest(snapshot);
          await onCompleted?.();
        }
        yield event;
      }
    }, ports.signal);
  }

  async afterModel(
    continuing: boolean,
    closedPrefixLength: number,
    request: SessionModelRequest | undefined
  ): Promise<void> {
    this.ports.turn.commitContinuationInput?.(
      this.dispatchedInputs + this.ports.messages.length - this.dispatchedLocal
    );
    if (request && this.completedMedia.has(request.messages)) {
      await this.ports.resources.complete(request);
      this.ports.updateBoundary(closedPrefixLength);
    }
    // Overlap generation below the hard gate, using only previously closed rollouts.
    // The next dispatch checks the gate again after the current batch is durable.
    if (
      continuing &&
      !this.ports.signal.aborted &&
      this.contextTokens !== undefined &&
      this.contextTokens >=
        compactPrepareWatermark(this.ports.contextWindowTokens, this.ports.recentRolloutTokens()) &&
      this.contextTokens < compactWatermark(this.ports.contextWindowTokens) &&
      !this.ports.compactPending()
    )
      this.ports.startCompact();
  }

  observeTokens(tokens: number): void {
    this.contextTokens = tokens;
  }
  observeUsage(usage: Omit<AuthoritativeModelUsage, 'historyMessages'> | undefined): void {
    if (usage !== undefined) {
      this.contextTokens = usage.contextInputTokens;
      this.lastUsage = { ...usage, historyMessages: [...this.ports.messages] };
    }
  }
}

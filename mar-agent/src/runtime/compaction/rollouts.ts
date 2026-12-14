import { mediaTokens } from '../context/request-budget.js';
import type { SessionModelMessage } from '../../session/model-request.js';
import { AGENT_EXECUTION_POLICY } from '../execution-policy.js';
import { countModelTokens } from '../token-budget.js';
import { observationModelText } from '../../session/code-observation-projection.js';
import type { ContextualWorldState } from '../context/world-state.js';

export const COMPACT_PROTECTED_ROLLOUTS = 8;
export const MODEL_ROLLOUT_CLOSED = 'model.rollout.closed';

/** Translate checkpoint-local positions while the existing restore pass decodes its tail. */
export function retainedRolloutOffsets(value: unknown, length: number): readonly number[] {
  if (!Array.isArray(value)) return [];
  return value.every(
    (offset, i) => Number.isSafeInteger(offset) && offset >= (value[i - 1] ?? 0) && offset <= length
  )
    ? (value as number[])
    : [];
}

/** Owns active rollout boundaries and the bounded sizing sample used for preparation. */
export class CompactRollouts {
  #boundaries: number[] = [];
  #sizes: number[] = [];

  constructor(
    private readonly messages: readonly SessionModelMessage[],
    private readonly supportsImages: boolean
  ) {}

  reset(boundaries: readonly number[], world: ContextualWorldState): void {
    this.#boundaries = [...boundaries];
    const sample = boundaries.slice(-COMPACT_PROTECTED_ROLLOUTS - 1);
    this.#sizes = sample.slice(1).map((end, i) => this.#estimate(sample[i]!, end, world));
  }

  close(world: ContextualWorldState): void {
    const end = this.messages.length;
    this.#sizes.push(this.#estimate(this.#boundaries.at(-1) ?? 0, end, world));
    if (this.#sizes.length > COMPACT_PROTECTED_ROLLOUTS) this.#sizes.shift();
    this.#boundaries.push(end);
  }

  /** The retained suffix is unchanged; translate positions without re-estimating its text. */
  rebase(boundaries: readonly number[], retainedStart: number): void {
    this.#boundaries = boundaries.length ? [...boundaries] : [retainedStart];
    const count = this.#boundaries.length - 1;
    this.#sizes = count ? this.#sizes.slice(-count) : [];
  }

  get end(): number {
    return this.#boundaries.at(-1) ?? 0;
  }

  get tokens(): number {
    return this.#sizes.reduce((sum, size) => sum + size, 0);
  }

  /** Scan the tail once, extending it only by complete rollouts until both targets are met. */
  retentionStart(
    cut: number,
    tokenTarget: number,
    world: ContextualWorldState,
    capturedAtCut: readonly string[],
    canRetainFrom: (start: number) => boolean
  ): number {
    const boundaries = this.#boundaries;
    let next = boundaries.length - 1;
    while (next >= 0 && boundaries[next]! >= cut) next--;
    let count = Math.max(0, boundaries.length - next - 2);
    const captured = new Set(capturedAtCut);
    let capturedTokens = 0;
    const delivered = new Map<number, number>();
    for (const entry of world.entries) {
      if (!entry.deliveryId) continue;
      const tokens = countModelTokens(entry.content);
      delivered.set(entry.index, (delivered.get(entry.index) ?? 0) + tokens);
      if (entry.index === cut && captured.has(entry.deliveryId)) capturedTokens += tokens;
    }
    const estimate = (start: number, end: number) => {
      let tokens = 0;
      for (let i = start; i < end; i++)
        tokens += this.#messageTokens(this.messages[i]!) + (delivered.get(i) ?? 0);
      return tokens;
    };
    let start = cut;
    let tokens =
      estimate(cut, this.messages.length) +
      (delivered.get(this.messages.length) ?? 0) -
      capturedTokens;
    while (next >= 0 && (count < COMPACT_PROTECTED_ROLLOUTS || tokens < tokenTarget)) {
      const earlier = boundaries[next]!;
      if (!canRetainFrom(earlier)) break;
      tokens += estimate(earlier, start);
      count = boundaries.length - 1 - next;
      next--;
      // Moving the cut back also preserves deliveries at the original boundary.
      if (start === cut) tokens += capturedTokens;
      start = earlier;
    }
    return start;
  }

  retainedBoundaries(cut: number, translate: (index: number) => number): number[] {
    return this.#boundaries.filter((index) => index >= cut).map(translate);
  }

  #estimate(start: number, end: number, world: ContextualWorldState): number {
    let tokens = 0;
    for (let i = start; i < end; i++) {
      tokens += this.#messageTokens(this.messages[i]!);
    }
    for (const entry of world.entries)
      if (entry.deliveryId && entry.index >= start && entry.index < end)
        tokens += countModelTokens(entry.content);
    return tokens;
  }

  #messageTokens(message: SessionModelMessage): number {
    // Count retained model text, not opaque replays or material replaced by the checkpoint.
    if (
      message.role === 'provider' ||
      message.contextKind === 'environment' ||
      message.contextKind === 'summary' ||
      // A GC-inserted note is not recent raw growth or part of its protection budget.
      message.contextKind === 'historical_summary' ||
      message.contextKind === 'private'
    )
      return 0;
    const observation = message.role === 'tool' ? observationModelText(message) : undefined;
    let tokens = countModelTokens(observation ?? message.content) + mediaTokens(message);
    if (message.role === 'tool_call' && message.arguments !== undefined)
      tokens += countModelTokens(
        typeof message.arguments === 'string' && message.inputMode === 'freeform'
          ? message.arguments
          : JSON.stringify(message.arguments)
      );
    if (this.supportsImages)
      tokens += (message.images?.length ?? 0) * AGENT_EXECUTION_POLICY.estimatedTokensPerImage;
    return tokens;
  }
}

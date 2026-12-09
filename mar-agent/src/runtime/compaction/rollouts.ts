import type { SessionModelMessage } from '../../session/model-request.js';
import { AGENT_EXECUTION_POLICY } from '../execution-policy.js';
import { countModelTokens } from '../token-budget.js';
import { observationModelText } from '../../session/code-observation-projection.js';
import type { ContextualWorldState } from '../context/world-state.js';

export const COMPACT_PROTECTED_ROLLOUTS = 8;
export const MODEL_ROLLOUT_CLOSED = 'model.rollout.closed';

/** Translate checkpoint-local positions while the existing restore pass decodes its tail. */
export function retainedRolloutOffsets(value: unknown, length: number): readonly number[] {
  if (!Array.isArray(value) || value.length > COMPACT_PROTECTED_ROLLOUTS + 1) return [];
  return value.every(
    (offset, i) => Number.isSafeInteger(offset) && offset >= (value[i - 1] ?? 0) && offset <= length
  )
    ? (value as number[])
    : [];
}

/** Keep one start boundary and up to eight ends, in model-history coordinates. */
export function appendRolloutEnd(boundaries: number[], end: number): void {
  boundaries.push(end);
  if (boundaries.length > COMPACT_PROTECTED_ROLLOUTS + 1) boundaries.shift();
}

/** Execution-local sizing, rebuilt only when the active history is restored or replaced. */
export class CompactRollouts {
  #boundaries: number[] = [];
  #sizes: number[] = [];

  constructor(
    private readonly messages: readonly SessionModelMessage[],
    private readonly supportsImages: boolean
  ) {}

  reset(boundaries: readonly number[], world: ContextualWorldState): void {
    this.#boundaries = [...boundaries];
    this.#sizes = boundaries.slice(1).map((end, i) => this.#estimate(boundaries[i]!, end, world));
  }

  close(world: ContextualWorldState): void {
    const end = this.messages.length;
    this.#sizes.push(this.#estimate(this.#boundaries.at(-1) ?? 0, end, world));
    if (this.#sizes.length > COMPACT_PROTECTED_ROLLOUTS) this.#sizes.shift();
    appendRolloutEnd(this.#boundaries, end);
  }

  /** The retained suffix is unchanged; translate positions without re-estimating its text. */
  rebase(boundaries: readonly number[], retainedStart: number): void {
    this.#boundaries = boundaries.length ? [...boundaries] : [retainedStart];
    const count = this.#boundaries.length - 1;
    this.#sizes = count ? this.#sizes.slice(-count) : [];
  }

  get start(): number {
    return this.#boundaries[0] ?? 0;
  }

  get tokens(): number {
    return this.#sizes.reduce((sum, size) => sum + size, 0);
  }

  retainedBoundaries(cut: number, translate: (index: number) => number): number[] {
    return this.#boundaries.filter((index) => index >= cut).map(translate);
  }

  #estimate(start: number, end: number, world: ContextualWorldState): number {
    let tokens = 0;
    for (let i = start; i < end; i++) {
      const message = this.messages[i]!;
      // Native items may alias the SDK rows or carry opaque state, not additional text.
      if (message.role === 'provider' || message.contextKind === 'environment') continue;
      const observation = message.role === 'tool' ? observationModelText(message) : undefined;
      tokens += countModelTokens(observation ?? message.content);
      if (message.role === 'tool_call' && message.arguments !== undefined)
        tokens += countModelTokens(
          typeof message.arguments === 'string' && message.inputMode === 'freeform'
            ? message.arguments
            : JSON.stringify(message.arguments)
        );
      if (this.supportsImages)
        tokens += (message.images?.length ?? 0) * AGENT_EXECUTION_POLICY.estimatedTokensPerImage;
    }
    for (const entry of world.entries)
      if (entry.deliveryId && entry.index >= start && entry.index < end)
        tokens += countModelTokens(entry.content);
    return tokens;
  }
}

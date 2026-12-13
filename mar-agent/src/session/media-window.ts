import {
  mediaLimits as limits,
  REQUEST_INLINE_MEDIA_HARD_LIMIT,
  inlineMediaLimit
} from '../model/inline-media-budget.js';
import { INLINE_MEDIA_POLICY as images } from '../model/inline-media-budget.js';
import type { InlineMediaGcCheckpoint } from './inline-media-contract.js';
export interface Cost {
  encoded: number;
  decoded: number;
  mixed: number;
}
export function emptyCost(): Cost {
  return { encoded: 0, decoded: 0, mixed: 0 };
}
export function accumulate(total: Cost, part: Cost, sign = 1) {
  total.encoded += part.encoded * sign;
  total.decoded += part.decoded * sign;
  total.mixed += part.mixed * sign;
  return total;
}
export function exceeds(total: Cost) {
  return (
    total.encoded > (total.mixed ? limits.hard : REQUEST_INLINE_MEDIA_HARD_LIMIT) ||
    total.decoded > limits.decodeHard
  );
}
function reason(history: Cost, full: Cost): InlineMediaGcCheckpoint['reason'] | undefined {
  if (exceeds(full)) return 'HARD_LIMIT';
  if (
    history.encoded > (full.mixed ? limits.trigger : images.historicalInlineMediaTrigger) ||
    history.decoded > limits.decodeTrigger
  )
    return 'SOFT_LIMIT';
  if (
    history.encoded > (full.mixed ? limits.target : images.historicalInlineMediaTarget) ||
    history.decoded > limits.decodeTarget
  )
    return 'TEXT_GC';
}
function fits(history: Cost, fresh: Cost, hard: boolean) {
  const full = accumulate({ ...history }, fresh);
  return (
    !exceeds(full) &&
    history.encoded <=
      Math.max(
        0,
        (full.mixed ? limits.target : images.historicalInlineMediaTarget) -
          (hard ? fresh.encoded : 0)
      ) &&
    history.decoded <= Math.max(0, limits.decodeTarget - (hard ? fresh.decoded : 0))
  );
}
/** One ordered window. Removing the last non-image observation immediately changes the target. */
export function planMedia(
  entries: readonly { rollout: number }[],
  rollout: number,
  history: ReadonlyMap<number, Cost>,
  fresh: Cost,
  hardOnly: boolean,
  v2 = false
) {
  const before = emptyCost();
  for (const cost of history.values()) accumulate(before, cost);
  const why = reason(before, accumulate({ ...before }, fresh));
  const hard = why === 'HARD_LIMIT';
  if (!why || (!hard && hardOnly)) return;
  const after = { ...before };
  for (const [i, entry] of entries.entries()) {
    const cost = history.get(i);
    if (!cost?.encoded) continue;
    if (!hard && rollout - entry.rollout < 2) return;
    accumulate(after, cost, -1);
    if (fits(after, fresh, hard))
      return {
        index: i,
        reason: why,
        beforeBytes: before.encoded,
        afterBytes: after.encoded,
        ...(v2 || before.mixed || fresh.mixed ? { budget: { before, after, fresh } } : {})
      };
  }
  if (hard) inlineMediaLimit(!!(before.mixed || fresh.mixed));
}
export function validBudget(item: InlineMediaGcCheckpoint) {
  if (!item.budget) return false;
  const { before, after, fresh } = item.budget;
  for (const c of [before, after, fresh])
    if (
      !c ||
      ![c.encoded, c.decoded, c.mixed].every((v) => Number.isSafeInteger(v) && v >= 0) ||
      (!c.mixed && c.decoded > 0)
    )
      return false;
  return (
    before.encoded === item.beforeBytes &&
    after.encoded === item.afterBytes &&
    after.encoded < before.encoded &&
    after.mixed <= before.mixed &&
    after.decoded <= before.decoded &&
    matchesReason(before, fresh, item.reason) &&
    fits(after, fresh, item.reason === 'HARD_LIMIT')
  );
}

function matchesReason(before: Cost, fresh: Cost, actual: InlineMediaGcCheckpoint['reason']) {
  const proposed = reason(before, accumulate({ ...before }, fresh));
  // During foreground preparation a soft proposal can only accompany a text collection.
  return proposed === actual || (proposed === 'SOFT_LIMIT' && actual === 'TEXT_GC');
}

import type { ModelUsage } from '../../model/contracts.js';

const CONTEXT_GC_START_RATIO = 0.5;

export function contextGcMinimumReclaimedTokens(contextWindowTokens: number): number {
  // Require a net gain strictly above 15% of the configured window to justify a prefix rewrite.
  return Math.floor((contextWindowTokens * 3) / 20) + 1;
}

export function contextGcEligibleUsage(
  usage: ModelUsage,
  contextWindowTokens: number
): number | undefined {
  const contextUsageTokens = modelContextUsage(usage);
  if (
    contextUsageTokens === undefined ||
    !Number.isSafeInteger(contextWindowTokens) ||
    contextWindowTokens <= 0
  )
    return undefined;
  const usageRatio = contextUsageTokens / contextWindowTokens;
  if (usageRatio < CONTEXT_GC_START_RATIO) return undefined;
  return contextUsageTokens;
}

export function modelContextUsage(value: ModelUsage | Record<string, unknown>): number | undefined {
  const context = value.contextInputTokens ?? value.inputTokens;
  return typeof context === 'number' && Number.isSafeInteger(context) && context >= 0
    ? context
    : undefined;
}

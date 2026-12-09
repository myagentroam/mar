export const AGENT_EXECUTION_POLICY = Object.freeze({
  subagentModelRounds: 32,
  toolEventSummaryCharacters: 2_000,
  modelToolOutputTokens: 10_000,
  subagentVerificationCharacters: 500,
  estimatedTokensPerImage: 1_000
});

export function compactWatermark(window: number): number {
  // The configured window guides scheduling, not local request rejection. Usage
  // may overshoot a watermark; an actual Provider rejection uses overflow recovery.
  return window - compactBaseRetentionTokens(window);
}

export function compactBaseRetentionTokens(window: number): number {
  return Math.min(30_000, window * 0.1);
}

export function compactPrepareWatermark(window: number, recentRolloutTokens: number): number {
  // Scale the scheduling floor with the window; 30K caps the floor, not the rollout budget.
  const retainedContextBudget = Math.max(compactBaseRetentionTokens(window), recentRolloutTokens);
  return compactWatermark(window) - retainedContextBudget;
}

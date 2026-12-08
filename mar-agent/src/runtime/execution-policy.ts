export const AGENT_EXECUTION_POLICY = Object.freeze({
  subagentModelRounds: 32,
  toolEventSummaryCharacters: 2_000,
  modelToolOutputTokens: 10_000,
  automaticCompactionPercent: 90,
  subagentVerificationCharacters: 500,
  estimatedTokensPerImage: 1_000
});

export function compactWatermark(window: number): number {
  return (window * AGENT_EXECUTION_POLICY.automaticCompactionPercent) / 100;
}

export function compactPrepareWatermark(window: number): number {
  // Schedule from the retained context budget, not from expected generation time.
  const retainedContextBudget = Math.min(60_000, (window * 30) / 100);
  return compactWatermark(window) - retainedContextBudget;
}

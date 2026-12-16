/** Shared history-pruning thresholds for ordinary and hosted MAR Agent sessions. */
export const MAR_AGENT_HISTORY_PRUNE_POLICY = {
  maxBytes: 20 * 1024 * 1024,
  retainBytes: 10 * 1024 * 1024
} as const;

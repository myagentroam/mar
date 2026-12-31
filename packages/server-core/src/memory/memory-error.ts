/** Only local, typed failures may select a public memory response code. */
export class MemoryError extends Error {
  constructor(
    readonly code:
      | 'CONVERSATION_PROJECT_NOT_FOUND'
      | 'MEMORY_CONFLICT'
      | 'MEMORY_DISABLED'
      | 'MEMORY_MODEL_FORBIDDEN'
      | 'MEMORY_MODEL_UNAVAILABLE'
  ) {
    super(code);
    this.name = 'MemoryError';
  }
}

/** Only owner cancellation is a skip. A model deadline is still a technical failure. */
export function memorySkipReason(error: unknown, owner: AbortSignal) {
  if (owner.aborted) return 'MEMORY_CANCELLED';
  if (
    error instanceof MemoryError &&
    (error.code === 'MEMORY_DISABLED' || error.code === 'MEMORY_CONFLICT')
  )
    return error.code;
}

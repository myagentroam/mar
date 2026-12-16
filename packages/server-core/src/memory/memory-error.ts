/** Only local, typed failures may select a public memory response code. */
export class MemoryError extends Error {
  constructor(
    readonly code:
      'MEMORY_CONFLICT' | 'MEMORY_DISABLED' | 'MEMORY_MODEL_FORBIDDEN' | 'MEMORY_MODEL_UNAVAILABLE'
  ) {
    super(code);
    this.name = 'MemoryError';
  }
}

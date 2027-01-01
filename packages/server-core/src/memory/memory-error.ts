/** Only local, typed failures may select a public memory response code. */
export class MemoryError extends Error {
  constructor(
    readonly code:
      | 'CONVERSATION_PROJECT_NOT_FOUND'
      | 'MEMORY_RESULT_UNKNOWN'
      | 'MEMORY_TIMEOUT'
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

// Fixed diagnostics only: parser errors can contain private model output.
const extractionHints = {
  MEMORY_EXTRACT_SCHEMA:
    'Follow the tool schema exactly. Each group needs cues and retire. New cues need messages; rewrites use candidate instead. Check field and array limits.',
  MEMORY_EXTRACT_LIMIT:
    'Keep the total number of new and rewritten cues across both scopes within the shared limit.',
  MEMORY_EXTRACT_MESSAGE: 'Use only message numbers present in this batch.',
  MEMORY_EXTRACT_EVIDENCE:
    'Every new cue must cite a numbered user message that supports it. Omit unsupported claims.',
  MEMORY_EXTRACT_CANDIDATE:
    'Use each existing candidate number at most once in its own group, for either rewrite or retirement.'
};
export class MemoryExtractionError extends Error {
  constructor(
    readonly code: keyof typeof extractionHints,
    readonly facts?: Record<string, string | number>
  ) {
    super(code);
  }
  get feedback() {
    return `${this.code}: ${extractionHints[this.code]}${this.facts ? ` ${JSON.stringify(this.facts)}` : ''}`;
  }
}

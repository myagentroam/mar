import type { ModelAttemptDiagnostic, ModelRequest } from './contracts.js';
import { AgentError } from '../error.js';

/** One observer boundary for all adapters; telemetry cannot change request outcomes. */
export async function reportModelAttempt(
  request: ModelRequest,
  diagnostic: ModelAttemptDiagnostic,
  signal?: AbortSignal
): Promise<void> {
  try {
    // A watchdog abort stops adapter-local replay. The Runtime owns the
    // reconnect and consumes the delay already chosen for this same attempt.
    const timeout = signal?.reason;
    if (
      diagnostic.state === 'FAILED' &&
      timeout instanceof AgentError &&
      (timeout.details?.reason === 'MODEL_VISIBLE_PROGRESS_TIMEOUT' ||
        timeout.details?.reason === 'MODEL_TOOL_INPUT_STALL')
    ) {
      const delay = request.retryState?.retryDelayMs;
      diagnostic = {
        ...diagnostic,
        errorCode: timeout.code,
        reason: timeout.details.reason,
        retryable: timeout.retryable,
        willRetry: timeout.retryable && delay !== undefined,
        ...(timeout.retryable && delay !== undefined
          ? { retryDelayMs: delay, retryReason: 'STREAM' }
          : {})
      };
    }
    await request.onAttemptDiagnostic?.(diagnostic);
  } catch {
    // Diagnostics must never change the model request result.
  }
}

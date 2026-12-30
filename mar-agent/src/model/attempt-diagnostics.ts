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

/** An iterator closed while suspended at yield skips the adapter's catch.
 * Retain only the open attempt for this stream; normal adapter reports win. */
export function trackModelAttempt(request: ModelRequest) {
  if (!request.onAttemptDiagnostic) return undefined;
  let open: ModelAttemptDiagnostic | undefined;
  let settled = false;
  let started = 0;
  const report = request.onAttemptDiagnostic;
  request.onAttemptDiagnostic = async (diagnostic) => {
    if (settled) return;
    if (diagnostic.state === 'STARTED') {
      // An unavailable diagnostic sink must not produce an orphan fallback.
      open = undefined;
      started = Date.now();
      await report(diagnostic);
      open = diagnostic;
      return;
    } else if (open?.attempt === diagnostic.attempt) open = undefined;
    return report(diagnostic);
  };
  return async (error: unknown) => {
    if (
      !open ||
      !(error instanceof AgentError) ||
      error.code !== 'MAR_AGENT_MODEL_TIMEOUT' ||
      error.details?.modelAttempts !== open.attempt
    )
      return;
    const reason = error.details.reason;
    if (
      reason !== 'MODEL_PROGRESS_TIMEOUT' &&
      reason !== 'MODEL_VISIBLE_PROGRESS_TIMEOUT' &&
      reason !== 'MODEL_TOOL_INPUT_STALL'
    )
      return;
    const delay = request.retryState?.retryDelayMs;
    const willRetry = error.retryable && open.attempt < open.maxAttempts;
    // Close before awaiting the sink: late cleanup must not submit another terminal.
    settled = true;
    await reportModelAttempt(
      { ...request, onAttemptDiagnostic: report },
      {
        ...open,
        state: 'FAILED',
        durationMs: Math.max(0, Date.now() - started),
        errorCode: error.code,
        reason,
        retryable: error.retryable,
        willRetry,
        ...(willRetry && delay !== undefined ? { retryDelayMs: delay, retryReason: 'STREAM' } : {})
      }
    );
  };
}

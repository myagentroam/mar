/** Decode bounded process evidence for both history validation and model presentation. */
interface ContextGcExecMetadata {
  readonly cached?: true;
  readonly waitOutcome?: 'timeout' | 'interrupted';
  readonly reason?: 'steer' | 'superseded';
  readonly processId?: string;
  readonly exitCode?: number | null;
  readonly truncated: boolean;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly stdoutDroppedBytes: number;
  readonly stderrDroppedBytes: number;
}

export type ContextGcExecResult = ContextGcExecMetadata &
  (
    | {
        readonly source: 'STRUCTURED';
        readonly status: 'running' | 'completed' | 'cancelled';
        readonly stdout: string;
        readonly stderr: string;
      }
    | {
        readonly source: 'MODEL_CONTEXT_TRUNCATED';
        readonly status: 'completed' | 'cancelled';
        readonly modelContextContent: string;
      }
  );

export function parseContextGcExecResult(value: unknown): ContextGcExecResult | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed = JSON.parse(value);
    if (
      !isRecord(parsed) ||
      (parsed.status !== 'running' &&
        parsed.status !== 'completed' &&
        parsed.status !== 'cancelled') ||
      typeof parsed.stdout !== 'string' ||
      (parsed.stderr !== undefined && typeof parsed.stderr !== 'string') ||
      (parsed.truncated === true &&
        (parsed.stdoutBytes === undefined || parsed.stderrBytes === undefined))
    )
      return undefined;
    const stderr = parsed.stderr === undefined ? '' : parsed.stderr;
    // Native exec bodies omit only empty/default fields and exactly derivable byte counts.
    const defaults = {
      truncated: false,
      stdoutBytes: Buffer.byteLength(parsed.stdout),
      stderrBytes: Buffer.byteLength(stderr),
      stdoutDroppedBytes: 0,
      stderrDroppedBytes: 0
    };
    const metadata = parseContextGcExecMetadata({ ...defaults, ...parsed });
    return metadata
      ? {
          source: 'STRUCTURED',
          ...metadata,
          status: parsed.status,
          stdout: parsed.stdout,
          stderr
        }
      : undefined;
  } catch {
    return undefined;
  }
}

export function parseContextGcExecMetadata(
  value: Record<string, unknown>
): ContextGcExecMetadata | undefined {
  if (
    typeof value.truncated !== 'boolean' ||
    (value.processId !== undefined &&
      (typeof value.processId !== 'string' || value.processId.length === 0)) ||
    (value.exitCode !== undefined &&
      value.exitCode !== null &&
      (typeof value.exitCode !== 'number' || !Number.isSafeInteger(value.exitCode))) ||
    !isNonnegativeInteger(value.stdoutBytes) ||
    !isNonnegativeInteger(value.stderrBytes) ||
    !isNonnegativeInteger(value.stdoutDroppedBytes) ||
    !isNonnegativeInteger(value.stderrDroppedBytes) ||
    value.stdoutDroppedBytes > value.stdoutBytes ||
    value.stderrDroppedBytes > value.stderrBytes
  )
    return undefined;
  return {
    // A cached terminal result is a replay, not newly produced output.
    ...(value.cached === true ? { cached: true } : {}),
    // A wait outcome is distinct from process status. Keep only explicitly recorded exceptions.
    ...(value.waitOutcome === 'timeout' || value.waitOutcome === 'interrupted'
      ? { waitOutcome: value.waitOutcome }
      : {}),
    ...(value.waitOutcome === 'interrupted' &&
    (value.reason === 'steer' || value.reason === 'superseded')
      ? { reason: value.reason }
      : {}),
    ...(typeof value.processId === 'string' ? { processId: value.processId } : {}),
    ...(value.exitCode === undefined ? {} : { exitCode: value.exitCode as number | null }),
    truncated: value.truncated,
    stdoutBytes: value.stdoutBytes,
    stderrBytes: value.stderrBytes,
    stdoutDroppedBytes: value.stdoutDroppedBytes,
    stderrDroppedBytes: value.stderrDroppedBytes
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonnegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

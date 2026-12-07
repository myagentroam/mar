/**
 * Computer Use contracts shared by the provider, task owner, adapter and both
 * entry points; the native Driver wire format is private to the adapter.
 */

export type ComputerPlatform = 'windows' | 'macos' | 'linux';

export interface ComputerSupport {
  readonly available: boolean;
  readonly reasonCode: string | null;
  readonly platform: ComputerPlatform;
  readonly backend: 'CUA';
  readonly runtimeVersion: string;
  readonly supportsScreenshot: boolean;
  readonly supportsInput: boolean;
  readonly supportsPrimaryDisplay: boolean;
}

/** Both capability publication and binding promise the full desktop surface. */
export function canUseDesktop(
  support: Pick<
    ComputerSupport,
    'available' | 'supportsScreenshot' | 'supportsInput' | 'supportsPrimaryDisplay'
  >
): boolean {
  return (
    support.available &&
    support.supportsScreenshot &&
    support.supportsInput &&
    support.supportsPrimaryDisplay
  );
}

export interface ComputerUseConfiguration {
  readonly enabled: boolean;
  /** Activated managed runtime directory. */
  readonly runtimeDirectory: string;
  /** Version of the activated MAR runtime artifact. */
  readonly runtimeVersion: string;
}

export interface ComputerScreenshot {
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly width: number;
  readonly height: number;
}

/**
 * One Computer Use request.
 *
 * There is exactly one operation: a JavaScript async function body in `code`.
 * Multi-step sequences, target selection, foreground/background delivery and
 * observation all happen inside it. MAR deliberately exposes no `op`, `steps`
 * or structured action language, so neither entry can grow a second model.
 */
export interface ComputerUseInput {
  /** QuickJS async function body with the built-in `cua` and `mar` namespaces. */
  readonly code: string;
  readonly timeoutMs: number;
  readonly yieldMs?: number;
}

/**
 * One desktop call the Driver performed for a script.
 *
 * The row is the Driver's own receipt object, unchanged: `call` is its
 * sequence number, `op` the tool name and `ms` its duration. MAR renames or
 * drops nothing. A row with `ok: false` can be a refusal or invalid arguments;
 * it does not establish whether input occurred.
 */
export type ComputerScriptCall = Readonly<Record<string, unknown>>;

/** A native receipt projected by the adapter, before applying task state. */
export interface ScriptRunResult {
  readonly report: ComputerScriptResult;
  readonly images: readonly ComputerScreenshot[];
  /** Whether the receipt leaves the effects of a native call unknown. */
  readonly uncertain: boolean;
}

export interface ComputerScriptResult {
  /** JSON value returned by the script body. Omitted when the script threw. */
  readonly value?: unknown;
  readonly ok: boolean;
  /** Driver error that ended the script, with the native detail it carried. */
  readonly error?: {
    readonly kind: string;
    readonly message: string;
    readonly code: string | null;
    readonly op: string | null;
    readonly line: number | null;
    /** The Driver's own structured error object, or null when it sent none. */
    readonly driver: Record<string, unknown> | null;
  };
  readonly calls: readonly ComputerScriptCall[];
  /** Driver console entries passed through unchanged (strings or structured). */
  readonly console: readonly unknown[];
  readonly consoleTruncated: boolean;
  /** Temporary Node-local files, valid through the binding and independent of displayed attachments. */
  readonly savedImages?: readonly {
    readonly id: number;
    readonly path: string;
    readonly mimeType: string;
  }[];
  readonly captureWarning?: string;
  readonly indicatorWarning?: string;
  readonly driverCalls: number;
  readonly maxCalls: number;
  readonly elapsedMs: number;
}

export interface ComputerUseWaitInput {
  readonly taskId: string;
  readonly action: 'poll' | 'cancel';
  readonly yieldMs: number;
}

export type ComputerUseTaskResult =
  | { readonly taskId: string; readonly status: 'RUNNING' | 'STOPPING' }
  | (ComputerUseResult & { readonly taskId: string; readonly status: 'COMPLETED' });

export interface ComputerUseResult {
  readonly outcome: 'SUCCEEDED' | 'OUTCOME_UNKNOWN';
  readonly runtimeGeneration: number;
  /** The Driver's own `run_script` receipt: returned JSON value, calls, console, elapsed. */
  readonly script?: ComputerScriptResult;
  /**
   * Whether MAR dispatched this task without stopping it. A script that failed on
   * its own is still `true`; a stopped dispatch is `false` even though its receipt
   * is preserved. Omitted if no receipt came back and MAR did not request a stop.
   */
  readonly completed?: boolean;
  readonly stopReason?: 'CANCELLED';
  /** Native image attachments the Driver produced for the script, in capture order. */
  readonly images?: readonly ComputerScreenshot[];
  readonly message?: string;
  readonly cleanupFailed?: boolean;
}

export class ComputerUseError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options: { cause?: unknown } = {}) {
    super(message, options);
    this.name = 'ComputerUseError';
    this.code = code;
  }
}

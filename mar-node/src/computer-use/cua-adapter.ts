import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { startComputerUseIndicator } from './indicator.js';
import {
  ComputerUseError,
  type ComputerScriptCall,
  type ComputerScriptResult,
  type ComputerScreenshot,
  type ScriptRunResult
} from './contracts.js';

/**
 * The only module that loads and understands Cua Driver.
 *
 * Ownership: the Driver handle, its lazy load and its shutdown order. Scripts go
 * to the Driver's own `run_script` unchanged, so the guest surface is upstream's
 * `cua` namespace: this module adds no allowlist, no wrapper and no second API.
 * It only translates the Driver receipt into MAR's neutral report and keeps the
 * native image attachments the Driver returns.
 *
 * Loading is deferred and scoped to the activated managed runtime, so a Node
 * without a prepared runtime still starts. The upstream package is ESM-only
 * (`type: module`, `import` export only), so `createRequire(...).resolve` fails
 * with `ERR_PACKAGE_PATH_NOT_EXPORTED`; the entry is the fixed path inside the
 * artifact whose manifest the runtime already verified.
 */

export const CUA_DRIVER_ENTRY = 'node_modules/@trycua/cua-driver/dist/index.js';
const DRIVER_LOAD_TIMEOUT_MS = 15_000;
// The managed Driver selects up to four attachments, independently of saved files.
const MAX_IMAGES = 4;

export interface CuaAdapterOptions {
  /** The activated managed runtime directory; its `node_modules` holds the SDK. */
  readonly runtimeDirectory: string;
}

interface DriverToolResult {
  readonly isError: boolean;
  readonly text: string;
  readonly errorCode?: string;
  readonly structuredJson?: string;
  readonly images: readonly {
    readonly mimeType?: string;
    readonly dataBase64?: string;
    readonly data?: string;
  }[];
}

interface DriverLike {
  callTool(name: string, argumentsJson: string): Promise<DriverToolResult>;
  shutdown(): Promise<void>;
  uniffiDestroy(): void;
}

interface DriverModule {
  readonly CuaDriver: { create(options: { embedded?: boolean }): DriverLike };
}

export class CuaDriverAdapter {
  #driver: DriverLike | undefined;
  #loading: Promise<DriverLike> | undefined;
  #closed = false;

  constructor(private readonly options: CuaAdapterOptions) {}

  /**
   * Runs one script through the Driver's own sandbox.
   *
   * The script is the body of an async function and the Driver supplies `cua`
   * (`getApp`, `call`, `listWindows`, `sleep`, ...). Images travel as
   * native attachments. There is no MAR-side interception: a script sees
   * exactly the upstream API and the Driver's own errors and call log.
   *
   * A stop is only observed between dispatches: once `run_script` is handed to
   * the Driver, its receipt is awaited as-is, because a script may have native
   * calls in flight and the Driver cannot be asked to interrupt them.
   */
  async runScript(input: {
    readonly code: string;
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
    readonly createCaptureDirectory: () => Promise<string>;
  }): Promise<ScriptRunResult> {
    let driver: DriverLike;
    let captureDirectory: string;
    try {
      driver = await this.#load();
      assertBeforeDispatch(input.signal);
      captureDirectory = await input.createCaptureDirectory();
    } catch (error) {
      assertBeforeDispatch(input.signal);
      throw error;
    }
    assertBeforeDispatch(input.signal);
    let indicator;
    try {
      indicator = await startComputerUseIndicator(this.options.runtimeDirectory);
    } catch (cause) {
      assertBeforeDispatch(input.signal);
      throw new ComputerUseError(
        'COMPUTER_INDICATOR_UNAVAILABLE',
        'Could not show the AI CONTROL indicator.',
        { cause }
      );
    }
    let indicatorWarning =
      indicator === undefined ? 'AI CONTROL indicator is unavailable on this desktop.' : undefined;
    let projected: ScriptRunResult;
    try {
      // Closing the indicator and releasing the lease cannot race a native call.
      assertBeforeDispatch(input.signal);
      const started = Date.now();
      const result = await driver
        .callTool(
          'run_script',
          JSON.stringify({
            script: input.code,
            timeout_ms: input.timeoutMs,
            mar_capture_directory: captureDirectory
          })
        )
        .catch((cause: unknown) => {
          throw new ComputerUseError(
            'COMPUTER_ACTION_UNKNOWN',
            'The Cua Driver did not return a script receipt; desktop effects are unknown.',
            { cause }
          );
        });
      projected = await projectScript(result, Date.now() - started);
    } finally {
      const exit = await indicator?.close();
      if (exit === 'lost')
        indicatorWarning = 'AI CONTROL indicator disappeared before task cleanup.';
      else if (exit === 'cleanup-failed') indicatorWarning = 'AI CONTROL indicator cleanup failed.';
    }
    return indicatorWarning === undefined
      ? projected
      : {
          ...projected,
          report: { ...projected.report, indicatorWarning }
        };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const driver = this.#driver;
    this.#driver = undefined;
    this.#loading = undefined;
    // Official order: finish the native session, then release the FFI handle.
    try {
      await driver?.shutdown();
    } finally {
      driver?.uniffiDestroy();
    }
  }

  #load(): Promise<DriverLike> {
    if (this.#closed)
      return Promise.reject(
        new ComputerUseError('COMPUTER_RUNTIME_UNAVAILABLE', 'The Cua Driver adapter is closed.')
      );
    if (this.#driver !== undefined) return Promise.resolve(this.#driver);
    this.#loading ??= (async () => {
      const entry = pathToFileURL(resolve(this.options.runtimeDirectory, CUA_DRIVER_ENTRY)).href;
      let module: DriverModule;
      try {
        module = (await import(entry)) as DriverModule;
      } catch (error) {
        throw new ComputerUseError(
          'COMPUTER_RUNTIME_UNAVAILABLE',
          'The managed Cua Driver runtime could not be loaded.',
          { cause: error }
        );
      }
      // A timed-out task can close its adapter while the ESM import is pending.
      if (this.#closed)
        throw new ComputerUseError(
          'COMPUTER_RUNTIME_UNAVAILABLE',
          'The Cua Driver adapter is closed.'
        );
      try {
        const driver = module.CuaDriver.create({ embedded: true });
        this.#driver = driver;
        return driver;
      } catch (error) {
        throw new ComputerUseError(
          'COMPUTER_RUNTIME_UNAVAILABLE',
          'The Cua Driver could not be created.',
          { cause: error }
        );
      }
    })().finally(() => {
      // Share only in-flight loading. A failed create must not poison a warm Session.
      this.#loading = undefined;
    });
    return withTimeout(this.#loading, DRIVER_LOAD_TIMEOUT_MS);
  }
}

function assertBeforeDispatch(signal: AbortSignal): void {
  if (signal.aborted)
    throw new ComputerUseError(
      'COMPUTER_STOPPED_BEFORE_DISPATCH',
      'The task stopped before the script was dispatched.'
    );
}

/**
 * Translates the Driver `run_script` receipt into MAR's neutral report.
 *
 * The Driver already reports per-call rows, console lines and a structured error
 * with the failing line; those are kept verbatim. `uncertain` is only set for a
 * genuinely unknown desktop effect, never for a plain script error or refusal.
 */
async function projectScript(
  result: DriverToolResult,
  elapsedMs: number
): Promise<ScriptRunResult> {
  const parsed = parseJson(result.structuredJson);
  const driverError = objectOf(parsed['error']);
  // The Driver's rows are the receipt. Keep every field and its order rather
  // than projecting a subset, so a caller can read `op`, `line` and `ms`.
  const calls: readonly ComputerScriptCall[] = Array.isArray(parsed['calls'])
    ? (parsed['calls'] as unknown[]).map((row) => objectOf(row))
    : [];
  const consoleEntries: readonly unknown[] = Array.isArray(parsed['console'])
    ? (parsed['console'] as unknown[])
    : [];
  // Only a receipt-less transport failure or a Driver timeout leaves effects
  // unknown. A syntax error, a guest exception, a refusal or a limit is a known
  // failure: whatever ran is in `calls` and no further work was dispatched.
  const kind = typeof driverError['kind'] === 'string' ? driverError['kind'] : '';
  const uncertain =
    result.errorCode === 'COMPUTER_ACTION_UNKNOWN' || kind === 'timeout' || kind === 'interrupted';
  const failed = result.isError || parsed['ok'] === false;
  const savedImages = Array.isArray(parsed['saved_images'])
    ? parsed['saved_images'].flatMap((value: unknown) => {
        const row = objectOf(value);
        const { id, path, mimeType } = row;
        return typeof id === 'number' && typeof path === 'string' && typeof mimeType === 'string'
          ? [{ id, path, mimeType }]
          : [];
      })
    : [];
  const captureWarning = nullableString(parsed['capture_warning']);
  const report: ComputerScriptResult = {
    ok: !failed,
    ...(failed ? {} : { value: parsed['value'] }),
    ...(failed
      ? {
          error: {
            kind:
              nullableString(driverError['kind']) ?? result.errorCode ?? 'COMPUTER_SCRIPT_FAILED',
            message: result.text.slice(0, 600),
            code: nullableString(driverError['code']),
            // `call` is the receipt's numeric sequence, not an operation name;
            // only `op` can name the tool that failed.
            op: nullableString(driverError['op']),
            line: numberOrNull(driverError['line']),
            /** The Driver's own structured error, kept as the canonical detail. */
            driver: Object.keys(driverError).length === 0 ? null : driverError
          }
        }
      : {}),
    calls,
    console: consoleEntries.slice(0, 200),
    consoleTruncated: parsed['console_truncated'] === true || consoleEntries.length > 200,
    ...(savedImages.length === 0 ? {} : { savedImages }),
    ...(captureWarning === null ? {} : { captureWarning }),
    driverCalls: numberOr(parsed['driver_calls'] ?? calls.length, calls.length),
    maxCalls: numberOr(parsed['max_calls'], 0),
    elapsedMs: numberOr(parsed['elapsed_ms'], elapsedMs)
  };
  return { report, images: await toImages(result.images), uncertain };
}

async function toImages(
  frames: readonly { readonly mimeType?: string; readonly dataBase64?: string }[]
): Promise<readonly ComputerScreenshot[]> {
  const images: ComputerScreenshot[] = [];
  for (const frame of frames) {
    if (images.length >= MAX_IMAGES) break;
    const data = frame.dataBase64;
    if (typeof data !== 'string' || data.length === 0) continue;
    const bytes = Buffer.from(data, 'base64');
    // Preserve the native format; zoom adds JPEGs rather than window PNGs.
    const size =
      frame.mimeType === 'image/jpeg'
        ? await sharp(bytes)
            .metadata()
            .catch(() => undefined)
        : pngSize(bytes);
    images.push({
      mimeType: frame.mimeType ?? 'image/png',
      dataBase64: data,
      width: size?.width ?? 0,
      height: size?.height ?? 0
    });
  }
  return images;
}

/** Reads width/height from a PNG IHDR without decoding pixels. */
function pngSize(bytes: Buffer): { width: number; height: number } | undefined {
  if (bytes.length < 24 || bytes.readUInt32BE(0) !== 0x89504e47) return undefined;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function parseJson(value: string | undefined): Record<string, unknown> {
  try {
    return objectOf(JSON.parse(value ?? '{}'));
  } catch {
    return {};
  }
}

function objectOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

async function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new ComputerUseError('COMPUTER_TIMEOUT', 'Cua Driver preparation timed out.')),
          milliseconds
        );
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

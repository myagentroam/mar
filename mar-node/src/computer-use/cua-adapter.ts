import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { startComputerUseIndicator } from './indicator.js';
import {
  canUseDesktop,
  ComputerUseError,
  type ComputerScriptCall,
  type ComputerScriptResult,
  type ComputerScreenshot,
  type ComputerSupport,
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
const PROBE_TIMEOUT_MS = 15_000;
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
  metadata(): Promise<{
    readonly driverVersion?: string;
    readonly contractVersion?: string;
    readonly metadata?: { readonly driverVersion?: string };
  }>;
  callTool(
    name: string,
    argumentsJson: string,
    options?: { signal: AbortSignal }
  ): Promise<DriverToolResult>;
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
   * Reports whether this desktop can run Cua Driver input.
   *
   * Use the Driver's platform permissions and, on Windows, confirm primary
   * capture separately. Neither check sends input or publishes screenshot data.
   */
  async probe(): Promise<ComputerSupport> {
    const driver = await withTimeout(this.#load(), PROBE_TIMEOUT_MS);
    const metadata = await withTimeout(driver.metadata(), PROBE_TIMEOUT_MS);
    const driverVersion = metadata.driverVersion ?? metadata.metadata?.driverVersion ?? 'unknown';
    return { ...(await this.#checkDesktop(driver)), backend: 'CUA', runtimeVersion: driverVersion };
  }

  async validateDesktop(): Promise<void> {
    const driver = await withTimeout(this.#load(), PROBE_TIMEOUT_MS);
    // Windows check_permissions spawns PowerShell for a token diagnostic;
    // its input flags do not check the live desktop. Keep it and the capture
    // in the support probe, and let native operations report dispatch failures.
    if (platformName() === 'windows') return;
    const support = await this.#checkDesktop(driver);
    if (!canUseDesktop(support))
      throw new ComputerUseError(
        support.reasonCode ?? 'COMPUTER_UNAVAILABLE',
        'The interactive desktop is no longer available.'
      );
  }

  async #checkDesktop(
    driver: DriverLike
  ): Promise<Omit<ComputerSupport, 'backend' | 'runtimeVersion'>> {
    // Time out the read-only native call, not just its JS waiter: this Driver
    // can serve another task once the current task settles.
    const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
    const platform = platformName();
    let permissions: DriverToolResult;
    try {
      permissions = await driver.callTool('check_permissions', '{}', { signal });
    } catch (error) {
      if (signal.aborted)
        throw new ComputerUseError('COMPUTER_TIMEOUT', 'The desktop probe timed out.', {
          cause: error
        });
      throw error;
    }
    const report = parsePermissions(permissions.structuredJson);
    const supportsInput = !permissions.isError && inputAvailable(platform, report);
    let captureError: string | undefined;
    let capture = !permissions.isError && captureAvailable(platform, report);
    if (platform === 'windows' && !permissions.isError) {
      try {
        capture = await probeWindowsPrimaryDisplay(driver, signal);
      } catch {
        // A capture failure does not invalidate the permission evidence already returned.
        captureError = signal.aborted ? 'COMPUTER_TIMEOUT' : 'COMPUTER_PROBE_FAILED';
      }
    }
    return {
      available: capture || supportsInput,
      reasonCode: permissions.isError
        ? 'COMPUTER_PERMISSIONS_UNAVAILABLE'
        : !supportsInput
          ? 'COMPUTER_INPUT_UNAVAILABLE'
          : !capture
            ? (captureError ?? 'COMPUTER_UNAVAILABLE')
            : null,
      platform,
      supportsScreenshot: capture,
      supportsInput,
      supportsPrimaryDisplay: capture
    };
  }

  /**
   * Probes this desktop with a throwaway Driver and always releases it.
   *
   * Node-level support checks own no Session and keep no FFI handle. Platforms
   * that recheck desktop state before dispatch use the existing Session adapter.
   */
  static async probeSupport(runtimeDirectory: string): Promise<ComputerSupport> {
    const adapter = new CuaDriverAdapter({ runtimeDirectory });
    const support = await adapter.probe().catch(async (error: unknown) => {
      await adapter.close().catch(() => undefined);
      throw error;
    });
    await adapter.close();
    return support;
  }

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
    const driver = await this.#load();
    assertBeforeDispatch(input.signal);
    const captureDirectory = await input.createCaptureDirectory();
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
      // A timed-out probe can close its adapter while the ESM import is pending.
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
    return this.#loading;
  }
}

function assertBeforeDispatch(signal: AbortSignal): void {
  if (signal.aborted)
    throw new ComputerUseError(
      'COMPUTER_STOPPED_BEFORE_DISPATCH',
      'The task stopped before the script was dispatched.'
    );
}

export function platformName(): ComputerSupport['platform'] {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'macos';
  return 'linux';
}

/**
 * Linux input needs a backend that is both present and permitted: X11 as
 * reported, or Wayland only when the Driver's opt-in flag is on.
 */
function linuxDisplayAvailable(report: Record<string, unknown>): boolean {
  return (
    report['x11'] === true || (report['wayland'] === true && report['wayland_enabled'] === true)
  );
}

/**
 * Whether this desktop can be captured, from the Driver's own permission report.
 *
 * A successful call proves only that the Driver runs. On Linux `wayland` only
 * reports that a Wayland display exists; the native backend still refuses input
 * unless `wayland_enabled` says the user opted in, so availability requires it.
 * Windows reports no capture key; the adapter verifies capture with the Driver.
 * macOS splits accessibility from screen recording.
 */
export function captureAvailable(
  platform: ComputerSupport['platform'],
  report: Record<string, unknown> | undefined
): boolean {
  if (report === undefined) return false;
  if (platform === 'linux') return linuxDisplayAvailable(report);
  if (platform === 'macos') return report['screen_recording'] === true;
  return false;
}

async function probeWindowsPrimaryDisplay(
  driver: DriverLike,
  signal: AbortSignal
): Promise<boolean> {
  // Keep the capture out of the script's coordinate context. A capped image
  // also leaves a scale entry until end_session; the probe needs native size only.
  const result = await driver.callTool('get_desktop_state', '{"session":"mar-desktop-probe"}', {
    signal
  });
  return (
    !result.isError &&
    result.images.some(
      ({ mimeType, dataBase64, data }) => mimeType === 'image/png' && Boolean(dataBase64 ?? data)
    )
  );
}

/**
 * Whether this desktop can receive input.
 *
 * Windows drives UI Automation (`post_message`), Linux needs X11 or Wayland,
 * and macOS needs Accessibility permission; screen recording alone does not
 * authorize input.
 */
export function inputAvailable(
  platform: ComputerSupport['platform'],
  report: Record<string, unknown> | undefined
): boolean {
  if (report === undefined) return false;
  if (platform === 'windows') return report['post_message'] === true;
  if (platform === 'linux') return linuxDisplayAvailable(report);
  if (platform === 'macos') return report['accessibility'] === true;
  return false;
}

function parsePermissions(value: string | undefined): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(value ?? '') as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    // The DBus address is host-local diagnostic data; it is not part of support.
    delete record['dbus_session_bus_address'];
    return record;
  } catch {
    return undefined;
  }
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
          () => reject(new ComputerUseError('COMPUTER_TIMEOUT', 'The desktop probe timed out.')),
          milliseconds
        );
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

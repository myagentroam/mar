import { localPathCommands, bundledCommandPath } from './bundled-commands.js';
import { randomUUID } from 'node:crypto';
import { spawn as spawnProcess } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { chmodSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { closeScpWorker } from '@myagentroam/marctl/src/scp-worker-close.mjs';
import {
  terminalDataFrameSchema,
  type TerminalCopy,
  type TerminalDataFrame
} from '@myagentroam/protocol';
import { nodeExecutionEnvironment, searchPathKey } from './node-execution-environment.js';
import { nodeLog } from './operational.js';
import { terminateProcessTree, type ManagedProcess } from './process-tree.js';
import { TerminalPtyProcess } from './terminal-pty.js';
import { TerminalPtyPool } from './terminal-pty-pool.js';
import { safeErrorCode } from './util/safe-error.js';

const MAX_FRAME_CHARACTERS = 10_922;
const TERMINAL_COMMAND_MAX_BYTES = 64 * 1024;
const DEFAULT_MAX_TERMINALS = 10;
const DEFAULT_MAX_TERMINALS_PER_WORKSPACE = 5;
const DEFAULT_MAX_REPLAY_BYTES = 512 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 60 * 60_000;

export type TerminalPlatform = 'linux' | 'darwin' | 'win32';
export type TerminalState = 'RUNNING' | 'EXITED' | 'CLOSED';

/** The subset of node-pty used by the terminal lifecycle, kept injectable for tests. */
export interface TerminalPty extends ManagedProcess {
  /** Joins physical PTY host shutdown, including its final output. */
  readonly closed?: Promise<void>;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void };
  onError?(listener: (code: string) => void): { dispose(): void };
}

export interface TerminalProfile {
  readonly id: string;
  readonly label: string;
  readonly shell: string;
  readonly args: readonly string[];
  readonly isDefault: boolean;
}

export interface TerminalSpawnOptions {
  readonly name: string;
  readonly cols: number;
  readonly rows: number;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly copyWorker?: true;
}

export type TerminalPtyFactory = (
  shell: string,
  args: readonly string[],
  options: TerminalSpawnOptions
) => TerminalPty;

export interface TerminalPipe extends ManagedProcess {
  pause?(): void;
  resume?(): void;
  write(data: Buffer, signal?: AbortSignal): void | Promise<void>;
  end?(): void;
  onData(listener: (data: Buffer, stream?: 'stderr') => void): void;
  onExit(listener: (exitCode: number) => void): void;
  close?(): Promise<void>;
}

export type TerminalPipeFactory = (
  executable: string,
  args: readonly string[],
  options: TerminalSpawnOptions
) => TerminalPipe;

export interface TerminalManagerOptions {
  readonly platform?: TerminalPlatform;
  /** This is controlled by the Node service, never supplied by a browser request. */
  readonly cwd?: string;
  readonly profiles?: readonly TerminalProfile[];
  readonly maxTerminals?: number;
  readonly maxTerminalsPerWorkspace?: number;
  readonly maxReplayBytes?: number;
  readonly idleTimeoutMs?: number;
  readonly now?: () => number;
  readonly ptyFactory?: TerminalPtyFactory;
  readonly pipeFactory?: TerminalPipeFactory;
  readonly terminate?: (process: ManagedProcess, platform: TerminalPlatform) => Promise<void>;
  /** Admission gate shared by every terminal entry (shell/command/copy/computer) at spawn time. */
  readonly assertCanOpen?: () => void;
}

export interface TerminalSummary {
  readonly id: string;
  readonly workspaceId: string | null;
  readonly profileId: string;
  readonly state: TerminalState;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly exitCode: number | null;
  readonly rows: number;
  readonly cols: number;
  readonly latestSequence: number;
}

export interface TerminalAttachment {
  readonly attachmentId: string;
  readonly terminalId: string;
  readonly readonly: boolean;
  readonly latestSequence: number;
  readonly frames: readonly TerminalDataFrame[];
}

export interface TerminalAttachmentSynchronization {
  readonly active: boolean;
  readonly reason?: 'INACTIVE';
  readonly frames: readonly TerminalDataFrame[];
}

interface TerminalReplayFrame {
  readonly sequence: number;
  readonly data: Uint8Array<ArrayBuffer>;
  readonly stream?: 'stderr';
  readonly bytes: number;
}

interface ManagedTerminal {
  readonly id: string;
  workspaceId: string | null;
  readonly profile: TerminalProfile;
  pty: TerminalPty | undefined;
  pipe: TerminalPipe | undefined;
  readonly subscriptions: { dispose(): void }[];
  readonly usePipe: boolean;
  readonly openComputer?: (id: string) => TerminalPipe;
  outputPaused?: boolean;
  outputBackpressureAttachments?: Set<string>;
  deferredCommand?: {
    readonly executable: string;
    readonly args: readonly string[];
    readonly options: TerminalSpawnOptions;
  };
  readonly createdAt: number;
  state: TerminalState;
  updatedAt: number;
  exitCode: number | null;
  rows: number;
  cols: number;
  sequence: number;
  replayBytes: number;
  readonly replay: TerminalReplayFrame[];
  writerAttachmentId: string | undefined;
  lastUsedAt: number;
  detachedAt: number | undefined;
}

interface ManagedAttachment {
  readonly terminalId: string;
  readonly readonly: boolean;
  readonly closeOnDisconnect: boolean;
  readonly ptyInput?: StringDecoder;
}

type TerminalSummaryListener = (summary: TerminalSummary, kind: 'terminal' | 'computer') => void;

/**
 * Owns terminal state, attachments and bounded output replay. PTY proxies own their
 * isolated hosts; binary pipes keep their separate lifecycle. Native PTY details
 * belong only to the host, never to this service or its browser relay callers.
 * The owned standby pool activates at warmup and transfers each host to its proxy.
 * Browser relay transport intentionally lives outside this class: callers pass
 * only schema-validated TerminalDataFrame values after Server authorization.
 */
export class TerminalManager {
  private readonly platform: TerminalPlatform;
  private readonly cwd: string;
  private readonly profiles: readonly TerminalProfile[];
  private readonly maxTerminals: number;
  private readonly maxTerminalsPerWorkspace: number;
  private readonly maxReplayBytes: number;
  private readonly idleTimeoutMs: number;
  private readonly now: () => number;
  private readonly ptyFactory: TerminalPtyFactory;
  private ptyPool: TerminalPtyPool | undefined;
  private readonly pooledPty: boolean;
  private readonly pipeFactory: TerminalPipeFactory;
  private readonly terminate: (
    process: ManagedProcess,
    platform: TerminalPlatform
  ) => Promise<void>;
  private readonly terminals = new Map<string, ManagedTerminal>();
  private readonly closing = new Map<string, Promise<TerminalSummary>>();
  private readonly attachments = new Map<string, ManagedAttachment>();
  private readonly frameListeners = new Set<(frame: TerminalDataFrame) => void>();
  private readonly summaryListeners = new Set<TerminalSummaryListener>();
  private idleTimer: NodeJS.Timeout | undefined;
  private readonly assertCanOpen: () => void;

  constructor(options: TerminalManagerOptions = {}) {
    this.platform =
      options.platform ??
      (process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux');
    this.cwd = options.cwd ?? homedir();
    this.profiles = options.profiles ?? defaultTerminalProfiles(this.platform);
    if (this.profiles.length === 0 || !this.profiles.some((profile) => profile.isDefault)) {
      throw new Error('TERMINAL_PROFILE_INVALID');
    }
    this.maxTerminals = options.maxTerminals ?? DEFAULT_MAX_TERMINALS;
    this.maxTerminalsPerWorkspace =
      options.maxTerminalsPerWorkspace ?? DEFAULT_MAX_TERMINALS_PER_WORKSPACE;
    this.maxReplayBytes = options.maxReplayBytes ?? DEFAULT_MAX_REPLAY_BYTES;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (
      !Number.isSafeInteger(this.maxTerminals) ||
      this.maxTerminals < 1 ||
      this.maxTerminals > 64 ||
      !Number.isSafeInteger(this.maxTerminalsPerWorkspace) ||
      this.maxTerminalsPerWorkspace < 1 ||
      this.maxTerminalsPerWorkspace > this.maxTerminals ||
      !Number.isSafeInteger(this.maxReplayBytes) ||
      this.maxReplayBytes < 1 ||
      this.maxReplayBytes > 16 * 1024 * 1024 ||
      !Number.isSafeInteger(this.idleTimeoutMs) ||
      this.idleTimeoutMs < 1_000
    ) {
      throw new Error('TERMINAL_CONFIG_INVALID');
    }
    this.now = options.now ?? Date.now;
    this.assertCanOpen = options.assertCanOpen ?? (() => {});
    this.pooledPty = options.ptyFactory === undefined;
    this.ptyFactory =
      options.ptyFactory ??
      ((shell, args, spawnOptions) => this.requirePtyPool().open(shell, args, spawnOptions));
    this.pipeFactory = options.pipeFactory ?? nodePipeFactory;
    this.terminate =
      options.terminate ?? ((child, platform) => terminateProcessTree(child, platform));
    this.idleTimer = setInterval(
      () => {
        void this.closeExpired().catch((error: unknown) => {
          try {
            nodeLog('terminal.cleanup.failed', {
              source: 'idle',
              errorCode: safeErrorCode(error, 'TERMINAL_CLEANUP_FAILED')
            });
          } catch {
            // Logging must not turn a handled background failure into another rejection.
          }
        });
      },
      Math.min(this.idleTimeoutMs, 60_000)
    );
    this.idleTimer.unref();
  }

  availableProfiles(): readonly Pick<TerminalProfile, 'id' | 'label' | 'isDefault'>[] {
    return this.profiles.map(({ id, label, isDefault }) => ({ id, label, isDefault }));
  }

  /** A closed summary can precede release of the native terminal host. */
  hasActiveTerminals(): boolean {
    return (
      this.closing.size > 0 ||
      [...this.terminals.values()].some((terminal) => terminal.state === 'RUNNING')
    );
  }

  limits(): {
    readonly maxTerminals: number;
    readonly maxTerminalsPerWorkspace: number;
    readonly maxReplayBytes: number;
    readonly reconnectWindowMs: number;
  } {
    return {
      maxTerminals: this.maxTerminals,
      maxTerminalsPerWorkspace: this.maxTerminalsPerWorkspace,
      maxReplayBytes: this.maxReplayBytes,
      reconnectWindowMs: this.idleTimeoutMs
    };
  }

  open(
    input: {
      readonly profileId?: unknown;
      readonly rows?: unknown;
      readonly cols?: unknown;
      readonly cwd?: unknown;
      /** Resolved by NodeConnector; never trusted from a browser directly. */
      readonly workspaceId?: string | null;
      readonly environment?: Readonly<Record<string, string>>;
    } = {}
  ): TerminalSummary {
    return this.openInternal(input);
  }

  /** A command starts only after a relay or direct Terminal attachment is active. */
  openCommand(input: Parameters<TerminalManager['open']>[0], command: unknown): TerminalSummary {
    if (
      typeof command !== 'string' ||
      command.trim().length === 0 ||
      Buffer.byteLength(command, 'utf8') > TERMINAL_COMMAND_MAX_BYTES ||
      command.includes('\0')
    )
      throw new Error('TERMINAL_COMMAND_INVALID');
    return this.openInternal(input, command);
  }

  /** The copy operation chooses a fixed installed worker, never a caller-supplied executable. */
  openCopy(copy: TerminalCopy): TerminalSummary {
    const worker = fileURLToPath(import.meta.resolve('@myagentroam/marctl/src/scp-worker.cjs'));
    return this.openInternal(
      {},
      { executable: process.execPath, args: [worker, JSON.stringify(copy)], copyWorker: true }
    );
  }

  openComputer(open: (id: string) => TerminalPipe): TerminalSummary {
    return this.openInternal({}, undefined, open);
  }

  startCommand(terminalId: string): void {
    const terminal = this.requireTerminal(terminalId);
    const deferred = terminal.deferredCommand;
    if (
      terminal.state !== 'RUNNING' ||
      terminal.pipe !== undefined ||
      (deferred === undefined && terminal.openComputer === undefined)
    )
      return;
    delete terminal.deferredCommand;
    try {
      const pipe =
        terminal.openComputer !== undefined
          ? terminal.openComputer(terminal.id)
          : this.pipeFactory(deferred!.executable, deferred!.args, deferred!.options);
      terminal.pipe = pipe;
      if (terminal.outputPaused) pipe.pause?.();
      pipe.onData((data, stream) => this.recordBinaryOutput(terminal, data, stream));
      pipe.onExit((exitCode) => this.exited(terminal, exitCode));
    } catch {
      this.emit({ type: 'error', terminalId, code: 'TERMINAL_COMMAND_START_FAILED' });
      this.exited(terminal, 127);
    }
  }

  private openInternal(
    input: Parameters<TerminalManager['open']>[0] = {},
    command?:
      | string
      | {
          readonly executable: string;
          readonly args: readonly string[];
          readonly copyWorker: true;
        },
    openComputer?: (id: string) => TerminalPipe
  ): TerminalSummary {
    // Every terminal entry spawns here; gate at the spawn boundary, not per operation alias.
    this.assertCanOpen();
    const profileId = input.profileId ?? this.profiles.find((profile) => profile.isDefault)?.id;
    if (typeof profileId !== 'string') throw new Error('TERMINAL_PROFILE_INVALID');
    const profile = this.profiles.find((candidate) => candidate.id === profileId);
    if (profile === undefined) throw new Error('TERMINAL_PROFILE_INVALID');
    const rows = terminalDimension(input.rows, 24);
    const cols = terminalDimension(input.cols, 80);
    if (input.cwd !== undefined && typeof input.cwd !== 'string')
      throw new Error('TERMINAL_OPEN_INVALID');
    if (
      input.workspaceId !== undefined &&
      input.workspaceId !== null &&
      typeof input.workspaceId !== 'string'
    )
      throw new Error('TERMINAL_OPEN_INVALID');
    this.evictForNewTerminal(input.workspaceId ?? null);
    const env = nodeExecutionEnvironment(input.environment, process.env, {
      platform: this.platform
    });
    const key = searchPathKey(env, this.platform);
    env[key] = bundledCommandPath(env[key], localPathCommands(), this.platform).path;
    const options: TerminalSpawnOptions = {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: typeof input.cwd === 'string' ? input.cwd : this.cwd,
      env,
      ...(typeof command === 'object' ? { copyWorker: command.copyWorker } : {})
    };
    const commandProcess =
      typeof command !== 'string'
        ? command
        : {
            executable: profile.shell,
            args:
              this.platform === 'win32'
                ? profile.shell.toLowerCase().endsWith('cmd.exe')
                  ? ['/D', '/C', command]
                  : ['-NoLogo', '-NoProfile', '-Command', command]
                : ['-c', command]
          };
    const pty =
      commandProcess === undefined && openComputer === undefined
        ? this.ptyFactory(profile.shell, profile.args, options)
        : undefined;
    const createdAt = this.now();
    const terminal: ManagedTerminal = {
      id: randomUUID(),
      workspaceId: input.workspaceId ?? null,
      profile,
      pty,
      pipe: undefined,
      subscriptions: [],
      usePipe: command !== undefined || openComputer !== undefined,
      ...(openComputer === undefined ? {} : { openComputer }),
      ...(commandProcess === undefined ? {} : { deferredCommand: { ...commandProcess, options } }),
      createdAt,
      state: 'RUNNING',
      updatedAt: createdAt,
      exitCode: null,
      rows,
      cols,
      sequence: 0,
      replayBytes: 0,
      replay: [],
      writerAttachmentId: undefined,
      lastUsedAt: createdAt,
      detachedAt: createdAt
    };
    this.terminals.set(terminal.id, terminal);
    try {
      if (pty !== undefined) this.listenToPty(terminal, pty);
      return this.notifySummary(terminal);
    } catch (error) {
      // Open did not return, so the caller cannot register ownership or close this Terminal.
      if (terminal.state === 'RUNNING') this.closeInBackground(terminal.id, 'open');
      throw error;
    }
  }

  list(): readonly TerminalSummary[] {
    return [...this.terminals.values()].map((terminal) => this.summary(terminal));
  }

  get(terminalId: string): TerminalSummary {
    return this.summary(this.requireTerminal(terminalId));
  }

  /** A removed registration no longer owns live or historical Terminal metadata. */
  removeWorkspaceAssociation(workspaceId: string): void {
    for (const terminal of this.terminals.values()) {
      if (terminal.workspaceId !== workspaceId) continue;
      terminal.workspaceId = null;
      terminal.updatedAt = this.now();
      this.notifySummary(terminal);
    }
  }

  /** One attachment may write; active writers cannot be replaced. */
  authorizeAttach(input: {
    readonly terminalId?: unknown;
    readonly afterSequence?: unknown;
    readonly readonly?: unknown;
    readonly takeover?: unknown;
    readonly closeOnDisconnect?: unknown;
  }): TerminalAttachment {
    if (typeof input.terminalId !== 'string') throw new Error('TERMINAL_NOT_FOUND');
    const terminal = this.requireTerminal(input.terminalId);
    if (terminal.state !== 'RUNNING') throw new Error('TERMINAL_CLOSED');
    const afterSequence = terminalSequence(input.afterSequence);
    const readonly = input.readonly === true;
    if (input.readonly !== undefined && typeof input.readonly !== 'boolean')
      throw new Error('TERMINAL_ATTACH_INVALID');
    if (input.takeover !== undefined && input.takeover !== false)
      throw new Error('TERMINAL_ATTACH_INVALID');
    if (
      (input.closeOnDisconnect !== undefined && typeof input.closeOnDisconnect !== 'boolean') ||
      (readonly && input.closeOnDisconnect === true)
    )
      throw new Error('TERMINAL_ATTACH_INVALID');
    if (!readonly && terminal.writerAttachmentId !== undefined) {
      throw new Error('TERMINAL_ATTACH_CONFLICT');
    }
    const attachmentId = randomUUID();
    this.attachments.set(attachmentId, {
      terminalId: terminal.id,
      readonly,
      closeOnDisconnect: input.closeOnDisconnect === true,
      ...(!readonly && !terminal.usePipe ? { ptyInput: new StringDecoder('utf8') } : {})
    });
    if (!readonly) terminal.writerAttachmentId = attachmentId;
    this.updateOutputPause(terminal);
    terminal.updatedAt = this.now();
    terminal.lastUsedAt = terminal.updatedAt;
    terminal.detachedAt = undefined;
    const latestSequence = terminal.sequence;
    return {
      attachmentId,
      terminalId: terminal.id,
      readonly,
      latestSequence,
      frames: this.replayFrames(terminal, afterSequence)
    };
  }

  synchronizeAttachment(input: {
    readonly attachmentId: string;
    readonly terminalId: string;
    readonly afterSequence: unknown;
  }): TerminalAttachmentSynchronization {
    const attachment = this.attachments.get(input.attachmentId);
    if (attachment === undefined || attachment.terminalId !== input.terminalId) {
      return { active: false, reason: 'INACTIVE', frames: [] };
    }
    const terminal = this.terminals.get(attachment.terminalId);
    if (terminal === undefined || terminal.state !== 'RUNNING') {
      return { active: false, reason: 'INACTIVE', frames: [] };
    }
    return {
      active: true,
      frames: this.replayFrames(terminal, terminalSequence(input.afterSequence))
    };
  }

  detach(attachmentId: string): void {
    const attachment = this.attachments.get(attachmentId);
    if (attachment === undefined) return;
    this.attachments.delete(attachmentId);
    const terminal = this.terminals.get(attachment.terminalId);
    if (terminal?.writerAttachmentId === attachmentId) terminal.writerAttachmentId = undefined;
    terminal?.outputBackpressureAttachments?.delete(attachmentId);
    if (terminal !== undefined) this.updateOutputPause(terminal);
    if (terminal !== undefined && !this.hasAttachment(terminal.id)) {
      if (terminal.openComputer !== undefined) {
        void this.close(terminal.id).catch(() =>
          nodeLog('computer.remote.cleanup.failed', { terminalId: terminal.id })
        );
        return;
      }
      terminal.detachedAt = this.now();
      terminal.lastUsedAt = terminal.detachedAt;
      this.notifySummary(terminal);
    }
  }

  /** Transport loss closes its CLI writer; browser terminals remain reattachable. */
  releaseTransportAttachment(attachmentId: string): void {
    const attachment = this.attachments.get(attachmentId);
    if (
      attachment?.closeOnDisconnect === true &&
      this.terminals.get(attachment.terminalId)?.writerAttachmentId === attachmentId
    ) {
      void this.close(attachment.terminalId).catch(() =>
        nodeLog('terminal.relay.cleanup.failed', { terminalId: attachment.terminalId })
      );
      return;
    }
    this.detach(attachmentId);
  }

  /** Processes data frames from an already-authorized Server relay attachment. */
  async acceptFrame(attachmentId: string, frame: unknown, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const parsed = terminalDataFrameSchema.safeParse(frame);
    if (!parsed.success) throw new Error('TERMINAL_FRAME_INVALID');
    const attachment = this.attachments.get(attachmentId);
    if (attachment === undefined || attachment.terminalId !== parsed.data.terminalId)
      throw new Error('TERMINAL_ATTACH_INVALID');
    const terminal = this.requireTerminal(attachment.terminalId);
    if (terminal.state !== 'RUNNING') throw new Error('TERMINAL_CLOSED');
    if (
      parsed.data.type === 'attach' ||
      parsed.data.type === 'output' ||
      parsed.data.type === 'exit' ||
      parsed.data.type === 'error'
    ) {
      throw new Error('TERMINAL_FRAME_INVALID');
    }
    if (attachment.readonly || terminal.writerAttachmentId !== attachmentId)
      throw new Error('TERMINAL_WRITE_DENIED');
    terminal.updatedAt = this.now();
    terminal.lastUsedAt = terminal.updatedAt;
    if (parsed.data.type === 'input') {
      if (terminal.usePipe) {
        if (terminal.pipe === undefined) throw new Error('TERMINAL_COMMAND_NOT_STARTED');
        await terminal.pipe.write(Buffer.from(parsed.data.data), signal);
        return;
      }
      if (terminal.pty === undefined) throw new Error('TERMINAL_COMMAND_NOT_STARTED');
      const input = attachment.ptyInput!.write(parsed.data.data);
      if (input.length !== 0) terminal.pty.write(input);
      return;
    }
    if (parsed.data.type === 'eof') {
      if (terminal.pipe === undefined) throw new Error('TERMINAL_FRAME_INVALID');
      terminal.pipe.end?.();
      return;
    }
    if (parsed.data.type === 'resize') {
      if (terminal.usePipe) throw new Error('TERMINAL_FRAME_INVALID');
      if (terminal.pty === undefined) throw new Error('TERMINAL_COMMAND_NOT_STARTED');
      terminal.pty.resize(parsed.data.cols, parsed.data.rows);
      terminal.cols = parsed.data.cols;
      terminal.rows = parsed.data.rows;
      this.notifySummary(terminal);
      return;
    }
    await this.close(terminal.id);
  }

  close(terminalId: string): Promise<TerminalSummary> {
    const pending = this.closing.get(terminalId);
    if (pending !== undefined) return pending;
    const terminal = this.requireTerminal(terminalId);
    if (terminal.state !== 'RUNNING') return Promise.resolve(this.summary(terminal));
    terminal.state = 'CLOSED';
    terminal.updatedAt = this.now();
    let resolveClosing!: (summary: TerminalSummary) => void;
    let rejectClosing!: (error: unknown) => void;
    const closing = new Promise<TerminalSummary>((resolve, reject) => {
      resolveClosing = resolve;
      rejectClosing = reject;
    });
    this.closing.set(terminalId, closing);
    void (async () => {
      const { summary, failures } = this.detachAndNotify(terminal);
      try {
        if (terminal.pty !== undefined) {
          // Native PTY hangup reaches POSIX foreground jobs in a separate process group
          // and releases the native console on Windows; shell-group TERM cannot do this.
          try {
            terminal.pty.kill();
          } catch {
            try {
              await this.terminate(terminal.pty, this.platform);
            } catch (error) {
              failures.push(error);
            }
          }
          await terminal.pty.closed;
        }
        if (terminal.pipe?.close !== undefined) await terminal.pipe.close();
        else if (terminal.pipe !== undefined) await this.terminate(terminal.pipe, this.platform);
      } catch (error) {
        failures.push(error);
      } finally {
        this.releaseTerminalResources(terminal);
        try {
          this.emit({ type: 'exit', terminalId: terminal.id, exitCode: terminal.exitCode });
        } catch (error) {
          failures.push(error);
        }
      }
      this.throwCleanupFailures(failures);
      return summary;
    })().then(
      (summary) => {
        this.closing.delete(terminalId);
        resolveClosing(summary);
      },
      (error: unknown) => {
        this.closing.delete(terminalId);
        rejectClosing(error);
      }
    );
    return closing;
  }

  /** Ends current terminals without disposing the manager's idle collection. */
  async closeAll(): Promise<void> {
    const results = await Promise.allSettled(
      [...this.terminals.values()]
        .filter((terminal) => terminal.state === 'RUNNING' || this.closing.has(terminal.id))
        .map((terminal) => this.close(terminal.id))
    );
    this.throwCleanupFailures(
      results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
    );
  }

  /** Activates the standby only at Node startup, never during connector composition. */
  warmup(): Promise<void> {
    return this.pooledPty ? this.requirePtyPool().warmup() : Promise.resolve();
  }

  private requirePtyPool(): TerminalPtyPool {
    repairPtySpawnHelper();
    return (this.ptyPool ??= new TerminalPtyPool());
  }

  async shutdown(): Promise<void> {
    if (this.idleTimer !== undefined) clearInterval(this.idleTimer);
    this.idleTimer = undefined;
    const pool = this.ptyPool;
    const standbyDrain = pool?.close();
    const results = await Promise.allSettled([this.closeAll(), standbyDrain]);
    // Concurrent shutdown callers must keep joining the same owned standby.
    if (this.ptyPool === pool) this.ptyPool = undefined;
    this.throwCleanupFailures(
      results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
    );
  }

  onFrame(listener: (frame: TerminalDataFrame) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  /** Each transport can pause its own pipe writer, not a different attachment or a PTY. */
  setAttachmentBackpressure(attachmentId: string, paused: boolean): void {
    const attachment = this.attachments.get(attachmentId);
    const terminal = attachment && this.terminals.get(attachment.terminalId);
    if (terminal === undefined) return;
    if (paused) (terminal.outputBackpressureAttachments ??= new Set()).add(attachmentId);
    else terminal.outputBackpressureAttachments?.delete(attachmentId);
    this.updateOutputPause(terminal);
  }

  private updateOutputPause(terminal: ManagedTerminal): void {
    const paused =
      terminal.state === 'RUNNING' &&
      terminal.usePipe &&
      terminal.writerAttachmentId !== undefined &&
      terminal.outputBackpressureAttachments?.has(terminal.writerAttachmentId) === true;
    if (Boolean(terminal.outputPaused) === paused) return;
    terminal.outputPaused = paused;
    if (paused) terminal.pipe?.pause?.();
    else terminal.pipe?.resume?.();
  }

  onSummary(listener: TerminalSummaryListener): () => void {
    this.summaryListeners.add(listener);
    return () => this.summaryListeners.delete(listener);
  }

  private async closeExpired(): Promise<void> {
    const expired = [...this.terminals.values()].filter(
      (terminal) =>
        terminal.state === 'RUNNING' &&
        terminal.detachedAt !== undefined &&
        this.now() - terminal.detachedAt >=
          (terminal.openComputer === undefined ? this.idleTimeoutMs : 60_000)
    );
    await Promise.all(expired.map((terminal) => this.close(terminal.id)));
  }

  private recordOutput(terminal: ManagedTerminal, data: string): void {
    if (terminal.state !== 'RUNNING' || data.length === 0) return;
    for (const part of splitFrameData(data)) this.recordBinaryOutput(terminal, Buffer.from(part));
  }

  private recordBinaryOutput(terminal: ManagedTerminal, data: Buffer, stream?: 'stderr'): void {
    if (terminal.state !== 'RUNNING') return;
    for (let offset = 0; offset < data.length; offset += 32 * 1024) {
      const part = Uint8Array.from(data.subarray(offset, offset + 32 * 1024));
      const frame: TerminalReplayFrame = {
        sequence: ++terminal.sequence,
        data: part,
        ...(stream === undefined ? {} : { stream }),
        bytes: part.length
      };
      if (terminal.openComputer === undefined) {
        terminal.replay.push(frame);
        terminal.replayBytes += frame.bytes;
        while (terminal.replayBytes > this.maxReplayBytes && terminal.replay.length > 0) {
          const removed = terminal.replay.shift();
          if (removed !== undefined) terminal.replayBytes -= removed.bytes;
        }
      }
      this.emit({
        type: 'output',
        terminalId: terminal.id,
        sequence: frame.sequence,
        data: frame.data,
        ...(stream === undefined ? {} : { stream })
      });
    }
  }

  private exited(terminal: ManagedTerminal, exitCode: number): void {
    if (terminal.state !== 'RUNNING') return;
    terminal.state = 'EXITED';
    terminal.exitCode = exitCode;
    terminal.updatedAt = this.now();
    const { failures } = this.detachAndNotify(terminal);
    try {
      this.releaseTerminalResources(terminal);
      this.emit({ type: 'exit', terminalId: terminal.id, exitCode });
    } catch (error) {
      failures.push(error);
    }
    this.throwCleanupFailures(failures);
  }

  private throwCleanupFailures(failures: unknown[]): void {
    if (failures.length === 0) return;
    const failure =
      failures.length === 1
        ? failures[0]
        : new AggregateError(failures, 'Terminal cleanup did not complete.');
    const pending = [failure];
    const seen = new Set<unknown>();
    while (pending.length > 0) {
      const error = pending.pop();
      if (seen.has(error)) continue;
      seen.add(error);
      try {
        if (!(error instanceof Error)) continue;
        try {
          // Lazy V8 stacks can retain native receivers even after all subscriptions are disposed.
          void error.stack;
        } catch {
          // A custom stack formatter must not replace the original cleanup failure.
        }
        pending.push(error.cause);
        if (error instanceof AggregateError && Array.isArray(error.errors)) {
          for (const nested of error.errors) pending.push(nested);
        }
      } catch {
        // Preserve errors with custom cause/errors accessors without masking the original failure.
      }
    }
    throw failure;
  }

  private detachAndNotify(terminal: ManagedTerminal): {
    summary: TerminalSummary;
    failures: unknown[];
  } {
    const failures: unknown[] = [];
    let summary = this.summary(terminal);
    try {
      this.detachAll(terminal);
    } catch (error) {
      failures.push(error);
    }
    try {
      summary = this.notifySummary(terminal);
    } catch (error) {
      failures.push(error);
    }
    return { summary, failures };
  }

  private listenToPty(terminal: ManagedTerminal, pty: TerminalPty): void {
    const track = (subscription: { dispose(): void }) => {
      if (terminal.state === 'RUNNING') terminal.subscriptions.push(subscription);
      else this.disposeSubscription(terminal, subscription);
    };
    track(pty.onData((data) => this.recordOutput(terminal, data)));
    if (pty.onError !== undefined)
      track(pty.onError((code) => this.emit({ type: 'error', terminalId: terminal.id, code })));
    if (terminal.state !== 'RUNNING') return;
    let subscribing = true;
    let failure: { error: unknown } | undefined;
    const subscription = pty.onExit((event) => {
      try {
        this.exited(terminal, event.exitCode);
      } catch (error) {
        if (!subscribing) throw error;
        failure = { error };
      }
    });
    subscribing = false;
    track(subscription);
    if (failure !== undefined) throw failure.error;
  }

  private disposeSubscription(terminal: ManagedTerminal, subscription: { dispose(): void }): void {
    try {
      subscription.dispose();
    } catch {
      try {
        this.emit({ type: 'error', terminalId: terminal.id, code: 'TERMINAL_CLEANUP_FAILED' });
      } catch {
        // A failing error observer must not prevent the remaining resources from being released.
      }
    }
  }

  private releaseTerminalResources(terminal: ManagedTerminal): void {
    // Historical summaries and replay must not keep native handles or spawn environments alive.
    terminal.pty = undefined;
    terminal.pipe = undefined;
    delete terminal.deferredCommand;
    for (const subscription of terminal.subscriptions.splice(0))
      this.disposeSubscription(terminal, subscription);
    if (terminal.openComputer !== undefined) this.terminals.delete(terminal.id);
  }

  private replayFrames(
    terminal: ManagedTerminal,
    afterSequence: number
  ): readonly TerminalDataFrame[] {
    const first = terminal.replay[0]?.sequence;
    const frames: TerminalDataFrame[] = [];
    if (first !== undefined && afterSequence < first - 1) {
      frames.push({ type: 'error', terminalId: terminal.id, code: 'TERMINAL_REPLAY_GAP' });
    }
    for (const replay of terminal.replay) {
      if (replay.sequence > afterSequence) {
        frames.push({
          type: 'output',
          terminalId: terminal.id,
          sequence: replay.sequence,
          data: replay.data,
          ...(replay.stream === undefined ? {} : { stream: replay.stream })
        });
      }
    }
    return frames;
  }

  private summary(terminal: ManagedTerminal): TerminalSummary {
    return {
      id: terminal.id,
      workspaceId: terminal.workspaceId,
      profileId: terminal.profile.id,
      state: terminal.state,
      createdAt: terminal.createdAt,
      updatedAt: terminal.updatedAt,
      exitCode: terminal.exitCode,
      rows: terminal.rows,
      cols: terminal.cols,
      latestSequence: terminal.sequence
    };
  }

  private notifySummary(terminal: ManagedTerminal): TerminalSummary {
    const summary = this.summary(terminal);
    const kind = terminal.openComputer === undefined ? 'terminal' : 'computer';
    const failures: unknown[] = [];
    // A metadata observer's failure must not skip owner and environment lease cleanup.
    for (const listener of this.summaryListeners) {
      try {
        listener(summary, kind);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, 'Terminal summary delivery failed.');
    return summary;
  }

  private requireTerminal(terminalId: string): ManagedTerminal {
    const terminal = this.terminals.get(terminalId);
    if (terminal === undefined) throw new Error('TERMINAL_NOT_FOUND');
    return terminal;
  }

  private runningCount(): number {
    return [...this.terminals.values()].filter((terminal) => terminal.state === 'RUNNING').length;
  }

  private evictForNewTerminal(workspaceId: string | null): void {
    if (
      workspaceId !== null &&
      this.runningCountForWorkspace(workspaceId) >= this.maxTerminalsPerWorkspace
    ) {
      this.evictLeastRecentlyUsed((terminal) => terminal.workspaceId === workspaceId);
    }
    if (this.runningCount() >= this.maxTerminals) this.evictLeastRecentlyUsed(() => true);
  }

  private evictLeastRecentlyUsed(predicate: (terminal: ManagedTerminal) => boolean): void {
    const candidate = [...this.terminals.values()]
      .filter(
        (terminal) =>
          terminal.state === 'RUNNING' && predicate(terminal) && !this.hasAttachment(terminal.id)
      )
      .sort(
        (left, right) => left.lastUsedAt - right.lastUsedAt || left.createdAt - right.createdAt
      )[0];
    if (candidate === undefined) throw new Error('TERMINAL_LIMIT_REACHED');
    this.closeInBackground(candidate.id, 'capacity');
  }

  private closeInBackground(terminalId: string, source: 'open' | 'capacity'): void {
    void this.close(terminalId).catch((error: unknown) => {
      try {
        nodeLog('terminal.cleanup.failed', {
          source,
          terminalId,
          errorCode: safeErrorCode(error, 'TERMINAL_CLEANUP_FAILED')
        });
      } catch {
        // Logging must not turn a handled background failure into another rejection.
      }
    });
  }

  private runningCountForWorkspace(workspaceId: string): number {
    return [...this.terminals.values()].filter(
      (terminal) => terminal.state === 'RUNNING' && terminal.workspaceId === workspaceId
    ).length;
  }

  private hasAttachment(terminalId: string): boolean {
    return [...this.attachments.values()].some(
      (attachment) => attachment.terminalId === terminalId
    );
  }

  private detachAll(terminal: ManagedTerminal): void {
    for (const [attachmentId, attachment] of this.attachments) {
      if (attachment.terminalId === terminal.id) this.attachments.delete(attachmentId);
    }
    terminal.writerAttachmentId = undefined;
    delete terminal.outputBackpressureAttachments;
    this.updateOutputPause(terminal);
    terminal.detachedAt = undefined;
  }

  private emit(frame: TerminalDataFrame): void {
    for (const listener of this.frameListeners) listener(frame);
  }
}

export function nodePtyFactory(
  shell: string,
  args: readonly string[],
  options: TerminalSpawnOptions
): TerminalPty {
  repairPtySpawnHelper();
  return new TerminalPtyProcess().start(shell, args, options);
}

export function repairPtySpawnHelper(
  platform: NodeJS.Platform = process.platform,
  architecture: string = process.arch,
  packageRoot?: string
): void {
  if (platform !== 'darwin') return;
  const root =
    packageRoot ?? dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
  const helper = join(root, `prebuilds/darwin-${architecture}/spawn-helper`);
  // node-pty 1.1.0 publishes these prebuild helpers without their execute bit.
  if (existsSync(helper) && (statSync(helper).mode & 0o111) !== 0o111) chmodSync(helper, 0o755);
}

function nodePipeFactory(
  executable: string,
  args: readonly string[],
  options: TerminalSpawnOptions
): TerminalPipe {
  const child = spawnProcess(executable, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true
  });
  child.stdin.on('error', () => undefined);
  const closed = options.copyWorker
    ? new Promise<void>((resolve) => child.once('close', () => resolve()))
    : undefined;
  return {
    pid: child.pid,
    ...(closed === undefined ? {} : { close: () => closeScpWorker(child, closed) }),
    kill: (signal) => child.kill(signal),
    pause: () => {
      child.stdout.pause();
      child.stderr.pause();
    },
    resume: () => {
      child.stdout.resume();
      child.stderr.resume();
    },
    write: async (bytes, signal) => {
      if (child.stdin.writableEnded) throw new Error('TERMINAL_PIPE_CLOSED');
      // A child may stop reading before it finishes producing output.
      if (child.stdin.destroyed) return;
      // Cancellation stops waiting, not the write already submitted to the local pipe.
      let abort: ReturnType<typeof addAbortListener> | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          if (signal !== undefined) abort = addAbortListener(signal, () => reject(signal.reason));
          child.stdin.write(bytes, (error) => {
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            if (
              error &&
              code !== 'EPIPE' &&
              code !== 'ECONNRESET' &&
              code !== 'ERR_STREAM_DESTROYED'
            )
              reject(new Error('TERMINAL_PIPE_CLOSED'));
            else resolve();
          });
        });
      } finally {
        abort?.[Symbol.dispose]();
      }
    },
    end: () => {
      if (!child.stdin.writableEnded) child.stdin.end();
    },
    onData: (listener) => {
      child.stdout.on('data', listener);
      child.stderr.on('data', (data: Buffer) => listener(data, 'stderr'));
    },
    onExit: (listener) => {
      child.on('error', () => listener(127));
      child.on('close', (exitCode) => listener(exitCode ?? 1));
    }
  };
}

export function defaultTerminalProfiles(
  platform: TerminalPlatform,
  findWindowsExecutable = resolveWindowsExecutable
): readonly TerminalProfile[] {
  if (platform === 'win32') {
    const pwsh = findWindowsExecutable('pwsh.exe');
    const powershell = pwsh === undefined ? findWindowsExecutable('powershell.exe') : undefined;
    const commandPrompt =
      pwsh === undefined && powershell === undefined
        ? (findWindowsExecutable('cmd.exe') ??
          process.env['ComSpec'] ??
          'C:\\Windows\\System32\\cmd.exe')
        : undefined;
    return [
      {
        id: 'default',
        label:
          pwsh === undefined
            ? powershell === undefined
              ? 'Windows Command Prompt'
              : 'Windows PowerShell'
            : 'PowerShell 7',
        shell: pwsh ?? powershell ?? commandPrompt!,
        args: [],
        isDefault: true
      }
    ];
  }
  return [
    {
      id: 'default',
      label: 'User Shell',
      shell: process.env['SHELL']?.trim() || '/bin/bash',
      args: ['-l', '-i'],
      isDefault: true
    }
  ];
}

function resolveWindowsExecutable(
  command: 'pwsh.exe' | 'powershell.exe' | 'cmd.exe'
): string | undefined {
  const pathValue = process.env['Path']?.trim() || process.env['PATH'];
  for (const directory of pathValue?.split(';') ?? []) {
    const candidate = join(directory.trim(), command);
    if (directory.trim() !== '' && existsSync(candidate)) return candidate;
  }
  if (command === 'pwsh.exe') {
    const programFiles = process.env['ProgramFiles'];
    const candidate =
      programFiles === undefined ? undefined : join(programFiles, 'PowerShell', '7', command);
    return candidate !== undefined && existsSync(candidate) ? candidate : undefined;
  }
  if (command === 'powershell.exe') {
    const systemRoot = process.env['SystemRoot'] ?? process.env['windir'];
    const candidate =
      systemRoot === undefined
        ? undefined
        : join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', command);
    return candidate !== undefined && existsSync(candidate) ? candidate : undefined;
  }
  return process.env['ComSpec'] ?? process.env['COMSPEC'];
}

function terminalDimension(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 1000)
    throw new Error('TERMINAL_DIMENSIONS_INVALID');
  return value;
}

function terminalSequence(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('TERMINAL_REPLAY_INVALID');
  return value;
}

function splitFrameData(value: string): readonly string[] {
  if (value.length <= MAX_FRAME_CHARACTERS) return [value];
  const chunks: string[] = [];
  for (let start = 0; start < value.length;) {
    let end = Math.min(value.length, start + MAX_FRAME_CHARACTERS);
    if (
      end < value.length &&
      value.charCodeAt(end - 1) >= 0xd800 &&
      value.charCodeAt(end - 1) <= 0xdbff &&
      value.charCodeAt(end) >= 0xdc00 &&
      value.charCodeAt(end) <= 0xdfff
    )
      end -= 1;
    chunks.push(value.slice(start, end));
    start = end;
  }
  return chunks;
}

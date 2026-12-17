import { isAbsolute } from 'node:path';
import { runTerminalCommand } from './terminal-command.js';
import { personalAgentRemoteSchema, terminalCopySchema } from '@myagentroam/protocol';
import type { NodeDatabase } from '../database.js';
import type { NodeOperationHandler } from '../application/node-operation-contracts.js';
import type { TerminalManager } from '../terminal.js';
import { parseSecretEnvironment } from '../mcp/secret-environment.js';
import { TerminalStreamService } from './terminal-stream-service.js';

const TERMINAL_OPEN_FIELDS = new Set([
  'rows',
  'cols',
  'profileId',
  'workspaceId',
  'secretEnvironment',
  '__requestUserId',
  '__workspaceWatchSessionHash',
  '__marctlCaller',
  '__usageGrant',
  '__requestAbortSignal'
]);

/** Owns Terminal authorization and environment leases; the manager owns processes. */
export class TerminalService {
  readonly streams: TerminalStreamService;
  private readonly terminalOwners = new Map<
    string,
    {
      readonly userId: number;
      readonly release?: () => void;
      // Desktop pipes require an explicit Computer Use attachment, not a shell attachment.
      readonly computer?: true;
    }
  >();
  constructor(
    private readonly database: () => NodeDatabase,
    private readonly terminalManager: TerminalManager,
    private readonly retainEnvironment?: (
      environment: Readonly<Record<string, string>>
    ) => () => void
  ) {
    this.streams = new TerminalStreamService(terminalManager);
    terminalManager.onSummary((summary) => {
      if (summary.state !== 'RUNNING') {
        const owner = this.terminalOwners.get(summary.id);
        this.terminalOwners.delete(summary.id);
        owner?.release?.();
      }
    });
  }

  /**
   * Opens the desktop pipe for one account.
   *
   * A v2 Node only speaks v2 framing, so the version is required rather than
   * defaulted: a legacy client that omits it would otherwise attach and then
   * misread frames. The Server forwards genuine legacy requests to legacy
   * Nodes; there is no translation layer here.
   */
  openComputer(data: unknown, open: Parameters<TerminalManager['openComputer']>[0]): unknown {
    const userId = requireUserId(data);
    const requested = (data as { readonly apiVersion?: unknown } | null | undefined)?.apiVersion;
    if (requested !== 2) throw new Error('COMPUTER_USE_API_VERSION_UNSUPPORTED');
    const terminal = this.terminalManager.openComputer(open);
    this.terminalOwners.set(terminal.id, { userId, computer: true });
    // The CLI protocol version is part of the open receipt so the Server can
    // refuse a v2 client against a legacy Node before any desktop frame flows.
    return { terminal, apiVersion: 2 };
  }

  operations(): Readonly<Record<string, NodeOperationHandler>> {
    return {
      'terminal.command.run': (data) => {
        const command = personalAgentRemoteSchema.parse(data);
        if (command.action !== 'exec') throw new Error('TERMINAL_COMMAND_INVALID');
        const workspace = this.database().getWorkspace(command.workspaceId);
        if (!workspace) throw new Error('WORKSPACE_NOT_FOUND');
        return runTerminalCommand(
          this.terminalManager,
          workspace,
          command.content,
          (data as { __requestAbortSignal?: AbortSignal }).__requestAbortSignal
        );
      },
      'terminal.open': (data) => this.open(data),
      'terminal.command.open': (data) => this.open(data, true),
      'terminal.copy.open': (data) => this.openCopy(data),
      'terminal.list': (data) => {
        const userId = (data as Record<string, unknown> | null | undefined)?.__requestUserId;
        return {
          terminals: this.database()
            .listTerminalSessions()
            .filter((terminal) => {
              const owner = this.terminalOwners.get(terminal.id);
              return owner !== undefined && owner.userId === userId;
            })
        };
      },
      'terminal.close': (data) => this.close(data),
      'terminal.attach.authorize': (data) => this.authorizeAttach(data),
      'computer.use.attach': (data) => this.authorizeAttach(data, true),
      'terminal.direct.preflight': (data) => this.preflightDirect(data)
    };
  }

  private openCopy(data: unknown): unknown {
    if (data === null || typeof data !== 'object') throw new Error('SCP_OPEN_INVALID');
    const userId = requireUserId(data);
    const { copy } = data as Record<string, unknown>;
    const parsed = terminalCopySchema.safeParse(copy);
    if (!parsed.success || !isAbsolute(parsed.data.path)) throw new Error('SCP_OPEN_INVALID');
    const terminal = this.terminalManager.openCopy(parsed.data);
    this.terminalOwners.set(terminal.id, { userId });
    return { terminal };
  }

  private open(data: unknown, commandMode = false): unknown {
    if (data === null || typeof data !== 'object' || Array.isArray(data))
      throw new Error('TERMINAL_OPEN_INVALID');
    const input = data as Record<string, unknown>;
    if (
      Object.keys(input).some(
        (key) => !TERMINAL_OPEN_FIELDS.has(key) && !(commandMode && key === 'command')
      )
    )
      throw new Error('TERMINAL_OPEN_INVALID');
    if (
      commandMode &&
      (input.workspaceId !== undefined ||
        typeof input.command !== 'string' ||
        input.command.trim().length === 0)
    )
      throw new Error('TERMINAL_COMMAND_INVALID');
    const userId = requireUserId(input);
    const secretEnvironment = parseSecretEnvironment(input.secretEnvironment);
    let cwd: string | undefined;
    if (input.workspaceId !== undefined) {
      if (typeof input.workspaceId !== 'string') throw new Error('TERMINAL_OPEN_INVALID');
      const workspace = this.database().getWorkspace(input.workspaceId);
      if (workspace === undefined) throw new Error('WORKSPACE_NOT_FOUND');
      cwd = workspace.path;
    }
    const release = this.retainEnvironment?.(secretEnvironment);
    try {
      const options = {
        rows: input.rows,
        cols: input.cols,
        profileId: input.profileId,
        workspaceId: typeof input.workspaceId === 'string' ? input.workspaceId : null,
        environment: { ...secretEnvironment, MAR_CTL_CONTEXT_REQUIRED: '1' },
        ...(cwd === undefined ? {} : { cwd })
      };
      const terminal = commandMode
        ? this.terminalManager.openCommand(options, input.command)
        : this.terminalManager.open(options);
      // Live terminals belong to the creating account, not to its login or injected environment.
      if (terminal.state === 'RUNNING')
        this.terminalOwners.set(terminal.id, {
          userId,
          ...(release === undefined ? {} : { release })
        });
      else release?.();
      return { terminal };
    } catch (error) {
      release?.();
      throw error;
    }
  }

  private async close(data: unknown): Promise<unknown> {
    const input = data as Record<string, unknown>;
    if (typeof input.terminalId !== 'string') throw new Error('TERMINAL_NOT_FOUND');
    this.requireOwner(input);
    return { terminal: await this.terminalManager.close(input.terminalId) };
  }

  private authorizeAttach(data: unknown, computer = false): unknown {
    if (data === null || typeof data !== 'object') throw new Error('TERMINAL_ATTACH_INVALID');
    const input = data as Record<string, unknown>;
    const owner = this.requireOwner(input);
    if ((owner.computer === true) !== computer) throw new Error('TERMINAL_ATTACH_INVALID');
    if (computer && (input.readonly === true || (input.afterSequence ?? 0) !== 0))
      throw new Error('TERMINAL_ATTACH_INVALID');
    const terminal = this.terminalManager.get(String(input.terminalId));
    const afterSequence = input.afterSequence ?? 0;
    if (terminal.state !== 'RUNNING') throw new Error('TERMINAL_CLOSED');
    if (terminal.workspaceId !== (input.workspaceId ?? null))
      throw new Error('TERMINAL_WORKSPACE_MISMATCH');
    if (
      typeof afterSequence !== 'number' ||
      !Number.isSafeInteger(afterSequence) ||
      afterSequence < 0 ||
      (input.readonly === true && input.closeOnDisconnect === true)
    )
      throw new Error('TERMINAL_ATTACH_INVALID');
    return {
      grant: this.streams.issue({
        terminalId: terminal.id,
        workspaceId: terminal.workspaceId,
        afterSequence,
        readonly: input.readonly === true,
        closeOnDisconnect: input.closeOnDisconnect === true
      })
    };
  }

  private preflightDirect(data: unknown): unknown {
    if (data === null || typeof data !== 'object') throw new Error('TERMINAL_ATTACH_INVALID');
    const input = data as Record<string, unknown>;
    const owner = this.requireOwner(input);
    if ((owner.computer === true) !== (input.computer === true))
      throw new Error('TERMINAL_ATTACH_INVALID');
    const terminal = this.terminalManager.get(String(input.terminalId));
    if (terminal.state !== 'RUNNING') throw new Error('TERMINAL_CLOSED');
    if (terminal.workspaceId !== (input.workspaceId ?? null))
      throw new Error('TERMINAL_WORKSPACE_MISMATCH');
    return { terminalId: terminal.id, workspaceId: terminal.workspaceId };
  }

  private requireOwner(input: Record<string, unknown>) {
    const terminalId = String(input.terminalId);
    const owner = this.terminalOwners.get(terminalId);
    if (owner === undefined) {
      // Missing ownership never grants access. Preserve the terminal-ended result without
      // returning its historical summary after the owner and environment lease were released.
      if (this.terminalManager.get(terminalId).state !== 'RUNNING')
        throw new Error('TERMINAL_CLOSED');
      throw new Error('TERMINAL_OWNER_REQUIRED');
    }
    if (owner.userId !== input.__requestUserId) throw new Error('TERMINAL_OWNER_REQUIRED');
    return owner;
  }
}

function requireUserId(data: unknown): number {
  const userId = (data as Record<string, unknown> | null | undefined)?.__requestUserId;
  if (typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId <= 0)
    throw new Error('USER_AUTHORIZATION_REQUIRED');
  return userId;
}

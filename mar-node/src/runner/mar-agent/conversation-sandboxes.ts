import { BubblewrapSandboxExecutor } from '@myagentroam/agent/sandbox/linux';
import type { Agent, AgentEvent } from '@myagentroam/agent';
import {
  LocalAgentHost,
  type AgentHost,
  type LocalProcessExecutor,
  type LocalProcessSpawnRequest,
  type WorkspacePathMount,
  type LocalAgentExecutionExtensions
} from '@myagentroam/agent/host';
import type { ConversationRuntimeRunInput as Run } from '../../hosting/runtime-contracts.js';
import type { MarAgentCompactState } from './compact-extensions.js';
import { marAgentRuntimeExtensionSource } from './runtime-extensions.js';

export interface HostedLocalAgentHostInput {
  readonly approval?: AgentHost['requestToolApproval'];
  readonly publishModelResource?: AgentHost['publishModelResource'];
  readonly modelUsage?: import('@myagentroam/agent').ModelUsageObserver;
  readonly mode: 'node';
  readonly homeDirectory: string;
  readonly workspace: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly guaranteedCommands: Readonly<Record<string, string>>;
  readonly processExecutor: LocalProcessExecutor;
  readonly restrictPaths: true;
  readonly workspaceWritable: false;
  readonly pathMounts: readonly WorkspacePathMount[];
  readonly extensions?: import('@myagentroam/agent/host').LocalAgentExecutionExtensions;
}

const idleMs = 15 * 60_000;
const maxIdle = 16;
type Sandbox = Awaited<ReturnType<BubblewrapSandboxExecutor['openSession']>>;

/** A conversation owns the namespace and SDK together. Only the current Run supplies authority. */
export class ConversationSandbox implements LocalProcessExecutor {
  readonly #lifetime = new AbortController();
  #opening: Promise<Sandbox> | undefined;
  #session: Sandbox | undefined;
  #expiresAt = 0;

  readonly compact: MarAgentCompactState = { revision: 0 };
  agent?: Agent;
  host?: AgentHost;
  #run: Run | undefined;
  #approval: AgentHost['requestToolApproval'];
  #binding: ReturnType<LocalAgentHost['bindExecutionExtensions']> | undefined;
  constructor(
    readonly id: string,
    readonly home: string,
    readonly policy: BubblewrapSandboxExecutor,
    private readonly workspace: string
  ) {}

  get expiresAt() {
    return this.#session && !this.#session.closed ? this.#expiresAt : 0;
  }

  // Share one startup across concurrent commands. A single tool's cancellation must not
  // abort the other callers; each spawn checks its own signal after the namespace is ready.
  async spawn(request: LocalProcessSpawnRequest) {
    request.signal?.throwIfAborted();
    const { signal } = this.#lifetime;
    signal.throwIfAborted();
    if (!this.#opening || this.#session?.closed) {
      const previous = this.#session;
      this.#session = undefined;
      this.#expiresAt = 0;
      const startup = this.#run?.signal ? AbortSignal.any([signal, this.#run.signal]) : signal;
      this.#opening = this.#open(previous, startup).catch((error) => {
        this.#opening = undefined;
        throw error;
      });
    }
    const session = await this.#opening;
    signal.throwIfAborted();
    const child = await session.spawn(request);
    this.#renew();
    return child;
  }

  async #open(previous: Sandbox | undefined, signal: AbortSignal) {
    // closed also covers shutdown in progress. Share the drain and startup across callers;
    // only new requests enter the replacement, never replay an already submitted command.
    if (previous) await previous.dispose();
    signal.throwIfAborted();
    const session = await this.policy.openSession(this.workspace, signal);
    this.#session = session;
    return session;
  }

  #renew() {
    this.#expiresAt = Date.now() + idleMs;
  }

  // Waiting on an existing process or a warm Code Mode worker does not call spawn.
  observe(event: AgentEvent) {
    if (
      event.type === 'tool.completed' &&
      ['run_command', 'run_command_wait', 'run_code', 'run_code_wait'].includes(event.toolName)
    )
      this.#renew();
  }

  get ports(): Pick<HostedLocalAgentHostInput, 'processExecutor' | 'approval' | 'modelUsage'> {
    return {
      processExecutor: this,
      approval: (request, signal) => this.#approval!(request, signal),
      modelUsage: (usage) => this.#run?.onModelUsage?.(usage)
    };
  }
  bind(
    host: AgentHost,
    run: Run,
    approval: AgentHost['requestToolApproval'],
    extensions: LocalAgentExecutionExtensions
  ) {
    this.host = host;
    this.#run = run;
    this.#approval = approval;
    if (host instanceof LocalAgentHost) this.#binding = host.bindExecutionExtensions(extensions);
  }
  extensions() {
    return marAgentRuntimeExtensionSource(
      this.compact,
      (id) => id === this.#run?.sessionId && this.#run.intelligentUi === true,
      () => this.#run!
    );
  }
  unbind() {
    if (this.host instanceof LocalAgentHost) {
      this.host.unbindExecutionMcp(this.#binding);
      // Hosted events have already been projected; retaining the transcript here grows on every turn.
      this.host.events.length = 0;
    }
    this.#binding = undefined;
    this.#run = undefined;
    this.#approval = undefined;
  }
  async dispose() {
    this.#lifetime.abort();
    this.unbind();
    await Promise.all([
      this.#opening?.then(
        (session) => session.dispose(),
        () => undefined
      ),
      this.agent ? this.agent.dispose() : this.host?.dispose()
    ]);
  }
}

/** Run admission is serialized by ConversationRuns. This owner only manages idle handoff and teardown. */
export class ConversationSandboxes {
  readonly #idle = new Map<string, { value: ConversationSandbox; timer: NodeJS.Timeout }>();
  readonly #closing = new Map<string, Promise<void>>();
  async acquire(input: Run) {
    const { sessionId, conversationId, homeDirectory, processExecutor } = input;
    const prior = this.#idle.get(sessionId);
    if (prior) {
      const { value } = prior;
      if (
        value.expiresAt > Date.now() &&
        value.id === conversationId &&
        value.home === homeDirectory &&
        processExecutor instanceof BubblewrapSandboxExecutor &&
        value.policy.compatibleWith(processExecutor)
      ) {
        clearTimeout(prior.timer);
        this.#idle.delete(sessionId);
        return value;
      }
    }
    await this.release(sessionId);
    if (!(processExecutor instanceof BubblewrapSandboxExecutor)) return undefined;
    return new ConversationSandbox(
      conversationId,
      homeDirectory,
      processExecutor,
      input.workspaceDirectory
    );
  }
  async park(sessionId: string, value: ConversationSandbox) {
    value.unbind();
    // A text-only turn neither creates an idle entry nor restarts the lease.
    const remaining = value.expiresAt - Date.now();
    if (remaining <= 0) {
      await value.dispose().catch(() => undefined);
      return;
    }
    // A retained Code Mode cell can start a command after park. Check its current deadline
    // before releasing instead of treating the original timer as proof of expiry.
    const onExpiry = () => {
      const delay = value.expiresAt - Date.now();
      if (delay <= 0) void this.release(sessionId);
      else entry.timer = setTimeout(onExpiry, delay).unref();
    };
    const entry = { value, timer: setTimeout(onExpiry, remaining).unref() };
    this.#idle.set(sessionId, entry);
    if (this.#idle.size > maxIdle) {
      const [oldest] = [...this.#idle].sort(
        ([, a], [, b]) => a.value.expiresAt - b.value.expiresAt
      )[0]!;
      await this.release(oldest);
    }
  }
  release(sessionId: string) {
    const entry = this.#idle.get(sessionId);
    if (!entry) return this.#closing.get(sessionId);
    this.#idle.delete(sessionId);
    clearTimeout(entry.timer);
    const done = entry.value
      .dispose()
      .catch(() => undefined)
      .finally(() => this.#closing.delete(sessionId));
    this.#closing.set(sessionId, done);
    return done;
  }
  async dispose() {
    for (const id of this.#idle.keys()) this.release(id);
    await Promise.all(this.#closing.values());
  }
}

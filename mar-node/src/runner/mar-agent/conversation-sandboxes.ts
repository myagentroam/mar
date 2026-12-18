import { BubblewrapSandboxExecutor } from '@myagentroam/agent/sandbox/linux';
import type { Agent } from '@myagentroam/agent';
import {
  LocalAgentHost,
  type AgentHost,
  type LocalProcessExecutor,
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
  readonly resourceIdleTtlMs?: number;
  readonly extensions?: import('@myagentroam/agent/host').LocalAgentExecutionExtensions;
}

const idleMs = 15 * 60_000;
const maxIdle = 16;
type Sandbox = Awaited<ReturnType<BubblewrapSandboxExecutor['openSession']>>;

/** A conversation owns the namespace and SDK together. Only the current Run supplies authority. */
export class ConversationSandbox {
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
    readonly executor: Sandbox
  ) {}

  get ports() {
    return {
      processExecutor: this.executor,
      approval: ((request, signal) => this.#approval!(request, signal)) satisfies NonNullable<
        AgentHost['requestToolApproval']
      >,
      modelUsage: ((usage) => this.#run?.onModelUsage?.(usage)) satisfies NonNullable<
        AgentHost['modelUsage']
      >,
      resourceIdleTtlMs: idleMs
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
    this.unbind();
    await Promise.all([
      this.executor.dispose(),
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
        !value.executor.closed &&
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
      await processExecutor.openSession(input.workspaceDirectory, input.signal)
    );
  }
  async park(sessionId: string, value: ConversationSandbox) {
    value.unbind();
    const timer = setTimeout(() => void this.release(sessionId), idleMs);
    timer.unref();
    this.#idle.set(sessionId, { value, timer });
    if (this.#idle.size > maxIdle) await this.release(this.#idle.keys().next().value!);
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

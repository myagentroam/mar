import { AgentError } from '../error.js';
import {
  ExtensionRequestSnapshots,
  type ExtensionRequestSnapshot
} from '../extensions/model-request.js';
import type {
  ExtensionSessionBackend,
  SessionInputCoordinator
} from '../extensions/session-input.js';
import type { ModelAdapter } from '../model/contracts.js';
import type { ModelCredentialProvider } from '../model/configuration.js';
import type {
  SessionModelMessage,
  SessionModelRequest as ModelRequest
} from '../session/model-request.js';
import type { SessionStore } from '../session/store/contracts.js';
import type { SessionRecord } from '../session/record-contract.js';
import { restorePendingMcpDiscovery, type McpDiscoveryReceipt } from '../session/mcp-discovery.js';
import {
  assertLoadedSkillCapacity,
  latestContextualWorldStateGeneration,
  parsePendingSkillContext,
  parsePersistedContextualWorldState,
  persistContextualWorldState,
  recoverLoadedSkillEntries,
  type ContextualWorldState
} from '../runtime/context/world-state.js';
import { TodoStore } from '../tools/agent/todo.js';
import { createSessionToolScheduler } from '../tools/scheduler.js';
import type { ExecutionResult } from './types.js';
import type { AgentEvent } from '../runtime/events.js';
import type { ResolvedModelConfiguration } from './model-runtime.js';
import type { SessionExecution, SessionExecutionContext } from './session-execution.js';
import { SessionModelAdapters } from './session-model-adapters.js';
import { recoverCompactWorldTail } from '../runtime/compaction/world-tail.js';

/** Owns warm Session state and serializes private context writes from Executions and retained cells. */
export class SessionRuntime {
  #executionContext: SessionExecutionContext | undefined;
  #mcpDiscoveryRevision = 0;
  #pendingMcpDiscovery = new Map<string, string>();
  #todo: TodoStore | undefined;
  readonly scheduleTool = createSessionToolScheduler();
  readonly #modelAdapters: SessionModelAdapters;
  #contextualWorldState: ContextualWorldState | undefined;
  #compactSidecarDirty = false;
  #pendingSkillContext = new Map<string, string>();
  #contextualWrite: Promise<void> | undefined;
  #inputs: SessionInputCoordinator | undefined;
  #requestSnapshots: ExtensionRequestSnapshots | undefined;
  #recordProjection: Promise<unknown> | undefined;
  #sessionBackend: (ExtensionSessionBackend & { kick(): void }) | undefined;
  readonly #executions = new Map<string, SessionExecution>();
  #activeExecutionId: string | undefined;
  readonly #eventObservers = new Set<(event: AgentEvent) => void>();

  constructor(
    readonly storedSession: Awaited<ReturnType<SessionStore['getSession']>>,
    generation: number,
    createAdapter: (
      modelId: string,
      models: ReadonlyMap<string, ResolvedModelConfiguration>
    ) => ModelAdapter,
    hasCustomAdapters: boolean,
    readonly onExecutionRegistered: (runtime: SessionRuntime) => void = () => {}
  ) {
    this.#modelAdapters = new SessionModelAdapters(generation, createAdapter, hasCustomAdapters);
  }

  adapter(modelId: string, models: ReadonlyMap<string, ResolvedModelConfiguration>): ModelAdapter {
    return this.#modelAdapters.getOrCreate(modelId, models);
  }

  refreshAdapters(generation: number, retained: ReadonlySet<ModelAdapter>): Promise<void> {
    return this.#modelAdapters.refresh(generation, retained);
  }

  static stageModelReconfiguration(
    sessions: readonly SessionRuntime[],
    models: ReadonlyMap<string, ResolvedModelConfiguration>,
    active: ReadonlySet<ModelAdapter>,
    assertOpen: () => void
  ): Promise<(generation: number) => void> {
    return SessionModelAdapters.stageReconfiguration(
      sessions.map((session) => session.#modelAdapters),
      models,
      active,
      assertOpen
    );
  }

  collectActiveModelAdapters(target: Set<ModelAdapter>): void {
    this.#modelAdapters.collectActiveReferences(target);
  }
  collectModelCredentialProviders(target: Set<ModelCredentialProvider>): void {
    this.#modelAdapters.collectCredentialProviders(target);
  }
  hasModelAdapter(adapter: ModelAdapter): boolean {
    return this.#modelAdapters.hasReference(adapter);
  }
  takeAdaptersForClose(): readonly ModelAdapter[] {
    return this.#modelAdapters.drain();
  }
  static closeModelAdapters(sessions: readonly SessionRuntime[]): Promise<void> {
    return SessionModelAdapters.closeSessions(sessions.map((session) => session.#modelAdapters));
  }

  retireInputs(): Promise<unknown> | undefined {
    return this.#inputs?.retire();
  }
  getOrCreateInputs(create: () => SessionInputCoordinator): SessionInputCoordinator {
    return (this.#inputs ??= create());
  }
  resetAfterClear(generation: number): void {
    this.#pendingMcpDiscovery.clear();
    this.#modelAdapters.setGeneration(generation);
    this.#todo = undefined;
    this.#contextualWorldState = undefined;
    this.#compactSidecarDirty = false;
    this.#pendingSkillContext.clear();
    this.#inputs = undefined;
    this.#requestSnapshots = undefined;
  }

  publishSkillContext(
    store: Pick<SessionStore, 'writeContextualWorldState'>,
    name: string,
    content: string,
    signal: AbortSignal
  ): Promise<void> {
    return this.#withContextualWrite(async () => {
      signal.throwIfAborted();
      const world = this.#contextualWorldState;
      if (!world)
        throw new AgentError(
          'MAR_AGENT_TOOL_NOT_AVAILABLE',
          'Skill context delivery is unavailable.'
        );
      assertLoadedSkillCapacity(world.entries, this.#pendingSkillContext, name, content);
      const pending = new Map(this.#pendingSkillContext).set(name, content);
      try {
        await persistContextualWorldState(store, this.storedSession.id, world, pending);
      } catch {
        // An injected Store error need not be safe to show in tool results or history.
        throw new AgentError(
          'MAR_AGENT_SKILL_CONTEXT_PERSIST_FAILED',
          'Could not save the loaded Skill context.'
        );
      }
      this.#pendingSkillContext = pending;
      this.#compactSidecarDirty = false;
    });
  }

  pendingSkillContext(): ReadonlyMap<string, string> {
    return new Map(this.#pendingSkillContext);
  }

  commitContextualWorldState(
    store: Pick<SessionStore, 'writeContextualWorldState'>,
    world: ContextualWorldState,
    options?: { readonly deliveredSkills?: ReadonlyMap<string, string>; readonly checkpoint?: true }
  ): Promise<void> {
    return this.#withContextualWrite(async () => {
      let pending = this.#pendingSkillContext;
      if (options?.deliveredSkills) {
        pending = new Map(pending);
        for (const [name, content] of options.deliveredSkills)
          if (pending.get(name) === content) pending.delete(name);
      }
      // Once a Compact checkpoint commits, its generation wins even if the sidecar write fails.
      if (options?.checkpoint) {
        this.#contextualWorldState = world;
        this.#compactSidecarDirty = true;
      }
      await persistContextualWorldState(store, this.storedSession.id, world, pending);
      this.#contextualWorldState = world;
      this.#pendingSkillContext = pending;
      this.#compactSidecarDirty = false;
    });
  }

  ensureCompactTailSource(store: Pick<SessionStore, 'writeContextualWorldState'>): Promise<void> {
    return this.#withContextualWrite(async () => {
      // A later Compact can reference the current generation only after its sidecar exists.
      if (!this.#compactSidecarDirty || !this.#contextualWorldState) return;
      await persistContextualWorldState(
        store,
        this.storedSession.id,
        this.#contextualWorldState,
        this.#pendingSkillContext
      );
      this.#compactSidecarDirty = false;
    });
  }

  async #withContextualWrite(write: () => Promise<void>): Promise<void> {
    const next = (this.#contextualWrite ?? Promise.resolve()).catch(() => undefined).then(write);
    this.#contextualWrite = next;
    try {
      await next;
    } finally {
      if (this.#contextualWrite === next) this.#contextualWrite = undefined;
    }
  }

  publishMcpDiscovery(record: SessionRecord, message: SessionModelMessage): void {
    const receipt = message.mcpDiscovery!;
    for (const name of receipt.names) this.#pendingMcpDiscovery.set(name, receipt.id);
    this.execution?.appendedMessages?.append(record, message);
    this.#mcpDiscoveryRevision++;
  }

  get mcpDiscoveryRevision(): number {
    return this.#mcpDiscoveryRevision;
  }

  pendingMcpDiscoveryNames(message: SessionModelMessage): readonly string[] {
    const receipt = message.mcpDiscovery;
    return (
      receipt?.names.filter((name) => this.#pendingMcpDiscovery.get(name) === receipt.id) ?? []
    );
  }

  async acknowledgeMcpDiscovery(
    messages: readonly SessionModelMessage[],
    persist: (receipts: readonly McpDiscoveryReceipt[]) => Promise<unknown>
  ): Promise<void> {
    if (!this.#pendingMcpDiscovery.size) return;
    await this.withRecordProjection(async () => {
      const receipts = messages.flatMap((message) => {
        const names = this.pendingMcpDiscoveryNames(message);
        return names.length ? [{ id: message.mcpDiscovery!.id, names }] : [];
      });
      if (!receipts.length) return;
      await persist(receipts);
      for (const receipt of receipts)
        for (const name of receipt.names) this.#pendingMcpDiscovery.delete(name);
    });
  }

  recordRequest(modelId: string, request: ModelRequest): ExtensionRequestSnapshot {
    return (this.#requestSnapshots ??= new ExtensionRequestSnapshots()).record(modelId, request);
  }
  completeRequest(snapshot: ExtensionRequestSnapshot): void {
    this.#requestSnapshots?.complete(snapshot);
  }
  captureRequest(input: Parameters<ExtensionRequestSnapshots['capture']>[0]) {
    return this.#requestSnapshots?.capture(input);
  }
  resolveRequest(snapshot: ExtensionRequestSnapshot) {
    if (!this.#requestSnapshots)
      throw new AgentError('MAR_AGENT_MODEL_SNAPSHOT_INVALID', 'Request snapshot is unavailable.');
    return this.#requestSnapshots.resolve(snapshot);
  }

  async withRecordProjection<T>(action: () => Promise<T>): Promise<T> {
    const pending = (this.#recordProjection ?? Promise.resolve())
      .catch(() => undefined)
      .then(action);
    this.#recordProjection = pending;
    try {
      return await pending;
    } finally {
      if (this.#recordProjection === pending) this.#recordProjection = undefined;
    }
  }

  async joinRecordProjection(): Promise<void> {
    await this.#recordProjection?.catch(() => undefined);
  }

  get sourceType(): 'user' | 'subagent' {
    return this.storedSession.source.type;
  }

  restoreTodo(snapshot: Parameters<typeof TodoStore.restore>[0], retained: boolean): TodoStore {
    if (!retained) this.#todo = TodoStore.restore(snapshot);
    return (this.#todo ??= TodoStore.restore(snapshot));
  }

  async restoreExecutionState(
    store: Pick<
      SessionStore,
      'readExecutionState' | 'readContextualWorldState' | 'hasRetainedSessionLease'
    >,
    writerOwner: object
  ) {
    const sessionId = this.storedSession.id;
    const state = await this.withRecordProjection(async () => {
      const state = await store.readExecutionState(sessionId);
      this.#pendingMcpDiscovery = restorePendingMcpDiscovery(state.contextRecords);
      return state;
    });
    const todo = this.restoreTodo(
      state.todo,
      store.hasRetainedSessionLease(sessionId, writerOwner)
    );
    const generation = latestContextualWorldStateGeneration(state.contextRecords);
    const payload = await store.readContextualWorldState(sessionId);
    const persisted = parsePersistedContextualWorldState(payload);
    const checkpoint = state.contextRecords.findLast((record) => record.recordId === generation);
    if (this.#contextualWorldState === undefined)
      this.#pendingSkillContext = parsePendingSkillContext(payload);
    const world =
      this.#contextualWorldState?.generation === generation &&
      this.#contextualWorldState !== undefined
        ? this.#contextualWorldState
        : persisted?.generation === generation && persisted !== undefined
          ? persisted
          : {
              generation,
              initialized: false,
              instructionSnapshot: undefined,
              resourceSnapshot: undefined,
              entries:
                checkpoint?.type === 'compact.completed'
                  ? recoverCompactWorldTail(persisted, checkpoint)
                  : recoverLoadedSkillEntries(persisted, state.contextRecords)
            };
    this.#contextualWorldState = world;
    return { todo, contextRecords: state.contextRecords, generation, world };
  }

  get sessionBackend(): (ExtensionSessionBackend & { kick(): void }) | undefined {
    return this.#sessionBackend;
  }
  ensureSessionBackend(create: () => ExtensionSessionBackend & { kick(): void }): void {
    this.#sessionBackend ??= create();
  }

  get execution(): SessionExecutionContext | undefined {
    return this.#executionContext;
  }
  bindExecutionContext(context: SessionExecutionContext): void {
    this.#executionContext = context;
  }
  unbindExecutionContext(context: SessionExecutionContext): void {
    if (this.#executionContext === context) this.#executionContext = undefined;
  }
  get contextualWorldState(): ContextualWorldState | undefined {
    return this.#contextualWorldState;
  }
  get activeExecutionId(): string | undefined {
    return this.#activeExecutionId;
  }

  subscribe(listener: (event: AgentEvent) => void) {
    const observer = (event: AgentEvent) => listener(structuredClone(event));
    this.#eventObservers.add(observer);
    const terminal =
      this.#activeExecutionId === undefined
        ? undefined
        : this.#executions.get(this.#activeExecutionId)?.observedTerminal;
    return {
      ...(this.#activeExecutionId === undefined
        ? {}
        : { activeExecutionId: this.#activeExecutionId }),
      ...(terminal === undefined ? {} : { terminalEvent: structuredClone(terminal) }),
      unsubscribe: () => {
        this.#eventObservers.delete(observer);
      }
    };
  }

  publishEvent(event: AgentEvent): void {
    for (const listener of [...this.#eventObservers]) {
      if (!this.#eventObservers.has(listener)) continue;
      try {
        listener(event);
      } catch {
        /* Observers cannot change the owning Execution. */
      }
    }
  }

  assertCanExecute(): void {
    if (this.#activeExecutionId !== undefined)
      throw new AgentError(
        'MAR_AGENT_EXECUTION_ACTIVE',
        'Session already has an active execution.'
      );
  }

  registerExecution(execution: SessionExecution): void {
    this.assertCanExecute();
    this.#executions.set(execution.executionId, execution);
    this.#activeExecutionId = execution.executionId;
    this.onExecutionRegistered(this);
  }

  deactivateExecution(execution: SessionExecution): void {
    if (
      this.#executions.get(execution.executionId) === execution &&
      this.#activeExecutionId === execution.executionId
    )
      this.#activeExecutionId = undefined;
  }

  unregisterExecution(execution: SessionExecution): void {
    if (this.#executions.get(execution.executionId) === execution)
      this.#executions.delete(execution.executionId);
  }

  cancelExecution(executionId: string): void {
    this.#executions.get(executionId)?.cancel();
  }

  joinExecution(executionId: string): Promise<ExecutionResult> | undefined {
    return this.#executions.get(executionId)?.join();
  }

  cancelExecutions(): void {
    for (const execution of this.#executions.values()) execution.cancel();
  }

  joinExecutions(): Promise<PromiseSettledResult<ExecutionResult>[]> {
    return Promise.allSettled([...this.#executions.values()].map((execution) => execution.join()));
  }
}

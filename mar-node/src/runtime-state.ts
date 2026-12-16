import { randomUUID } from 'node:crypto';
import { RuntimeApprovals } from './session/runtime/approvals.js';
import {
  projectConversationEvent,
  runConversationItemId,
  conversationItemFromEvent,
  activeConversationItem,
  completedStatusForRun,
  visibleConversationTurn
} from './session/runtime/conversation-projection.js';
import { nodeLog } from './operational.js';
import { safeErrorCode } from './util/safe-error.js';
import type {
  AgentRunStatus,
  RecentRunAttention,
  RunPerformance,
  RunnerName
} from '@myagentroam/protocol';
import type { NativeSessionControl, NodeAgentSession } from './session/contracts.js';
import type { NodeWorkspace } from './workspace/contracts.js';
import type {
  ConversationItemPage,
  ConversationPage,
  NodeAgentRun,
  NodeApproval,
  NodeConversationItem,
  NodeConversationTurn,
  NodeMessageAttachmentInput,
  NodeQueueItem,
  NodeRunnerExecution,
  NodeRunEvent
} from './runtime-model.js';

type RuntimeRunEvent = Omit<NodeRunEvent, 'id'>;

interface RunPerformanceState {
  value?: RunPerformance;
  requests?: {
    executionId: string;
    entries: Map<string, { order: number; revision: number }>;
    usageOrder: number;
  };
}

export interface AgentSessionLookup {
  getAgentSessionById(id: string): NodeAgentSession | undefined;
  findAgentSessionByExternalSession(
    runner: RunnerName,
    externalSessionId: string,
    workspaceId: string
  ): NodeAgentSession | undefined;
}

/** User inputs arrive with a durable Session identity, unlike execution-local output IDs. */
/**
 * Deliberately process-local runtime domain.  No method in this class writes
 * into Node SQLite: a Node restart loses active runs, approvals, leases and
 * managed-session aliases by design.  Durable conversation history belongs to
 * the Runner/native transcript, never to MAR.
 */
export class NodeRuntimeState {
  private readonly activeExecutions = new Set<string>();
  private readonly interruptedExecutions = new Set<string>();

  executionAccepted(executionId: string): void {
    this.activeExecutions.add(executionId);
  }

  executionReleased(executionId: string): void {
    this.activeExecutions.delete(executionId);
  }

  isExecutionActive(executionId: string): boolean {
    return this.activeExecutions.has(executionId);
  }

  activeExecutionCount(): number {
    return this.activeExecutions.size;
  }

  requestExecutionInterrupt(executionId: string): void {
    this.interruptedExecutions.add(executionId);
  }

  isExecutionInterruptRequested(executionId: string): boolean {
    return this.interruptedExecutions.has(executionId);
  }

  private static readonly MAX_COMPLETED_TURNS_PER_SESSION = 10;
  private readonly sessions = new Map<string, NodeAgentSession>();
  private readonly runs = new Map<string, NodeAgentRun>();
  private readonly runPerformance = new Map<string, RunPerformanceState>();
  private readonly recentUserMessages = new Map<string, string>();
  private readonly messageSubmissions = new Map<
    string,
    { readonly kind: 'run' | 'queue'; readonly id: string }
  >();
  private readonly failedMessageSubmissions = new Map<string, string>();
  private readonly terminalMessageSubmissions = new Map<string, string>();
  private readonly queueItems = new Map<string, NodeQueueItem>();
  private readonly executions = new Map<string, NodeRunnerExecution>();
  private readonly retainedExecutionTurns = new Map<
    string,
    { readonly sessionId: string; readonly turnId: string }
  >();
  private readonly runSequences = new Map<string, number>();
  private readonly turns = new Map<string, NodeConversationTurn[]>();
  /** New Sessions retain their full history until the bounded Runtime window drops a Turn. */
  private readonly completeHistorySessions = new Set<string>();
  private readonly approvalState = new RuntimeApprovals(
    (runId) => this.getRun(runId),
    (runId) => this.currentExecutionId(runId),
    (runId) => this.canonicalRunId(runId),
    () => this.now(),
    (runId) => this.emitRunAttentionChanged(this.canonicalRunId(runId))
  );
  /** A Session owns at most one running turn; Workspace sessions may run concurrently. */
  private readonly leases = new Map<string, string>();
  /** Blocks new Runs or queued messages while native history is being destructively replaced. */
  private readonly sessionHistoryMutations = new Set<string>();
  /** Session FIFO metadata is deliberately process-local with the rest of run state. */
  private readonly queuedItems = new Map<string, string[]>();
  private readonly receivingQueueItems = new Set<string>();
  private readonly queueVersions = new Map<string, number>();
  /** Snapshot version of the last FIFO membership or ordering change. */
  private readonly queueOrderVersions = new Map<string, number>();
  /** Keep the last pause/resume revision even after resuming, independent of queue content. */
  private readonly queueControl = new Map<string, { paused: boolean; version: number }>();
  /** Bounded tombstones reject stale internal start envelopes after terminal cleanup. */
  private readonly terminalRunIds = new Map<string, NodeAgentRun | undefined>();
  /**
   * Bootstrap Session IDs remain resolvable while in-flight work completes
   * after a Runner promotes the Session to its native ID.
   */
  private readonly promotedSessionAliases = new Map<string, string>();

  constructor(
    private readonly nodeId: () => string,
    private readonly getWorkspace: (id: string) => NodeWorkspace | undefined,
    private readonly now: () => number = Date.now,
    private readonly onRunChanged?: (
      run: NodeAgentRun,
      session: NodeAgentSession,
      userMessage?: string,
      pendingAttention?: RecentRunAttention
    ) => void
  ) {}

  activeWorkspaceLeaseCount(): number {
    return this.leases.size;
  }

  /** Accepted-but-unstarted work counts as busy: queued FIFO items and in-flight receives. */
  pendingQueueItemCount(): number {
    return this.queueItems.size + this.receivingQueueItems.size;
  }

  /** Destructive native-history replacement blocks new Runs; it is not idle work either. */
  hasSessionHistoryMutations(): boolean {
    return this.sessionHistoryMutations.size > 0;
  }

  activeSessionRun(sessionId: string): NodeAgentRun | undefined {
    const runId = this.leases.get(sessionId);
    return runId === undefined ? undefined : this.runs.get(runId);
  }

  activeWorkspaceSessionIds(workspaceId: string): string[] {
    const sessionIds: string[] = [];
    for (const [sessionId, runId] of this.leases) {
      if (this.runs.get(runId)?.workspaceId === workspaceId) sessionIds.push(sessionId);
    }
    return sessionIds;
  }

  hasActiveSessionLease(sessionId: string): boolean {
    return this.leases.has(sessionId);
  }

  createAgentSession(input: {
    readonly parentSessionId?: string | null;
    readonly workspaceId: string;
    readonly runner: RunnerName;
    readonly externalSessionId?: string;
    readonly nativeControl?: NativeSessionControl;
    readonly cwd: string;
    readonly title?: string;
    readonly customTitle?: string;
    readonly sessionPrompt?: string | null;
    readonly modelId?: string;
    readonly upstreamModelId?: string | null;
    readonly effort?: string;
    readonly access?: string;
    readonly createdAt?: number;
    readonly lastActivityAt?: number;
  }): NodeAgentSession {
    if (this.getWorkspace(input.workspaceId) === undefined) throw new Error('WORKSPACE_NOT_FOUND');
    const now = this.now();
    const id = input.externalSessionId ?? randomUUID();
    if (this.sessions.has(id)) throw new Error('SESSION_ID_CONFLICT');
    const customTitle = input.customTitle?.trim().slice(0, 160) || null;
    const value: NodeAgentSession = {
      id,
      nodeId: this.nodeId(),
      workspaceId: input.workspaceId,
      runner: input.runner,
      externalSessionId: input.externalSessionId ?? null,
      nativeControl:
        input.externalSessionId === undefined ? 'MAR_MANAGED' : (input.nativeControl ?? 'EXTERNAL'),
      cwd: input.cwd,
      modelId: input.modelId ?? null,
      ...(input.upstreamModelId == null ? {} : { upstreamModelId: input.upstreamModelId }),
      effort: input.effort ?? null,
      access: input.access ?? null,
      customTitle,
      sessionPrompt: input.sessionPrompt ?? null,
      runnerTitle: input.title?.trim().slice(0, 160) || null,
      pinnedAt: null,
      // A first user prompt is only a process-local temporary title. A
      // Runner/native title can replace it on the next discovery refresh.
      titleSource: customTitle === null ? 'AUTO' : 'CUSTOM',
      parentSessionId: input.parentSessionId ?? null,
      lastActivityAt: input.lastActivityAt ?? now,
      createdAt: input.createdAt ?? now
    };
    this.sessions.set(value.id, value);
    if (input.externalSessionId === undefined) this.completeHistorySessions.add(value.id);
    return value;
  }

  /** Internal envelope compatibility for a Run already accepted in this process. */
  adoptRun(input: {
    readonly runId: string;
    readonly sessionId: string;
    readonly workspaceId?: string;
    readonly runner: RunnerName;
    readonly cwd: string;
    readonly clientMessageId?: string;
    readonly externalSessionId?: string;
    readonly initiatedByUserId?: number;
  }): NodeAgentRun {
    this.assertSessionHistoryMutable(input.sessionId);
    if (this.terminalRunIds.has(input.runId)) throw new Error('RUN_TERMINAL');
    let session = this.sessions.get(input.sessionId);
    if (session === undefined) {
      const now = this.now();
      session = {
        id: input.sessionId,
        nodeId: this.nodeId(),
        workspaceId: input.workspaceId ?? `runtime:${input.cwd}`,
        runner: input.runner,
        externalSessionId: input.externalSessionId ?? null,
        nativeControl: input.externalSessionId === undefined ? 'MAR_MANAGED' : 'EXTERNAL',
        cwd: input.cwd,
        modelId: null,
        effort: null,
        access: null,
        customTitle: null,
        sessionPrompt: null,
        runnerTitle: null,
        pinnedAt: null,
        titleSource: 'AUTO',
        lastActivityAt: now,
        createdAt: now
      };
      this.sessions.set(session.id, session);
      if (input.externalSessionId === undefined) this.completeHistorySessions.add(session.id);
    }
    const existing = this.getRun(input.runId);
    if (existing !== undefined) return existing;
    const now = this.now();
    const run: NodeAgentRun = {
      id: input.runId,
      sessionId: session.id,
      nodeId: this.nodeId(),
      workspaceId: session.workspaceId,
      runner: session.runner,
      status: 'RUNNING',
      recoveryState: 'ACTIVE',
      version: 0,
      clientMessageId: input.clientMessageId ?? input.runId,
      ...(input.initiatedByUserId === undefined
        ? {}
        : { initiatedByUserId: input.initiatedByUserId }),
      createdAt: now,
      startedAt: now,
      completedAt: null,
      updatedAt: now
    };
    this.runs.set(run.id, run);
    this.leases.set(run.sessionId, run.id);
    this.emitRunChanged(run, session);
    return run;
  }

  getAgentSessionById(id: string): NodeAgentSession | undefined {
    return this.sessions.get(this.resolvePromotedSessionId(id));
  }

  getAgentSession(id: string): NodeAgentSession | undefined {
    return (
      this.getAgentSessionById(id) ??
      [...this.sessions.values()].find((value) => value.externalSessionId === id)
    );
  }
  listAgentSessions(): readonly NodeAgentSession[] {
    return [...this.sessions.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }
  findAgentSessionByExternalSession(
    runner: RunnerName,
    externalSessionId: string,
    workspaceId?: string
  ): NodeAgentSession | undefined {
    return [...this.sessions.values()].find(
      (value) =>
        value.runner === runner &&
        value.externalSessionId === externalSessionId &&
        (workspaceId === undefined || value.workspaceId === workspaceId)
    );
  }

  /** Request-local identity lookups; callers must consume them synchronously. */
  createSessionLookup(): AgentSessionLookup {
    const byId = new Map(this.sessions);
    const byNative = new Map<string, NodeAgentSession>();
    for (const session of byId.values()) {
      if (session.externalSessionId === null) continue;
      const key = JSON.stringify([session.runner, session.workspaceId, session.externalSessionId]);
      if (!byNative.has(key)) byNative.set(key, session);
    }
    return {
      getAgentSessionById: (id) => byId.get(this.resolvePromotedSessionId(id)),
      findAgentSessionByExternalSession: (runner, externalId, workspaceId) =>
        byNative.get(JSON.stringify([runner, workspaceId, externalId]))
    };
  }
  recordExecutionModel(sessionId: string, modelId: string, upstreamModelId: string): void {
    const session = this.getAgentSessionById(sessionId);
    // A queued execution can commit after the user has switched the session model.
    if (session?.modelId === modelId && session.upstreamModelId !== upstreamModelId)
      this.replaceSession(session.id, { upstreamModelId });
  }

  updateAgentSessionConfiguration(input: {
    readonly sessionId: string;
    readonly modelId?: string;
    readonly effort?: string;
    readonly access?: string;
  }): NodeAgentSession {
    return this.replaceSession(input.sessionId, {
      ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
      ...(input.effort === undefined ? {} : { effort: input.effort }),
      ...(input.access === undefined ? {} : { access: input.access })
    });
  }
  updateAgentSessionAccess(sessionId: string, access: string): NodeAgentSession {
    return this.replaceSession(sessionId, { access });
  }
  setNativeControl(id: string, nativeControl: NativeSessionControl): void {
    this.replaceSession(id, { nativeControl });
  }
  setExternalSessionId(id: string, externalSessionId: string): void {
    if (externalSessionId.length === 0) throw new Error('SESSION_EXTERNAL_ID_INVALID');
    this.promoteSessionIdentity(id, externalSessionId);
  }

  validateSessionIdentityPromotion(id: string, nativeSessionId: string): NodeAgentSession {
    if (nativeSessionId.length === 0) throw new Error('SESSION_EXTERNAL_ID_INVALID');
    const current = this.requireSession(id);
    if (id !== nativeSessionId && this.sessions.has(nativeSessionId))
      throw new Error('SESSION_ID_CONFLICT');
    return current;
  }

  /**
   * Atomically replaces the bootstrap Session key with the Runner-native ID.
   * No caller may migrate the individual runtime maps independently.
   */
  promoteSessionIdentity(
    id: string,
    nativeSessionId: string,
    options: { readonly deferRunChanges?: boolean } = {}
  ): NodeAgentSession {
    const current = this.validateSessionIdentityPromotion(id, nativeSessionId);
    if (id === nativeSessionId)
      return this.replaceSession(id, {
        externalSessionId: nativeSessionId,
        nativeControl: 'MAR_MANAGED'
      });
    const next: NodeAgentSession = {
      ...current,
      id: nativeSessionId,
      externalSessionId: nativeSessionId,
      nativeControl: 'MAR_MANAGED'
    };
    const runs = this.listRunsForSession(id);
    const turns = this.turns.get(id) ?? [];
    const queue = this.queuedItems.get(id);
    const queueVersion = this.queueVersions.get(id);
    const queueOrderVersion = this.queueOrderVersions.get(id);
    const lease = this.leases.get(id);
    const queueControl = this.queueControl.get(id);

    this.sessions.delete(id);
    this.sessions.set(nativeSessionId, next);
    if (this.completeHistorySessions.delete(id)) this.completeHistorySessions.add(nativeSessionId);
    this.promotedSessionAliases.set(id, nativeSessionId);
    for (const [alias, target] of this.promotedSessionAliases)
      if (target === id) this.promotedSessionAliases.set(alias, nativeSessionId);
    for (const run of runs) this.runs.set(run.id, { ...run, sessionId: nativeSessionId });
    for (const run of this.terminalRunIds.values())
      if (run?.sessionId === id)
        this.terminalRunIds.set(run.id, { ...run, sessionId: nativeSessionId });
    this.turns.delete(id);
    this.turns.set(
      nativeSessionId,
      turns.map((turn) => ({
        ...turn,
        sessionId: nativeSessionId,
        items: turn.items.map((item) => ({ ...item, sessionId: nativeSessionId }))
      }))
    );
    if (queue !== undefined) {
      this.queuedItems.delete(id);
      this.queuedItems.set(nativeSessionId, queue);
      for (const itemId of queue) {
        const item = this.queueItems.get(itemId);
        if (item !== undefined)
          this.queueItems.set(itemId, { ...item, sessionId: nativeSessionId });
      }
    }
    if (queueVersion !== undefined) {
      this.queueVersions.delete(id);
      this.queueVersions.set(nativeSessionId, queueVersion);
    }
    if (queueOrderVersion !== undefined) {
      this.queueOrderVersions.delete(id);
      this.queueOrderVersions.set(nativeSessionId, queueOrderVersion);
    }
    if (lease !== undefined) {
      this.leases.delete(id);
      this.leases.set(nativeSessionId, lease);
    }
    if (queueControl !== undefined) {
      this.queueControl.delete(id);
      this.queueControl.set(nativeSessionId, queueControl);
    }
    for (const [key, submission] of [...this.messageSubmissions]) {
      if (!key.startsWith(`${id}\u0000`)) continue;
      this.messageSubmissions.delete(key);
      this.messageSubmissions.set(`${nativeSessionId}${key.slice(id.length)}`, submission);
    }
    const terminalSubmissions = [...this.terminalMessageSubmissions];
    this.terminalMessageSubmissions.clear();
    for (const [key, runId] of terminalSubmissions)
      this.terminalMessageSubmissions.set(
        key.startsWith(`${id}\u0000`) ? `${nativeSessionId}${key.slice(id.length)}` : key,
        runId
      );
    for (const [executionId, reference] of this.retainedExecutionTurns)
      if (reference.sessionId === id)
        this.retainedExecutionTurns.set(executionId, {
          ...reference,
          sessionId: nativeSessionId
        });
    if (options.deferRunChanges !== true) this.publishSessionIdentity(nativeSessionId);
    return next;
  }

  /** Identity observers run only after the owning identity commit is complete. */
  publishSessionIdentity(sessionId: string): void {
    const session = this.requireSession(sessionId);
    for (const run of this.listRunsForSession(sessionId)) {
      try {
        this.emitRunChanged(run, session);
      } catch (error) {
        nodeLog('session.identity.publish.failed', {
          sessionId,
          runId: run.id,
          phase: 'run.observer',
          errorCode: safeErrorCode(error, 'SESSION_IDENTITY_PUBLICATION_FAILED')
        });
      }
    }
  }
  updateSessionMetadata(input: {
    readonly sessionId: string;
    readonly customTitle?: string | null;
    readonly sessionPrompt?: string | null;
    readonly pinned?: boolean;
  }): NodeAgentSession {
    const current = this.requireSession(input.sessionId);
    const title =
      input.customTitle === undefined ? current.customTitle : input.customTitle?.trim() || null;
    if (title !== null && title.length > 160) throw new Error('SESSION_TITLE_INVALID');
    return this.replaceSession(current.id, {
      customTitle: title,
      sessionPrompt:
        input.sessionPrompt === undefined ? (current.sessionPrompt ?? null) : input.sessionPrompt,
      pinnedAt: input.pinned === undefined ? current.pinnedAt : input.pinned ? this.now() : null,
      titleSource: title === null ? 'AUTO' : 'CUSTOM'
    });
  }

  clearSessionParent(sessionId: string): NodeAgentSession {
    return this.replaceSession(this.requireSession(sessionId).id, { parentSessionId: null });
  }

  /**
   * Give a new or restored managed Session a readable local title while the
   * Runner still has a placeholder. Never replace a user rename or a
   * non-placeholder Runner title.
   */
  setTemporaryTitleIfMissing(id: string, title: string): NodeAgentSession {
    const current = this.requireSession(id);
    const value = title.trim().replace(/\s+/g, ' ').slice(0, 160);
    if (
      value.length === 0 ||
      current.customTitle !== null ||
      (current.runnerTitle !== null && !isDefaultRunnerTitle(current.runnerTitle))
    )
      return current;
    return this.replaceSession(id, { runnerTitle: value, titleSource: 'AUTO' });
  }

  /**
   * Runner/native discovery is authoritative for its own title. Keep it on
   * the managed Session so later `session.get` polls cannot regress to an
   * empty fallback after a discovery response has already shown the title.
   */
  setRunnerTitleFromNative(id: string, title: string): NodeAgentSession {
    const current = this.requireSession(id);
    const value = title.trim().replace(/\s+/g, ' ').slice(0, 160);
    if (
      value.length === 0 ||
      current.customTitle !== null ||
      (current.titleSource === 'AUTO' && isDefaultRunnerTitle(value))
    )
      return current;
    if (current.runnerTitle === value)
      return current.titleSource === 'RUNNER'
        ? current
        : this.replaceSession(id, { titleSource: 'RUNNER' });
    return this.replaceSession(id, { runnerTitle: value, titleSource: 'RUNNER' });
  }

  createMessageRun(input: {
    readonly runId?: string;
    readonly sessionId: string;
    readonly clientMessageId: string;
    readonly content: string;
    readonly source?: 'SCHEDULED';
    readonly suppressNotifications?: boolean;
    readonly recentUserMessage?: string;
    readonly awaitInitialInputCommit?: boolean;
    readonly initiatedByUserId?: number;
    readonly attachments?: readonly NodeMessageAttachmentInput[];
  }): { readonly run: NodeAgentRun; readonly created: boolean } {
    this.assertSessionHistoryMutable(input.sessionId);
    const key = `${input.sessionId}\u0000${input.clientMessageId}`;
    const duplicate = this.messageSubmissions.get(key);
    if (duplicate !== undefined) {
      if (duplicate.kind !== 'run') throw new Error('MESSAGE_ALREADY_QUEUED');
      return { run: this.requireRun(duplicate.id), created: false };
    }
    const session = this.requireSession(input.sessionId);
    if (this.activeSessionRun(session.id) !== undefined) throw new Error('RUN_ALREADY_ACTIVE');
    const now = this.now();
    const run: NodeAgentRun = {
      id: input.runId ?? randomUUID(),
      sessionId: session.id,
      nodeId: this.nodeId(),
      workspaceId: session.workspaceId,
      runner: session.runner,
      status: 'RUNNING',
      recoveryState: 'ACTIVE',
      version: 0,
      clientMessageId: input.clientMessageId,
      ...(input.source === undefined ? {} : { source: input.source }),
      ...(input.suppressNotifications === true ? { suppressNotifications: true } : {}),
      ...(input.initiatedByUserId === undefined
        ? {}
        : { initiatedByUserId: input.initiatedByUserId }),
      createdAt: now,
      startedAt: now,
      completedAt: null,
      updatedAt: now
    };
    const attachments = this.projectMessageAttachments(run.id, input.attachments ?? []);
    const user: NodeConversationItem = {
      id: randomUUID(),
      sessionId: session.id,
      turnId: '',
      runId: run.id,
      parentItemId: null,
      sourceSequence: null,
      revision: 0,
      kind: 'user_message',
      status: 'COMPLETED',
      payload: {
        clientMessageId: input.clientMessageId,
        text: input.content,
        ...(input.source === undefined ? {} : { source: input.source }),
        contexts: [],
        attachments,
        delivery: 'ACCEPTED'
      },
      startedAt: now,
      completedAt: now
    };
    const turn: NodeConversationTurn = {
      ...(input.awaitInitialInputCommit ? { pendingInitialInput: input.clientMessageId } : {}),
      id: randomUUID(),
      sessionId: session.id,
      runId: run.id,
      userItemId: user.id,
      status: 'PREPARING',
      model: session.modelId,
      effort: session.effort,
      access: session.access,
      items: [user],
      startedAt: now,
      completedAt: null
    };
    const fixedTurn = { ...turn, items: [{ ...user, turnId: turn.id }] };
    this.runs.set(run.id, run);
    this.recentUserMessages.set(run.id, input.recentUserMessage ?? input.content);
    this.messageSubmissions.set(key, { kind: 'run', id: run.id });
    this.leases.set(session.id, run.id);
    this.turns.set(session.id, [...(this.turns.get(session.id) ?? []), fixedTurn]);
    this.replaceSession(session.id, { lastActivityAt: now });
    this.emitRunChanged(run, this.requireSession(session.id));
    return { run, created: true };
  }

  createQueueItem(input: {
    readonly queueItemId?: string;
    readonly sessionId: string;
    readonly clientMessageId: string;
    readonly content: string;
    readonly goalInput?: true;
    readonly source?: 'SCHEDULED';
    readonly suppressNotifications?: boolean;
    readonly initiatedByUserId?: number;
    readonly attachments?: readonly NodeMessageAttachmentInput[];
  }): { readonly item: NodeQueueItem; readonly created: boolean } {
    this.assertSessionHistoryMutable(input.sessionId);
    const key = `${input.sessionId}\u0000${input.clientMessageId}`;
    const duplicate = this.messageSubmissions.get(key);
    if (duplicate !== undefined) {
      if (duplicate.kind !== 'queue') throw new Error('MESSAGE_ALREADY_STARTED');
      return { item: this.requireQueueItem(duplicate.id), created: false };
    }
    const session = this.requireSession(input.sessionId);
    const active = this.activeSessionRun(session.id);
    const queuedOwner = (this.queuedItems.get(session.id) ?? [])
      .map((itemId) => this.queueItems.get(itemId)?.initiatedByUserId)
      .find((userId) => userId !== undefined);
    const expectedOwner = active?.initiatedByUserId ?? queuedOwner;
    if (
      input.source !== 'SCHEDULED' &&
      expectedOwner !== undefined &&
      input.initiatedByUserId !== expectedOwner
    )
      throw new Error('RUN_OWNED_BY_ANOTHER_USER');
    const now = this.now();
    const item: NodeQueueItem = {
      id: input.queueItemId ?? randomUUID(),
      sessionId: session.id,
      workspaceId: session.workspaceId,
      runner: session.runner,
      clientMessageId: input.clientMessageId,
      content: input.content,
      ...(input.source === undefined ? {} : { source: input.source }),
      ...(input.goalInput === true ? { goalInput: true as const } : {}),
      ...(input.suppressNotifications === true ? { suppressNotifications: true } : {}),
      attachments: input.attachments ?? [],
      ...(input.initiatedByUserId === undefined
        ? {}
        : { initiatedByUserId: input.initiatedByUserId }),
      createdAt: now
    };
    this.queueItems.set(item.id, item);
    this.messageSubmissions.set(key, { kind: 'queue', id: item.id });
    this.queuedItems.set(session.id, [...(this.queuedItems.get(session.id) ?? []), item.id]);
    this.bumpQueueVersion(session.id);
    return { item, created: true };
  }

  sessionQueue(sessionId: string): {
    readonly version: number;
    readonly paused: boolean;
    readonly itemIds: readonly string[];
  } {
    return {
      version: this.queueVersions.get(sessionId) ?? 0,
      paused: this.queueControl.get(sessionId)?.paused ?? false,
      itemIds: this.queuedItems.get(sessionId) ?? []
    };
  }

  getQueueItem(id: string): NodeQueueItem | undefined {
    return this.queueItems.get(id);
  }
  reserveQueueItem(itemId: string): () => void {
    this.requireQueueItem(itemId);
    this.assertQueueItemMutable(itemId);
    this.receivingQueueItems.add(itemId);
    return () => {
      this.receivingQueueItems.delete(itemId);
    };
  }
  private assertQueueItemMutable(itemId: string): void {
    if (this.receivingQueueItems.has(itemId)) throw new Error('QUEUE_ITEM_RECEIVING');
  }
  consumeSteeredQueueItem(itemId: string, runId: string): void {
    const item = this.requireQueueItem(itemId);
    const activeRun = this.getRun(runId);
    const run = activeRun ?? this.terminalRunIds.get(runId);
    if (!run || run.sessionId !== item.sessionId || !this.receivingQueueItems.has(itemId))
      throw new Error('QUEUE_ITEM_INVALID');
    this.queuedItems.set(
      item.sessionId,
      (this.queuedItems.get(item.sessionId) ?? []).filter((id) => id !== itemId)
    );
    this.queueItems.delete(itemId);
    this.bumpQueueVersion(item.sessionId);
    const key = `${item.sessionId}\u0000${item.clientMessageId}`;
    if (activeRun !== undefined) {
      this.messageSubmissions.set(key, { kind: 'run', id: run.id });
      this.recentUserMessages.set(run.id, item.content);
    } else {
      this.messageSubmissions.delete(key);
      this.rememberTerminalMessageSubmission(key, run.id);
    }
  }

  private rememberTerminalMessageSubmission(key: string, runId: string): void {
    this.terminalMessageSubmissions.set(key, runId);
    if (this.terminalMessageSubmissions.size > 1_024)
      this.terminalMessageSubmissions.delete(
        this.terminalMessageSubmissions.keys().next().value as string
      );
  }

  claimNextQueueItem(
    sessionId: string,
    content?: string
  ): { readonly item: NodeQueueItem; readonly turn: NodeConversationTurn } | undefined {
    if (this.queueControl.get(sessionId)?.paused) return undefined;
    const active = this.activeSessionRun(sessionId);
    if (active === undefined) return undefined;
    const queue = this.queuedItems.get(sessionId) ?? [];
    const itemId = queue[0];
    if (itemId === undefined) return undefined;
    if (this.receivingQueueItems.has(itemId)) return undefined;
    const item = this.requireQueueItem(itemId);
    const run = {
      ...active,
      ...(active.initiatedByUserId === undefined && item.initiatedByUserId !== undefined
        ? { initiatedByUserId: item.initiatedByUserId }
        : {}),
      suppressNotifications: item.suppressNotifications === true
    };
    this.runs.set(run.id, run);
    this.queuedItems.set(sessionId, queue.slice(1));
    this.bumpQueueVersion(sessionId);
    this.queueItems.delete(itemId);
    this.messageSubmissions.set(`${item.sessionId}\u0000${item.clientMessageId}`, {
      kind: 'run',
      id: run.id
    });
    const turn = this.createTurn(
      run,
      item.clientMessageId,
      content ?? item.content,
      item.attachments
    );
    this.recentUserMessages.set(run.id, item.content);
    this.emitRunChanged(run, this.requireSession(sessionId));
    return { item, turn };
  }

  startRunFromQueueItem(
    itemId: string,
    content?: string
  ): {
    readonly run: NodeAgentRun;
    readonly turn: NodeConversationTurn;
  } {
    const item = this.requireQueueItem(itemId);
    this.assertSessionHistoryMutable(item.sessionId);
    if (this.activeSessionRun(item.sessionId) !== undefined) throw new Error('RUN_ALREADY_ACTIVE');
    const queue = this.queuedItems.get(item.sessionId) ?? [];
    if (queue[0] !== itemId) throw new Error('QUEUE_ITEM_INVALID');
    this.queuedItems.set(item.sessionId, queue.slice(1));
    this.queueItems.delete(itemId);
    this.messageSubmissions.delete(`${item.sessionId}\u0000${item.clientMessageId}`);
    this.bumpQueueVersion(item.sessionId);
    const created = this.createMessageRun({
      sessionId: item.sessionId,
      clientMessageId: item.clientMessageId,
      content: content ?? item.content,
      recentUserMessage: item.content,
      ...(item.source === undefined ? {} : { source: item.source }),
      ...(item.suppressNotifications === true ? { suppressNotifications: true } : {}),
      ...(item.attachments.length === 0 ? {} : { attachments: item.attachments }),
      ...(item.initiatedByUserId === undefined ? {} : { initiatedByUserId: item.initiatedByUserId })
    });
    const turn = this.currentTurnForRun(created.run.id);
    if (turn === undefined) throw new Error('RUN_TURN_NOT_FOUND');
    return { run: created.run, turn };
  }

  pauseSessionQueue(sessionId: string): void {
    const version = this.bumpQueueVersion(sessionId, false);
    this.queueControl.set(sessionId, { paused: true, version });
  }

  sessionQueuePauseVersion(sessionId: string): number | undefined {
    const control = this.queueControl.get(sessionId);
    return control?.paused ? control.version : undefined;
  }

  sessionQueueControlVersion(sessionId: string): number | undefined {
    return this.queueControl.get(sessionId)?.version;
  }

  resumeSessionQueue(sessionId: string): void {
    if (!this.queueControl.get(sessionId)?.paused) return;
    const version = this.bumpQueueVersion(sessionId, false);
    this.queueControl.set(sessionId, { paused: false, version });
  }

  reorderSessionQueue(
    sessionId: string,
    expectedVersion: number,
    itemIds: readonly string[]
  ): void {
    const current = this.queuedItems.get(sessionId) ?? [];
    for (const id of current) this.assertQueueItemMutable(id);
    if (
      !Number.isInteger(expectedVersion) ||
      expectedVersion < (this.queueOrderVersions.get(sessionId) ?? 0) ||
      expectedVersion > this.sessionQueue(sessionId).version ||
      current.length !== itemIds.length ||
      new Set(current).size !== current.length ||
      current.some((itemId) => !itemIds.includes(itemId))
    )
      throw new Error('QUEUE_VERSION_CONFLICT');
    if (itemIds.some((itemId) => this.queueItems.get(itemId)?.sessionId !== sessionId))
      throw new Error('QUEUE_ITEM_INVALID');
    this.queuedItems.set(sessionId, [...itemIds]);
    this.bumpQueueVersion(
      sessionId,
      current.some((itemId, index) => itemIds[index] !== itemId)
    );
  }

  prioritizeQueueItem(itemId: string): NodeQueueItem {
    this.assertQueueItemMutable(itemId);
    const item = this.requireQueueItem(itemId);
    const queue = this.queuedItems.get(item.sessionId) ?? [];
    if (!queue.includes(itemId)) throw new Error('QUEUE_ITEM_INVALID');
    this.queuedItems.set(item.sessionId, [
      itemId,
      ...queue.filter((candidate) => candidate !== itemId)
    ]);
    this.bumpQueueVersion(item.sessionId, queue[0] !== itemId);
    return item;
  }

  updateQueueItem(itemId: string, content: string): NodeQueueItem {
    this.assertQueueItemMutable(itemId);
    const item = this.requireQueueItem(itemId);
    if (!(this.queuedItems.get(item.sessionId) ?? []).includes(itemId))
      throw new Error('QUEUE_ITEM_INVALID');
    const next = { ...item, content };
    this.queueItems.set(itemId, next);
    this.bumpQueueVersion(item.sessionId, false);
    return next;
  }

  updateQueueItemAttachments(
    itemId: string,
    attachments: readonly NodeMessageAttachmentInput[],
    content?: string
  ): NodeQueueItem {
    this.assertQueueItemMutable(itemId);
    const item = this.requireQueueItem(itemId);
    const next = { ...item, attachments, ...(content === undefined ? {} : { content }) };
    this.queueItems.set(itemId, next);
    if (content !== undefined && content !== item.content)
      this.bumpQueueVersion(item.sessionId, false);
    return next;
  }

  deleteQueueItem(itemId: string): void {
    this.assertQueueItemMutable(itemId);
    const item = this.requireQueueItem(itemId);
    const queue = this.queuedItems.get(item.sessionId) ?? [];
    if (!queue.includes(itemId)) throw new Error('QUEUE_ITEM_INVALID');
    this.queuedItems.set(
      item.sessionId,
      queue.filter((candidate) => candidate !== itemId)
    );
    this.bumpQueueVersion(item.sessionId);
    this.queueItems.delete(itemId);
    for (const [key, candidate] of this.messageSubmissions)
      if (candidate.kind === 'queue' && candidate.id === itemId)
        this.messageSubmissions.delete(key);
  }

  currentRunMessageText(runId: string): string {
    const run = this.requireRun(runId);
    const turn = (this.turns.get(run.sessionId) ?? []).findLast(
      (candidate) => candidate.runId === runId
    );
    const item = turn?.items.find((candidate) => candidate.id === turn.userItemId);
    return isRecord(item?.payload) && typeof item.payload.text === 'string'
      ? item.payload.text
      : '';
  }

  updatePreparingTurnMessage(
    runId: string,
    content: string,
    attachments: readonly NodeMessageAttachmentInput[]
  ): void {
    const projected = this.projectMessageAttachments(runId, attachments);
    this.updateCurrentTurnForRun(runId, (turn) => ({
      ...turn,
      items: turn.items.map((item) =>
        item.id === turn.userItemId && isRecord(item.payload)
          ? { ...item, payload: { ...item.payload, text: content, attachments: projected } }
          : item
      )
    }));
  }

  getRun(id: string): NodeAgentRun | undefined {
    const canonical = this.executions.get(id)?.runId ?? id;
    return this.runs.get(canonical);
  }

  /** Read a retained Run without making terminal entries available to control operations. */
  getWorkspaceRun(id: string, workspaceId: string): NodeAgentRun | undefined {
    const run = this.runs.get(id) ?? this.terminalRunIds.get(id);
    return run?.workspaceId === workspaceId ? run : undefined;
  }

  /** Resolves signed MCP scope against live execution ownership, never a token registry. */
  resolveMcpExecution(scope: {
    readonly executionId: string;
    readonly sessionId: string;
    readonly workspaceId?: string | undefined;
    readonly userId?: number | undefined;
  }): NodeAgentRun | undefined {
    const execution = this.executions.get(scope.executionId);
    const run = execution === undefined ? undefined : this.runs.get(execution.runId);
    const session = this.getAgentSession(scope.sessionId);
    if (
      execution === undefined ||
      execution.mcpRevoked === true ||
      terminalExecution(execution.status) ||
      this.isExecutionInterruptRequested(execution.id) ||
      run === undefined ||
      run.status !== 'RUNNING' ||
      this.currentExecutionId(run.id) !== execution.id ||
      session === undefined ||
      session.id !== run.sessionId ||
      (scope.workspaceId !== undefined && scope.workspaceId !== run.workspaceId) ||
      (scope.userId !== undefined && scope.userId !== run.initiatedByUserId)
    )
      return undefined;
    return run;
  }

  revokeExecutionMcps(executionId: string): void {
    const execution = this.executions.get(executionId);
    if (execution !== undefined)
      this.executions.set(executionId, { ...execution, mcpRevoked: true });
  }
  /** Only the current execution may replace an active Run's ephemeral metrics. */
  updateRunPerformance(id: string, performance: RunPerformance): boolean {
    const run = this.performanceRun(id);
    if (run === undefined || performance.runId !== run.id) return false;
    const state = this.runPerformance.get(run.id) ?? {};
    // Another Execution starting within the Run must not restart its first-response wait.
    if (
      performance.lastVisibleResponseAt === null &&
      state.value?.lastVisibleResponseAt !== undefined
    )
      return false;
    state.value = {
      ...state.value,
      runId: performance.runId,
      ...(performance.lastVisibleResponseAt === undefined
        ? {}
        : { lastVisibleResponseAt: performance.lastVisibleResponseAt }),
      ...(performance.latencyMs === undefined ? {} : { latencyMs: performance.latencyMs }),
      ...(performance.tokensPerSecond === undefined
        ? {}
        : { tokensPerSecond: performance.tokensPerSecond }),
      ...(performance.usage === undefined ? {} : { usage: { ...performance.usage } })
    };
    this.runPerformance.set(run.id, state);
    return true;
  }

  /** Revision/order markers share the transient metrics' Run and execution lifetime. */
  updateRunRequestUsage(
    id: string,
    request: { readonly requestId: string; readonly revision: number },
    usage: RunPerformance['usage']
  ): boolean {
    const run = this.performanceRun(id);
    if (run === undefined) return false;
    const state = this.runPerformance.get(run.id) ?? {};
    const executionId = this.currentExecutionId(run.id) ?? run.id;
    if (state.requests?.executionId !== executionId)
      state.requests = { executionId, entries: new Map(), usageOrder: -1 };
    this.runPerformance.set(run.id, state);
    const requests = state.requests;
    let entry = requests.entries.get(request.requestId);
    if (entry !== undefined && request.revision <= entry.revision) return false;
    if (entry === undefined) {
      entry = { order: requests.entries.size, revision: request.revision };
      requests.entries.set(request.requestId, entry);
    } else entry.revision = request.revision;
    if (usage === undefined || entry.order < requests.usageOrder) return false;
    requests.usageOrder = entry.order;
    return this.updateRunPerformance(id, { runId: run.id, usage });
  }

  private performanceRun(id: string): NodeAgentRun | undefined {
    const run = this.getRun(id);
    return run === undefined ||
      terminal(run.status) ||
      (id !== run.id && this.currentExecutionId(run.id) !== id)
      ? undefined
      : run;
  }

  sessionPerformance(sessionId: string): RunPerformance | undefined {
    const run = this.activeSessionRun(sessionId);
    const performance = run === undefined ? undefined : this.runPerformance.get(run.id)?.value;
    return performance === undefined ? undefined : structuredClone(performance);
  }
  findMessageRun(sessionId: string, clientMessageId: string): NodeAgentRun | undefined {
    const submission = this.messageSubmissions.get(`${sessionId}\u0000${clientMessageId}`);
    return submission?.kind === 'run' ? this.runs.get(submission.id) : undefined;
  }
  findMessageSubmission(
    sessionId: string,
    clientMessageId: string
  ):
    | { readonly kind: 'run'; readonly run: NodeAgentRun }
    | {
        readonly kind: 'queue';
        readonly item: NodeQueueItem;
        readonly run: NodeAgentRun | undefined;
      }
    | undefined {
    const key = `${sessionId}\u0000${clientMessageId}`;
    const submission = this.messageSubmissions.get(key);
    if (submission === undefined) {
      const runId = this.terminalMessageSubmissions.get(key);
      const run = runId === undefined ? undefined : this.terminalRunIds.get(runId);
      return run === undefined ? undefined : { kind: 'run', run };
    }
    if (submission.kind === 'run') return { kind: 'run', run: this.requireRun(submission.id) };
    const item = this.requireQueueItem(submission.id);
    const run = this.activeSessionRun(sessionId);
    return { kind: 'queue', item, run };
  }
  messagePreparationFailure(sessionId: string, clientMessageId: string): string | undefined {
    return this.failedMessageSubmissions.get(`${sessionId}\u0000${clientMessageId}`);
  }
  recordMessagePreparationFailure(submissionId: string, code: string): void {
    const entry = [...this.messageSubmissions].find(
      ([, submission]) => submission.id === submissionId
    );
    if (entry === undefined) return;
    this.failedMessageSubmissions.set(entry[0], code);
    if (this.failedMessageSubmissions.size > 1_024)
      this.failedMessageSubmissions.delete(
        this.failedMessageSubmissions.keys().next().value as string
      );
  }
  listRunsForSession(
    sessionId: string,
    options: { readonly includeTerminal?: boolean } = {}
  ): readonly NodeAgentRun[] {
    const workspaceId = this.getAgentSession(sessionId)?.workspaceId;
    return [
      ...this.runs.values(),
      ...(options.includeTerminal === true ? this.terminalRunIds.values() : [])
    ]
      .filter(
        (run): run is NodeAgentRun =>
          run !== undefined &&
          run.sessionId === sessionId &&
          (options.includeTerminal !== true || run.workspaceId === workspaceId)
      )
      .sort((a, b) => b.createdAt - a.createdAt);
  }
  transitionRun(id: string, next: AgentRunStatus): NodeAgentRun {
    const runId = this.executions.get(id)?.runId ?? id;
    const current = this.requireRun(runId);
    if (!transitionAllowed(current.status, next)) throw new Error('RUN_STATE_INVALID');
    const now = this.now();
    const value = {
      ...current,
      status: next,
      ...(next === 'INTERRUPTED' && current.status === 'CANCELLING'
        ? { interruptionReason: 'USER_STOP' as const }
        : {}),
      version: current.version + 1,
      completedAt: terminal(next) ? now : current.completedAt,
      updatedAt: now
    };
    this.runs.set(runId, value);
    if (terminal(next)) this.runPerformance.delete(runId);
    this.emitRunChanged(value, this.requireSession(value.sessionId));
    if (terminal(next) && this.leases.get(value.sessionId) === value.id)
      this.leases.delete(value.sessionId);
    // Cancellation belongs to the Run; the Turn keeps its phase until settlement.
    if (next === 'CANCELLING') return value;
    this.updateCurrentTurnForRun(value.id, (turn) => ({
      ...turn,
      status: next,
      completedAt: terminal(next) ? this.now() : turn.completedAt,
      items: terminal(next)
        ? turn.items.map((item) =>
            activeConversationItem(item.status)
              ? {
                  ...item,
                  status: completedStatusForRun(next),
                  completedAt: this.now(),
                  updatedAt: now
                }
              : item
          )
        : turn.items
    }));
    return value;
  }
  acceptExecutionTerminal(input: {
    readonly runId: string;
    readonly sequence: number;
    readonly eventType: string;
    readonly payload: unknown;
    readonly status: AgentRunStatus;
    readonly pauseQueue: boolean;
  }): {
    readonly recorded: RuntimeRunEvent | undefined;
    readonly current: boolean;
    readonly interrupted: boolean;
  } {
    const run = this.getRun(input.runId);
    if (run === undefined) return { recorded: undefined, current: false, interrupted: false };
    const currentId = this.currentExecutionId(run.id);
    const current =
      currentId === input.runId || (currentId === undefined && input.runId === run.id);
    const recorded = this.appendRunEvent(input);
    if (recorded === undefined) return { recorded, current, interrupted: false };
    if (current && input.pauseQueue) this.pauseSessionQueue(run.sessionId);
    this.activeExecutions.delete(input.runId);
    const interrupted = this.interruptedExecutions.delete(input.runId);
    return { recorded, current, interrupted: current && interrupted };
  }

  appendRunEvent(input: {
    readonly runId: string;
    readonly sequence: number;
    readonly eventType: string;
    readonly payload: unknown;
    readonly status?: AgentRunStatus;
  }): RuntimeRunEvent | undefined {
    const execution = this.executions.get(input.runId);
    const runId = execution?.runId ?? input.runId;
    const run = this.requireRun(runId);
    const priorSequence = this.runSequences.get(runId) ?? 0;
    if (input.sequence <= priorSequence) return undefined;
    if (input.sequence > priorSequence + 1) throw new Error('EVENT_SEQUENCE_GAP');
    if (
      input.eventType === 'approval.withdrawn' &&
      (!isRecord(input.payload) ||
        typeof input.payload.approvalId !== 'string' ||
        !this.approvalState.withdrawApproval(input.runId, input.payload.approvalId))
    )
      return undefined;
    const value: RuntimeRunEvent = {
      runId,
      sequence: input.sequence,
      eventType: input.eventType,
      payload: input.payload,
      ...(input.status === undefined ? {} : { status: input.status }),
      createdAt: this.now()
    };
    this.runSequences.set(runId, input.sequence);
    if (execution !== undefined && input.status !== undefined) {
      const executionStatus = executionStatusForRun(input.status);
      this.executions.set(input.runId, {
        ...execution,
        status: executionStatus,
        completedAt: terminal(input.status) ? value.createdAt : execution.completedAt
      });
    }
    // Runner startup can arrive after a user stop; keep the Run cancelling.
    if (input.status !== undefined && !terminal(input.status) && run.status !== 'CANCELLING')
      this.transitionRun(runId, input.status);
    this.projectEvent(value, execution?.turnId);
    if (input.status !== undefined && terminal(input.status) && execution !== undefined)
      this.completeTurn(execution.turnId, input.status, value.createdAt);
    if (
      input.eventType === 'approval.expired' ||
      (execution !== undefined && input.status !== undefined && terminal(input.status)) ||
      (input.eventType === 'conversation.item' &&
        isRecord(input.payload) &&
        input.payload.kind === 'user_input_request')
    )
      this.emitRunAttentionChanged(runId);
    return value;
  }

  currentExecutionId(runId: string): string | undefined {
    const turn = this.currentTurnForRun(runId);
    if (turn === undefined) return undefined;
    for (const [executionId, execution] of this.executions)
      if (
        execution.runId === runId &&
        execution.turnId === turn.id &&
        !terminalExecution(execution.status)
      )
        return executionId;
    return undefined;
  }

  /** Read the identity and status of one Execution without following a later turn. */
  executionSnapshot(executionId: string):
    | {
        readonly executionId: string;
        readonly runId: string;
        readonly sessionId: string;
        readonly status: string;
      }
    | undefined {
    const execution = this.executions.get(executionId);
    if (execution !== undefined) {
      const run = this.getRun(execution.runId);
      return run === undefined
        ? undefined
        : {
            executionId,
            runId: run.id,
            sessionId: run.sessionId,
            status: execution.status === 'STARTING' ? 'RUNNING' : execution.status
          };
    }
    const retained = this.retainedExecutionTurns.get(executionId);
    if (retained === undefined) return undefined;
    const turn = this.turns.get(retained.sessionId)?.find((value) => value.id === retained.turnId);
    return turn?.runId == null
      ? undefined
      : {
          executionId,
          runId: turn.runId,
          sessionId: retained.sessionId,
          status: turn.status
        };
  }

  latestRunExecution(runId: string): ReturnType<NodeRuntimeState['executionSnapshot']> {
    const turn = this.conversationTurnForRun(runId);
    if (turn === undefined) return undefined;
    for (const execution of this.executions.values())
      if (execution.runId === runId && execution.turnId === turn.id)
        return this.executionSnapshot(execution.id);
    for (const [executionId, retained] of this.retainedExecutionTurns)
      if (retained.sessionId === turn.sessionId && retained.turnId === turn.id)
        return this.executionSnapshot(executionId);
    return undefined;
  }

  /** Resolve the current or most recent retained Execution of a Session. */
  latestSessionExecution(sessionId: string): ReturnType<NodeRuntimeState['executionSnapshot']> {
    const active = this.activeSessionRun(sessionId);
    if (active !== undefined) return this.latestRunExecution(active.id);
    const turns = this.turns.get(sessionId) ?? [];
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const turn = turns[index]!;
      const live = [...this.executions.values()].find((value) => value.turnId === turn.id);
      if (live !== undefined) return this.executionSnapshot(live.id);
      for (const [executionId, retained] of this.retainedExecutionTurns) {
        if (retained.sessionId === sessionId && retained.turnId === turn.id)
          return this.executionSnapshot(executionId);
      }
    }
    return undefined;
  }

  createExecution(runId: string): NodeRunnerExecution {
    const canonicalRunId = this.canonicalRunId(runId);
    const turn = this.currentTurnForRun(canonicalRunId);
    if (turn === undefined || turn.status !== 'PREPARING') throw new Error('RUN_TURN_NOT_READY');
    const existing = [...this.executions.values()].find(
      (execution) => execution.runId === canonicalRunId && execution.turnId === turn.id
    );
    if (existing !== undefined) return existing;
    const now = this.now();
    const execution: NodeRunnerExecution = {
      id: randomUUID(),
      runId: canonicalRunId,
      turnId: turn.id,
      status: 'STARTING',
      startedAt: now,
      completedAt: null
    };
    this.executions.set(execution.id, execution);
    this.updateCurrentTurnForRun(canonicalRunId, (current) => ({
      ...current,
      items: current.items.map((item) =>
        item.id === current.userItemId &&
        isRecord(item.payload) &&
        Array.isArray(item.payload.attachments)
          ? {
              ...item,
              payload: {
                ...item.payload,
                attachments: item.payload.attachments.map((attachment) =>
                  isRecord(attachment) && typeof attachment.imageIndex === 'number'
                    ? { ...attachment, runId: execution.id }
                    : attachment
                )
              }
            }
          : item
      )
    }));
    return execution;
  }

  canonicalRunId(id: string): string {
    return this.executions.get(id)?.runId ?? id;
  }

  finishRun(runId: string, status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED'): NodeAgentRun {
    return this.transitionRun(this.canonicalRunId(runId), status);
  }
  listConversationTurns(input: {
    readonly sessionId: string;
    readonly cursor?: string;
    readonly limit?: number;
  }): ConversationPage & { readonly historyComplete: boolean } {
    this.requireSession(input.sessionId);
    // A managed Turn keeps the user's acceptance time as its stable timeline
    // position. Runner start/completion timestamps must not move it behind a
    // message that was accepted later. Native Turns without a user timestamp
    // fall back to their own lifecycle time.
    const all = (this.turns.get(input.sessionId) ?? [])
      .map(visibleConversationTurn)
      .filter((turn) => turn !== undefined)
      .map((turn, index) => ({ turn, index }))
      .sort((a, b) => {
        const timestamp = (value: NodeConversationTurn) =>
          value.items.find((item) => item.id === value.userItemId)?.startedAt ??
          value.startedAt ??
          value.completedAt ??
          0;
        return timestamp(a.turn) - timestamp(b.turn) || a.index - b.index;
      })
      .map(({ turn }) => turn);
    const end =
      input.cursor === undefined ? all.length : decodeCursor(input.cursor, input.sessionId);
    const limit = Math.min(Math.max(input.limit ?? 30, 1), 500);
    const start = Math.max(0, end - limit);
    const slice = all.slice(start, end);
    return {
      turns: slice,
      historyComplete: this.completeHistorySessions.has(input.sessionId),
      nextCursor: start > 0 ? encodeCursor(input.sessionId, start) : null
    };
  }

  confirmInitialInput(runId: string, rewindBefore?: string): boolean {
    const turn = this.currentTurnForRun(runId);
    if (!turn) return false;
    // Queued turns are already visible and have no pending HTTP receipt. Publish their
    // native boundary as an item revision when the SDK confirms the write.
    if (turn.pendingInitialInput === undefined) {
      if (!rewindBefore || !turn.userItemId) return false;
      const input = turn.items.find((item) => item.id === turn.userItemId);
      if (!input || !isRecord(input.payload) || input.payload.rewindBefore !== undefined)
        return false;
    }
    this.updateCurrentTurnForRun(runId, ({ pendingInitialInput: _pending, ...confirmed }) =>
      rewindBefore === undefined
        ? confirmed
        : {
            ...confirmed,
            items: confirmed.items.map((item) =>
              item.id === confirmed.userItemId && isRecord(item.payload)
                ? {
                    ...item,
                    revision: item.revision + 1,
                    payload: { ...item.payload, rewindBefore }
                  }
                : item
            )
          }
    );
    return true;
  }

  conversationTurnForRun(runId: string): NodeConversationTurn | undefined {
    const canonicalRunId = this.canonicalRunId(runId);
    const run = this.runs.get(canonicalRunId);
    if (run !== undefined)
      return (this.turns.get(run.sessionId) ?? []).findLast(
        (turn) => turn.runId === canonicalRunId
      );
    // Terminal Run cleanup may retain Turns after removing the Run.
    for (const turns of this.turns.values()) {
      const turn = turns.findLast((candidate) => candidate.runId === canonicalRunId);
      if (turn !== undefined) return turn;
    }
    return undefined;
  }

  conversationTurnForExecution(executionId: string): NodeConversationTurn | undefined {
    const execution = this.executions.get(executionId);
    const reference =
      execution === undefined
        ? this.retainedExecutionTurns.get(executionId)
        : {
            sessionId: this.requireRun(execution.runId).sessionId,
            turnId: execution.turnId
          };
    if (reference === undefined) return undefined;
    return (this.turns.get(reference.sessionId) ?? []).find((turn) => turn.id === reference.turnId);
  }

  /** Correct only an existing Item, never reopen its Run or count it as new execution progress. */
  settleEarlierItem(
    executionId: string,
    sourceExecutionId: string,
    result: { itemId: string; kind: string; status: string; payload: unknown }
  ): { turn: NodeConversationTurn; correctedItemId: string } | undefined {
    const turn = this.conversationTurnForExecution(sourceExecutionId);
    if (!turn || turn.runId === null || turn.sessionId !== this.getRun(executionId)?.sessionId)
      return undefined;
    const id = runConversationItemId(turn.runId, result.itemId, result.kind);
    const existing = turn.items.find((item) => item.id === id && item.kind === result.kind);
    if (!existing) return undefined;
    const now = this.now();
    const updated = {
      ...existing,
      status: result.status,
      payload: result.payload,
      revision: existing.revision + 1,
      completedAt: now,
      updatedAt: now
    };
    const corrected = {
      ...turn,
      items: turn.items.map((item) => (item === existing ? updated : item))
    };
    this.turns.set(
      turn.sessionId,
      this.turns.get(turn.sessionId)!.map((value) => (value === turn ? corrected : value))
    );
    return { turn: corrected, correctedItemId: id };
  }

  /** Drop only the settled provisional input; report whether a public item was removed. */
  discardUncommittedInput(executionId: string, clientMessageId: string): boolean {
    const turn =
      this.conversationTurnForExecution(executionId) ?? this.conversationTurnForRun(executionId);
    if (turn?.status !== 'CANCELLED' && turn?.status !== 'INTERRUPTED') return false;
    const user = turn.items.find((item) => item.id === turn.userItemId);
    if (
      user?.kind !== 'user_message' ||
      !isRecord(user.payload) ||
      user.payload.clientMessageId !== clientMessageId
    )
      return false;
    const items = turn.items.filter((item) => item.id !== user.id);
    const turns = (this.turns.get(turn.sessionId) ?? []).flatMap((candidate) =>
      candidate.id !== turn.id
        ? [candidate]
        : items.length > 0
          ? [{ ...turn, userItemId: null, items }]
          : []
    );
    this.turns.set(turn.sessionId, turns);
    this.pruneRetainedExecutionTurns(turn.sessionId, new Set(turns.map(({ id }) => id)));
    return turn.pendingInitialInput === undefined;
  }
  listConversationItems(input: {
    readonly sessionId: string;
    readonly cursor?: string;
    readonly limit?: number;
  }): ConversationItemPage {
    const turns = this.listConversationTurns(input).turns;
    return { items: turns.flatMap((turn) => turn.items), nextCursor: null };
  }

  conversationTail(sessionId: string): readonly NodeConversationTurn[] {
    return this.turns.get(this.resolvePromotedSessionId(sessionId)) ?? [];
  }

  recordCommandExecution(input: {
    readonly sessionId: string;
    readonly command: string;
    readonly cwd: string;
    readonly outputPreview: string;
    readonly failed?: boolean;
  }): NodeConversationTurn {
    const session = this.requireSession(input.sessionId);
    const now = this.now();
    const item: NodeConversationItem = {
      id: randomUUID(),
      sessionId: input.sessionId,
      turnId: '',
      runId: null,
      parentItemId: null,
      sourceSequence: null,
      revision: 1,
      kind: 'command_execution',
      status: input.failed ? 'FAILED' : 'COMPLETED',
      payload: {
        command: input.command,
        cwd: input.cwd,
        outputPreview: input.outputPreview.slice(0, 10_000),
        exitCode: input.failed ? 1 : 0,
        durationMs: 0,
        truncated: false
      },
      startedAt: now,
      completedAt: now
    };
    const turn: NodeConversationTurn = {
      id: randomUUID(),
      sessionId: input.sessionId,
      runId: null,
      userItemId: null,
      status: input.failed ? 'FAILED' : 'SUCCEEDED',
      model: session.modelId,
      effort: session.effort,
      access: session.access,
      items: [],
      startedAt: now,
      completedAt: now
    };
    const completedItem = { ...item, turnId: turn.id };
    const completedTurn = { ...turn, items: [completedItem] };
    this.turns.set(input.sessionId, [...(this.turns.get(input.sessionId) ?? []), completedTurn]);
    this.replaceSession(session.id, { lastActivityAt: now });
    return completedTurn;
  }

  createApproval(input: {
    readonly runId: string;
    readonly approvalId: string;
    readonly payload: unknown;
    readonly expiresAt: number;
  }): NodeApproval {
    return this.approvalState.createApproval(input);
  }
  getApproval(id: string): NodeApproval | undefined {
    return this.approvalState.getApproval(id);
  }
  listApprovals(runId: string): readonly NodeApproval[] {
    return this.approvalState.listApprovals(runId);
  }
  expireApproval(id: string): NodeApproval {
    return this.approvalState.expireApproval(id);
  }
  decideApproval(id: string, decision: 'APPROVED' | 'REJECTED'): NodeApproval {
    return this.approvalState.decideApproval(id, decision);
  }
  expireDueApprovals(): readonly NodeApproval[] {
    return this.approvalState.expireDueApprovals();
  }
  listNonterminalRuns(): readonly NodeAgentRun[] {
    return [...this.runs.values()].filter((run) => !terminal(run.status));
  }
  lastRunSequence(id: string): number {
    return this.runSequences.get(id) ?? 0;
  }
  removeTerminalRun(runId: string): void {
    const run = this.requireRun(runId);
    if (!terminal(run.status)) throw new Error('RUN_ACTIVE');
    this.terminalRunIds.set(runId, run);
    if (this.terminalRunIds.size > 1_024) {
      const oldest = this.terminalRunIds.keys().next().value as string;
      this.terminalRunIds.delete(oldest);
      for (const [key, id] of this.terminalMessageSubmissions)
        if (id === oldest) this.terminalMessageSubmissions.delete(key);
    }
    const executionIds = new Set(
      [...this.executions.values()]
        .filter((execution) => execution.runId === runId)
        .map((execution) => execution.id)
    );
    const turns = (this.turns.get(run.sessionId) ?? []).filter((turn) => {
      const hasVisibleError = turn.items.some((item) => item.kind === 'error');
      if (turn.runId === runId)
        return run.status === 'SUCCEEDED' || run.status === 'INTERRUPTED' || hasVisibleError;
      const isTransientErrorTurn =
        hasVisibleError && turn.status !== 'SUCCEEDED' && turn.status !== 'INTERRUPTED';
      return run.status !== 'SUCCEEDED' || !isTransientErrorTurn;
    });
    const completed = turns.filter((turn) => terminalTurn(turn.status));
    const retainedCompleted = new Set(
      completed.slice(-NodeRuntimeState.MAX_COMPLETED_TURNS_PER_SESSION).map((turn) => turn.id)
    );
    const retainedTurns = turns.filter(
      (turn) => !terminalTurn(turn.status) || retainedCompleted.has(turn.id)
    );
    const retainedTurnIds = new Set(retainedTurns.map((turn) => turn.id));
    if (retainedTurns.length < (this.turns.get(run.sessionId)?.length ?? 0))
      this.completeHistorySessions.delete(run.sessionId);
    this.turns.set(run.sessionId, retainedTurns);
    for (const [executionId, execution] of this.executions) {
      if (execution.runId !== runId) continue;
      this.executions.delete(executionId);
      if (retainedTurnIds.has(execution.turnId))
        this.retainedExecutionTurns.set(executionId, {
          sessionId: run.sessionId,
          turnId: execution.turnId
        });
    }
    this.pruneRetainedExecutionTurns(run.sessionId, retainedTurnIds);
    this.runs.delete(runId);
    this.runPerformance.delete(runId);
    this.recentUserMessages.delete(runId);
    this.runSequences.delete(runId);
    for (const [key, candidate] of this.messageSubmissions)
      if (candidate.kind === 'run' && candidate.id === runId) {
        this.messageSubmissions.delete(key);
        this.rememberTerminalMessageSubmission(key, runId);
      }
    this.approvalState.removeRun(runId, executionIds);
  }
  private clearTerminalMessageSubmissions(sessionId: string): void {
    for (const key of this.terminalMessageSubmissions.keys())
      if (key.startsWith(`${sessionId}\u0000`)) this.terminalMessageSubmissions.delete(key);
  }
  hasActiveWorkspaceLease(workspaceId: string): boolean {
    return [...this.leases.values()]
      .map((runId) => this.runs.get(runId))
      .some((run) => run?.workspaceId === workspaceId);
  }
  /** Removes a terminal Session's process-local projection after its native history is deleted. */
  removeAgentSession(sessionId: string): void {
    this.requireSession(sessionId);
    const runs = this.listRunsForSession(sessionId);
    if (runs.some((run) => !terminal(run.status))) throw new Error('SESSION_ACTIVE');
    const runIds = new Set(runs.map((run) => run.id));
    const executionIds = new Set(
      [...this.executions.values()]
        .filter((execution) => runIds.has(execution.runId))
        .map((execution) => execution.id)
    );
    this.sessions.delete(sessionId);
    this.clearTerminalMessageSubmissions(sessionId);
    this.completeHistorySessions.delete(sessionId);
    this.removePromotedSessionAliases(sessionId);
    this.turns.delete(sessionId);
    this.pruneRetainedExecutionTurns(sessionId, new Set());
    const queued = this.queuedItems.get(sessionId) ?? [];
    this.queuedItems.delete(sessionId);
    for (const itemId of queued) this.queueItems.delete(itemId);
    this.queueVersions.delete(sessionId);
    this.queueOrderVersions.delete(sessionId);
    this.queueControl.delete(sessionId);
    this.leases.delete(sessionId);
    for (const runId of runIds) {
      this.runs.delete(runId);
      this.runPerformance.delete(runId);
      this.recentUserMessages.delete(runId);
      this.runSequences.delete(runId);
    }
    for (const executionId of executionIds) this.executions.delete(executionId);
    for (const [key, submission] of this.messageSubmissions)
      if (
        (submission.kind === 'run' && runIds.has(submission.id)) ||
        (submission.kind === 'queue' && queued.includes(submission.id))
      )
        this.messageSubmissions.delete(key);
    for (const key of this.failedMessageSubmissions.keys())
      if (key.startsWith(`${sessionId}\u0000`)) this.failedMessageSubmissions.delete(key);
    this.approvalState.removeRuns(runIds, executionIds);
  }
  beginSessionHistoryMutation(
    sessionId: string,
    options?: { readonly allowQueued?: boolean }
  ): () => void {
    if (this.sessionHistoryMutations.has(sessionId)) throw new Error('SESSION_ACTIVE');
    if (this.activeSessionRun(sessionId) !== undefined) throw new Error('SESSION_ACTIVE');
    if (options?.allowQueued !== true && this.sessionQueue(sessionId).itemIds.length > 0)
      throw new Error('SESSION_QUEUE_NOT_EMPTY');
    this.sessionHistoryMutations.add(sessionId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.sessionHistoryMutations.delete(sessionId);
    };
  }
  /** Drop only the bounded overlay after an SDK history replacement, never Run identities. */
  invalidateSessionTurns(sessionId: string): void {
    this.turns.delete(sessionId);
    this.completeHistorySessions.delete(sessionId);
    this.pruneRetainedExecutionTurns(sessionId, new Set());
  }
  resetAgentSessionHistory(sessionId: string, lastActivityAt: number): NodeAgentSession {
    if (this.activeSessionRun(sessionId) !== undefined) throw new Error('SESSION_ACTIVE');
    this.invalidateSessionTurns(sessionId);
    this.clearTerminalMessageSubmissions(sessionId);
    for (const [id, run] of this.terminalRunIds)
      if (run?.sessionId === sessionId) this.terminalRunIds.set(id, undefined);
    for (const key of this.failedMessageSubmissions.keys())
      if (key.startsWith(`${sessionId}\u0000`)) this.failedMessageSubmissions.delete(key);
    return this.replaceSession(sessionId, { lastActivityAt });
  }
  removeWorkspace(workspaceId: string): void {
    if (this.hasActiveWorkspaceLease(workspaceId)) throw new Error('WORKSPACE_BUSY');
    const sessionIds = new Set(
      [...this.sessions.values()]
        .filter((session) => session.workspaceId === workspaceId)
        .map((session) => session.id)
    );
    const runIds = new Set(
      [...this.runs.values()].filter((run) => run.workspaceId === workspaceId).map((run) => run.id)
    );
    const executionIds = new Set(
      [...this.executions.values()]
        .filter((execution) => runIds.has(execution.runId))
        .map((execution) => execution.id)
    );
    const queueItemIds = new Set(
      [...sessionIds].flatMap((sessionId) => this.queuedItems.get(sessionId) ?? [])
    );
    for (const sessionId of sessionIds) {
      this.sessions.delete(sessionId);
      this.clearTerminalMessageSubmissions(sessionId);
      this.completeHistorySessions.delete(sessionId);
      this.removePromotedSessionAliases(sessionId);
      this.turns.delete(sessionId);
      this.pruneRetainedExecutionTurns(sessionId, new Set());
    }
    for (const runId of runIds) {
      this.runs.delete(runId);
      this.runPerformance.delete(runId);
      this.recentUserMessages.delete(runId);
      this.runSequences.delete(runId);
    }
    for (const executionId of executionIds) this.executions.delete(executionId);
    for (const [key, submission] of this.messageSubmissions)
      if (
        (submission.kind === 'run' && runIds.has(submission.id)) ||
        (submission.kind === 'queue' && queueItemIds.has(submission.id))
      )
        this.messageSubmissions.delete(key);
    for (const key of this.failedMessageSubmissions.keys()) {
      const separator = key.indexOf('\u0000');
      if (separator >= 0 && sessionIds.has(key.slice(0, separator)))
        this.failedMessageSubmissions.delete(key);
    }
    this.approvalState.removeRuns(runIds, executionIds);
    for (const sessionId of sessionIds) {
      const queued = this.queuedItems.get(sessionId) ?? [];
      this.queuedItems.delete(sessionId);
      for (const itemId of queued) this.queueItems.delete(itemId);
      this.queueVersions.delete(sessionId);
      this.queueOrderVersions.delete(sessionId);
      this.queueControl.delete(sessionId);
      this.leases.delete(sessionId);
    }
  }

  assertSessionHistoryMutable(sessionId: string): void {
    if (this.sessionHistoryMutations.has(sessionId)) throw new Error('SESSION_ACTIVE');
  }

  private replaceSession(id: string, patch: Partial<NodeAgentSession>): NodeAgentSession {
    const value = this.requireSession(id);
    const next = { ...value, ...patch };
    // A discovery hint belongs to the recorded selection, never to a different row.
    if (next.modelId !== value.modelId) delete next.upstreamModelId;
    this.sessions.set(id, next);
    if (value.customTitle !== next.customTitle || value.runnerTitle !== next.runnerTitle)
      for (const run of this.listRunsForSession(id)) this.emitRunChanged(run, next);
    return next;
  }
  private emitRunChanged(run: NodeAgentRun, session: NodeAgentSession): void {
    if (this.onRunChanged === undefined) return;
    const turn = this.currentTurnForRun(run.id);
    const payload = turn?.items.find((item) => item.kind === 'user_message')?.payload;
    const clientMessageId =
      isRecord(payload) && typeof payload.clientMessageId === 'string'
        ? payload.clientMessageId
        : undefined;
    const userMessage = clientMessageId?.startsWith('goal:')
      ? ''
      : (this.recentUserMessages.get(run.id) ?? this.currentRunMessageText(run.id));
    let pendingAttention: RecentRunAttention | undefined;
    if (run.status === 'RUNNING') {
      const approval = run.source !== 'SCHEDULED' && this.approvalState.hasPending(run.id);
      const userInput =
        turn?.items.some(
          (item) =>
            item.kind === 'user_input_request' &&
            item.status === 'PENDING' &&
            isRecord(item.payload) &&
            Array.isArray(item.payload.questions) &&
            item.payload.questions.length > 0
        ) === true;
      if (approval) pendingAttention = userInput ? 'BOTH' : 'APPROVAL';
      else if (userInput) pendingAttention = 'USER_INPUT';
    }
    this.onRunChanged(
      run,
      session,
      userMessage.length === 0 ? undefined : userMessage,
      pendingAttention
    );
  }
  private emitRunAttentionChanged(runId: string): void {
    // Attention follows the current Runtime owners, never the separately delivered notification.
    const run = this.runs.get(runId);
    const session = run?.status === 'RUNNING' ? this.sessions.get(run.sessionId) : undefined;
    if (run !== undefined && session !== undefined) this.emitRunChanged(run, session);
  }
  private bumpQueueVersion(sessionId: string, orderChanged = true): number {
    const version = (this.queueVersions.get(sessionId) ?? 0) + 1;
    this.queueVersions.set(sessionId, version);
    if (orderChanged) this.queueOrderVersions.set(sessionId, version);
    return version;
  }

  private pruneRetainedExecutionTurns(
    sessionId: string,
    retainedTurnIds: ReadonlySet<string>
  ): void {
    for (const [executionId, reference] of this.retainedExecutionTurns)
      if (reference.sessionId === sessionId && !retainedTurnIds.has(reference.turnId))
        this.retainedExecutionTurns.delete(executionId);
  }
  private requireSession(id: string): NodeAgentSession {
    const value = this.sessions.get(id);
    if (value === undefined) throw new Error('SESSION_NOT_FOUND');
    return value;
  }
  private resolvePromotedSessionId(id: string): string {
    let resolved = id;
    const visited = new Set<string>();
    while (!visited.has(resolved)) {
      visited.add(resolved);
      const next = this.promotedSessionAliases.get(resolved);
      if (next === undefined) break;
      resolved = next;
    }
    return resolved;
  }
  private removePromotedSessionAliases(sessionId: string): void {
    for (const [alias, target] of this.promotedSessionAliases)
      if (alias === sessionId || target === sessionId) this.promotedSessionAliases.delete(alias);
  }
  private requireRun(id: string): NodeAgentRun {
    const value = this.runs.get(id);
    if (value === undefined) throw new Error('RUN_NOT_FOUND');
    return value;
  }
  private requireQueueItem(id: string): NodeQueueItem {
    const value = this.queueItems.get(id);
    if (value === undefined) throw new Error('QUEUE_ITEM_INVALID');
    return value;
  }
  private updateTurnForRun(
    runId: string,
    update: (value: NodeConversationTurn) => NodeConversationTurn
  ): void {
    const run = this.requireRun(runId);
    const current = this.turns.get(run.sessionId) ?? [];
    this.turns.set(
      run.sessionId,
      current.map((turn) => (turn.runId === runId ? update(turn) : turn))
    );
  }
  private updateCurrentTurnForRun(
    runId: string,
    update: (value: NodeConversationTurn) => NodeConversationTurn
  ): void {
    const run = this.requireRun(runId);
    const current = this.turns.get(run.sessionId) ?? [];
    const index = current.findLastIndex((turn) => turn.runId === runId);
    if (index < 0) return;
    this.turns.set(
      run.sessionId,
      current.map((turn, turnIndex) => (turnIndex === index ? update(turn) : turn))
    );
  }
  private currentTurnForRun(runId: string): NodeConversationTurn | undefined {
    const run = this.requireRun(runId);
    return (this.turns.get(run.sessionId) ?? []).findLast((turn) => turn.runId === runId);
  }
  private createItemOnlyTurn(run: NodeAgentRun, startedAt: number): NodeConversationTurn {
    const session = this.requireSession(run.sessionId);
    const turn: NodeConversationTurn = {
      id: randomUUID(),
      sessionId: session.id,
      runId: run.id,
      userItemId: null,
      status: terminal(run.status) ? run.status : 'RUNNING',
      model: session.modelId,
      effort: session.effort,
      access: session.access,
      items: [],
      startedAt,
      completedAt: terminal(run.status) ? startedAt : null
    };
    this.turns.set(session.id, [...(this.turns.get(session.id) ?? []), turn]);
    this.replaceSession(session.id, { lastActivityAt: startedAt });
    return turn;
  }
  private createTurn(
    run: NodeAgentRun,
    clientMessageId: string,
    content: string,
    attachments: readonly NodeMessageAttachmentInput[]
  ): NodeConversationTurn {
    const session = this.requireSession(run.sessionId);
    const now = this.now();
    const turnId = randomUUID();
    const userId = randomUUID();
    const user: NodeConversationItem = {
      id: userId,
      sessionId: session.id,
      turnId,
      runId: run.id,
      parentItemId: null,
      sourceSequence: null,
      revision: 0,
      kind: 'user_message',
      status: 'COMPLETED',
      payload: {
        clientMessageId,
        text: content,
        contexts: [],
        attachments: this.projectMessageAttachments(run.id, attachments),
        delivery: 'ACCEPTED'
      },
      startedAt: now,
      completedAt: now
    };
    const turn: NodeConversationTurn = {
      id: turnId,
      sessionId: session.id,
      runId: run.id,
      userItemId: userId,
      status: 'PREPARING',
      model: session.modelId,
      effort: session.effort,
      access: session.access,
      items: [user],
      startedAt: now,
      completedAt: null
    };
    this.turns.set(session.id, [...(this.turns.get(session.id) ?? []), turn]);
    this.replaceSession(session.id, { lastActivityAt: now });
    return turn;
  }
  private projectMessageAttachments(
    runId: string,
    attachments: readonly NodeMessageAttachmentInput[]
  ): readonly Record<string, unknown>[] {
    let imageIndex = 0;
    return attachments
      .filter(({ mime }) => mime.startsWith('image/'))
      .map(({ name, mime, dataBase64 }) => {
        const attachment = {
          name,
          mime,
          byteSize: Buffer.byteLength(dataBase64, 'base64'),
          runId
        };
        if (!mime.startsWith('image/')) return attachment;
        return { ...attachment, imageIndex: imageIndex++ };
      });
  }
  private completeTurn(turnId: string, status: AgentRunStatus, completedAt: number): void {
    for (const [sessionId, turns] of this.turns) {
      if (!turns.some((turn) => turn.id === turnId)) continue;
      this.turns.set(
        sessionId,
        turns.map((turn) =>
          turn.id === turnId
            ? {
                ...turn,
                status,
                completedAt,
                items: turn.items.map((item) =>
                  activeConversationItem(item.status)
                    ? {
                        ...item,
                        status: completedStatusForRun(status),
                        completedAt,
                        updatedAt: completedAt
                      }
                    : item
                )
              }
            : turn
        )
      );
      return;
    }
  }
  private projectEvent(event: RuntimeRunEvent, turnId?: string): void {
    const run = this.requireRun(event.runId);
    if (
      turnId === undefined &&
      this.currentTurnForRun(event.runId) === undefined &&
      conversationItemFromEvent(event) !== undefined
    )
      this.createItemOnlyTurn(run, event.createdAt);
    const project = (turn: NodeConversationTurn) =>
      projectConversationEvent(turn, run, event, terminal(run.status));
    if (turnId === undefined) this.updateCurrentTurnForRun(event.runId, project);
    else {
      const current = this.turns.get(run.sessionId) ?? [];
      this.turns.set(
        run.sessionId,
        current.map((turn) => (turn.id === turnId ? project(turn) : turn))
      );
    }
  }
}

function isDefaultRunnerTitle(title: string): boolean {
  return /^(?:new|untitled) session(?:\s*[-–—:]\s*\d{4}-\d{2}-\d{2}.*)?$/iu.test(title);
}

function terminal(status: AgentRunStatus): boolean {
  return ['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED', 'LOST'].includes(status);
}
function terminalTurn(status: string): boolean {
  return ['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED', 'LOST'].includes(status);
}
function transitionAllowed(from: AgentRunStatus, to: AgentRunStatus): boolean {
  return !terminal(from) || from === to;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
function executionStatusForRun(status: AgentRunStatus): NodeRunnerExecution['status'] {
  if (status === 'FAILED') return 'FAILED';
  if (status === 'INTERRUPTED' || status === 'CANCELLED') return 'INTERRUPTED';
  if (status === 'SUCCEEDED') return 'SUCCEEDED';
  if (status === 'RUNNING') return 'RUNNING';
  return 'STARTING';
}
function terminalExecution(status: NodeRunnerExecution['status']): boolean {
  return status === 'SUCCEEDED' || status === 'FAILED' || status === 'INTERRUPTED';
}
function encodeCursor(scope: string, value: number): string {
  return Buffer.from(JSON.stringify({ scope, value })).toString('base64url');
}
function decodeCursor(cursor: string | undefined, scope: string): number {
  if (cursor === undefined) return 0;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      scope?: unknown;
      value?: unknown;
    };
    return value.scope === scope && Number.isInteger(value.value) && (value.value as number) >= 0
      ? (value.value as number)
      : 0;
  } catch {
    return 0;
  }
}

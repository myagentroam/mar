import { workSignalBindingSchema } from '@myagentroam/protocol';
import { assertRunOwner, requireOwnedApproval } from '../service/run-ownership-policy.js';
import type { NodeOperationHandler } from '../application/node-operation-contracts.js';
import type { NodeAgentSession } from './contracts.js';
import type { NodeWorkspace } from '../workspace/contracts.js';
import type { NodeRuntimeState } from '../runtime-state.js';
import type { RunnerRegistry } from '../runner/runner-registry.js';
import type { SessionContextService } from './session-context-service.js';
import { marctlSessionDetail, retainedTurn } from '../service/session-recent-activity.js';
import { isPlainRecord } from '../util/records.js';
import type { RunnerName } from '@myagentroam/protocol';
import {
  personalAgentApprovalDetailsSchema,
  marctlHistorySearchInputSchema,
  marctlHistoryQuerySchema,
  sessionHistorySearchInputSchema,
  scopedSessionHistorySearchInputSchema,
  sessionHistoryWindowInputSchema,
  toolResultResourceInputSchema,
  toolResultResourcePageSchema
} from '@myagentroam/protocol';
import type { ConversationHistoryPage } from './runner-native-session-parsers.js';
import {
  projectMarctlHistoryWindow,
  projectPersonalAgentHistoryPage,
  type SessionHistoryQueryService
} from '../service/session-history-query-service.js';
import { SessionHistoryScanService } from '../service/session-history-scan-service.js';
import { sessionGroup } from './session-presentation-service.js';
import { publicConversationTurn } from './runtime/conversation-projection.js';
import { projectPendingUserInputRequests } from '../service/user-input-questions.js';

export interface SessionQueryServiceOptions {
  readonly workSignals?: import('../service/work-signals.js').WorkSignals;
  readonly workspace: (workspaceId: string) => NodeWorkspace | undefined;
  readonly goal?: (sessionId: string) => unknown;
  readonly runtime: NodeRuntimeState;
  readonly runners: RunnerRegistry;
  readonly resolve: (
    sessionId: string,
    registeredOnly?: boolean
  ) => Promise<NodeAgentSession | undefined>;
  readonly similar: (sessionId: string, workspaceId: string) => string | undefined;
  readonly present: (session: NodeAgentSession) => {
    readonly runtime: { readonly capabilities: readonly string[] };
  };
  readonly queuedCount: (sessionId: string) => number;
  readonly history: (
    session: NodeAgentSession,
    input: { readonly cursor?: string; readonly limit?: number }
  ) => Promise<ConversationHistoryPage>;
  readonly segments: (
    session: NodeAgentSession,
    input: { readonly cursor?: string; readonly limit?: number }
  ) => Promise<import('@myagentroam/protocol').ConversationSegmentPage>;
  readonly historyQuery: {
    readonly service: SessionHistoryQueryService;
    readonly marctlCandidates: (workspaceId: string) => Promise<{
      readonly sessions: readonly NodeAgentSession[];
      readonly partial: boolean;
    }>;
    readonly candidates: (
      workspaceId: string,
      mode: 'start' | 'continue'
    ) => Promise<{
      readonly sessions: readonly NodeAgentSession[];
      readonly partial: boolean;
    }>;
  };
  readonly context: SessionContextService;
  readonly discover: (
    runner: RunnerName,
    workspaceId?: string
  ) => Promise<readonly NodeAgentSession[]>;
  readonly workspaceIdForCwd: (cwd: string) => string | undefined;
}

/** Dispatches Session reads and couples scan-job shutdown to its history query reads.
 * Discovery, matching and paging policy live in the delegated services.
 */
export class SessionQueryService {
  readonly #scans = new SessionHistoryScanService();
  constructor(private readonly options: SessionQueryServiceOptions) {}

  async stop(): Promise<void> {
    await Promise.all([this.#scans.stop(), this.options.historyQuery.service.stop()]);
  }

  operations(): Readonly<Record<string, NodeOperationHandler>> {
    return {
      'session.get': (data) => this.get(record(data)),
      'session.work.subscribe': async (data) => {
        const input = record(data);
        const session = await this.requireSession(input.sessionId, input.workspaceId, true);
        const signals = this.options.workSignals;
        if (!signals || !input.__personalAgentRevision) throw new Error('RESOURCE_ACCESS_DENIED');
        const binding = workSignalBindingSchema.parse(input.binding);
        if (input.cancel === true) {
          signals.remove(binding.notifyId);
          return { cancelled: true };
        }
        if (typeof input.turnId !== 'string') throw new Error('MESSAGE_INVALID');
        // No yield between the retained state check and registering the listener.
        const turn = retainedTurn(this.options.runtime, session, { turnId: input.turnId });
        if (
          !('clientMessageId' in turn) ||
          turn.clientMessageId !== input.clientMessageId ||
          typeof turn.clientMessageId !== 'string'
        )
          throw new Error('RUN_STATE_CONFLICT');
        if (!['RUNNING', 'PREPARING'].includes(turn.status)) return { settled: true };
        signals.bind(
          {
            workspaceId: session.workspaceId,
            sessionId: session.id,
            clientMessageId: turn.clientMessageId
          },
          binding
        );
        return { bound: true };
      },
      'session.cli.context': (data) => this.cliContext(record(data)),
      'session.goal.get': async (data) => {
        const input = record(data);
        const session = await this.requireSession(
          input.sessionId,
          input.workspaceId,
          input.registeredOnly === true
        );
        return { goal: this.options.goal?.(session.id) ?? null };
      },
      'session.runs': (data) => this.runs(record(data)),
      'session.turns.list': (data) => this.turns(record(data)),
      'session.history.window': (data) => this.historyWindow(data),
      'session.history.search': (data) => this.searchCurrentSessionHistory(data),
      'workspace.sessions.history.search': (data) => this.searchHistory(data),
      'session.events.read': (data) => this.events(record(data)),
      'session.context.read': (data) => this.readContext(record(data)),
      'session.tool-resource.read': (data) => this.readToolResource(record(data)),
      'session.discover': (data) => this.discover(record(data))
    };
  }

  private async get(input: Record<string, unknown>): Promise<unknown> {
    const session = await this.requireSession(
      input.sessionId,
      input.workspaceId,
      input.registeredOnly === true
    );
    const personal = input.__personalAgentRevision !== undefined && input.view === 'marctl';
    if (input.view === 'questions') {
      if (input.__personalAgentRevision === undefined) throw new Error('RESOURCE_ACCESS_DENIED');
      return this.questions(session, input);
    }
    if (
      personal &&
      (typeof input.turnId === 'string' || typeof input.clientMessageId === 'string')
    ) {
      const turn = retainedTurn(
        this.options.runtime,
        session,
        typeof input.turnId === 'string'
          ? { turnId: input.turnId }
          : { clientMessageId: input.clientMessageId as string }
      );
      if (
        'clientMessageId' in turn &&
        typeof turn.clientMessageId === 'string' &&
        this.options.workSignals?.edited({
          workspaceId: session.workspaceId,
          sessionId: session.id,
          clientMessageId: turn.clientMessageId
        })
      )
        return { ...turn, edited: true };
      return turn;
    }
    if (personal && typeof input.approvalId === 'string') {
      if (!Number.isSafeInteger(input.__requestUserId)) throw new Error('RESOURCE_ACCESS_DENIED');
      const { run, approval } = requireOwnedApproval(
        this.options.runtime,
        {
          runId: input.runId,
          approvalId: input.approvalId,
          workspaceId: session.workspaceId,
          sessionId: session.id
        },
        input.__requestUserId
      );
      if (approval.status !== 'PENDING') throw new Error('APPROVAL_NOT_FOUND');
      if (!this.options.present(session).runtime.capabilities.includes('approval.respond'))
        throw new Error('NODE_OPERATION_UNSUPPORTED');
      const parsed = personalAgentApprovalDetailsSchema.safeParse(approval.payload);
      if (!parsed.success) throw new Error('NODE_OPERATION_UNSUPPORTED');
      return {
        view: 'approval',
        sessionId: session.id,
        workspaceId: session.workspaceId,
        runId: run.id,
        approvalId: approval.id,
        expiresAt: approval.expiresAt,
        details: parsed.data
      };
    }
    return input.view === 'marctl'
      ? {
          view: 'marctl',
          workspaceId: session.workspaceId,
          ...(!personal
            ? {}
            : {
                activeTurnId:
                  this.options.runtime
                    .conversationTail(session.id)
                    .findLast((t) => t.completedAt === null)?.id ?? null
              }),
          session: marctlSessionDetail(
            this.options.runtime,
            session,
            this.options.queuedCount(session.id)
          )
        }
      : { session: this.options.present(session) };
  }

  /** Personal Agent reads only the current owner's live, answerable questions. */
  private questions(session: NodeAgentSession, input: Record<string, unknown>) {
    if (!Number.isSafeInteger(input.__requestUserId)) throw new Error('RESOURCE_ACCESS_DENIED');
    const run = this.options.runtime.activeSessionRun(session.id);
    if (run === undefined || run.status !== 'RUNNING')
      return {
        view: 'questions' as const,
        workspaceId: session.workspaceId,
        sessionId: session.id,
        runId: null,
        requests: []
      };
    if (run.sessionId !== session.id || run.workspaceId !== session.workspaceId)
      throw new Error('USER_INPUT_NOT_FOUND');
    assertRunOwner(run, input.__requestUserId);
    const executionId = this.options.runtime.currentExecutionId(run.id);
    const execution =
      executionId === undefined ? undefined : this.options.runtime.executionSnapshot(executionId);
    if (execution === undefined || execution.status !== 'RUNNING')
      return {
        view: 'questions' as const,
        workspaceId: session.workspaceId,
        sessionId: session.id,
        runId: run.id,
        requests: []
      };
    if (execution.runId !== run.id || execution.sessionId !== session.id)
      throw new Error('USER_INPUT_NOT_FOUND');
    const turn = this.options.runtime.conversationTurnForExecution(execution.executionId);
    const requests = projectPendingUserInputRequests(run.id, turn?.items ?? []);
    return {
      view: 'questions' as const,
      workspaceId: session.workspaceId,
      sessionId: session.id,
      runId: run.id,
      requests
    };
  }

  private async cliContext(input: Record<string, unknown>): Promise<unknown> {
    if (typeof input.workspaceId !== 'string') throw new Error('WORKSPACE_NOT_FOUND');
    const workspace = this.options.workspace(input.workspaceId);
    if (workspace === undefined) throw new Error('WORKSPACE_NOT_FOUND');
    const session =
      input.sessionId === undefined
        ? undefined
        : await this.requireSession(input.sessionId, workspace.id, input.registeredOnly === true);
    return {
      ...(this.options.workSignals ? { workSignals: 1 } : {}),
      workspace: { id: workspace.id, path: workspace.path },
      session: session === undefined ? null : this.options.present(session),
      run:
        session === undefined ? null : (this.options.runtime.activeSessionRun(session.id) ?? null)
    };
  }

  private async runs(input: Record<string, unknown>): Promise<unknown> {
    const session = await this.requireSession(
      input.sessionId,
      input.workspaceId,
      input.registeredOnly === true
    );
    return { runs: this.options.runtime.listRunsForSession(session.id, { includeTerminal: true }) };
  }

  private async turns(input: Record<string, unknown>): Promise<unknown> {
    const page = pageInput(input);
    const session = await this.requireSession(
      input.sessionId,
      input.workspaceId,
      input.registeredOnly === true
    );
    if (input.unit === 'SEGMENT') {
      const result = await this.options.segments(session, page);
      return input.__personalAgentRevision !== undefined
        ? projectPersonalAgentHistoryPage(session, result)
        : result;
    }
    if (input.unit !== undefined && input.unit !== 'TURN') throw new Error('EVENT_CURSOR_INVALID');
    const history = await this.options.history(session, page);
    return { ...history, turns: history.turns.map(publicConversationTurn) };
  }

  private async searchCurrentSessionHistory(data: unknown): Promise<unknown> {
    const parsed = scopedSessionHistorySearchInputSchema.safeParse(data);
    if (!parsed.success) throw new Error('SESSION_HISTORY_INPUT_INVALID');
    const { workspaceId, sessionId, query, scan } = parsed.data;
    if (this.options.workspace(workspaceId) === undefined) throw new Error('WORKSPACE_NOT_FOUND');
    // Only the first read resolves a known session. Never fall back to native discovery.
    // Continuations and cancellations can only address the same bound scan.
    const session =
      scan.offset === undefined && !scan.cancel
        ? await this.requireSession(sessionId, workspaceId, true)
        : undefined;
    if (session !== undefined && sessionGroup(session) !== 'MAIN')
      throw new Error('SESSION_NOT_FOUND');
    return this.#scans.read(parsed.data, (signal, accept) => {
      if (session === undefined) throw new Error('EVENT_CURSOR_INVALID');
      return this.options.historyQuery.service.scan(
        { workspaceId, query, signal },
        { sessions: [session], partial: false },
        accept
      );
    });
  }

  private async searchHistory(data: unknown): Promise<unknown> {
    const input = record(data);
    if (input.view === 'marctl') {
      const parsed = marctlHistorySearchInputSchema.safeParse(input);
      if (
        !parsed.success ||
        (input.__marctlCaller === undefined && input.__personalAgentRevision === undefined)
      )
        throw new Error('SESSION_HISTORY_INPUT_INVALID');
      const { workspaceId, sessionId, scan } = parsed.data;
      if (this.options.workspace(workspaceId) === undefined) throw new Error('WORKSPACE_NOT_FOUND');
      // Resolve known Sessions exactly as CLI history does; the workspace scan also includes children.
      const session =
        sessionId !== undefined && scan.offset === undefined && !scan.cancel
          ? await this.requireSession(sessionId, workspaceId, true)
          : undefined;
      const query = this.options.historyQuery;
      const page = await this.#scans.read(
        parsed.data,
        async (signal, accept) => {
          if (sessionId !== undefined && session === undefined)
            throw new Error('EVENT_CURSOR_INVALID');
          return query.service.scan(
            { workspaceId, query: parsed.data.query, signal, includeChildren: true },
            session === undefined
              ? await query.marctlCandidates(workspaceId)
              : { sessions: [session], partial: false },
            accept
          );
        },
        input.__personalAgentRevision === undefined ? 'paged' : 'single'
      );
      return { ...page, view: 'marctl' };
    }
    const parsed = sessionHistorySearchInputSchema.safeParse(data);
    if (!parsed.success) throw new Error('SESSION_HISTORY_INPUT_INVALID');
    const { workspaceId, cursor, scan } = parsed.data;
    if (this.options.workspace(workspaceId) === undefined) throw new Error('WORKSPACE_NOT_FOUND');
    const query = this.options.historyQuery;
    if (scan)
      return this.#scans.read(
        { workspaceId, query: parsed.data.query, scan },
        async (signal, accept) => {
          const candidates = await query.candidates(workspaceId, 'start');
          return query.service.scan(
            { workspaceId, query: parsed.data.query, signal },
            candidates,
            accept
          );
        }
      );
    return query.service.search(
      parsed.data,
      await query.candidates(workspaceId, cursor === undefined ? 'start' : 'continue')
    );
  }

  private async historyWindow(data: unknown): Promise<unknown> {
    const parsed = sessionHistoryWindowInputSchema.safeParse(data);
    if (!parsed.success) throw new Error('SESSION_HISTORY_INPUT_INVALID');
    const { workspaceId, sessionId } = parsed.data;
    const input = record(data);
    const marctl = input.view === 'marctl';
    if (
      marctl &&
      ((input.__marctlCaller === undefined && input.__personalAgentRevision === undefined) ||
        parsed.data.cursor !== undefined)
    )
      throw new Error('SESSION_HISTORY_INPUT_INVALID');
    const query =
      marctl && input.query !== undefined
        ? marctlHistoryQuerySchema.safeParse(input.query)
        : undefined;
    if (query?.success === false) throw new Error('SESSION_HISTORY_INPUT_INVALID');
    const session = await this.requireSession(sessionId, workspaceId, marctl);
    const window = await this.options.historyQuery.service.window(session, parsed.data);
    if (!marctl) return window;
    const { segmentId, itemId } = parsed.data;
    // A native Segment/Item pair has already been verified by the canonical window reader.
    return projectMarctlHistoryWindow(
      window,
      segmentId !== undefined && itemId !== undefined ? { segmentId, itemId } : window.anchor,
      query?.data
    );
  }

  private events(input: Record<string, unknown>): unknown {
    const page = pageInput(input);
    if (typeof input.sessionId !== 'string') throw new Error('SESSION_NOT_FOUND');
    const session = this.options.runtime.getAgentSession(input.sessionId);
    if (
      session === undefined ||
      (input.workspaceId !== undefined && session.workspaceId !== input.workspaceId)
    )
      throw new Error('SESSION_NOT_FOUND');
    return this.options.runtime.listConversationItems({ sessionId: session.id, ...page });
  }

  private async readToolResource(input: Record<string, unknown>): Promise<unknown> {
    const session = await this.requireSession(
      input.sessionId,
      input.workspaceId,
      input.registeredOnly === true
    );
    if (typeof input.workspaceId !== 'string' || input.workspaceId !== session.workspaceId)
      throw new Error('SESSION_NOT_FOUND');
    const resource = toolResultResourceInputSchema.parse({
      resourceRef: input.resourceRef,
      cursor: input.cursor,
      maxBytes: input.maxBytes
    });
    const runner = this.options.runners.product(session.runner);
    if (!runner) throw new Error('TOOL_RESOURCE_UNSUPPORTED');
    return toolResultResourcePageSchema.parse(
      await runner.readToolResultResource(session, resource)
    );
  }

  private async readContext(input: Record<string, unknown>): Promise<unknown> {
    return this.options.context.read(
      await this.requireSession(input.sessionId, input.workspaceId, input.registeredOnly === true)
    );
  }

  private async discover(input: Record<string, unknown>): Promise<unknown> {
    const runner = this.options.runners.product(input.runner);
    if (runner === undefined) throw new Error('SESSION_INVALID');
    const workspaceId =
      typeof input.workspaceId === 'string'
        ? input.workspaceId
        : typeof input.cwd === 'string'
          ? this.options.workspaceIdForCwd(input.cwd)
          : undefined;
    if (runner.discoveryScope === 'WORKSPACE_REQUIRED' && workspaceId === undefined)
      throw new Error('SESSION_INVALID');
    const sessions = await this.options.discover(runner.name, workspaceId);
    return { sessions: sessions.map((session) => this.options.present(session)) };
  }

  private async requireSession(
    sessionId: unknown,
    workspaceId?: unknown,
    registeredOnly = false
  ): Promise<NodeAgentSession> {
    if (typeof sessionId !== 'string') throw new Error('SESSION_INVALID');
    const session =
      this.options.runtime.getAgentSession(sessionId) ??
      (await this.options.resolve(sessionId, registeredOnly));
    if (session === undefined && registeredOnly && typeof workspaceId === 'string')
      throw Object.assign(new Error('SESSION_NOT_FOUND'), {
        publicDetails: this.options.similar(sessionId, workspaceId)
      });
    if (session === undefined || (workspaceId !== undefined && session.workspaceId !== workspaceId))
      throw new Error('SESSION_NOT_FOUND');
    return session;
  }
}

function pageInput(input: Record<string, unknown>): { cursor?: string; limit?: number } {
  if (
    (input.cursor !== undefined && typeof input.cursor !== 'string') ||
    (input.limit !== undefined &&
      (!Number.isInteger(input.limit) ||
        (input.limit as number) < 1 ||
        (input.limit as number) > 500))
  )
    throw new Error('EVENT_CURSOR_INVALID');
  return {
    ...(typeof input.cursor === 'string' ? { cursor: input.cursor } : {}),
    ...(typeof input.limit === 'number' ? { limit: input.limit } : {})
  };
}

function record(value: unknown): Record<string, unknown> {
  return isPlainRecord(value) ? value : {};
}

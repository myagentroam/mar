import { retainedTurn } from '../service/session-recent-activity.js';
import { AgentError } from '@myagentroam/agent';
import type {
  AutomationSessionPinRequest,
  RunnerDefaultConfiguration,
  ScheduledNewSession
} from '@myagentroam/protocol';
import { ORCHESTRATION_INPUT_SOURCE } from '../orchestration/input-source.js';
import {
  RUNNER_EXECUTION_CONTEXT,
  type RunnerExecutionContext
} from '../runner/execution-context.js';
import type { NodeOperationHandler } from '../application/node-operation-contracts.js';
import type { NodeAgentSession } from './contracts.js';
import type { NodeDatabase } from '../database.js';
import type { NodeAgentRun } from '../runtime-model.js';
import type { NodeRuntimeState } from '../runtime-state.js';
import type { RunnerRegistry } from '../runner/runner-registry.js';
import { validSessionEffort, validSessionOption, validSessionTitle } from './input-validation.js';
import { parseMessageAttachments } from './attachments.js';
import { isPlainRecord } from '../util/records.js';
import { parseSecretEnvironment } from '../mcp/secret-environment.js';
import type { NativeSessionProjectionService } from './native-session-projection-service.js';
import type { SessionIdentityService } from './session-identity-service.js';
import { normalizeSessionPrompt } from '../runner/personal-instructions.js';
import { resolveWorkspaceExecutionDirectory } from '../workspace/path-access.js';
import { checkSessionAdmission } from './operation-admission.js';
import { safeErrorCode } from '../util/safe-error.js';
import {
  publicConversationTurn,
  visibleConversationTurn
} from './runtime/conversation-projection.js';

const AGENT_GOAL_START = Symbol('agent-goal-start');
/** Internal creation intent, independent of whether the message has an Agent sender. */
export const PRESERVE_RUNNER_DEFAULTS = Symbol('preserve-runner-defaults');
type AgentGoalStart = (
  session: NodeAgentSession,
  executionContext: RunnerExecutionContext
) => Promise<unknown>;

interface SessionLifecycleServiceOptions {
  readonly workSignals?: import('../service/work-signals.js').WorkSignals;
  readonly database: () => NodeDatabase;
  readonly runtime: NodeRuntimeState;
  readonly runners: RunnerRegistry;
  readonly projection: NativeSessionProjectionService;
  readonly identity: SessionIdentityService;
  readonly present: (session: NodeAgentSession) => unknown;
  readonly emitSession: (session: NodeAgentSession) => void;
  readonly parentCleared?: (session: NodeAgentSession) => void;
  readonly invalidateWorkspaceSessions: (workspaceId: string) => void;
  readonly checkAutomationPin?: (
    workspaceId: string,
    sessionId: string,
    receiptId?: string
  ) => Promise<boolean>;
  readonly execute: (operation: string, data: Record<string, unknown>) => Promise<unknown>;
  readonly interceptedSessionId: (clientMessageId: string) => string | undefined;
}

function startKey(input: Record<string, unknown>) {
  return JSON.stringify([input.workspaceId, input.runner, input.clientMessageId]);
}
interface SessionStartReceipt {
  readonly source: unknown;
  sessionId?: string;
  readonly userId: number | undefined;
  readonly sourceId: string | undefined;
  readonly parentId: string | undefined;
  readonly result: Promise<unknown>;
}

/** Owns Session creation, bootstrap and configuration; Runner and Goal owners submit execution. */
export class SessionLifecycleService {
  private readonly starts = new Map<string, SessionStartReceipt>();
  private readonly pinWrites = new Map<string, Promise<unknown>>();

  constructor(private readonly options: SessionLifecycleServiceOptions) {}

  operations(): Readonly<Record<string, NodeOperationHandler>> {
    return {
      'session.metadata.update': (data) => this.updateMetadata(record(data)),
      'session.pin.move': (data) => this.movePin(record(data)),
      'session.create': (data) => this.create(record(data)),
      'session.work.receipt': async (data) => this.receipt(record(data)),
      'session.start': (data) => this.start(record(data)),
      'session.config.update': (data) => this.updateConfiguration(record(data))
    };
  }

  clear(): void {
    this.starts.clear();
  }

  /** Use the normal Session bootstrap while its Goal owner submits the first message. */
  startAgentWithGoal(input: Record<string, unknown>, submit: AgentGoalStart): Promise<unknown> {
    return this.start({ ...input, [AGENT_GOAL_START]: submit });
  }

  async pinForAutomation({
    workspaceId,
    sessionId,
    receiptId
  }: AutomationSessionPinRequest): Promise<void> {
    const current =
      this.options.runtime.getAgentSession(sessionId) ??
      (await this.options.projection.createMetadataProjection(sessionId));
    if (current?.workspaceId !== workspaceId || current.externalSessionId !== sessionId)
      throw new Error('SESSION_NOT_FOUND');
    await this.writePin(current, async () => {
      if (!(await this.options.checkAutomationPin?.(workspaceId, sessionId, receiptId))) return;
      this.assertPinTarget(current);
      const database = this.options.database();
      if (
        database.getNativeSessionMetadata(current.runner, sessionId, workspaceId)?.pinOrder != null
      )
        return;
      database.saveNativeSessionMetadata({
        runner: current.runner,
        externalSessionId: sessionId,
        workspaceId,
        pinned: true
      });
      const updated = this.options.runtime.updateSessionMetadata({
        sessionId: current.id,
        pinned: true
      });
      this.options.emitSession(updated);
    });
  }

  private writePin<T>(session: NodeAgentSession, write: () => Promise<T>): Promise<T> {
    const key = session.externalSessionId ?? session.id;
    const previous = this.pinWrites.get(key);
    const next = (
      previous === undefined ? Promise.resolve() : previous.catch(() => undefined)
    ).then(write);
    this.pinWrites.set(key, next);
    return next.finally(() => {
      if (this.pinWrites.get(key) === next) this.pinWrites.delete(key);
    });
  }

  private assertPinTarget(session: NodeAgentSession): void {
    this.options.runtime.assertSessionHistoryMutable(session.id);
    const live = this.options.runtime.getAgentSession(session.id);
    if (
      live !== undefined &&
      live.workspaceId === session.workspaceId &&
      live.externalSessionId === session.externalSessionId
    )
      return;
    throw new Error('SESSION_NOT_FOUND');
  }

  private async updateMetadata(input: Record<string, unknown>): Promise<unknown> {
    if (
      input.parentSessionId !== undefined ||
      (input.clearParent !== undefined &&
        (input.clearParent !== true ||
          input.customTitle !== undefined ||
          input.pinned !== undefined ||
          input.sessionPrompt !== undefined))
    )
      throw new Error('SESSION_INVALID');
    const sessionPrompt =
      input.sessionPrompt === undefined ? undefined : normalizeSessionPrompt(input.sessionPrompt);
    if (
      typeof input.sessionId !== 'string' ||
      (input.customTitle !== undefined &&
        input.customTitle !== null &&
        typeof input.customTitle !== 'string') ||
      (input.pinned !== undefined && typeof input.pinned !== 'boolean')
    )
      throw new Error('SESSION_INVALID');
    if (input.customTitle === null || input.customTitle?.trim().length === 0)
      throw new Error('SESSION_TITLE_REQUIRED');
    if (input.customTitle !== undefined && input.customTitle.trim().length > 160)
      throw new Error('SESSION_TITLE_INVALID');
    const metadata = {
      customTitle: input.customTitle as string | undefined,
      pinned: input.pinned as boolean | undefined,
      clearParent: input.clearParent
    };
    const current =
      this.options.runtime.getAgentSession(input.sessionId) ??
      (await this.options.projection.createMetadataProjection(input.sessionId));
    if (current === undefined) throw new Error('SESSION_NOT_FOUND');
    if (typeof input.pinned === 'boolean')
      return this.writePin(current, async () => {
        if (
          input.pinned === false &&
          current.externalSessionId !== null &&
          (await this.options.checkAutomationPin?.(
            current.workspaceId,
            current.externalSessionId
          )) === false
        )
          throw new Error('SESSION_AUTOMATION_PIN_REQUIRED');
        this.assertPinTarget(current);
        return this.applyMetadata(current, metadata, sessionPrompt);
      });
    return this.applyMetadata(current, metadata, sessionPrompt);
  }

  private async applyMetadata(
    current: NodeAgentSession,
    input: { customTitle: string | undefined; pinned: boolean | undefined; clearParent: unknown },
    sessionPrompt: string | null | undefined
  ): Promise<unknown> {
    if (input.clearParent === true) throw new Error('SESSION_PARENT_IMMUTABLE');
    if (sessionPrompt !== undefined && current.externalSessionId === null)
      throw new Error('SESSION_ACTIVATION_REQUIRED');
    const nativeCodexRename =
      this.options.runners.require(current.runner).usesRunnerTitleForRename() &&
      current.externalSessionId !== null &&
      input.customTitle !== undefined;
    if (input.customTitle !== undefined || input.pinned !== undefined)
      await this.options.projection.rename(current, {
        ...(input.customTitle === undefined ? {} : { title: input.customTitle as string }),
        ...(input.pinned === undefined ? {} : { pinned: input.pinned as boolean })
      });
    if (sessionPrompt !== undefined && current.externalSessionId !== null)
      this.options.database().saveNativeSessionMetadata({
        runner: current.runner,
        externalSessionId: current.externalSessionId,
        workspaceId: current.workspaceId,
        sessionPrompt
      });
    const metadataTitle = nativeCodexRename ? null : input.customTitle;
    const updated = this.options.runtime.updateSessionMetadata({
      sessionId: current.id,
      ...(sessionPrompt === undefined ? {} : { sessionPrompt }),
      ...(metadataTitle === undefined ? {} : { customTitle: metadataTitle }),
      ...(input.pinned === undefined ? {} : { pinned: input.pinned as boolean })
    });
    const next = nativeCodexRename
      ? this.options.runtime.setRunnerTitleFromNative(updated.id, input.customTitle ?? '')
      : updated;
    if (
      sessionPrompt !== undefined ||
      input.customTitle !== undefined ||
      input.pinned !== undefined
    )
      this.options.emitSession(next);
    return { session: this.options.present(next) };
  }

  private movePin(input: Record<string, unknown>): unknown {
    if (
      typeof input.sessionId !== 'string' ||
      (input.direction !== 'up' && input.direction !== 'down')
    )
      throw new Error('SESSION_PIN_MOVE_INVALID');
    let target: { sessionId: string; position: 'before' | 'after' } | undefined;
    if (input.targetSessionId !== undefined || input.position !== undefined) {
      if (
        typeof input.targetSessionId !== 'string' ||
        input.targetSessionId.length === 0 ||
        (input.position !== 'before' && input.position !== 'after')
      )
        throw new Error('SESSION_PIN_MOVE_INVALID');
      target = { sessionId: input.targetSessionId, position: input.position };
    }
    const workspaceId = this.options
      .database()
      .movePinnedSession(input.sessionId, input.direction, target);
    // Reordering has no single Session event to invalidate the directory for us.
    this.options.invalidateWorkspaceSessions(workspaceId);
    return { moved: true };
  }

  private async create(input: Record<string, unknown>): Promise<unknown> {
    const saveDefaults =
      input.__marctlOrigin === undefined && !Object.hasOwn(input, PRESERVE_RUNNER_DEFAULTS);
    const session = await this.createSession(input, saveDefaults);
    return { session: this.options.present(session) };
  }

  async reserveScheduled(
    workspaceId: string,
    target: ScheduledNewSession
  ): Promise<{
    session: NodeAgentSession;
    release: () => void;
    awaitIdentity: () => Promise<string>;
  }> {
    const workspace = this.options.database().getWorkspace(workspaceId);
    if (workspace === undefined) throw new Error('WORKSPACE_NOT_FOUND');
    const session = await this.createSession(
      {
        workspaceId,
        cwd: workspace.path,
        runner: target.runner,
        bootstrapOnly: true,
        effort: target.effort,
        ...(target.model.kind === 'fixed' ? { modelId: target.model.modelId } : {})
      },
      false,
      true
    );
    return {
      session,
      release: () => this.options.identity.reject(session.id, 'SESSION_START_FAILED'),
      awaitIdentity: () => this.options.identity.wait(session.id)
    };
  }

  private async createSession(
    input: Record<string, unknown>,
    saveDefaults: boolean,
    scheduled = false
  ): Promise<NodeAgentSession> {
    const runner = this.options.runners.product(input.runner);
    if (
      typeof input.workspaceId !== 'string' ||
      runner === undefined ||
      typeof input.cwd !== 'string' ||
      input.cwd.length === 0 ||
      (input.externalSessionId !== undefined && typeof input.externalSessionId !== 'string') ||
      !validSessionTitle(input.title) ||
      !validSessionTitle(input.customTitle) ||
      Object.hasOwn(input, 'model') ||
      !validSessionOption(input.modelId) ||
      !validSessionEffort(input.effort) ||
      !validSessionOption(input.access)
    )
      throw new Error('SESSION_INVALID');
    const database = this.options.database();
    const workspace = database.getWorkspace(input.workspaceId);
    if (workspace === undefined) throw new Error('WORKSPACE_NOT_FOUND');
    const cwd = await resolveWorkspaceExecutionDirectory(workspace.path, input.cwd);
    checkSessionAdmission(input);
    if (database.getWorkspace(workspace.id)?.path !== workspace.path)
      throw new Error('WORKSPACE_NOT_FOUND');
    let parentSessionId: string | undefined;
    if (input.parentSessionId !== undefined) {
      if (
        typeof input.parentSessionId !== 'string' ||
        input.parentSessionId.length === 0 ||
        input.parentSessionId.length > 512
      )
        throw new Error('SESSION_INVALID');
      const liveParent = this.options.runtime.getAgentSession(input.parentSessionId);
      const parent = liveParent ?? database.getSessionRecord(input.parentSessionId);
      if (parent === undefined || parent.workspaceId !== workspace.id)
        throw new Error('SESSION_NOT_FOUND');
      if (liveParent?.externalSessionId === null) throw new Error('SESSION_ACTIVATION_REQUIRED');
      parentSessionId = liveParent?.externalSessionId ?? parent.id;
      this.options.runtime.assertSessionHistoryMutable(parent.id);
      if (parentSessionId !== parent.id)
        this.options.runtime.assertSessionHistoryMutable(parentSessionId);
      const visited = new Set<string>();
      let ancestorId: string | null = parentSessionId;
      let depth = 0;
      while (ancestorId !== null) {
        if (visited.has(ancestorId)) throw new Error('SESSION_RELATION_INVALID');
        visited.add(ancestorId);
        const live = this.options.runtime.getAgentSession(ancestorId);
        const stored = database.getSessionRecord(ancestorId);
        const ancestorWorkspace = live?.workspaceId ?? stored?.workspaceId;
        if (ancestorWorkspace !== workspace.id) throw new Error('SESSION_RELATION_INVALID');
        depth += 1;
        // Keep the admission code at the source so the tool boundary can distinguish it from a host failure.
        if (depth >= 3)
          throw new AgentError(
            'SESSION_DEPTH_EXCEEDED',
            'A third-level Session cannot create another child Session.'
          );
        ancestorId = live?.parentSessionId ?? stored?.metadata.parentSessionId ?? null;
      }
    }
    const environment = parseSecretEnvironment(input.secretEnvironment);
    const saved = database.getRunnerDefaults().find((value) => value.runner === runner.name);
    const executionContext = runner.prepareExecutionContext(input);
    // Resolve a candidate before authorization. Server still controls the selected model and resources.
    const fallback = runner.defaultConfiguration(
      workspace,
      environment,
      scheduled ? undefined : executionContext
    );
    const configuration: RunnerDefaultConfiguration = {
      runner: runner.name,
      modelId:
        typeof input.modelId === 'string' ? input.modelId : (saved?.modelId ?? fallback.modelId),
      effort: typeof input.effort === 'string' ? input.effort : (saved?.effort ?? fallback.effort),
      access:
        typeof input.access === 'string'
          ? input.access
          : runner.name === 'mar-agent'
            ? fallback.access
            : (saved?.access ?? fallback.access)
    };
    if (scheduled && !configuration.modelId?.trim()) throw new Error('SCHEDULE_MODEL_UNAVAILABLE');
    if (runner.name === 'mar-agent' && !['auto', 'full-access'].includes(configuration.access))
      throw new Error('SESSION_INVALID');
    if (parentSessionId !== undefined)
      runner.assertChildModel(configuration.modelId, executionContext);
    const session = this.options.runtime.createAgentSession({
      ...(parentSessionId === undefined ? {} : { parentSessionId }),
      workspaceId: input.workspaceId,
      runner: runner.name,
      cwd,
      ...(typeof input.externalSessionId === 'string'
        ? { externalSessionId: input.externalSessionId }
        : {}),
      modelId: configuration.modelId,
      effort: configuration.effort,
      access: configuration.access,
      ...(typeof input.title === 'string' ? { title: input.title } : {}),
      ...(typeof input.customTitle === 'string' ? { customTitle: input.customTitle } : {})
    });
    if (input.bootstrapOnly === true) this.options.identity.markBootstrap(session.id);
    if (saveDefaults) database.saveRunnerDefaults(configuration);
    if (input.bootstrapOnly !== true) this.options.emitSession(session);
    return session;
  }

  private async updateConfiguration(input: Record<string, unknown>): Promise<unknown> {
    if (
      typeof input.sessionId !== 'string' ||
      (input.modelId === undefined && input.effort === undefined && input.access === undefined) ||
      Object.hasOwn(input, 'model') ||
      !validSessionOption(input.modelId) ||
      !validSessionEffort(input.effort) ||
      !validSessionOption(input.access)
    )
      throw new Error('SESSION_INVALID');
    const current =
      this.options.runtime.getAgentSession(input.sessionId) ??
      (await this.options.projection.createMetadataProjection(input.sessionId));
    if (
      current === undefined ||
      (typeof input.workspaceId === 'string' && input.workspaceId !== current.workspaceId)
    )
      throw new Error('SESSION_NOT_FOUND');
    if (
      current.runner === 'mar-agent' &&
      input.access !== undefined &&
      !['auto', 'full-access'].includes(input.access as string)
    )
      throw new Error('SESSION_INVALID');
    if (current.parentSessionId != null && typeof input.modelId === 'string') {
      const runner = this.options.runners.require(current.runner);
      runner.assertChildModel(input.modelId, runner.prepareExecutionContext(input));
    }
    const session = this.options.runtime.updateAgentSessionConfiguration({
      sessionId: current.id,
      ...(typeof input.modelId === 'string' ? { modelId: input.modelId } : {}),
      ...(typeof input.effort === 'string' ? { effort: input.effort } : {}),
      ...(typeof input.access === 'string' ? { access: input.access } : {})
    });
    if (session.externalSessionId !== null)
      this.options.database().saveNativeSessionMetadata({
        runner: session.runner,
        externalSessionId: session.externalSessionId,
        workspaceId: session.workspaceId,
        modelId: session.modelId,
        effort: session.effort,
        access: session.access
      });
    this.options.emitSession(session);
    return { session: this.options.present(session) };
  }

  // A pending promise is not proof of admission. Never await or replay the write
  // from a read, and never substitute the latest turn for the original input.
  private receipt(input: Record<string, unknown>) {
    if (
      typeof input.__startSource !== 'string' ||
      typeof input.__requestUserId !== 'number' ||
      typeof input.clientMessageId !== 'string'
    )
      throw Error('RESOURCE_ACCESS_DENIED');
    const cached = this.starts.get(startKey(input));
    if (
      !cached?.sessionId ||
      cached.source !== input.__startSource ||
      cached.userId !== input.__requestUserId
    )
      return { status: 'UNKNOWN' };
    const session = this.options.runtime.getAgentSession(cached.sessionId);
    if (!session || session.workspaceId !== input.workspaceId) return { status: 'UNKNOWN' };
    const clientMessageId = input.clientMessageId;
    const turn = retainedTurn(this.options.runtime, session, { clientMessageId });
    return {
      accepted: true,
      sessionId: session.id,
      status: turn.status,
      ...('turnId' in turn ? { turnId: turn.turnId } : {}),
      ...(this.options.workSignals?.edited({
        workspaceId: session.workspaceId,
        sessionId: session.id,
        clientMessageId
      })
        ? { edited: true }
        : {})
    };
  }
  private async start(input: Record<string, unknown>): Promise<unknown> {
    checkSessionAdmission(input);
    const attachments = parseMessageAttachments(input.attachments);
    if (
      typeof input.clientMessageId !== 'string' ||
      input.clientMessageId.length === 0 ||
      typeof input.content !== 'string' ||
      (input.content.length === 0 &&
        !(Array.isArray(input.attachmentIds) && input.attachmentIds.length > 0) &&
        attachments.length === 0)
    )
      throw new Error('MESSAGE_INVALID');
    if (
      input.deferredCommands !== undefined &&
      (!Array.isArray(input.deferredCommands) ||
        input.deferredCommands.some(
          (value) =>
            !isPlainRecord(value) ||
            typeof value.commandId !== 'string' ||
            typeof value.input !== 'string'
        ))
    )
      throw new Error('RUNNER_COMMAND_INVALID');
    const key = startKey(input);
    const origin = isPlainRecord(input.__marctlOrigin) ? input.__marctlOrigin : undefined;
    const userId = typeof input.__requestUserId === 'number' ? input.__requestUserId : undefined;
    const sourceId = typeof origin?.sessionId === 'string' ? origin.sessionId : undefined;
    const parentId = typeof input.parentSessionId === 'string' ? input.parentSessionId : undefined;
    const existing = this.starts.get(key);
    if (existing !== undefined) {
      if (
        existing.userId !== userId ||
        existing.source !== input.__startSource ||
        existing.sourceId !== sourceId ||
        existing.parentId !== parentId
      )
        throw new AgentError(
          'AGENT_START_INVALID',
          'This client message ID is already in use for a different session start.'
        );
      // Replaying a cached start cannot install a new completion listener.
      if (isPlainRecord(input.__delegatedWork) && input.__delegatedWork.binding)
        throw new Error('RUN_STATE_CONFLICT');
      return existing.result;
    }
    const start = this.startFresh(input);
    const receipt: SessionStartReceipt = {
      userId,
      sourceId,
      parentId,
      source: input.__startSource,
      result: start
    };
    this.starts.set(key, receipt);
    try {
      const result = await start;
      receipt.sessionId = result.auditReceipt.sessionId;
      return result;
    } catch (error) {
      // Late retries must replay the original cancellation or uncertain write, not start a Session.
      const code = safeErrorCode(error, 'SESSION_START_FAILED');
      if (code !== 'MESSAGE_INPUT_NOT_CONFIRMED' && code !== 'MESSAGE_SEND_CANCELLED')
        this.starts.delete(key);
      throw error;
    } finally {
      while (this.starts.size > 512) {
        const oldest = this.starts.keys().next().value as string | undefined;
        if (oldest === undefined || oldest === key) break;
        this.starts.delete(oldest);
      }
    }
  }

  private async startFresh(input: Record<string, unknown>) {
    const created = (await this.options.execute('session.create', {
      ...input,
      bootstrapOnly: true
    })) as { readonly session: NodeAgentSession };
    const bootstrapId = created.session.id;
    const identity = this.options.identity.wait(bootstrapId);
    try {
      if (Array.isArray(input.deferredCommands))
        for (const value of input.deferredCommands)
          if (isPlainRecord(value))
            await this.options.execute('session.command.execute', {
              sessionId: bootstrapId,
              commandId: value.commandId,
              input: value.input,
              ...(input.__requestUserId === undefined
                ? {}
                : { __requestUserId: input.__requestUserId }),
              ...(input.__usageGrant === undefined ? {} : { __usageGrant: input.__usageGrant }),
              ...(input.secretEnvironment === undefined
                ? {}
                : { secretEnvironment: input.secretEnvironment })
            });
      const interceptedId = this.options.interceptedSessionId(input.clientMessageId as string);
      const messageSessionId = interceptedId ?? bootstrapId;
      if (interceptedId !== undefined) this.options.identity.promote(bootstrapId, interceptedId);
      const executionContext = this.options.runners
        .require(created.session.runner)
        .prepareExecutionContext(input);
      const goalStart = (input as Record<PropertyKey, unknown>)[AGENT_GOAL_START] as
        AgentGoalStart | undefined;
      const goalSession =
        goalStart === undefined
          ? undefined
          : this.options.runtime.getAgentSession(messageSessionId);
      if (goalStart !== undefined && goalSession === undefined)
        throw new Error('SESSION_START_FAILED');
      const message = (
        goalStart === undefined
          ? await this.options.execute('session.message', {
              sessionId: messageSessionId,
              __delegatedWork: input.__delegatedWork,
              clientMessageId: input.clientMessageId,
              content: input.content,
              [ORCHESTRATION_INPUT_SOURCE]: (input as Record<PropertyKey, unknown>)[
                ORCHESTRATION_INPUT_SOURCE
              ],
              ...(input.__marctlOrigin === undefined
                ? {}
                : { __marctlOrigin: input.__marctlOrigin }),
              ...(input.__suppressNotifications === true ? { __suppressNotifications: true } : {}),
              ...(input.__requestUserId === undefined
                ? {}
                : { __requestUserId: input.__requestUserId }),
              ...(input.__usageGrant === undefined ? {} : { __usageGrant: input.__usageGrant }),
              ...(input.secretEnvironment === undefined
                ? {}
                : { secretEnvironment: input.secretEnvironment }),
              ...(input.personalInstructions === undefined
                ? {}
                : { personalInstructions: input.personalInstructions }),
              __intelligentUi: input.__intelligentUi,
              [RUNNER_EXECUTION_CONTEXT]: executionContext,
              ...(input.computerUse === undefined ? {} : { computerUse: input.computerUse }),
              ...(input.attachmentIds === undefined ? {} : { attachmentIds: input.attachmentIds }),
              ...(input.attachments === undefined ? {} : { attachments: input.attachments })
            })
          : await goalStart(goalSession!, executionContext)
      ) as {
        readonly run: NodeAgentRun;
        readonly delivery: string;
        readonly idempotent: boolean;
      };
      const nativeSessionId = await identity;
      const session = this.options.runtime.getAgentSession(nativeSessionId);
      const run = this.options.runtime.getWorkspaceRun(message.run.id, created.session.workspaceId);
      const turn = this.options.runtime.conversationTurnForRun(message.run.id);
      if (session === undefined || run === undefined || turn === undefined)
        throw new Error('SESSION_START_FAILED');
      const visibleTurn = visibleConversationTurn(turn);
      return {
        session: this.options.present(session),
        run,
        ...(visibleTurn === undefined ? {} : { turn: publicConversationTurn(visibleTurn) }),
        delivery: message.delivery,
        idempotent: message.idempotent,
        auditReceipt: {
          sessionId: session.id,
          conversationTitle: session.customTitle ?? session.runnerTitle ?? 'Untitled session',
          runId: run.id,
          inputMode: 'NEW_SESSION'
        }
      };
    } catch (error) {
      // A promoted Session may already contain the input; leave it with its Runner.
      if (safeErrorCode(error, 'SESSION_START_FAILED') === 'MESSAGE_INPUT_NOT_CONFIRMED')
        throw error;
      this.options.identity.reject(bootstrapId, 'SESSION_START_FAILED');
      const promotedSessionId = await identity.catch(() => undefined);
      if (promotedSessionId !== undefined)
        try {
          this.options.runtime.removeAgentSession(promotedSessionId);
        } catch {
          // A started Run owns the promoted Session and finishes normally.
        }
      throw error;
    }
  }
}

function record(data: unknown): Record<string, unknown> {
  return data !== null && typeof data === 'object' ? (data as Record<string, unknown>) : {};
}

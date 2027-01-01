import { helpCatalog } from '../../hosting/conversation-help.js';
import { conversationGoalTools } from './conversation-goal-tools.js';
import { workbenchDebugSkill } from './workbench-debug-skill.js';
import { miniAppSkill } from './mini-app-skill.js';
import {
  advancesVisibleResponse,
  performanceRequest,
  RunPerformanceState
} from '../../service/run-performance.js';
import { matchesSteerConfiguration } from './execution-input.js';
import { ConversationSandboxes, type ConversationSandbox } from './conversation-sandboxes.js';
import { composerVisibleText, projectModelQuotes } from '@myagentroam/protocol';
import { ConversationApprovals } from './conversation-approvals.js';
import { conversationAutomationTools } from './conversation-automation-tools.js';
import { readFile } from 'node:fs/promises';
import { memoryTools, readMemoryPage, type MessageFollows } from './memory-tools.js';
import { bundledCommands, commandVersions } from '../../bundled-commands.js';
import { createHash } from 'node:crypto';
import { isPlainRecord } from '../../util/records.js';
import path from 'node:path';
import {
  LocalAgentHost,
  type AgentHost,
  type ToolExecutionContext,
  type WorkspacePathMount
} from '@myagentroam/agent/host';
import {
  AgentError,
  createAgent,
  generateSessionTitle,
  openAgentSessionCatalog,
  type Agent,
  type AgentEvent,
  type AgentSessionHistoryEntry,
  type AgentSessionCatalog,
  type ToolExecutionResult
} from '@myagentroam/agent';
import type { NativeTranscriptImageAttachment } from '../../native-transcript-model.js';
import type { NodeConversationTurn } from '../../runtime-model.js';
import {
  activeConversationItem,
  projectConversationEvent,
  runConversationItemId
} from '../../session/runtime/conversation-projection.js';
import { projectConversationWorkProcesses } from '../../session/runtime/work-process.js';
import {
  conversationChangePath,
  isConversationPreferencePath
} from '../../hosting/conversation-file-projection.js';
import { projectMarAgentHistory } from './history-projection.js';
import {
  observeMarAgentCompactEvent,
  startMarAgentTitleObservation,
  type MarAgentStatusRecorder
} from './system-status-events.js';
import type {
  ConversationRuntime,
  ConversationRuntimeEvent,
  ConversationRuntimeHandle,
  ConversationRuntimeHistoryInput,
  ConversationRuntimeHistoryPage,
  ConversationRuntimeRollbackInput,
  ConversationRuntimeRunInput,
  ConversationRuntimeSessionInput
} from '../../hosting/runtime-contracts.js';
import {
  marInputTime,
  HostedGoalProgress,
  MarAgentConversationNormalizer,
  type MarAgentGeneratedImageArtifact,
  type MarAgentNormalizedItem
} from './conversation-normalizer.js';
import {
  conversationGeneratedImagesDisplayDirectory,
  conversationImageRunId,
  marAgentGeneratedImageSources,
  marAgentGeneratedImagesDirectory
} from './generated-images.js';
import {
  MarAgentRuntimeModelFactory,
  sdkModelConfigurations,
  type MarAgentRuntimeModel
} from './runtime-model-factory.js';
import { createWebToolsExtensions } from './web-tools-extensions.js';
import { conversationBrowserExtensions } from './browser-use-extensions.js';
import { combineExecutionExtensions } from './execution-extensions.js';
import {
  compactRuntimeConfigurations,
  updateMarAgentCompactState,
  type MarAgentCompactState
} from './compact-extensions.js';
import { marAgentRuntimeExtensionSource } from './runtime-extensions.js';
import { webSessionScope, type WebFetchHandler } from '../../service/web-fetch-contracts.js';
import { connectorBindingsForScene } from '../../connectors/version-reference.js';
import { ConnectorExecutionLoader } from '../../connectors/execution-loader.js';
import type { LoadedConnectorExecution } from '../../connectors/execution-loader.js';
import { MAR_AGENT_HISTORY_PRUNE_POLICY } from './history-prune-policy.js';

export type { HostedLocalAgentHostInput } from './conversation-sandboxes.js';
import type { HostedLocalAgentHostInput } from './conversation-sandboxes.js';

interface MarAgentConversationRuntimeOptions {
  readonly recordSystemStatus?: MarAgentStatusRecorder;
  readonly publishModelResource?: (
    image: Parameters<NonNullable<AgentHost['publishModelResource']>>[0],
    context: Parameters<NonNullable<AgentHost['publishModelResource']>>[1] & {
      conversationId: string;
    }
  ) => ReturnType<NonNullable<AgentHost['publishModelResource']>>;
  readonly createAgent?: typeof createAgent;
  readonly generateTitle?: typeof generateSessionTitle;
  readonly createHost?: (input: HostedLocalAgentHostInput) => AgentHost;
  readonly openCatalog?: typeof openAgentSessionCatalog;
  readonly now?: () => number;
  readonly onEvent?: (conversationId: string, event: AgentEvent) => Promise<void> | void;
  readonly webSearch?: (
    input: { query: string; maxResults: number },
    signal: AbortSignal
  ) => Promise<ToolExecutionResult>;
  readonly webFetch?: WebFetchHandler;
  readonly invalidateWebSession?: (homeDirectory: string, sessionId?: string) => void;
  readonly modelFactory?: Pick<MarAgentRuntimeModelFactory, 'create'>;
  readonly connectorLoader?: ConnectorExecutionLoader;
  readonly registerNativeImages?: (
    runId: string,
    roots: readonly string[],
    images: readonly NativeTranscriptImageAttachment[]
  ) => readonly Record<string, unknown>[];
}

interface ActiveExecution {
  readonly projection: HostedTurnProjection;
  readonly handle: ConversationRuntimeHandle;
  readonly completion: Promise<unknown>;
}

/**
 * Owns hosted Run bindings and event projection. ConversationSandboxes owns idle SDK and Linux resources.
 */
export class MarAgentConversationRuntime implements ConversationRuntime {
  readonly #createAgent: typeof createAgent;
  readonly #generateTitle: typeof generateSessionTitle;
  readonly #createHost: (input: HostedLocalAgentHostInput) => AgentHost;
  readonly #publishModelResource: MarAgentConversationRuntimeOptions['publishModelResource'];
  readonly #openCatalog: typeof openAgentSessionCatalog;
  readonly #now: () => number;
  readonly #onEvent:
    ((conversationId: string, event: AgentEvent) => Promise<void> | void) | undefined;
  readonly #webSearch:
    | ((
        input: { query: string; maxResults: number },
        signal: AbortSignal
      ) => Promise<ToolExecutionResult>)
    | undefined;
  readonly #webFetch: WebFetchHandler | undefined;
  readonly #invalidateWebSession: MarAgentConversationRuntimeOptions['invalidateWebSession'];
  readonly #sandboxes = new ConversationSandboxes();
  readonly #active = new Map<string, ActiveExecution>();
  readonly #modelFactory: Pick<MarAgentRuntimeModelFactory, 'create'>;
  readonly #connectorLoader: ConnectorExecutionLoader | undefined;
  readonly #registerNativeImages:
    | ((
        runId: string,
        roots: readonly string[],
        images: readonly NativeTranscriptImageAttachment[]
      ) => readonly Record<string, unknown>[])
    | undefined;
  readonly #recordSystemStatus: MarAgentStatusRecorder | undefined;
  readonly #compactStarts = new Map<string, number>();

  constructor(options: MarAgentConversationRuntimeOptions = {}) {
    this.#publishModelResource = options.publishModelResource;
    this.#createAgent = options.createAgent ?? createAgent;
    this.#generateTitle = options.generateTitle ?? generateSessionTitle;
    this.#createHost =
      options.createHost ?? (({ extensions: _extensions, ...input }) => new LocalAgentHost(input));
    this.#openCatalog = options.openCatalog ?? openAgentSessionCatalog;
    this.#now = options.now ?? Date.now;
    this.#onEvent = options.onEvent;
    this.#webSearch = options.webSearch;
    this.#webFetch = options.webFetch;
    this.#invalidateWebSession = options.invalidateWebSession;
    this.#registerNativeImages = options.registerNativeImages;
    this.#recordSystemStatus = options.recordSystemStatus;
    this.#modelFactory =
      options.modelFactory ??
      new MarAgentRuntimeModelFactory({
        resolve: async () => {
          throw new Error('MAR_AGENT_RUNTIME_CREDENTIALS_UNSUPPORTED');
        }
      });
    this.#connectorLoader = options.connectorLoader;
  }

  async createSession(
    input: ConversationRuntimeSessionInput
  ): Promise<{ readonly sessionId: string }> {
    if (input.fork) {
      const { homeDirectory, sessionId, ...boundary } = input.fork;
      const catalog = await this.#openCatalog({ homeDirectory });
      try {
        const session = await catalog.fork(sessionId, {
          ...boundary,
          title: 'Fork',
          isolatedTarget: {
            homeDirectory: input.homeDirectory,
            notice: [
              'This conversation was forked from another conversation.',
              'The preceding messages are inherited history.',
              'Uploaded and generated files were not copied.',
              'Do not assume those files are available.'
            ].join('\n')
          }
        });
        return { sessionId: session.id };
      } finally {
        await catalog.close();
      }
    }
    const { agent, closeConnectors } = await this.#createRuntime(input);
    try {
      const session = await agent.createSession({
        workspace: '/workspace'
      });
      return { sessionId: session.id };
    } finally {
      await agent.dispose().catch(() => undefined);
      await closeConnectors();
    }
  }

  async readToolResultResource(
    input: {
      homeDirectory: string;
      sessionId: string;
      sourceWorkspacePath?: string;
    } & import('@myagentroam/protocol').ToolResultResourceInput
  ) {
    const catalog = await this.#openCatalog({ homeDirectory: input.homeDirectory });
    try {
      return await catalog.readToolResultResource(input.sessionId, {
        resourceRef: input.resourceRef,
        allowFileChange: (path) =>
          conversationChangePath(path, input.sourceWorkspacePath) !== undefined,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes })
      });
    } finally {
      await catalog.close();
    }
  }

  async pruneSessionHistory(input: {
    homeDirectory: string;
    sessionId: string;
    requiredClientMessageId?: string;
  }) {
    const catalog = await this.#openCatalog({ homeDirectory: input.homeDirectory });
    try {
      const result = await catalog.pruneSessionHistory(
        input.sessionId,
        input.requiredClientMessageId
          ? {
              ...MAR_AGENT_HISTORY_PRUNE_POLICY,
              requiredClientMessageId: input.requiredClientMessageId
            }
          : MAR_AGENT_HISTORY_PRUNE_POLICY
      );
      if (result.pruned) {
        await this.#sandboxes.release(input.sessionId);
        this.#invalidateWebSession?.(input.homeDirectory, input.sessionId);
      }
      return result;
    } finally {
      await catalog.close();
    }
  }

  async memoryPage(
    input: ConversationRuntimeHistoryInput,
    read: import('@myagentroam/protocol').MemoryRead,
    messageFollows: MessageFollows
  ) {
    const catalog = await this.#openCatalog({ homeDirectory: input.homeDirectory });
    try {
      return await readMemoryPage(
        (cursor) => catalog.history(input.sessionId, { limit: 500, ...(cursor ? { cursor } : {}) }),
        read,
        messageFollows
      );
    } finally {
      await catalog.close();
    }
  }

  async history(input: ConversationRuntimeHistoryInput): Promise<ConversationRuntimeHistoryPage> {
    // Freeze the prefix at the Watch watermark, before the first await. Deltas during the
    // catalog read are delivered after the snapshot and must not be included twice.
    // Settlement can release the handle during that same read. Its identity belongs to
    // the captured prefix, not to whichever execution is active when the catalog returns.
    const active = this.#active.get(input.sessionId);
    const runId = active?.handle.run.id;
    const live = active?.projection.turn;
    const catalog = await this.#openCatalog({ homeDirectory: input.homeDirectory });
    try {
      const limit = Math.min(Math.max(input.limit ?? 10, 1), 100);
      let cursor =
        input.cursor === undefined
          ? undefined
          : decodeConversationHistoryCursor(input.cursor, input.sessionId);
      const pages: AgentSessionHistoryEntry[][] = [];
      const boundaries = new Set<string | null>();
      const turnIds = new Set<string>();
      let pruned = false;
      do {
        const page = await catalog.history(input.sessionId, {
          limit: Math.min(1000, Math.max(100, limit * 20)),
          ...(cursor === undefined ? {} : { cursor })
        });
        pruned ||= page.pruned === true;
        pages.push(page.entries);
        for (const id of page.forkAfterTurnIds ?? []) boundaries.add(id);
        for (const entry of page.entries) {
          const turnId = historyEntryTurnId(entry);
          if (turnId !== undefined) turnIds.add(turnId);
        }
        cursor = page.nextCursor;
      } while (cursor !== undefined && turnIds.size <= limit);
      // Pages arrive newest-first. Materialize and normalize their history only once.
      const entries = pages.reverse().flat();
      const turns = projectMarAgentHistory(historySession(input), entries, {
        forkAfterTurnIds: boundaries,
        ...hostedFilePolicy(input.sourceWorkspacePath),
        registerInputImages: (entry) => this.#registerInputImages(input, entry),
        registerGeneratedImages: (sessionId, images) =>
          this.#registerGeneratedImages(input, sessionId, images)
      });
      // Only a matching live Execution can restore activity when a Watch opens mid-Turn.
      const activeEntry =
        runId &&
        entries.find(
          (entry) =>
            (entry.kind === 'user' ? entry.executionId : entry.event.executionId) === runId &&
            historyEntryTurnId(entry) !== undefined
        );
      const activeTurnId = activeEntry && historyEntryTurnId(activeEntry);
      const selected = turns.slice(-limit).map((turn) => {
        if (runId === undefined || turn.id !== activeTurnId || turn.completedAt !== null)
          return projectConversationWorkProcesses(turn);
        return projectConversationWorkProcesses(activeHostedTurn(turn, runId, live));
      });
      const earliestTurnId = selected[0]?.id;
      const earliestSequence =
        earliestTurnId === undefined
          ? undefined
          : entries.find((entry) => historyEntryTurnId(entry) === earliestTurnId)?.sequence;
      const nextCursor =
        turns.length > selected.length && earliestSequence !== undefined
          ? encodeConversationHistoryCursor(input.sessionId, earliestSequence)
          : null;
      return {
        turns: selected,
        nextCursor,
        ...(pruned && nextCursor === null ? { pruned: true as const } : {})
      };
    } finally {
      await catalog.close();
    }
  }

  async rollback(
    input: ConversationRuntimeRollbackInput
  ): Promise<{ readonly lastActivityAt: number }> {
    await this.releaseSession(input);
    const catalog = await this.#openCatalog({ homeDirectory: input.homeDirectory });
    try {
      const rolledBack = await catalog.rollback(
        input.sessionId,
        input.beforeInput === undefined
          ? { boundaryTurnId: input.boundaryTurnId }
          : { beforeInput: input.beforeInput }
      );
      this.#invalidateWebSession?.(input.homeDirectory, input.sessionId);
      return { lastActivityAt: Date.parse(rolledBack.lastActivityAt) };
    } catch (error) {
      if (error instanceof AgentError) throw new Error(error.code, { cause: error });
      throw error;
    } finally {
      await catalog.close().catch(() => undefined);
    }
  }

  invalidateWebStorage(homeDirectory: string): void {
    this.#invalidateWebSession?.(homeDirectory);
  }

  async startRun(input: ConversationRuntimeRunInput): Promise<ConversationRuntimeHandle> {
    if (this.#active.has(input.sessionId)) throw new Error('CONVERSATION_RUN_ACTIVE');
    const projection = new HostedTurnProjection(input.sessionId);
    const approvals = new ConversationApprovals((executionId, item) => {
      const base = {
        executionId,
        turnId: projection.turn?.id ?? executionId,
        sequence: projection.sequence,
        createdAt: this.#now()
      };
      projection.apply(base, 'conversation.item', item);
      void input.onEvent?.({ ...base, kind: 'ITEM', payload: { item } });
      if (item.status === 'PENDING')
        input.onApproval?.(executionId, String(item.payload.approvalId));
    }, this.#now);
    const { agent, closeConnectors, models, sandbox } = await this.#createRuntime(
      {
        ...input,
        onModelUsage: (observation) => {
          const request = performanceRequest(observation);
          const runId = observation.executionId;
          if (request && runId && projection.performance.updateUsage(runId, runId, request)) {
            input.onPerformance?.(projection.performance.value!);
          }
          return input.onModelUsage?.(observation);
        }
      },
      input.signal,
      approvals.request
    );
    const titleController = new AbortController();
    let metadata: Awaited<ReturnType<Agent['getSession']>> | undefined;
    let execution: ReturnType<Awaited<ReturnType<Agent['openSession']>>['run']>;
    let session: Awaited<ReturnType<Agent['openSession']>>;
    try {
      input.signal?.throwIfAborted();
      metadata = await agent.getSession(input.sessionId).catch(() => undefined);
      input.signal?.throwIfAborted();
      session = await agent.openSession(input.sessionId);
      input.signal?.throwIfAborted();
      // A fence can still win while the SDK opens the session. Never yield after reservation.
      input.signal?.throwIfAborted();
      input.reserveExecution?.();
      const modelText = projectModelQuotes(input.prompt);
      execution = session.run({
        prompt: input.userPrompt,
        ...(modelText === input.userPrompt ? {} : { modelText }),
        clientMessageId: input.clientMessageId,
        modelId: input.modelId,
        ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
        permissionMode: 'auto',
        images: input.images ?? []
      });
      input.marapp?.bind((artifact) => execution.publishArtifact!('mini_app_artifact', artifact));
    } catch (error) {
      await (sandbox ?? agent).dispose().catch(() => undefined);
      await closeConnectors();
      throw error;
    }
    const startedAt = this.#now();
    let settled = false;
    const goalProgress = input.goal ? new HostedGoalProgress() : undefined;
    const normalizer = new MarAgentConversationNormalizer(
      hostedFilePolicy(input.sourceWorkspacePath)
    );

    const titlePrompt = input.attachmentIds.length
      ? composerVisibleText(input.userPrompt)
      : projectModelQuotes(input.userPrompt);
    const titleInputCommitted = Promise.withResolvers<boolean>();
    const automaticTitle = titleInputCommitted.promise
      .then(async (committed) => {
        if (committed && metadata?.automaticTitlePending) {
          const record = startMarAgentTitleObservation(this.#recordSystemStatus);
          if (titleController.signal.aborted) {
            record('cancelled');
            return undefined;
          }
          let title: string | undefined;
          try {
            title = await this.#generateTitle({
              models: sdkModelConfigurations(
                models.filter((model) =>
                  input.models.some((candidate) => candidate.id === model.id)
                )
              ),
              currentModelId: input.modelId,
              prompt: titlePrompt,
              ...(input.onModelUsage === undefined
                ? {}
                : {
                    onModelUsage: (usage: import('@myagentroam/agent').ModelRequestUsage) =>
                      input.onModelUsage!({
                        ...usage,
                        sessionId: input.sessionId,
                        executionId: execution.executionId,
                        purpose: 'title',
                        agentRole: 'root'
                      })
                  }),
              signal: titleController.signal
            });
          } catch {
            record(titleController.signal.aborted ? 'cancelled' : 'generation');
            if (titleController.signal.aborted) return undefined;
            return this.#readGeneratedTitle(input.homeDirectory, input.sessionId);
          }
          if (titleController.signal.aborted) {
            record('cancelled');
            return undefined;
          }
          if (!title) record('invalid_title');
          else {
            try {
              const saved = await agent.setSessionTitle(input.sessionId, title, {
                automatic: true,
                expectedTitle: metadata.title,
                executionId: execution.executionId
              });
              record(saved ? 'saved' : 'condition_miss');
              if (saved && !titleController.signal.aborted) return title;
            } catch {
              record('persistence');
            }
          }
        }
        if (titleController.signal.aborted) return undefined;
        // A later Run can restore a native title that was not projected into the manifest.
        return this.#readGeneratedTitle(input.homeDirectory, input.sessionId);
      })
      .catch(() => undefined);
    const completion = (async () => {
      let finished = false;
      try {
        for await (const event of execution) {
          goalProgress?.observe(event);
          sandbox?.observe(event);
          if (this.#recordSystemStatus !== undefined)
            observeMarAgentCompactEvent(event, this.#compactStarts, this.#recordSystemStatus);
          if (event.type === 'input.committed' && titlePrompt.trim().length > 0)
            titleInputCommitted.resolve(true);
          await this.#onEvent?.(input.conversationId, event);
          if (event.type === 'model.performance') {
            projection.performance.update({
              runId: event.executionId,
              latencyMs: event.latencyMs,
              tokensPerSecond: event.tokensPerSecond
            });
            input.onPerformance?.(projection.performance.value!);
            continue;
          }
          for (const projected of projectHostedEvent(
            normalizer,
            projection,
            event,
            {
              clientMessageId: input.clientMessageId,
              prompt: input.userPrompt,
              timestamp: execution.initialInputTimestamp
            },
            (sessionId, images) => this.#registerGeneratedImages(input, sessionId, images)
          ))
            await input.onEvent?.(projected);
        }
        const result = await execution.result();
        finished = true;
        titleInputCommitted.resolve(false);
        await automaticTitle;
        return {
          ...(goalProgress ? { goalProgress: goalProgress.progressed } : {}),
          status:
            result.status === 'completed'
              ? ('SUCCEEDED' as const)
              : result.status === 'cancelled'
                ? ('INTERRUPTED' as const)
                : ('FAILED' as const),
          completedAt: this.#now()
        };
      } catch {
        return {
          status: 'FAILED' as const,
          completedAt: this.#now()
        };
      } finally {
        titleController.abort();
        titleInputCommitted.resolve(false);
        await automaticTitle;
        settled = true;
        try {
          if (sandbox && finished) await this.#sandboxes.park(input.sessionId, sandbox);
          else await (sandbox ?? agent).dispose().catch(() => undefined);
          await closeConnectors();
        } finally {
          this.#active.delete(input.sessionId);
        }
      }
    })();
    const bindings = connectorBindingsForScene(input.connectors ?? [], 'HOSTED');
    const model = input.models.find((m) => m.id === input.modelId);
    const handle: ConversationRuntimeHandle = {
      approvals,
      get performance() {
        return projection.performance.value;
      },
      acceptsImages: model?.inputCapabilities.includes('IMAGE') ?? false,
      run: {
        id: execution.executionId,
        status: 'RUNNING',
        startedAt,
        completedAt: null
      },
      automaticTitle,
      completion,
      steer: (request) => {
        if (
          settled ||
          this.#active.get(input.sessionId)?.handle !== handle ||
          !model ||
          !matchesSteerConfiguration(model, input.reasoningEffort, bindings, request)
        )
          return Promise.resolve({ status: 'notAccepted' });
        return session.steer({
          expectedExecutionId: execution.executionId,
          prompt: request.prompt,
          modelText: projectModelQuotes(request.modelText),
          ...(request.images ? { images: request.images } : {}),
          clientMessageId: request.clientMessageId
        });
      },
      cancel: (reason = 'interrupt') => {
        if (settled || this.#active.get(input.sessionId)?.handle !== handle) return false;
        if (reason === 'shutdown') titleController.abort();
        execution.cancel();
        return true;
      }
    };
    this.#active.set(input.sessionId, { handle, completion, projection });
    const abort = () => {
      handle.cancel();
    };
    if (input.signal?.aborted) abort();
    else input.signal?.addEventListener('abort', abort, { once: true });
    try {
      if ((await execution.initialInputCommit()) !== true) {
        handle.cancel();
        await completion.catch(() => undefined);
        input.signal?.throwIfAborted();
        throw new Error('MESSAGE_INPUT_NOT_CONFIRMED');
      }
      return handle;
    } finally {
      input.signal?.removeEventListener('abort', abort);
    }
  }

  async releaseSession(input: ConversationRuntimeHistoryInput): Promise<void> {
    const active = this.#active.get(input.sessionId);
    if (active) {
      active.handle.cancel('shutdown');
      await active.completion.catch(() => undefined);
    }
    await this.#sandboxes.release(input.sessionId);
  }

  async dispose(): Promise<void> {
    const active = [...this.#active.values()];
    for (const execution of active) {
      execution.handle.cancel('shutdown');
    }
    await Promise.allSettled(active.map((execution) => execution.completion));
    await this.#sandboxes.dispose();
  }

  async #readGeneratedTitle(homeDirectory: string, sessionId: string): Promise<string | undefined> {
    const catalog = await this.#openCatalog({ homeDirectory });
    try {
      let cursor: string | undefined;
      do {
        const page = await catalog.list({
          limit: 200,
          ...(cursor === undefined ? {} : { cursor })
        });
        const session = page.sessions.find((candidate) => candidate.id === sessionId);
        if (session !== undefined) {
          const title = session.title.trim().replace(/\s+/g, ' ').slice(0, 160);
          return title.length === 0 || title.toLocaleLowerCase() === 'new session'
            ? undefined
            : title;
        }
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return undefined;
    } finally {
      await catalog.close();
    }
  }

  async #createRuntime(
    input: ConversationRuntimeSessionInput | ConversationRuntimeRunInput,
    signal?: AbortSignal,
    approval?: AgentHost['requestToolApproval']
  ): Promise<{
    readonly agent: Agent;
    readonly closeConnectors: () => Promise<void>;
    readonly sandbox: ConversationSandbox | undefined;
    readonly models: readonly MarAgentRuntimeModel[];
  }> {
    signal?.throwIfAborted();
    const generatedImageDisplayDirectory =
      'sessionId' in input
        ? conversationGeneratedImagesDisplayDirectory(input.sessionId)
        : undefined;
    let host: AgentHost | undefined;
    let models: MarAgentRuntimeModel[] = [];
    const runInput = 'clientMessageId' in input ? input : undefined;
    let connectorExecution: LoadedConnectorExecution | undefined;
    let connectorResourcesTransferred = false;
    const compact = 'compact' in input ? input.compact : undefined;
    let sandbox: ConversationSandbox | undefined;
    const closeConnectors = async () => {
      if (connectorExecution !== undefined) await connectorExecution.dispose();
      else if (runInput?.connectorReferences !== undefined && !connectorResourcesTransferred)
        await Promise.allSettled(
          runInput.connectorReferences.map((reference) => reference.release())
        );
    };
    try {
      signal?.throwIfAborted();
      sandbox = runInput ? await this.#sandboxes.acquire(runInput) : undefined;
      const compactState: MarAgentCompactState = sandbox?.compact ?? { revision: 0 };
      models = this.#modelFactory.create(compactRuntimeConfigurations(input.models, compact), {
        ...(input.runtimeScopeId === undefined ? {} : { runtimeScopeId: input.runtimeScopeId }),
        executionId: 'clientMessageId' in input ? input.clientMessageId : input.conversationId
      });
      updateMarAgentCompactState(
        compactState,
        compact,
        models,
        input.models.map((model) => model.id)
      );
      const selectedModelId = 'defaultModelId' in input ? input.defaultModelId : input.modelId;
      if ((runInput?.connectors?.length ?? 0) > 0) {
        if (!this.#connectorLoader || !runInput?.runtimeScopeId)
          throw new Error('CONNECTOR_EXECUTION_UNAVAILABLE');
        const imageDirectory = marAgentGeneratedImagesDirectory(
          input.homeDirectory,
          runInput!.sessionId
        );
        if (imageDirectory === undefined) throw new Error('CONNECTOR_EXECUTION_UNAVAILABLE');
        connectorResourcesTransferred = true;
        connectorExecution = await this.#connectorLoader.load(runInput.connectors!, {
          scene: 'HOSTED',
          runtimeScopeId: runInput.runtimeScopeId,
          executionId: runInput.clientMessageId,
          references: runInput.connectorReferences ?? [],
          signal: signal ?? new AbortController().signal,
          sessionDirectory: path.dirname(imageDirectory),
          ...(generatedImageDisplayDirectory === undefined
            ? {}
            : { displayDirectory: generatedImageDisplayDirectory }),
          readImage: async (imagePath, executionContext: ToolExecutionContext) => {
            const result = await host!.executeTool(
              { name: 'view_image', arguments: { path: imagePath } },
              executionContext
            );
            const image = result.images?.length === 1 ? result.images[0] : undefined;
            if (image?.dataBase64 === undefined) throw new Error('MAR_AGENT_TOOL_OUTPUT_INVALID');
            return { mimeType: image.mimeType, data: Buffer.from(image.dataBase64, 'base64') };
          }
        });
      }
      const webAccess = 'webAccess' in input && input.webAccess;
      const combinedExtensions = combineExecutionExtensions(
        ...(runInput?.goal ? [conversationGoalTools(runInput.sessionId, runInput.goal)] : []),
        ...(runInput?.guaranteedCommands?.['playwright-cli']
          ? [conversationBrowserExtensions(runInput.browserUse)]
          : []),
        ...(runInput?.marctl
          ? [
              {
                skills: [
                  {
                    name: 'marctl',
                    description:
                      'Use marctl across authorized workspaces to query and dispatch work, manage goals and schedules, follow results, handle approvals, use terminals, files and Computer Use. Run marctl --help via run_command.',
                    requiredTools: ['run_command'],
                    load: () =>
                      readFile(
                        new URL(import.meta.resolve('@myagentroam/marctl/src/collaboration.md')),
                        'utf8'
                      )
                  }
                ]
              }
            ]
          : []),
        ...(runInput
          ? [
              conversationAutomationTools(
                runInput.sessionId,
                runInput.automationTool,
                runInput.notify,
                runInput.deliver
              )
            ]
          : []),
        ...(runInput?.helpDirectory
          ? [{ skillCatalogs: [helpCatalog(runInput.helpDirectory)] }]
          : []),
        ...(runInput ? [{ skills: [workbenchDebugSkill] }] : []),
        ...(runInput?.marapp ? [{ skills: [miniAppSkill(runInput.marapp.palette)] }] : []),
        ...('memory' in input && input.memory && input.memoryRecall
          ? [memoryTools(input.sessionId, input.memory.recallId, input.memoryRecall)]
          : []),
        ...(connectorExecution === undefined ? [] : [connectorExecution.extensions]),
        createWebToolsExtensions({
          enabled: webAccess,
          ...('searchBackendAvailable' in input && input.searchBackendAvailable !== undefined
            ? { searchBackendAvailable: input.searchBackendAvailable }
            : {}),
          conversationSearchModelIds: models
            .filter((model) => model.hostedWebSearch)
            .map((model) => model.id),
          hostedWebSearch:
            models.find((model) => model.id === selectedModelId)?.hostedWebSearch ?? false,
          ...(this.#webSearch === undefined ? {} : { webSearch: this.#webSearch }),
          ...(this.#webFetch === undefined
            ? {}
            : {
                webFetch: (request, signal, sessionId) =>
                  this.#webFetch!(
                    request,
                    signal,
                    webSessionScope('hosted', input.homeDirectory, sessionId)
                  )
              })
        })
      );
      const extensions = {
        ...combinedExtensions,
        environment: {
          ...runInput?.executionEnvironment,
          ...combinedExtensions.environment,
          ...connectorExecution?.environment
        }
      };
      const conversationId = input.conversationId;
      const options: HostedLocalAgentHostInput = {
        ...(this.#publishModelResource === undefined
          ? {}
          : {
              publishModelResource: (image, context) =>
                this.#publishModelResource!(image, { ...context, conversationId })
            }),
        mode: 'node',
        homeDirectory: input.homeDirectory,
        workspace: input.workspaceDirectory,
        environment: hostedEnvironment(),
        guaranteedCommands: runInput?.guaranteedCommands ?? commandVersions(bundledCommands()),
        processExecutor: input.processExecutor,
        restrictPaths: true,
        workspaceWritable: false,
        pathMounts: hostedPathMounts(input)
      };
      host =
        sandbox?.host ??
        this.#createHost({
          ...options,
          ...(sandbox
            ? sandbox.ports
            : {
                approval,
                ...(runInput?.onModelUsage ? { modelUsage: runInput.onModelUsage } : {})
              }),
          extensions
        });
      if (sandbox && runInput) sandbox.bind(host, runInput, approval, extensions);
      else if (host instanceof LocalAgentHost) host.bindExecutionExtensions(extensions);
      const defaultModelId = 'defaultModelId' in input ? input.defaultModelId : input.modelId;
      const catalog = {
        defaultModelId,
        models: sdkModelConfigurations(
          models.filter((model) => input.models.some((candidate) => candidate.id === model.id))
        )
      };
      let agent = sandbox?.agent;
      if (agent) {
        await agent.reconfigureModels(catalog);
        agent.setSystemInstruction(input.systemInstruction);
      } else {
        agent = await this.#createAgent({
          mode: 'node',
          recentDialogueLimits: { maxTurns: 10, maxTokens: 20_000 },
          host,
          ...catalog,
          extensions:
            sandbox?.extensions() ??
            marAgentRuntimeExtensionSource(
              compactState,
              (sessionId) => sessionId === runInput?.sessionId && runInput.intelligentUi === true,
              runInput ? () => runInput : undefined
            ),
          workspaceMapping: { logicalPath: '/workspace', physicalPath: input.workspaceDirectory },
          systemInstruction: input.systemInstruction
        });
        if (sandbox) sandbox.agent = agent;
      }
      return { agent, models, closeConnectors, sandbox };
    } catch (error) {
      await (sandbox ?? host)?.dispose().catch(() => undefined);
      await closeConnectors();
      await Promise.allSettled(
        models.flatMap((model) =>
          model.credentialProvider ? [model.credentialProvider.close()] : []
        )
      );
      throw error;
    }
  }

  #registerGeneratedImages(
    input: Pick<
      ConversationRuntimeHistoryInput | ConversationRuntimeRunInput,
      'conversationId' | 'sessionId' | 'homeDirectory'
    >,
    eventSessionId: string,
    artifacts: readonly MarAgentGeneratedImageArtifact[]
  ): readonly Record<string, unknown>[] {
    if (eventSessionId !== input.sessionId) return [];
    const root = marAgentGeneratedImagesDirectory(input.homeDirectory, input.sessionId);
    if (root === undefined) return [];
    const images = marAgentGeneratedImageSources(input.homeDirectory, input.sessionId, artifacts);
    return images.length === 0
      ? []
      : (this.#registerNativeImages?.(
          conversationImageRunId(input.conversationId),
          [root],
          images
        ) ?? []);
  }

  #registerInputImages(
    input: Pick<ConversationRuntimeHistoryInput, 'conversationId' | 'sessionId' | 'homeDirectory'>,
    entry: Extract<AgentSessionHistoryEntry, { readonly kind: 'user' }>
  ): readonly (Record<string, unknown> | undefined)[] {
    if (
      entry.sessionId !== input.sessionId ||
      entry.images === undefined ||
      entry.images.length === 0
    )
      return [];
    const readableImages = entry.images.flatMap((image, imageIndex) =>
      image.readable
        ? [
            {
              image,
              imageIndex
            }
          ]
        : []
    );
    if (readableImages.length === 0) return [];
    const registeredImages =
      this.#registerNativeImages?.(
        conversationImageRunId(input.conversationId),
        [],
        readableImages.map(({ image, imageIndex }) => ({
          name: image.name,
          mime: image.mimeType,
          byteSize: image.byteSize,
          sourceId: `${entry.sessionId}:${entry.sequence}:${imageIndex}`,
          read: () =>
            this.#readInputImage(input.homeDirectory, entry.sessionId, entry.sequence, imageIndex, {
              name: image.name,
              mimeType: image.mimeType,
              byteSize: image.byteSize
            })
        }))
      ) ?? [];
    let registeredIndex = 0;
    return entry.images.map((image) =>
      image.readable ? registeredImages[registeredIndex++] : undefined
    );
  }

  async #readInputImage(
    homeDirectory: string,
    sessionId: string,
    sequence: number,
    imageIndex: number,
    expected: { readonly name: string; readonly mimeType: string; readonly byteSize: number }
  ) {
    let catalog: AgentSessionCatalog | undefined;
    try {
      catalog = await this.#openCatalog({ homeDirectory });
      const image = await catalog.readImage(sessionId, { sequence, imageIndex });
      if (
        image === undefined ||
        image.name !== expected.name ||
        image.mimeType !== expected.mimeType ||
        image.byteSize !== expected.byteSize
      )
        return undefined;
      return {
        name: image.name,
        mime: image.mimeType,
        dataBase64: image.dataBase64
      };
    } catch {
      return undefined;
    } finally {
      await catalog?.close().catch(() => undefined);
    }
  }
}

function historySession(input: ConversationRuntimeHistoryInput) {
  return {
    id: input.sessionId,
    modelId: input.modelId ?? null,
    effort: null,
    access: 'auto'
  } as const;
}

function historyEntryTurnId(entry: AgentSessionHistoryEntry): string | undefined {
  return entry.kind === 'user' ? entry.turnId : entry.event.turnId;
}

function encodeConversationHistoryCursor(sessionId: string, beforeSequence: number): string {
  return Buffer.from(JSON.stringify({ version: 1, sessionId, beforeSequence }), 'utf8').toString(
    'base64url'
  );
}

function decodeConversationHistoryCursor(cursor: string, sessionId: string): string {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      readonly version?: unknown;
      readonly sessionId?: unknown;
      readonly beforeSequence?: unknown;
    };
    if (
      parsed.version !== 1 ||
      parsed.sessionId !== sessionId ||
      !Number.isSafeInteger(parsed.beforeSequence) ||
      (parsed.beforeSequence as number) <= 0
    )
      throw new Error('CONVERSATION_HISTORY_CURSOR_INVALID');
    return String(parsed.beforeSequence);
  } catch (error) {
    if (error instanceof Error && error.message === 'CONVERSATION_HISTORY_CURSOR_INVALID')
      throw error;
    throw new Error('CONVERSATION_HISTORY_CURSOR_INVALID', { cause: error });
  }
}

/** Keep catalog order, metadata and terminal results. Only active bodies need the
 * public text/output accumulated by the Node projector, never raw SDK events. */
function activeHostedTurn(
  history: NodeConversationTurn,
  runId: string,
  live: NodeConversationTurn | undefined
): NodeConversationTurn {
  const projected = new Map(
    live?.id === history.id && live.runId === runId
      ? live.items.map((item) => [item.id, item] as const)
      : []
  );
  return {
    ...history,
    runId,
    status: 'RUNNING',
    items: [
      ...history.items.map((item) => {
        const current = { ...item, runId };
        if (!activeConversationItem(item.status)) return current;
        const source = projected.get(runConversationItemId(runId, item.id, item.kind));
        if (
          source?.kind !== item.kind ||
          !isPlainRecord(source.payload) ||
          !isPlainRecord(item.payload)
        )
          return current;
        const field = item.kind === 'assistant_message' ? 'text' : 'output';
        if (source.payload[field] === undefined) return current;
        return { ...current, payload: { ...item.payload, [field]: source.payload[field] } };
      }),
      ...[...projected.values()].filter((item) => item.kind === 'approval_request')
    ]
  };
}

/** Adapt Hosted wire identities to the same immutable Turn projector used by Workspace Runs. */
class HostedTurnProjection {
  readonly performance = new RunPerformanceState();
  sequence = 1;
  turn: NodeConversationTurn | undefined;
  constructor(private readonly sessionId: string) {}

  start(
    event: Pick<ConversationRuntimeEvent, 'executionId' | 'turnId' | 'sequence' | 'createdAt'>
  ) {
    this.sequence = event.sequence;
    const runId = event.executionId,
      id = event.turnId ?? runId;
    if (this.turn?.id !== id)
      this.turn = {
        id,
        sessionId: this.sessionId,
        runId,
        userItemId: null,
        status: 'RUNNING',
        model: null,
        effort: null,
        access: null,
        startedAt: event.createdAt,
        completedAt: null,
        items: []
      };
  }
  apply(
    event: Pick<ConversationRuntimeEvent, 'executionId' | 'turnId' | 'sequence' | 'createdAt'>,
    eventType: 'conversation.item' | 'text.delta',
    payload: unknown
  ): NodeConversationTurn {
    this.start(event);
    const runId = event.executionId,
      sessionId = this.sessionId;
    const previous = this.turn;
    this.turn = projectConversationEvent(
      this.turn!,
      { sessionId, status: 'RUNNING' },
      { runId, sequence: event.sequence, createdAt: event.createdAt, eventType, payload },
      false
    );
    if (advancesVisibleResponse({ runId, eventType, payload }, previous, this.turn))
      this.performance.update({ runId, lastVisibleResponseAt: event.createdAt });
    return this.turn;
  }
}

function projectHostedEvent(
  normalizer: MarAgentConversationNormalizer,
  projection: HostedTurnProjection,
  event: AgentEvent,
  userMessage: {
    readonly clientMessageId: string;
    readonly prompt: string;
    readonly timestamp: string | undefined;
  },
  registerGeneratedImages?: (
    sessionId: string,
    images: readonly MarAgentGeneratedImageArtifact[]
  ) => readonly Record<string, unknown>[]
): readonly ConversationRuntimeEvent[] {
  const createdAt = Date.parse(event.timestamp);
  const base = {
    executionId: event.executionId,
    ...(event.turnId === undefined ? {} : { turnId: event.turnId }),
    sequence: event.sequence,
    createdAt: Number.isFinite(createdAt) ? createdAt : 0
  };
  if (event.type === 'execution.started') {
    projection.start(base);
    projection.performance.update({ runId: base.executionId, lastVisibleResponseAt: null });
    const startedAt = marInputTime(userMessage.timestamp);
    return [
      { ...base, kind: 'RUN', payload: { status: 'RUNNING' } },
      ...(event.turnId === undefined
        ? []
        : [
            {
              ...base,
              kind: 'ITEM' as const,
              payload: {
                item: {
                  ...(startedAt === undefined ? {} : { startedAt }),
                  itemId: `${event.turnId}:user`,
                  kind: 'user_message',
                  status: 'COMPLETED',
                  payload: {
                    clientMessageId: userMessage.clientMessageId,
                    text: userMessage.prompt,
                    contexts: [],
                    delivery: 'ACCEPTED'
                  }
                }
              }
            }
          ])
    ];
  }
  if (event.type === 'execution.completed')
    return [{ ...base, kind: 'RUN', payload: { status: 'SUCCEEDED' } }];
  if (event.type === 'execution.cancelled')
    return [{ ...base, kind: 'RUN', payload: { status: 'INTERRUPTED' } }];
  const runEvent =
    event.type === 'execution.failed'
      ? [{ ...base, kind: 'RUN' as const, payload: { status: 'FAILED' } }]
      : [];
  if (event.type === 'message.delta') {
    const payload = {
      itemId: normalizer.messageItemId(event.itemId),
      text: event.delta,
      phase: event.phase
    };
    projection.apply(base, 'text.delta', payload);
    return [{ ...base, kind: 'DELTA', payload }];
  }
  return [
    ...runEvent,
    ...normalizer.normalize(event).map((normalized) => {
      const item = conversationItem(normalized, event.sessionId, registerGeneratedImages);
      const turn = projection.apply(base, 'conversation.item', item);
      const key = runConversationItemId(base.executionId, item.itemId, item.kind);
      const group = turn.items.findLast((entry) => entry.id === key)?.processGroup;
      return {
        ...base,
        kind: 'ITEM' as const,
        payload: { item: group === undefined ? item : { ...item, processGroup: group } }
      };
    })
  ];
}

function conversationItem(
  item: MarAgentNormalizedItem,
  sessionId: string,
  registerGeneratedImages:
    | ((
        sessionId: string,
        images: readonly MarAgentGeneratedImageArtifact[]
      ) => readonly Record<string, unknown>[])
    | undefined
): MarAgentNormalizedItem {
  const { generatedImages, ...publicItem } = item;
  const attachments =
    generatedImages === undefined
      ? []
      : (registerGeneratedImages?.(sessionId, generatedImages) ?? []);
  if (attachments.length === 0) return publicItem;
  return { ...publicItem, payload: { ...publicItem.payload, attachments } };
}

function hostedFilePolicy(sourceWorkspacePath?: string) {
  return {
    projectChangePath: (path: string) => conversationChangePath(path, sourceWorkspacePath),
    hideReadPath: (path: string) => isConversationPreferencePath(path, sourceWorkspacePath)
  };
}

function hostedPathMounts(
  input: ConversationRuntimeSessionInput | ConversationRuntimeRunInput
): readonly WorkspacePathMount[] {
  if (!('sessionId' in input)) return input.pathMounts;
  const generatedImages = marAgentGeneratedImagesDirectory(input.homeDirectory, input.sessionId);
  const logicalPath = conversationGeneratedImagesDisplayDirectory(input.sessionId);
  if (generatedImages === undefined || logicalPath === undefined) return input.pathMounts;
  if (input.pathMounts.some((mount) => mount.logicalPath === logicalPath)) return input.pathMounts;
  return [
    ...input.pathMounts,
    {
      logicalPath,
      physicalPath: generatedImages,
      writable: false
    }
  ];
}

function hostedEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    SHELL: '/bin/bash',
    MAR_AGENT_HOSTED_ENVIRONMENT: createHash('sha256')
      .update('myagentroam-hosted-environment-v1')
      .digest('hex')
  };
}

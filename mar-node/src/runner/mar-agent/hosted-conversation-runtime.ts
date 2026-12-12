import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  LocalAgentHost,
  type LocalProcessExecutor,
  type AgentHost,
  type ToolExecutionContext,
  type WorkspacePathMount
} from '@myagentroam/agent/host';
import {
  AgentError,
  createAgent,
  generateSessionTitle,
  openAgentSessionCatalog,
  type CreateAgentOptions,
  type Agent,
  type AgentEvent,
  type AgentSessionHistoryEntry,
  type AgentSessionCatalog,
  type ToolExecutionResult
} from '@myagentroam/agent';
import type { NodeAgentSession } from '../../session/contracts.js';
import type { NativeTranscriptImageAttachment } from '../../native-transcript-model.js';
import { projectMarAgentHistory } from './history-projection.js';
import type {
  HostedConversationRuntime,
  HostedConversationRuntimeEvent,
  HostedConversationRuntimeHandle,
  HostedConversationRuntimeHistoryInput,
  HostedConversationRuntimeHistoryPage,
  HostedConversationRuntimeRollbackInput,
  HostedConversationRuntimeRunInput,
  HostedConversationRuntimeSessionInput
} from '../../hosting/runtime-contracts.js';
import {
  MarAgentConversationNormalizer,
  type MarAgentGeneratedImageArtifact,
  type MarAgentNormalizedItem
} from './conversation-normalizer.js';
import {
  hostedConversationGeneratedImagesDisplayDirectory,
  hostedConversationImageRunId,
  marAgentGeneratedImageSources,
  marAgentGeneratedImagesDirectory
} from './generated-images.js';
import { LocalMcpClient, MarAgentMcpClientCache } from '@myagentroam/agent/host/mcp';
import {
  MarAgentRuntimeModelFactory,
  sdkModelConfigurations,
  type MarAgentRuntimeModel
} from './runtime-model-factory.js';
import { createWebToolsExtensions } from './web-tools-extensions.js';
import { combineExecutionExtensions } from './execution-extensions.js';
import {
  compactRuntimeConfigurations,
  updateMarAgentCompactState,
  type MarAgentCompactState
} from './compact-extensions.js';
import { marAgentRuntimeExtensionSource } from './runtime-extensions.js';
import { webSessionScope, type WebFetchHandler } from '../../service/web-fetch-contracts.js';
import {
  connectorBindingsForScene,
  sameConnectorBindings
} from '../../connectors/version-reference.js';
import { ConnectorExecutionLoader } from '../../connectors/execution-loader.js';
import type { LoadedConnectorExecution } from '../../connectors/execution-loader.js';

export interface HostedLocalAgentHostInput {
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
  readonly modelFactory?: Pick<MarAgentRuntimeModelFactory, 'create'>;
  readonly mcpTools?: readonly import('@myagentroam/agent/host').ClientToolDefinition[];
  readonly callMcp?: (
    call: { name: string; arguments: unknown },
    signal: AbortSignal
  ) => Promise<ToolExecutionResult>;
  readonly extensions?: import('@myagentroam/agent/host').LocalAgentExecutionExtensions;
}

interface MarAgentHostedConversationRuntimeOptions {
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
  readonly connectorCommandNames?: readonly string[];
  readonly registerNativeImages?: (
    runId: string,
    roots: readonly string[],
    images: readonly NativeTranscriptImageAttachment[]
  ) => readonly Record<string, unknown>[];
}

interface ActiveExecution {
  readonly handle: HostedConversationRuntimeHandle;
  readonly completion: Promise<unknown>;
}

/**
 * Opens one short-lived MAR Agent Host per hosted Run so template mounts cannot leak across Run
 * boundaries. The runtime owns an SDK cache for reusable MCP leases, not the Run's stdio processes.
 */
export class MarAgentHostedConversationRuntime implements HostedConversationRuntime {
  readonly #createAgent: typeof createAgent;
  readonly #generateTitle: typeof generateSessionTitle;
  readonly #createHost: (input: HostedLocalAgentHostInput) => AgentHost;
  readonly #publishModelResource: MarAgentHostedConversationRuntimeOptions['publishModelResource'];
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
  readonly #invalidateWebSession: MarAgentHostedConversationRuntimeOptions['invalidateWebSession'];
  readonly #active = new Map<string, ActiveExecution>();
  readonly #mcpClients = new MarAgentMcpClientCache();
  readonly #modelFactory: Pick<MarAgentRuntimeModelFactory, 'create'>;
  readonly #connectorLoader: ConnectorExecutionLoader | undefined;
  readonly #connectorCommandNames: readonly string[];
  readonly #registerNativeImages:
    | ((
        runId: string,
        roots: readonly string[],
        images: readonly NativeTranscriptImageAttachment[]
      ) => readonly Record<string, unknown>[])
    | undefined;

  constructor(options: MarAgentHostedConversationRuntimeOptions = {}) {
    this.#publishModelResource = options.publishModelResource;
    this.#createAgent = options.createAgent ?? createAgent;
    this.#generateTitle = options.generateTitle ?? generateSessionTitle;
    this.#createHost = options.createHost ?? ((input) => new LocalAgentHost(input));
    this.#openCatalog = options.openCatalog ?? openAgentSessionCatalog;
    this.#now = options.now ?? Date.now;
    this.#onEvent = options.onEvent;
    this.#webSearch = options.webSearch;
    this.#webFetch = options.webFetch;
    this.#invalidateWebSession = options.invalidateWebSession;
    this.#registerNativeImages = options.registerNativeImages;
    this.#modelFactory =
      options.modelFactory ??
      new MarAgentRuntimeModelFactory({
        resolve: async () => {
          throw new Error('MAR_AGENT_RUNTIME_CREDENTIALS_UNSUPPORTED');
        }
      });
    this.#connectorLoader = options.connectorLoader;
    this.#connectorCommandNames = options.connectorCommandNames ?? [];
  }

  async createSession(
    input: HostedConversationRuntimeSessionInput
  ): Promise<{ readonly sessionId: string }> {
    const { agent, mcp, closeImages } = await this.#createRuntime(input);
    try {
      const session = await agent.createSession({
        workspace: '/workspace'
      });
      return { sessionId: session.id };
    } finally {
      await agent.dispose().catch(() => undefined);
      await closeImages();
      await mcp?.close().catch(() => undefined);
    }
  }

  async readToolResultResource(
    input: {
      homeDirectory: string;
      sessionId: string;
    } & import('@myagentroam/protocol').ToolResultResourceInput
  ) {
    const catalog = await this.#openCatalog({ homeDirectory: input.homeDirectory });
    try {
      return await catalog.readToolResultResource(input.sessionId, {
        resourceRef: input.resourceRef,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes })
      });
    } finally {
      await catalog.close();
    }
  }

  async history(
    input: HostedConversationRuntimeHistoryInput
  ): Promise<HostedConversationRuntimeHistoryPage> {
    const catalog = await this.#openCatalog({ homeDirectory: input.homeDirectory });
    try {
      const limit = Math.min(Math.max(input.limit ?? 10, 1), 100);
      let cursor =
        input.cursor === undefined
          ? undefined
          : decodeHostedHistoryCursor(input.cursor, input.sessionId);
      const pages: AgentSessionHistoryEntry[][] = [];
      const turnIds = new Set<string>();
      do {
        const page = await catalog.history(input.sessionId, {
          limit: Math.min(1000, Math.max(100, limit * 20)),
          ...(cursor === undefined ? {} : { cursor })
        });
        pages.push(page.entries);
        for (const entry of page.entries) {
          const turnId = historyEntryTurnId(entry);
          if (turnId !== undefined) turnIds.add(turnId);
        }
        cursor = page.nextCursor;
      } while (cursor !== undefined && turnIds.size <= limit);
      // Pages arrive newest-first. Materialize and normalize their history only once.
      const entries = pages.reverse().flat();
      const turns = projectMarAgentHistory(historySession(input), entries, {
        registerInputImages: (entry) => this.#registerInputImages(input, entry),
        registerGeneratedImages: (sessionId, images) =>
          this.#registerGeneratedImages(input, sessionId, images)
      });
      const selected = turns.slice(-limit);
      const earliestTurnId = selected[0]?.id;
      const earliestSequence =
        earliestTurnId === undefined
          ? undefined
          : entries.find((entry) => historyEntryTurnId(entry) === earliestTurnId)?.sequence;
      return {
        turns: selected,
        nextCursor:
          turns.length > selected.length && earliestSequence !== undefined
            ? encodeHostedHistoryCursor(input.sessionId, earliestSequence)
            : null
      };
    } finally {
      await catalog.close();
    }
  }

  async rollback(
    input: HostedConversationRuntimeRollbackInput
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

  async startRun(
    input: HostedConversationRuntimeRunInput
  ): Promise<HostedConversationRuntimeHandle> {
    if (this.#active.has(input.sessionId)) throw new Error('HOSTED_CONVERSATION_RUN_ACTIVE');
    const { agent, mcp, closeImages, models } = await this.#createRuntime(input, input.signal);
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
      execution = session.run({
        prompt: input.userPrompt,
        ...(input.prompt === input.userPrompt ? {} : { modelText: input.prompt }),
        clientMessageId: input.clientMessageId,
        modelId: input.modelId,
        permissionMode: 'full-access',
        images: []
      });
    } catch (error) {
      await agent.dispose().catch(() => undefined);
      await closeImages();
      await mcp?.close().catch(() => undefined);
      throw error;
    }
    const startedAt = this.#now();
    let settled = false;
    const normalizer = new MarAgentConversationNormalizer();
    const titleInputCommitted = Promise.withResolvers<boolean>();
    const automaticTitle = titleInputCommitted.promise
      .then(async (committed) => {
        if (committed && metadata?.automaticTitlePending && !titleController.signal.aborted) {
          const title = await this.#generateTitle({
            models: sdkModelConfigurations(
              models.filter((model) => input.models.some((candidate) => candidate.id === model.id))
            ),
            currentModelId: input.modelId,
            prompt: input.userPrompt,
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
          }).catch(() => undefined);
          if (title && !titleController.signal.aborted) {
            const saved = await agent
              .setSessionTitle(input.sessionId, title, {
                automatic: true,
                expectedTitle: metadata.title,
                executionId: execution.executionId
              })
              .catch(() => false);
            if (saved && !titleController.signal.aborted) return title;
          }
        }
        if (titleController.signal.aborted) return undefined;
        // A later Run can restore a native title that was not projected into the manifest.
        return this.#readGeneratedTitle(input.homeDirectory, input.sessionId);
      })
      .catch(() => undefined);
    const completion = (async () => {
      try {
        for await (const event of execution) {
          if (event.type === 'input.committed' && input.userPrompt.trim().length > 0)
            titleInputCommitted.resolve(true);
          await this.#onEvent?.(input.conversationId, event);
          for (const projected of projectHostedEvent(
            normalizer,
            event,
            {
              clientMessageId: input.clientMessageId,
              prompt: input.userPrompt
            },
            (sessionId, images) => this.#registerGeneratedImages(input, sessionId, images)
          ))
            await input.onEvent?.(projected);
        }
        const result = await execution.result();
        titleInputCommitted.resolve(false);
        await automaticTitle;
        return {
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
        this.#active.delete(input.sessionId);
        await agent.dispose().catch(() => undefined);
        await closeImages();
        await mcp?.close().catch(() => undefined);
      }
    })();
    const bindings = connectorBindingsForScene(input.connectors ?? [], 'HOSTED');
    const handle: HostedConversationRuntimeHandle = {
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
          !sameConnectorBindings(bindings, request.connectorBindings) ||
          (request.modelId !== undefined && request.modelId !== input.modelId) ||
          (request.runtimeScopeId !== undefined && request.runtimeScopeId !== input.runtimeScopeId)
        )
          return Promise.resolve({ status: 'notAccepted' });
        return session.steer({
          expectedExecutionId: execution.executionId,
          prompt: request.prompt,
          modelText: request.modelText,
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
    this.#active.set(input.sessionId, { handle, completion });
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

  async releaseSession(input: HostedConversationRuntimeHistoryInput): Promise<void> {
    const active = this.#active.get(input.sessionId);
    if (active === undefined) return;
    active.handle.cancel('shutdown');
    await active.completion.catch(() => undefined);
  }

  async dispose(): Promise<void> {
    const active = [...this.#active.values()];
    for (const execution of active) {
      execution.handle.cancel('shutdown');
    }
    await Promise.allSettled(active.map((execution) => execution.completion));
    await this.#mcpClients.close();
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
    input: HostedConversationRuntimeSessionInput | HostedConversationRuntimeRunInput,
    signal?: AbortSignal
  ): Promise<{
    readonly agent: Agent;
    readonly mcp?: LocalMcpClient;
    readonly closeImages: () => Promise<void>;
    readonly models: readonly MarAgentRuntimeModel[];
  }> {
    signal?.throwIfAborted();
    const generatedImageDisplayDirectory =
      'sessionId' in input
        ? hostedConversationGeneratedImagesDisplayDirectory(input.sessionId)
        : undefined;
    const mcp =
      'mcpServers' in input && input.mcpServers.length > 0
        ? new LocalMcpClient({
            servers: input.mcpServers,
            cwd: input.workspaceDirectory,
            clientCache: this.#mcpClients,
            connection: {
              authorizationScope: JSON.stringify([input.homeDirectory, input.sessionId]),
              processExecutor: input.processExecutor,
              owner: { sessionId: input.sessionId, executionId: input.clientMessageId }
            }
          })
        : undefined;
    let host: AgentHost;
    let models: MarAgentRuntimeModel[] = [];
    const runInput = 'connectors' in input ? input : undefined;
    let connectorExecution: LoadedConnectorExecution | undefined;
    let connectorResourcesTransferred = false;
    const compact = 'compact' in input ? input.compact : undefined;
    const compactState: MarAgentCompactState = { revision: 0 };
    const closeImages = async () => {
      if (connectorExecution !== undefined) await connectorExecution.dispose();
      else if (runInput?.connectorReferences !== undefined && !connectorResourcesTransferred)
        await Promise.allSettled(
          runInput.connectorReferences.map((reference) => reference.release())
        );
    };
    try {
      signal?.throwIfAborted();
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
            const result = await host.executeTool(
              { name: 'view_image', arguments: { path: imagePath } },
              executionContext
            );
            const image = result.images?.length === 1 ? result.images[0] : undefined;
            if (image?.dataBase64 === undefined) throw new Error('MAR_AGENT_TOOL_OUTPUT_INVALID');
            return { mimeType: image.mimeType, data: Buffer.from(image.dataBase64, 'base64') };
          },
          commandEnvironment: { PATH: hostedEnvironment().PATH ?? '' },
          reservedCommandNames: this.#connectorCommandNames
        });
      }
      const webAccess = 'webAccess' in input && input.webAccess;
      const combinedExtensions = combineExecutionExtensions(
        ...(connectorExecution === undefined ? [] : [connectorExecution.extensions]),
        createWebToolsExtensions({
          enabled: webAccess,
          ...('searchBackendAvailable' in input && input.searchBackendAvailable !== undefined
            ? { searchBackendAvailable: input.searchBackendAvailable }
            : {}),
          hostedSearchModelIds: models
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
        ...(connectorExecution === undefined
          ? {}
          : {
              environment: {
                ...combinedExtensions.environment,
                ...connectorExecution.environment
              }
            })
      };
      host = this.#createHost({
        ...(this.#publishModelResource === undefined
          ? {}
          : {
              publishModelResource: (image, context) =>
                this.#publishModelResource!(image, {
                  ...context,
                  conversationId: input.conversationId
                })
            }),
        ...('onModelUsage' in input && input.onModelUsage !== undefined
          ? { modelUsage: input.onModelUsage }
          : {}),
        extensions,
        mode: 'node',
        homeDirectory: input.homeDirectory,
        workspace: input.workspaceDirectory,
        environment: hostedEnvironment(),
        guaranteedCommands: {},
        processExecutor: input.processExecutor,
        restrictPaths: true,
        workspaceWritable: false,
        pathMounts: hostedPathMounts(input),
        ...(mcp === undefined ? {} : { mcpClient: mcp })
      });
    } catch (error) {
      await closeImages();
      await Promise.allSettled(
        models.flatMap((model) =>
          model.credentialProvider ? [model.credentialProvider.close()] : []
        )
      );
      await mcp?.close().catch(() => undefined);
      throw error;
    }
    try {
      const options: CreateAgentOptions = {
        mode: 'node',
        host,
        models: sdkModelConfigurations(
          models.filter((model) => input.models.some((candidate) => candidate.id === model.id))
        ),
        extensions: marAgentRuntimeExtensionSource(
          compactState,
          (sessionId) =>
            'sessionId' in input && sessionId === input.sessionId && input.intelligentUi === true
        ),
        defaultModelId: 'defaultModelId' in input ? input.defaultModelId : input.modelId,
        workspaceMapping: {
          logicalPath: '/workspace',
          physicalPath: input.workspaceDirectory
        },
        systemInstruction: input.systemInstruction
      };
      return {
        agent: await this.#createAgent(options),
        models,
        closeImages,
        ...(mcp === undefined ? {} : { mcp })
      };
    } catch (error) {
      await host.dispose().catch(() => undefined);
      await closeImages();
      await Promise.allSettled(
        models.flatMap((model) =>
          model.credentialProvider ? [model.credentialProvider.close()] : []
        )
      );
      await mcp?.close().catch(() => undefined);
      throw error;
    }
  }

  #registerGeneratedImages(
    input: Pick<
      HostedConversationRuntimeHistoryInput | HostedConversationRuntimeRunInput,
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
          hostedConversationImageRunId(input.conversationId),
          [root],
          images
        ) ?? []);
  }

  #registerInputImages(
    input: Pick<
      HostedConversationRuntimeHistoryInput,
      'conversationId' | 'sessionId' | 'homeDirectory'
    >,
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
        hostedConversationImageRunId(input.conversationId),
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

function historySession(input: HostedConversationRuntimeHistoryInput): NodeAgentSession {
  return {
    id: input.sessionId,
    modelId: input.modelId ?? null,
    effort: null,
    access: 'full-access'
  } as NodeAgentSession;
}

function historyEntryTurnId(entry: AgentSessionHistoryEntry): string | undefined {
  return entry.kind === 'user' ? entry.turnId : entry.event.turnId;
}

function encodeHostedHistoryCursor(sessionId: string, beforeSequence: number): string {
  return Buffer.from(JSON.stringify({ version: 1, sessionId, beforeSequence }), 'utf8').toString(
    'base64url'
  );
}

function decodeHostedHistoryCursor(cursor: string, sessionId: string): string {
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
      throw new Error('HOSTED_CONVERSATION_HISTORY_CURSOR_INVALID');
    return String(parsed.beforeSequence);
  } catch (error) {
    if (error instanceof Error && error.message === 'HOSTED_CONVERSATION_HISTORY_CURSOR_INVALID')
      throw error;
    throw new Error('HOSTED_CONVERSATION_HISTORY_CURSOR_INVALID', { cause: error });
  }
}

function projectHostedEvent(
  normalizer: MarAgentConversationNormalizer,
  event: AgentEvent,
  userMessage: {
    readonly clientMessageId: string;
    readonly prompt: string;
  },
  registerGeneratedImages?: (
    sessionId: string,
    images: readonly MarAgentGeneratedImageArtifact[]
  ) => readonly Record<string, unknown>[]
): readonly HostedConversationRuntimeEvent[] {
  const createdAt = Date.parse(event.timestamp);
  const base = {
    executionId: event.executionId,
    ...(event.turnId === undefined ? {} : { turnId: event.turnId }),
    sequence: event.sequence,
    createdAt: Number.isFinite(createdAt) ? createdAt : 0
  };
  if (event.type === 'execution.started')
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
  if (event.type === 'execution.completed')
    return [{ ...base, kind: 'RUN', payload: { status: 'SUCCEEDED' } }];
  if (event.type === 'execution.cancelled')
    return [{ ...base, kind: 'RUN', payload: { status: 'INTERRUPTED' } }];
  const runEvent =
    event.type === 'execution.failed'
      ? [{ ...base, kind: 'RUN' as const, payload: { status: 'FAILED' } }]
      : [];
  if (event.type === 'message.delta')
    return [
      ...runEvent,
      {
        ...base,
        kind: 'DELTA',
        payload: {
          itemId: normalizer.messageItemId(event.itemId),
          text: event.delta,
          phase: event.phase
        }
      }
    ];
  return [
    ...runEvent,
    ...normalizer.normalize(event).map((item) => ({
      ...base,
      kind: 'ITEM' as const,
      payload: {
        item: hostedConversationItem(item, event.sessionId, registerGeneratedImages)
      }
    }))
  ];
}

function hostedConversationItem(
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

function hostedPathMounts(
  input: HostedConversationRuntimeSessionInput | HostedConversationRuntimeRunInput
): readonly WorkspacePathMount[] {
  if (!('sessionId' in input)) return input.pathMounts;
  const generatedImages = marAgentGeneratedImagesDirectory(input.homeDirectory, input.sessionId);
  const logicalPath = hostedConversationGeneratedImagesDisplayDirectory(input.sessionId);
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

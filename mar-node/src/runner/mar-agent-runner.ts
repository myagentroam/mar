import type {
  MarAgentNodeModelSummary,
  MarAgentRuntimeModelConfiguration,
  NodeCapabilities,
  RunnerDefaultConfiguration,
  RunnerProfile
} from '@myagentroam/protocol';
import {
  marAgentNodeModelSummarySchema,
  marAgentRuntimeModelConfigurationSchema,
  parseComposerTags,
  resolveMarAgentDefaultReasoningEffort,
  resolveMarAgentRuntimeContextGcMode,
  serializeComposerTag
} from '@myagentroam/protocol';
import type { NodeAgentSession } from '../session/contracts.js';
import type { NodeWorkspace } from '../workspace/contracts.js';
import type { RunnerExecutionContext } from './execution-context.js';
import { nodeLog } from '../operational.js';
import { runnerErrorProjection } from './runner-error.js';
import {
  AgentError,
  openAgentSessionCatalog,
  type AgentSessionHistoryEntry,
  type AgentSessionCatalog,
  type AgentSessionSummary
} from '@myagentroam/agent';
import { openJsonlSessionStore } from '@myagentroam/agent/session-store';
import type { NativeTranscriptImageAttachment } from '../native-transcript-model.js';
import type { NodeConversationTurn } from '../runtime-model.js';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { bundledRipgrepPath } from '../ripgrep-binary.js';
import type {
  ExternalResumeContext,
  ExternalResumeResult,
  NativeSessionRemovalResult,
  RunnerDiscoveryContext,
  RunnerRollbackUserMessageTarget,
  RunnerSessionPresentation,
  RunnerSessionPresentationContext
} from './contracts.js';
import { AbstractRunner } from './abstract-runner.js';
import type { MarAgentGeneratedImageArtifact } from './mar-agent/conversation-normalizer.js';
import {
  marAgentGeneratedImageSources,
  marAgentGeneratedImagesDirectory
} from './mar-agent/generated-images.js';
import {
  marAgentHistoryUserItemId,
  projectMarAgentHistory,
  projectMarAgentHistoryMatch
} from './mar-agent/history-projection.js';
import { conversationClientMessageId } from '../session/conversation-identity.js';
import {
  resolveSessionRollbackTarget,
  terminalConversationStatus
} from '../service/session-rollback-target.js';
import {
  captureMarAgentExecutionInput,
  marAgentEnvelopeInput
} from './mar-agent/execution-input.js';

export class MarAgentRunner extends AbstractRunner<'mar-agent'> {
  readonly name = 'mar-agent' as const;
  static readonly beforeTurnPrefix = 'before:';
  #contextCatalog: Promise<AgentSessionCatalog> | undefined;
  override prepareMessageInput(input: string, collaborationMode: 'default' | 'plan'): string {
    const prepared = super.prepareMessageInput(input, collaborationMode);
    return parseComposerTags(prepared)
      .map((part) => {
        if (part.kind === 'text') return part.text;
        if (
          part.kind === 'mar_attachments' &&
          part.payload.files.some((file) => file.mime.startsWith('image/'))
        )
          return serializeComposerTag('mar_attachments', {
            ...part.payload,
            instruction: 'Images are included. Use view_image only to revisit them.'
          });
        return part.raw;
      })
      .join('');
  }
  override prepareExecutionContext(input: Readonly<Record<string, unknown>>) {
    return {
      runner: this.name,
      runnerInput: captureMarAgentExecutionInput(input, input.__browserUseEnabled === true)
    };
  }
  readonly discoveryScope = 'ALL_WORKSPACES' as const;
  // Display and usage hints only; request admission/defaults use captured resources.
  #models: readonly MarAgentNodeModelSummary[] = [];
  #releaseSessionResources: ((sessionId: string) => Promise<void>) | undefined;
  #invalidateWebSession: ((sessionId: string) => void) | undefined;
  #generatedImageRegistrar:
    | ((
        session: NodeAgentSession,
        images: readonly NativeTranscriptImageAttachment[]
      ) => readonly Record<string, unknown>[])
    | undefined;
  constructor(private readonly homeDirectory = homedir()) {
    super();
  }

  configureModels(value: unknown): RunnerProfile {
    this.#models = Array.isArray(value)
      ? value.flatMap((model) => {
          const parsed = marAgentNodeModelSummarySchema.safeParse(model);
          return parsed.success ? [parsed.data as MarAgentNodeModelSummary] : [];
        })
      : [];
    return this.profileForValidation();
  }
  setSessionResourceReleaser(release: (sessionId: string) => Promise<void>): void {
    this.#releaseSessionResources = release;
  }
  setWebSessionInvalidator(invalidate: (sessionId: string) => void): void {
    this.#invalidateWebSession = invalidate;
  }
  setGeneratedImageRegistrar(
    register: (
      session: NodeAgentSession,
      images: readonly NativeTranscriptImageAttachment[]
    ) => readonly Record<string, unknown>[]
  ): void {
    this.#generatedImageRegistrar = register;
  }
  registerGeneratedImages(
    session: NodeAgentSession,
    nativeSessionId: string,
    artifacts: readonly MarAgentGeneratedImageArtifact[]
  ): readonly Record<string, unknown>[] {
    if (
      session.runner !== this.name ||
      session.externalSessionId === null ||
      session.externalSessionId !== nativeSessionId
    )
      return [];
    const images = marAgentGeneratedImageSources(this.homeDirectory, nativeSessionId, artifacts);
    return images.length === 0 ? [] : (this.#generatedImageRegistrar?.(session, images) ?? []);
  }
  registerInputImages(
    session: NodeAgentSession,
    entry: Extract<AgentSessionHistoryEntry, { readonly kind: 'user' }>
  ): readonly (Record<string, unknown> | undefined)[] {
    if (
      session.runner !== this.name ||
      session.externalSessionId === null ||
      session.externalSessionId !== entry.sessionId ||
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
      this.#generatedImageRegistrar?.(
        session,
        readableImages.map(({ image, imageIndex }) => ({
          name: image.name,
          mime: image.mimeType,
          byteSize: image.byteSize,
          sourceId: `${entry.sessionId}:${entry.sequence}:${imageIndex}`,
          read: () =>
            this.#readInputImage(entry.sessionId, entry.sequence, imageIndex, {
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
  async readToolResultResource(
    session: NodeAgentSession,
    input: import('@myagentroam/protocol').ToolResultResourceInput
  ) {
    if (!session.externalSessionId) throw new Error('SESSION_NOT_FOUND');
    const catalog = await openAgentSessionCatalog({ homeDirectory: this.homeDirectory });
    try {
      return await catalog.readToolResultResource(session.externalSessionId, {
        resourceRef: input.resourceRef,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes })
      });
    } finally {
      await catalog.close();
    }
  }

  profile(capabilities: NodeCapabilities): RunnerProfile | undefined {
    if (!this.available(capabilities)) return undefined;
    return this.profileForValidation();
  }
  available(capabilities: NodeCapabilities): boolean {
    return capabilities.marAgent?.available === true;
  }
  protected profileForValidation(
    catalog: readonly (MarAgentNodeModelSummary | MarAgentRuntimeModelConfiguration)[] = this
      .#models
  ): RunnerProfile {
    const models = catalog.filter((model) => model.enabled && model.conversationModel !== false);
    return {
      runner: 'mar-agent',
      models: models.map((model, index) => ({
        id: model.id,
        label: model.name,
        upstreamModelId: model.modelId,
        supportedEfforts: [...model.reasoningEfforts],
        subagentModel: model.subagentModel === true,
        contextGcMode: resolveMarAgentRuntimeContextGcMode(model.contextGcMode),
        defaultEffort: resolveMarAgentDefaultReasoningEffort(
          model.defaultReasoningEffort,
          model.reasoningEfforts
        ),
        ...(index === 0 ? { isDefault: true } : {})
      })),
      accessOptions: [
        {
          id: 'auto',
          label: 'Auto',
          description:
            'MAR Agent may stop before a tool call and request confirmation. Host validation remains active and no Agent sandbox is provided.'
        },
        {
          id: 'full-access',
          label: 'Full access',
          description:
            'Tools run without per-call Agent approval. Host validation remains active and no Agent sandbox is provided.'
        }
      ],
      commands: [
        {
          id: 'compact',
          runner: 'mar-agent' as const,
          label: '/compact',
          description: 'Compact the current session context.',
          inputHint: '/compact',
          source: 'MAR_RUNTIME' as const,
          interaction: 'IMMEDIATE_ACTION' as const,
          available: true,
          reasonCode: null
        },
        {
          id: 'plan',
          runner: 'mar-agent' as const,
          label: '/plan',
          description: 'Toggle collaborative Plan Mode.',
          inputHint: '/plan',
          source: 'MAR_RUNTIME' as const,
          interaction: 'TOGGLE' as const,
          available: true,
          reasonCode: null
        },
        {
          id: 'clear',
          runner: 'mar-agent' as const,
          label: '/clear',
          description: 'Permanently clear this session history while keeping the session.',
          inputHint: '/clear',
          source: 'MAR_RUNTIME' as const,
          interaction: 'DESTRUCTIVE_ACTION' as const,
          available: true,
          reasonCode: null
        },
        {
          id: 'prune',
          runner: 'mar-agent' as const,
          label: '/prune',
          description: 'Prune older session history while retaining recent context.',
          inputHint: '/prune',
          source: 'MAR_RUNTIME' as const,
          interaction: 'IMMEDIATE_ACTION' as const,
          available: true,
          reasonCode: null
        },
        {
          id: 'goal',
          runner: 'mar-agent',
          label: '/goal',
          stateLabel: 'Goal',
          description: 'Enter persistent Goal mode.',
          inputHint: '/goal',
          source: 'MAR_RUNTIME',
          interaction: 'TOGGLE',
          available: true,
          reasonCode: null
        }
      ],
      capabilities: [
        'turn.start',
        'conversation',
        'user-input',
        'plan',
        'compact',
        'mcp',
        'subagent'
      ]
    };
  }

  override childModels(): RunnerProfile['models'] {
    const eligible = new Set(
      this.#models
        .filter(
          (model) =>
            model.enabled && model.conversationModel !== false && model.subagentModel === true
        )
        .map((model) => model.id)
    );
    return this.profileForValidation().models.filter((model) => eligible.has(model.id));
  }
  override assertChildModel(modelId: string | null, context: RunnerExecutionContext): void {
    if (
      !this.executionModels(context).some(
        (model) =>
          model.id === modelId && model.enabled && model.conversationModel && model.subagentModel
      )
    )
      throw new Error('MAR_AGENT_SUBAGENT_MODEL_UNAVAILABLE');
  }
  private executionModels(
    context: RunnerExecutionContext,
    purpose: 'admission' | 'defaults' = 'admission'
  ): readonly (MarAgentNodeModelSummary | MarAgentRuntimeModelConfiguration)[] {
    if (context.runner !== this.name) return [];
    const input = marAgentEnvelopeInput({ runnerInput: context.runnerInput });
    const candidates =
      purpose === 'defaults' && Array.isArray(input?.models) && input.models.length > 0
        ? input.models
        : input?.model !== undefined
          ? [input.model]
          : Array.isArray(input?.models)
            ? input.models
            : [];
    return candidates.flatMap(
      (value): (MarAgentNodeModelSummary | MarAgentRuntimeModelConfiguration)[] => {
        const runtime = marAgentRuntimeModelConfigurationSchema.safeParse(value);
        if (runtime.success) return [runtime.data];
        const summary = marAgentNodeModelSummarySchema.safeParse(value);
        return summary.success ? [summary.data as MarAgentNodeModelSummary] : [];
      }
    );
  }
  override supportsConfiguration(configuration: RunnerDefaultConfiguration): boolean {
    if (configuration.runner !== this.name) return false;
    const profile = this.profileForValidation();
    const model = profile.models.find((candidate) => candidate.id === configuration.modelId);
    return (
      model !== undefined &&
      (model.supportedEfforts.length === 0
        ? configuration.effort === model.defaultEffort
        : model.supportedEfforts.includes(configuration.effort)) &&
      profile.accessOptions.some((candidate) => candidate.id === configuration.access)
    );
  }
  defaultConfiguration(
    _workspace?: NodeWorkspace,
    _environment?: Readonly<Record<string, string>>,
    executionContext?: RunnerExecutionContext
  ): RunnerDefaultConfiguration {
    const profile = this.profileForValidation(
      executionContext === undefined
        ? this.#models
        : this.executionModels(executionContext, 'defaults')
    );
    const model = profile.models[0];
    return {
      runner: 'mar-agent',
      modelId: model?.id ?? '',
      effort: model?.defaultEffort ?? '',
      access: 'auto'
    };
  }
  override goalAccess(currentAccess: string | null) {
    return { access: currentAccess ?? 'full-access', accessChanged: false };
  }
  override restoreStoredAccess(access: string | null, _fallbackAccess: string): string {
    return access === 'auto' || access === 'full-access' ? access : 'full-access';
  }
  presentSession(
    session: NodeAgentSession,
    capabilities: NodeCapabilities,
    context: RunnerSessionPresentationContext
  ): RunnerSessionPresentation {
    void capabilities;
    const activity = context.hasActiveRun ? 'RUNNING' : 'IDLE';
    const runtimeCapabilities = [
      'history.read',
      'events.live',
      'turn.start',
      'turn.queue',
      'turn.interrupt',
      'run.cancel',
      'approval.respond',
      'user-input.respond',
      'session.rename',
      'session.remove',
      'session.pin',
      ...(session.externalSessionId === null
        ? []
        : ['session.rewind', 'session.rewind.running', 'session.rollback'])
    ];
    return {
      activity,
      control: {
        level: 'MANAGED',
        capabilities: ['history.read', 'events.live', 'turn.start', 'turn.interrupt']
      },
      runtime: {
        level: 'MANAGED',
        capabilities: runtimeCapabilities,
        reasonCode: null
      },
      commandStates: context.commandStates
    };
  }
  resumeExternal(
    external: NodeAgentSession,
    context: ExternalResumeContext
  ): Promise<ExternalResumeResult> {
    if (external.runner !== this.name || external.externalSessionId === null || !context.available)
      return Promise.resolve({ failureCode: 'RUNNER_UNAVAILABLE' });
    const current = context.currentResumed(external.id);
    if (current)
      return Promise.resolve({ session: context.ensureConfiguration(current), activity: 'IDLE' });
    const projection = context.projectionFor(external);
    const session = projection ? context.promote(projection.id) : context.create(external);
    if (!session) return Promise.resolve({ failureCode: 'RUNNER_RESUME_FAILED' });
    context.rememberManagedNative(external.externalSessionId, session.id);
    return Promise.resolve({ session: context.ensureConfiguration(session), activity: 'IDLE' });
  }
  async discoverSessions(
    context: RunnerDiscoveryContext,
    workspace?: import('../workspace/contracts.js').NodeWorkspace
  ): Promise<readonly NodeAgentSession[]> {
    let catalog: AgentSessionCatalog | undefined;
    try {
      catalog = await openAgentSessionCatalog({ homeDirectory: this.homeDirectory });
      const activeCatalog = catalog;
      const workspaces = workspace ? [workspace] : context.workspaces;
      const sessions = (await activeCatalog.listSnapshot()).flatMap((session) => {
        const target = workspaces.find(
          (candidate) => resolve(candidate.path) === resolve(session.workspace)
        );
        return target ? [{ session, target }] : [];
      });
      if (context.cleanup) {
        return sessions.map(({ session, target }) =>
          context.createProjection({
            workspace: target,
            runner: this.name,
            externalSessionId: session.id,
            cwd: session.workspace,
            ...(session.source?.parentSessionId === undefined
              ? {}
              : { parentSessionId: session.source.parentSessionId }),
            lastActivityAt: Date.parse(session.lastActivityAt)
          })
        );
      }
      const discovered: NodeAgentSession[] = [];
      const batchSize = 8;
      for (let offset = 0; offset < sessions.length; offset += batchSize) {
        const batch = await Promise.allSettled(
          sessions.slice(offset, offset + batchSize).map(async ({ session, target }) => {
            const executionConfiguration =
              session.modelId === undefined
                ? await activeCatalog.executionConfiguration(session.id)
                : session;
            const title = await marAgentSessionTitle(session, activeCatalog);
            return {
              ...context.createProjection({
                workspace: target,
                runner: this.name,
                externalSessionId: session.id,
                cwd: session.workspace,
                ...(session.source?.parentSessionId === undefined
                  ? {}
                  : { parentSessionId: session.source.parentSessionId }),
                ...title,
                lastActivityAt: Date.parse(session.lastActivityAt)
              }),
              ...(executionConfiguration?.modelId === undefined
                ? {}
                : { modelId: executionConfiguration.modelId }),
              ...(executionConfiguration?.upstreamModelId === undefined
                ? {}
                : { upstreamModelId: executionConfiguration.upstreamModelId }),
              ...(executionConfiguration?.reasoningEffort === undefined
                ? {}
                : { effort: executionConfiguration.reasoningEffort })
            };
          })
        );
        for (const entry of batch) {
          if (entry.status === 'rejected') throw entry.reason;
          discovered.push(entry.value);
        }
      }
      return discovered;
    } finally {
      await catalog?.close().catch(() => undefined);
    }
  }
  override async forkNative(
    session: NodeAgentSession,
    boundary: string | null,
    title: string
  ): Promise<string> {
    if (session.externalSessionId === null) throw new Error('SESSION_REWIND_UNAVAILABLE');
    const catalog = await openAgentSessionCatalog({ homeDirectory: this.homeDirectory });
    try {
      const message = boundary?.match(/^(reply|input):([^:]+):([^:]+)$/);
      const target: Omit<Parameters<AgentSessionCatalog['fork']>[1], 'title'> = message
        ? {
            boundaryTurnId: message[2]!,
            messageBoundary: {
              kind: message[1] === 'reply' ? 'afterMessage' : 'beforeInput',
              id: message[3]!
            }
          }
        : boundary?.startsWith(MarAgentRunner.beforeTurnPrefix)
          ? {
              boundaryTurnId: boundary.slice(MarAgentRunner.beforeTurnPrefix.length),
              beforeTurn: true
            }
          : { boundaryTurnId: boundary };
      return (
        await catalog.fork(session.externalSessionId, {
          ...target,
          title,
          forkNotice:
            'This conversation was forked from another conversation.\nThe preceding messages are inherited history.'
        })
      ).id;
    } catch (error) {
      if (error instanceof AgentError) throw new Error(error.code, { cause: error });
      throw error;
    } finally {
      await catalog.close().catch(() => undefined);
    }
  }
  override async rollbackUserMessage(
    session: NodeAgentSession,
    target: RunnerRollbackUserMessageTarget,
    localTurn?: NodeConversationTurn
  ): Promise<number> {
    if (session.externalSessionId === null) throw new Error('SESSION_ROLLBACK_UNAVAILABLE');
    const firstClientMessageId =
      localTurn === undefined ? null : conversationClientMessageId(localTurn);
    const localInput =
      localTurn === undefined ? undefined : resolveSessionRollbackTarget(localTurn, target.itemId);
    if (
      localTurn !== undefined &&
      (!terminalConversationStatus(localTurn.status) ||
        firstClientMessageId === null ||
        localInput === undefined)
    )
      throw new Error('SESSION_ROLLBACK_TARGET_INVALID');
    await this.#releaseSessionResources?.(session.externalSessionId);
    const catalog = await openAgentSessionCatalog({ homeDirectory: this.homeDirectory });
    try {
      const rolledBack = await catalog.rollback(session.externalSessionId, {
        beforeUserInput: {
          // The Runtime Turn may alias a native Turn. Match the shared original input instead.
          turn: firstClientMessageId === null ? { id: target.turnId } : { firstClientMessageId },
          previousTurnId: target.boundary,
          ...(target.itemId === undefined
            ? {}
            : {
                matchesInput: (input, first) =>
                  localInput === undefined
                    ? marAgentHistoryUserItemId(target.turnId, input, first) === target.itemId
                    : localInput.clientMessageId === undefined
                      ? first
                      : input.clientMessageId === localInput.clientMessageId
              })
        }
      });
      this.#invalidateWebSession?.(session.externalSessionId);
      return Date.parse(rolledBack.lastActivityAt);
    } catch (error) {
      if (error instanceof AgentError)
        throw new Error(
          error.code === 'MAR_AGENT_ROLLBACK_TARGET_INVALID'
            ? 'SESSION_ROLLBACK_TARGET_INVALID'
            : error.code,
          { cause: error }
        );
      throw error;
    } finally {
      await catalog.close().catch(() => undefined);
    }
  }
  override supportsRollback(session: NodeAgentSession): boolean {
    return session.externalSessionId !== null;
  }
  override async clearNative(session: NodeAgentSession): Promise<number> {
    if (session.externalSessionId === null) throw new Error('SESSION_CLEAR_UNAVAILABLE');
    await this.#releaseSessionResources?.(session.externalSessionId);
    const catalog = await openAgentSessionCatalog({ homeDirectory: this.homeDirectory });
    try {
      const cleared = await catalog.clear(session.externalSessionId);
      this.#invalidateWebSession?.(session.externalSessionId);
      return Date.parse(cleared.lastActivityAt);
    } catch (error) {
      if (error instanceof AgentError) throw new Error(error.code, { cause: error });
      throw error;
    } finally {
      await catalog.close().catch(() => undefined);
    }
  }
  override async pruneNativeHistory(
    session: NodeAgentSession,
    input: { readonly maxBytes: number; readonly retainBytes: number }
  ) {
    if (session.externalSessionId === null) throw new Error('SESSION_HISTORY_PRUNE_UNAVAILABLE');
    const catalog = await openAgentSessionCatalog({ homeDirectory: this.homeDirectory });
    try {
      const result = await catalog.pruneSessionHistory(session.externalSessionId, input);
      if (result.pruned) this.#invalidateWebSession?.(session.externalSessionId);
      return result;
    } catch (error) {
      if (error instanceof AgentError) throw new Error(error.code, { cause: error });
      throw error;
    } finally {
      await catalog.close().catch(() => undefined);
    }
  }
  override async removeNative(
    session: NodeAgentSession,
    nativeSessionId: string
  ): Promise<NativeSessionRemovalResult> {
    if (session.runner !== this.name || session.externalSessionId !== nativeSessionId) return false;
    await this.#releaseSessionResources?.(nativeSessionId);
    const catalog = await openAgentSessionCatalog({ homeDirectory: this.homeDirectory });
    try {
      const deleted = await catalog.delete(nativeSessionId);
      this.#invalidateWebSession?.(nativeSessionId);
      return deleted.deleted ? true : 'MISSING';
    } finally {
      await catalog.close().catch(() => undefined);
    }
  }
  override supportsNativeBatchRemoval(): boolean {
    return true;
  }
  override async removeNativeMembers(sessions: readonly NodeAgentSession[]): Promise<void> {
    const ids = sessions.map((session) => {
      if (session.runner !== this.name || session.externalSessionId === null)
        throw new Error('NATIVE_TRANSCRIPT_UNAVAILABLE');
      return session.externalSessionId;
    });
    for (const id of ids) await this.#releaseSessionResources?.(id);
    const catalog = await openAgentSessionCatalog({ homeDirectory: this.homeDirectory });
    try {
      await catalog.deleteMembers(ids);
      for (const id of ids) this.#invalidateWebSession?.(id);
    } finally {
      await catalog.close().catch(() => undefined);
    }
  }
  override async readManagedRunnerTitle(
    session: NodeAgentSession,
    nativeSessionId: string
  ): Promise<string | undefined> {
    if (session.runner !== this.name || session.externalSessionId !== nativeSessionId)
      return undefined;
    const catalog = await openAgentSessionCatalog({ homeDirectory: this.homeDirectory });
    try {
      let cursor: string | undefined;
      do {
        const page = await catalog.list({ limit: 200, ...(cursor ? { cursor } : {}) });
        const summary = page.sessions.find((candidate) => candidate.id === nativeSessionId);
        if (summary !== undefined) return (await marAgentSessionTitle(summary, catalog)).title;
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return undefined;
    } finally {
      await catalog.close().catch(() => undefined);
    }
  }
  async restartInputState(
    sessionId: string,
    clientMessageId: string
  ): Promise<'missing' | 'completed' | 'interrupted' | 'paused'> {
    const catalog = await openAgentSessionCatalog({ homeDirectory: this.homeDirectory });
    try {
      let cursor: string | undefined;
      const states = new Map<string, 'completed' | 'interrupted' | 'paused'>();
      do {
        const page = await catalog.history(sessionId, {
          ...(cursor === undefined ? {} : { cursor }),
          limit: 1000
        });
        for (const entry of page.entries) {
          if (entry.kind !== 'event' || entry.event.turnId === undefined) continue;
          const event = entry.event;
          if (event.type === 'execution.completed')
            states.set(event.turnId!, event.permissionStop === undefined ? 'completed' : 'paused');
          else if (event.type === 'execution.failed') states.set(event.turnId!, 'completed');
          else if (event.type === 'execution.cancelled') states.set(event.turnId!, 'interrupted');
        }
        const user = page.entries.find(
          (entry) => entry.kind === 'user' && entry.clientMessageId === clientMessageId
        );
        if (user?.kind === 'user') return states.get(user.turnId) ?? 'interrupted';
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return 'missing';
    } finally {
      await catalog.close();
    }
  }

  async scanPersistedHistory(
    sessions: readonly NodeAgentSession[],
    input: { readonly query: string; readonly signal: AbortSignal },
    accept: (
      session: NodeAgentSession,
      message: ReturnType<typeof projectMarAgentHistoryMatch>
    ) => Promise<void>
  ): Promise<boolean> {
    input.signal.throwIfAborted();
    const selected = new Map<string, NodeAgentSession>();
    for (const session of sessions)
      if (session.externalSessionId !== null) selected.set(session.externalSessionId, session);
    if (selected.size === 0) return false;
    let partial = false;
    try {
      const store = await openJsonlSessionStore(this.homeDirectory, {
        ripgrepPath: bundledRipgrepPath(),
        userTextProjectionMarker: '<mar_'
      });
      try {
        input.signal.throwIfAborted();
        const catalog = await openAgentSessionCatalog({ sessionStore: store });
        try {
          const result = await catalog.scanHistory(
            [...selected.keys()],
            input,
            async (id, message) => {
              const session = selected.get(id);
              if (session) await accept(session, projectMarAgentHistoryMatch(message));
            }
          );
          partial = result?.partial === true;
        } finally {
          await catalog.close();
        }
      } finally {
        await store.close();
      }
    } catch {
      // Preserve emitted hits and flag incomplete coverage; MAR has no secondary search source.
      input.signal.throwIfAborted();
      return true;
    }
    input.signal.throwIfAborted();
    return partial;
  }

  async historyCursorAfter(
    session: NodeAgentSession,
    input: { readonly sequence: number; readonly newerTurns: number; readonly signal: AbortSignal }
  ): Promise<string | undefined> {
    if (session.externalSessionId === null) return undefined;
    const catalog = await openAgentSessionCatalog({ homeDirectory: this.homeDirectory });
    try {
      return await catalog.historyCursorAfter(session.externalSessionId, input);
    } finally {
      await catalog.close();
    }
  }

  override async readOfficialConversation(
    session: NodeAgentSession,
    input: { readonly cursor?: string; readonly limit?: number }
  ) {
    if (session.externalSessionId === null) return undefined;
    const catalog = await openAgentSessionCatalog({ homeDirectory: this.homeDirectory });
    try {
      const limit = input.limit ?? 10;
      let cursor = input.cursor;
      let nextCursor: string | undefined;
      let pruned = false;
      const entryPages: AgentSessionHistoryEntry[][] = [];
      const forkAfterTurnIds = new Set<string | null>();
      const turnIds = new Set<string>();
      do {
        const page = await catalog.history(session.externalSessionId, {
          ...(cursor === undefined ? {} : { cursor }),
          limit: 1000
        });
        pruned ||= page.pruned === true;
        entryPages.push(page.entries);
        for (const id of page.forkAfterTurnIds ?? []) forkAfterTurnIds.add(id);
        for (const entry of page.entries) {
          const turnId = entry.kind === 'user' ? entry.turnId : entry.event.turnId;
          if (turnId !== undefined) turnIds.add(turnId);
        }
        nextCursor = page.nextCursor;
        cursor = nextCursor;
      } while (turnIds.size <= limit && nextCursor !== undefined);
      const entries = entryPages.toReversed().flat();
      const turns = projectMarAgentHistory(session, entries, {
        forkAfterTurnIds,
        registerInputImages: (entry) => this.registerInputImages(session, entry),
        registerGeneratedImages: (nativeSessionId, images) =>
          this.registerGeneratedImages(session, nativeSessionId, images)
      });
      if (turns.length > limit) {
        const selected = turns.slice(-limit);
        const firstSequence = firstSequenceForTurn(entries, selected[0]!.id);
        return {
          turns: selected,
          nextCursor: firstSequence === undefined ? (nextCursor ?? null) : String(firstSequence),
          ...(pruned && firstSequence === undefined && nextCursor === undefined
            ? { pruned: true as const }
            : {})
        };
      }
      return {
        turns,
        nextCursor: nextCursor ?? null,
        ...(pruned && nextCursor === undefined ? { pruned: true as const } : {})
      };
    } catch {
      return undefined;
    } finally {
      await catalog.close().catch(() => undefined);
    }
  }
  override async readConversationHistory(readers: {
    readonly official: () => Promise<
      | { readonly turns: readonly NodeConversationTurn[]; readonly nextCursor: string | null }
      | undefined
    >;
  }) {
    const page = await readers.official();
    return page === undefined ? undefined : { ...page, source: 'official' as const };
  }
  override nativeImageRoots(session: NodeAgentSession): readonly string[] {
    const generatedImages =
      session.externalSessionId === null
        ? undefined
        : marAgentGeneratedImagesDirectory(this.homeDirectory, session.externalSessionId);
    return [resolve(session.cwd), ...(generatedImages === undefined ? [] : [generatedImages])];
  }
  async readContextUsage(session: NodeAgentSession) {
    if (session.externalSessionId === null || session.modelId === null) return undefined;
    const model = this.#models.find((candidate) => candidate.id === session.modelId);
    if (model === undefined) return undefined;
    const pending = (this.#contextCatalog ??= openAgentSessionCatalog({
      homeDirectory: this.homeDirectory
    }));
    let catalog: AgentSessionCatalog | undefined;
    try {
      catalog = await pending;
      const usage = await catalog.contextUsage(session.externalSessionId);
      return usage === undefined
        ? undefined
        : {
            model: model.modelId,
            usedTokens: usage.inputTokens,
            maxTokens: model.contextWindowTokens,
            gcCount: usage.gcCount,
            ...(usage.gcReclaimedTokens === undefined
              ? {}
              : { gcReclaimedTokens: usage.gcReclaimedTokens })
          };
    } catch {
      if (catalog === undefined && this.#contextCatalog === pending)
        this.#contextCatalog = undefined;
      return undefined;
    }
  }
  async stop(): Promise<void> {
    const pending = this.#contextCatalog;
    this.#contextCatalog = undefined;
    const catalog = await pending?.catch(() => undefined);
    await catalog?.close();
  }

  async #readInputImage(
    sessionId: string,
    sequence: number,
    imageIndex: number,
    expected: { readonly name: string; readonly mimeType: string; readonly byteSize: number }
  ) {
    let catalog: AgentSessionCatalog | undefined;
    try {
      catalog = await openAgentSessionCatalog({ homeDirectory: this.homeDirectory });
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

async function marAgentSessionTitle(
  session: AgentSessionSummary,
  catalog: AgentSessionCatalog
): Promise<{ title: string; titleOrigin: 'NATIVE' | 'PREVIEW' }> {
  const nativeTitle = session.title.trim();
  if (nativeTitle.length === 0 || /^(?:new|untitled) session$/iu.test(nativeTitle)) {
    try {
      const preview =
        session.firstUserMessagePreview ?? (await catalog.firstUserMessagePreview(session.id));
      if (preview) return { title: preview, titleOrigin: 'PREVIEW' };
    } catch (error) {
      nodeLog('runner.mar-agent.title.failed', {
        sessionId: session.id,
        stage: 'preview',
        code: runnerErrorProjection(error, 'MAR_AGENT_TITLE_PREVIEW_FAILED').code
      });
    }
  }
  return { title: session.title, titleOrigin: 'NATIVE' };
}

function firstSequenceForTurn(
  entries: readonly AgentSessionHistoryEntry[],
  turnId: string
): number | undefined {
  return entries.find((entry) =>
    entry.kind === 'user' ? entry.turnId === turnId : entry.event.turnId === turnId
  )?.sequence;
}

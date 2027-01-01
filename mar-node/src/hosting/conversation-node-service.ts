import { HtmlPreviewPages } from '../service/html-preview-site.js';
import { miniAppDeliveryHintSchema } from '@myagentroam/protocol';
import { conversationBrowserCapability } from './conversation-browser-access.js';
import { DEFAULT_CONVERSATION_MEMORY_BYTES } from '@myagentroam/protocol';
import { ConversationHtmlPreview } from './conversation-html-preview.js';
import {
  conversationPreviewSchema,
  conversationPreviewReadSchema,
  conversationDirectoryBaselineSchema,
  type ConversationDirectoryBaseline,
  conversationApprovalDecisionSchema,
  conversationAutomationSchema,
  type ConversationAutomation,
  projectContextSchema,
  preparedMemorySchema,
  memoryReadSchema
} from '@myagentroam/protocol';
import {
  ConversationTemplates,
  conversationModels,
  requiresModelReselection,
  selectModel,
  networkModels,
  runtimeModels,
  systemInstruction,
  type TemplateDraftSnapshot,
  type ConversationProcessExecutorInput
} from './conversation-templates.js';
export type { ConversationProcessExecutorInput } from './conversation-templates.js';
import {
  withConversationFileRange,
  withConversationFileSource
} from './conversation-file-reader.js';
import { copyConversationPreferences } from './conversation-preferences.js';
import { resolveConversationLink } from './conversation-linked-file.js';
import { ConversationUploads } from './conversation-uploads.js';
import { ConversationRuns, type HostedProcessResources } from './conversation-runs.js';
import { ConversationFileOperations } from './conversation-file-operations.js';
import type { ConversationRuntimeEvent, ConversationRuntime } from './runtime-contracts.js';
export type {
  ConversationRuntimeEvent,
  ConversationRuntimeRun,
  ConversationRuntimeHandle,
  ConversationRuntimeSessionInput,
  ConversationRuntimeHistoryInput,
  ConversationRuntimeHistoryPage,
  ConversationRuntimeRollbackInput,
  ConversationRuntimeRunInput,
  ConversationRuntime
} from './runtime-contracts.js';
import { resolveSessionRollbackTarget } from '../service/session-rollback-target.js';
import { imagePreviews, imagePreviewSourceLimit } from '../service/image-preview-service.js';
import { modelUsageGrantSchema } from '@myagentroam/protocol';
import type { NodeStream } from '@myagentroam/protocol/node-stream';
import type { NodeStreamHandler } from '@myagentroam/protocol/node-stream-mux';
import { NodeStreamGrants } from '../connection/node-stream-grants.js';
import { sendFileDownload } from '../connection/file-download-stream.js';
import { safeErrorCode } from '../util/safe-error.js';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  toolResultResourceInputSchema,
  toolResultResourcePageSchema,
  conversationTemplateSummarySchema,
  conversationConfigUpdateInputSchema,
  conversationTemplateSwitchInputSchema,
  conversationCreateInputSchema,
  type ConversationCreateInput,
  conversationDeleteResultSchema,
  conversationDirectoryDeleteInputSchema,
  conversationFileDeleteInputSchema,
  conversationFileDeleteResultSchema,
  conversationFileReadInputSchema,
  conversationFileReadResultSchema,
  conversationFileStreamInputSchema,
  conversationFileSourceSchema,
  type ConversationFileSource,
  conversationFilesInputSchema,
  conversationHistoryInputSchema,
  conversationHistoryPageSchema,
  conversationIdInputSchema,
  conversationImageReadInputSchema,
  conversationMessageInputSchema,
  conversationQueueCommandSchema,
  conversationWorkSourceSchema,
  type ConversationWorkSource,
  conversationModelOptionsInputSchema,
  conversationModelOptionsSchema,
  conversationRollbackInputSchema,
  conversationRuntimeSnapshotSchema,
  conversationUnwatchInputSchema,
  conversationUploadControlInputSchema,
  conversationUploadCreateInputSchema,
  conversationWatchInputSchema,
  conversationRuntimeTemplateSwitchResultSchema,
  resolveMarAgentDefaultReasoningEffort,
  type ConversationFileProjection,
  preparedConnectorsSchema,
  type ConnectorScene,
  type PreparedConnector,
  type ConversationTemplateSummary,
  type ConversationManifest,
  type MarAgentNodeModelSummary,
  type MarAgentRuntimeModelConfiguration,
  type WorkbenchEvent
} from '@myagentroam/protocol';
import type { LocalProcessExecutor } from '@myagentroam/agent/host';
import type { NodeOperationHandler } from '../application/node-operation-contracts.js';
import type { NodeDatabase } from '../database.js';
import { conversationImageRunId } from '../runner/mar-agent/generated-images.js';
import { SessionWatchSlotCoordinator } from '../service/session-watch-slot-coordinator.js';
import { ConversationWatch } from './conversation-watch.js';
import type { ConversationPaths, ConversationStore } from './conversation-store.js';
import type { ConnectorVersionReference } from '../connectors/sync.js';
import { connectorReferencesMatch, connectorsForScene } from '../connectors/version-reference.js';

const RECENT_HISTORY_TURN_LIMIT = 6;

interface ConversationNodeServiceOptions {
  readonly browser?: import('./conversation-browser-access.js').ConversationBrowserAccess;
  readonly temporaryEnvironment?: import('../mcp/secret-environment.js').TemporaryEnvironmentReader;
  readonly notify?:
    import('../runner/mar-agent/conversation-automation-tools.js').ConversationNotify | undefined;
  readonly relayServerUrl?: string;
  readonly personalAgentTool?: import('./marctl.js').PersonalAgentRelay;
  readonly operator?:
    import('../service/workbench-operator.js').WorkbenchOperatorControl | undefined;
  readonly miniApps?: import('./runtime-contracts.js').MiniAppRelay | undefined;
  readonly automationTool?: import('../runner/mar-agent/conversation-automation-tools.js').ConversationScheduleTool;
  readonly scheduling?: import('./conversation-runs.js').ConversationScheduling;
  readonly memoryRecall?: import('../runner/mar-agent/memory-tools.js').Recall | undefined;

  readonly acquireConnectors?: (
    connectors: readonly PreparedConnector[],
    scene: ConnectorScene
  ) => Promise<readonly ConnectorVersionReference[]>;
  readonly modelUsage?: (
    grant: import('@myagentroam/protocol').ModelUsageGrant,
    usage: import('@myagentroam/agent').ModelUsageObservation
  ) => void;
  readonly database: NodeDatabase;
  readonly store: ConversationStore;
  readonly runtime: ConversationRuntime;
  readonly nodeId: () => string;
  readonly nodeAppVersion?: () => string;
  readonly processExecutorFactory: (
    input: ConversationProcessExecutorInput
  ) => LocalProcessExecutor;
  readonly nodeGeneration?: () => string;
  readonly sessionWatchSlots?: SessionWatchSlotCoordinator;
  readonly emitWatchEvent?: (payload: unknown) => void;
  readonly recentRuns?: Pick<
    import('../service/recent-run-projection-service.js').RecentRunProjectionService,
    'projectConversation' | 'forgetConversation'
  >;
  readonly nextWorkbenchEvent?: (payload: unknown) => WorkbenchEvent | undefined;
  readonly emitWorkbenchEvent?: (event: WorkbenchEvent) => void;
  readonly now?: () => number;
  readonly id?: () => string;
  readonly assertCanCreate?: () => Promise<void>;
  /** Node-owned admission gate checked synchronously before a Hosted Run is accepted. */
  readonly assertCanStartWork?: () => void;
  readonly readImage: (
    runId: string,
    selector: string,
    gifPreview: boolean
  ) => Promise<unknown | undefined>;
}

const MAX_FILE_READ_BYTES = 512 * 1024;
/** Implements the Node-owned conversation domain over an injected MAR Agent runtime. */
export class ConversationNodeService {
  private readonly now: () => number;
  private readonly id: () => string;
  private readonly pendingCreates = new Map<string, Promise<unknown>>();
  private readonly runs: ConversationRuns;
  private readonly templates: ConversationTemplates;
  private readonly fileOperations = new ConversationFileOperations();
  private readonly conversationUploads: ConversationUploads;
  private readonly fileStreamGrants = new NodeStreamGrants();
  private readonly fileStreamLifetime = new AbortController();
  private closing: Promise<void> | undefined;
  private readonly cleanupLocks = new Set<string>();
  private readonly historyMutations = new Map<string, Promise<unknown>>();
  private readonly historyVersions = new Map<string, number>();
  private readonly historyEpoch = randomUUID();
  private disablePrepared = false;
  private workbenchSequence = 0;
  private readonly htmlPages = new HtmlPreviewPages();
  private readonly conversationWatch: ConversationWatch;

  constructor(private readonly options: ConversationNodeServiceOptions) {
    this.now = options.now ?? Date.now;
    this.id = options.id ?? randomUUID;
    this.templates = new ConversationTemplates(
      options.database,
      options.store,
      options.nodeId,
      options.processExecutorFactory
    );
    this.conversationUploads = new ConversationUploads(
      {
        store: options.store,
        request: conversationRequest,
        requireWritableConversation: (userId, id) => this.requireWritableConversation(userId, id),
        withExpiryLease: async (conversationId, uploadId, stillDue, remove) => {
          // Let an accepted mutation settle without granting a failed commit another idle window.
          const pending = this.fileOperations.pendingUploadWrite(conversationId, uploadId);
          if (pending !== undefined) await pending.catch(() => undefined);
          // Closing and deletion drain accepted writes, then discard all remaining staging.
          if (this.closing || this.cleanupLocks.has(conversationId) || !stillDue()) return;
          await this.fileOperations.write(conversationId, uploadId, remove);
        },
        loadTemplateVersion: (versionId, templateId) =>
          this.templates.loadTemplateVersion(versionId, templateId),
        publish: (id, payload) => this.conversationWatch.publishEvent(id, payload)
      },
      this.now,
      this.id
    );
    this.conversationWatch = new ConversationWatch({
      slots: options.sessionWatchSlots ?? new SessionWatchSlotCoordinator(),
      nodeId: options.nodeId,
      nodeGeneration: options.nodeGeneration,
      emit: options.emitWatchEvent,
      nextEvent: (payload) => this.makeWorkbenchEvent(payload),
      initial: (lease) =>
        this.get({
          conversationId: lease.conversationId,
          __requestUserId: lease.userId,
          __sourceTemplateId: lease.templateId,
          __marAgentModels: lease.models
        }),
      snapshot: (userId, conversationId, models) => this.snapshot(userId, conversationId, models),
      performance: (id) => this.runs.current(id)?.performance,
      mayRefresh: (conversationId, completedRunId) => {
        const activeRunId = this.runs.current(conversationId)?.run.id;
        return !(
          (activeRunId !== undefined && activeRunId !== completedRunId) ||
          (activeRunId === undefined && this.runs.activity(conversationId).status !== 'IDLE')
        );
      }
    });
    this.runs = new ConversationRuns({
      browser: options.browser,
      temporaryEnvironment: options.temporaryEnvironment,
      notify: options.notify,
      scheduling: options.scheduling,
      relayServerUrl: options.relayServerUrl,
      personalAgentTool: options.personalAgentTool,
      operator: options.operator,
      miniApps: options.miniApps,
      automationTool: options.automationTool,
      onHistoryPruned: (id) => this.advanceHistoryVersion(id),
      store: options.store,
      memoryRecall: options.memoryRecall,
      conversationWatch: this.conversationWatch,
      isDeleting: (id) => this.cleanupLocks.has(id),
      now: this.now,
      nodeId: options.nodeId,
      ...(options.recentRuns ? { recentRuns: options.recentRuns } : {}),
      publishWorkbenchEvent: (payload) => this.publishWorkbenchEvent(payload),
      uploads: this.conversationUploads,
      runtime: options.runtime,
      templates: this.templates,
      modelUsage: options.modelUsage
    });
  }

  operations(): Readonly<Record<string, NodeOperationHandler>> {
    return {
      'conversation.runtime.model-options': (raw) => this.modelOptions(raw),
      'conversation.runtime.create': (raw) => this.create(raw),
      'conversation.runtime.get': (raw) => this.get(raw),
      'conversation.runtime.memory': async (raw) => {
        const payload = conversationRequest(raw);
        const input = memoryReadSchema.parse(payload.data);
        const conversation = this.options.store.requireConversation(
          payload.userId,
          input.conversationId
        );
        this.assertTemplateContext(payload, conversation);
        if (!this.options.runtime.memoryPage) throw new Error('OPERATION_UNSUPPORTED');
        return this.options.runtime.memoryPage(
          {
            conversationId: conversation.id,
            sessionId: conversation.sessionId,
            homeDirectory: this.options.store.pathsForConversation(payload.userId, conversation.id)
              .homeDirectory
          },
          input,
          (id, start) => this.options.store.messageFollows(conversation.id, id, start)
        );
      },
      'conversation.runtime.history': (raw) => this.history(raw),
      'conversation.runtime.watch': (raw) => this.watch(raw),
      'conversation.runtime.unwatch': (raw) => this.unwatch(raw),
      'conversation.runtime.message': (raw) => this.message(raw),
      'conversation.runtime.rollback': (raw) => this.rollback(raw),
      'conversation.runtime.approval': (raw) => this.decideApproval(raw),
      'conversation.runtime.miniAppStatus': async (raw) => {
        const { userId, data } = conversationRequest(raw);
        if (!record(data) || typeof data.conversationId !== 'string')
          throw Error('APP_DELIVERY_INVALID');
        return {
          status: this.options.store.miniAppAdmission.probe(
            {
              ...miniAppDeliveryHintSchema.parse(data.hint),
              userId,
              conversationId: data.conversationId
            },
            this.now()
          )
        };
      },
      'conversation.runtime.queue': async (raw) => {
        const payload = conversationRequest(raw);
        const { conversationId, command } = conversationQueueCommandSchema.parse(payload.data);
        this.assertTemplateContext(
          payload,
          this.requireWritableConversation(payload.userId, conversationId)
        );
        await this.runs.changeQueue(conversationId, command);
        return { accepted: true };
      },
      'conversation.runtime.interrupt': (raw) => this.interrupt(raw),
      'conversation.runtime.config.update': (raw) => this.updateConfiguration(raw),
      'conversation.runtime.template.switch': (raw) => this.switchTemplate(raw),
      'conversation.runtime.image.read': (raw) => this.readImage(raw),
      'conversation.runtime.tool-resource.read': (raw) => this.readToolResource(raw),
      'conversation.runtime.files.list': (raw) => this.listFiles(raw),
      'conversation.runtime.html.preview': (raw) => this.htmlPreview(raw),
      'conversation.runtime.html.read': (raw) => this.readHtmlPreview(raw),
      'conversation.runtime.file.read': (raw) => this.readFile(raw),
      'conversation.runtime.file.describe': (raw) => this.describeFile(raw),
      'conversation.runtime.file.stream.revoke': async (raw) => {
        const { data } = conversationRequest(raw);
        if (!record(data) || typeof data.grant !== 'string')
          throw new Error('CONVERSATION_INPUT_INVALID');
        this.fileStreamGrants.revoke(data.grant);
        return { accepted: true };
      },
      'conversation.runtime.file.stream.prepare': (raw) => this.prepareFileDownload(raw),
      'conversation.runtime.directory.delete': (raw) =>
        this.fileWrite(
          raw,
          conversationDirectoryDeleteInputSchema,
          async ({ conversationId, path, expectedRevision }, userId) => {
            await this.options.store.deleteDirectory(
              userId,
              conversationId,
              path,
              expectedRevision,
              this.now()
            );
            this.conversationWatch.publishEvent(conversationId, {
              conversationId,
              kind: 'files',
              files: [],
              error: null
            });
            return { deletedPath: path };
          }
        ),
      'conversation.runtime.file.delete': (raw) =>
        this.fileWrite(raw, conversationFileDeleteInputSchema, () => this.deleteFile(raw)),
      'conversation.runtime.files.upload.preflight': (raw) =>
        this.conversationUploads.preflightUpload(raw),
      'conversation.runtime.files.upload.create': (raw) =>
        this.fileWrite(raw, conversationUploadCreateInputSchema, () =>
          this.conversationUploads.createUpload(raw)
        ),
      'conversation.runtime.files.upload.status': (raw) =>
        this.conversationUploads.uploadStatus(raw),
      'conversation.runtime.files.upload.stream.prepare': (raw) => this.prepareUploadStream(raw),
      'conversation.runtime.files.upload.complete': (raw) =>
        this.fileWrite(raw, conversationUploadControlInputSchema, () =>
          this.conversationUploads.completeUpload(raw)
        ),
      'conversation.runtime.files.upload.cancel': (raw) =>
        this.fileWrite(raw, conversationUploadControlInputSchema, () =>
          this.conversationUploads.cancelUpload(raw)
        ),
      'conversation.runtime.delete': (raw) => this.delete(raw)
    };
  }

  /**
   * Closes Run admission while a management operation verifies that it can
   * release the hosting runtime without interrupting an existing execution.
   */
  prepareForDisable(): (() => void) | undefined {
    if (this.disablePrepared || this.runs.active || this.historyMutations.size > 0)
      return undefined;
    this.disablePrepared = true;
    return () => {
      this.disablePrepared = false;
    };
  }

  private async modelOptions(raw: unknown): Promise<unknown> {
    if (this.disablePrepared) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
    const payload = conversationRequest(raw);
    const input = conversationModelOptionsInputSchema.parse(payload.data);
    const template = conversationTemplateSummarySchema.parse(payload.template);
    if (
      template.id !== input.templateId ||
      template.nodeId !== this.options.nodeId() ||
      !template.available ||
      template.status !== 'ACTIVE' ||
      template.currentVersionId === null
    )
      throw new Error('CONVERSATION_TEMPLATE_UNAVAILABLE');
    const version = await this.templates.loadTemplateVersion(
      template.currentVersionId,
      template.id
    );
    const models = conversationModels(runtimeModels(payload.models));
    const selected = models.length === 0 ? undefined : selectModel(version, models);
    return conversationModelOptionsSchema.parse({
      models: networkModels(models, version.draft.networkMode).map(modelSummary),
      defaultModelId: selected?.id ?? null
    });
  }

  private create(raw: unknown): Promise<unknown> {
    if (this.disablePrepared) return Promise.reject(new Error('CONVERSATION_HOSTING_UNAVAILABLE'));
    const payload = conversationRequest(raw);
    const input = conversationCreateInputSchema.parse(payload.data);
    const template = conversationTemplateSummarySchema.parse(payload.template);
    const models = runtimeModels(payload.models);
    if (
      template.id !== input.templateId ||
      template.nodeId !== this.options.nodeId() ||
      !template.available ||
      template.status !== 'ACTIVE' ||
      template.currentVersionId === null
    )
      throw new Error('CONVERSATION_TEMPLATE_UNAVAILABLE');
    const key = `${payload.userId}\0${input.clientRequestId}`;
    const pending = this.pendingCreates.get(key);
    if (pending !== undefined) return pending;
    const existing = this.options.store.findConversationByClientRequest(
      payload.userId,
      input.clientRequestId
    );
    if (existing !== undefined) {
      if (existing.templateId !== input.templateId)
        throw new Error('CONVERSATION_TEMPLATE_CONFLICT');
      return this.snapshot(payload.userId, existing.id, models);
    }
    const create = (source?: ConversationManifest) =>
      this.createConversation(
        payload.userId,
        input,
        template,
        models,
        payload.runtimeScopeId,
        source
      );
    const { fork } = input;
    let operation: Promise<unknown>;
    if (fork) {
      const source = this.requireWritableConversation(payload.userId, fork.conversationId);
      if (source.templateId !== template.id) throw new Error('CONVERSATION_TEMPLATE_CONFLICT');
      if (this.runs.activity(source.id).status !== 'IDLE' || this.runs.busy(source.id))
        throw new Error('CONVERSATION_RUN_ACTIVE');
      operation = this.withConversationChange(source.id, () => create(source));
    } else operation = create();
    this.pendingCreates.set(key, operation);
    void operation.finally(() => this.pendingCreates.delete(key)).catch(() => undefined);
    return operation;
  }

  // Resolve opaque history identities inside the source lock. Clients never supply SDK paths or cuts.
  private async resolveFork(
    userId: number,
    source: ConversationManifest,
    target: NonNullable<ConversationCreateInput['fork']>
  ) {
    const paths = this.options.store.pathsForConversation(userId, source.id);
    const turn = await this.findHistoryTurn(source, paths, target.turnId);
    const item = turn?.items.find((candidate) => candidate.id === target.itemId);
    if (
      !turn?.rewind ||
      !terminalHostedTurnStatus(turn.status) ||
      item?.status !== 'COMPLETED' ||
      (item.kind !== 'user_message' && item.kind !== 'assistant_message')
    )
      throw new Error('CONVERSATION_INPUT_INVALID');
    return {
      filesDirectory: paths.filesDirectory,
      fork: {
        homeDirectory: paths.homeDirectory,
        sessionId: source.sessionId,
        boundaryTurnId: turn.rewind.after,
        beforeTurn: item.kind === 'user_message'
      }
    };
  }

  private async createConversation(
    userId: number,
    input: ConversationCreateInput,
    template: ConversationTemplateSummary,
    models: readonly MarAgentRuntimeModelConfiguration[],
    runtimeScopeId?: string,
    source?: ConversationManifest
  ): Promise<unknown> {
    const { clientRequestId, modelId: requestedModelId } = input;
    await this.options.assertCanCreate?.();
    const branch =
      source && input.fork ? await this.resolveFork(userId, source, input.fork) : undefined;
    const version = await this.templates.loadTemplateVersion(
      template.currentVersionId!,
      template.id
    );
    const selected = selectModel(version, models, requestedModelId);
    const conversationId = this.id();
    const prepared = await this.options.store.prepareConversationEnvironment(
      userId,
      conversationId,
      version.draft.quotas.maxStorageBytes
    );
    let sessionId: string | undefined;
    try {
      if (branch)
        await copyConversationPreferences(branch.filesDirectory, prepared.paths.filesDirectory);
      const scratch = await this.options.store.prepareScratch(prepared);
      const pathMounts = this.templates.pathMounts(prepared.paths, version, scratch);
      const processExecutor = this.templates.processExecutor(prepared.paths, version, scratch);
      const session = await this.options.runtime.createSession({
        ...(branch ? { fork: branch.fork } : {}),
        conversationId,
        homeDirectory: prepared.paths.homeDirectory,
        workspaceDirectory: version.templateDirectory,
        systemInstruction: systemInstruction(version),
        defaultModelId: selected.id,
        models: networkModels(models, version.draft.networkMode),
        ...(runtimeScopeId === undefined ? {} : { runtimeScopeId }),
        pathMounts,
        processExecutor
      });
      sessionId = session.sessionId;
      const createdAt = this.now();
      const manifest: ConversationManifest = {
        id: conversationId,
        nodeId: this.options.nodeId(),
        sessionId,
        templateId: template.id,
        templateName: template.name,
        activeVersionId: version.id,
        status: 'ACTIVE',
        modelId: selected.id,
        createdAt,
        updatedAt: createdAt,
        lastActivityAt: createdAt,
        userStorageKey: prepared.userStorageKey,
        conversationStorageKey: prepared.conversationStorageKey,
        clientRequestId,
        templateDeleted: false,
        quota: {
          usedBytes: 0,
          maxBytes: version.draft.quotas.maxStorageBytes
        }
      };
      const persisted = await this.options.store.createConversation(manifest, userId, source?.id);
      if (persisted.id !== conversationId) {
        await this.options.runtime
          .releaseSession({
            conversationId,
            sessionId,
            homeDirectory: prepared.paths.homeDirectory
          })
          .catch(() => undefined);
        await rm(prepared.paths.conversationDirectory, { recursive: true, force: true });
      }
      return this.snapshot(userId, persisted.id, models);
    } catch (error) {
      if (sessionId !== undefined)
        await this.options.runtime
          .releaseSession({
            conversationId,
            sessionId,
            homeDirectory: prepared.paths.homeDirectory
          })
          .catch(() => undefined);
      await rm(prepared.paths.conversationDirectory, { recursive: true, force: true }).catch(
        () => undefined
      );
      throw error;
    }
  }

  private async get(raw: unknown): Promise<unknown> {
    const payload = conversationRequest(raw);
    const input = conversationIdInputSchema.parse(payload.data);
    this.assertTemplateContext(
      payload,
      this.options.store.requireConversation(payload.userId, input.conversationId)
    );
    return this.snapshot(
      payload.userId,
      input.conversationId,
      runtimeModels(payload.models),
      payload
    );
  }

  private historyTarget(
    conversation: ConversationManifest,
    paths: ConversationPaths,
    version?: { id: string; sourceWorkspacePath: string }
  ) {
    return {
      conversationId: conversation.id,
      sessionId: conversation.sessionId,
      homeDirectory: paths.homeDirectory,
      modelId: conversation.modelId,
      ...(version?.id === conversation.activeVersionId
        ? { sourceWorkspacePath: version.sourceWorkspacePath }
        : this.templates.fileSource(conversation.activeVersionId, conversation.templateId))
    };
  }

  private async history(raw: unknown): Promise<unknown> {
    const payload = conversationRequest(raw);
    const input = conversationHistoryInputSchema.parse(payload.data);
    const conversation = this.options.store.requireConversation(
      payload.userId,
      input.conversationId
    );
    const paths = this.options.store.pathsForConversation(payload.userId, conversation.id);
    const page = await this.options.runtime.history({
      ...this.historyTarget(conversation, paths),
      limit: input.limit,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor })
    });
    return conversationHistoryPageSchema.parse(page);
  }

  private advanceHistoryVersion(id: string): void {
    this.historyVersions.set(id, (this.historyVersions.get(id) ?? 0) + 1);
  }

  private async snapshot(
    userId: number,
    conversationId: string,
    availableModels: readonly MarAgentRuntimeModelConfiguration[],
    context: SnapshotContext = {},
    includeActiveHistoryMutation = false
  ): Promise<unknown> {
    if (includeActiveHistoryMutation)
      return this.readSnapshot(userId, conversationId, availableModels, context);
    while (true) {
      const version = this.historyVersions.get(conversationId) ?? 0;
      const mutation = this.historyMutations.get(conversationId);
      if (mutation !== undefined) {
        await mutation.catch(() => undefined);
        continue;
      }
      const snapshot = await this.readSnapshot(userId, conversationId, availableModels, context);
      if (
        !this.historyMutations.has(conversationId) &&
        (this.historyVersions.get(conversationId) ?? 0) === version
      )
        return snapshot;
    }
  }

  async browserLocation(userId: number, target: { conversationId: string; templateId: string }) {
    if (this.disablePrepared || this.closing) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
    const current = this.requireWritableConversation(userId, target.conversationId);
    if (current.templateId !== target.templateId) throw new Error('CONVERSATION_TEMPLATE_CONFLICT');
    const version = await this.templates.loadTemplateVersion(
      current.activeVersionId,
      current.templateId
    );
    if (version.draft.networkMode !== 'UNRESTRICTED') throw new Error('BROWSER_NOT_AUTHORIZED');
    const paths = this.options.store.pathsForManifest(current);
    const scratch = await this.options.store.prepareScratch(current);
    return {
      dataDirectory: paths.dataDirectory,
      temporaryRootDirectory: scratch.root,
      maxMemoryBytes: version.draft.quotas.maxMemoryBytes ?? DEFAULT_CONVERSATION_MEMORY_BYTES
    };
  }

  private async readSnapshot(
    userId: number,
    conversationId: string,
    availableModels: readonly MarAgentRuntimeModelConfiguration[],
    { templateDeleted, sourceTemplateId, ownerProbe }: SnapshotContext
  ): Promise<unknown> {
    let conversation = this.options.store.requireConversation(userId, conversationId);
    if (sourceTemplateId !== undefined && conversation.templateId !== sourceTemplateId)
      throw new Error('CONVERSATION_TEMPLATE_CONFLICT');
    const templateId = conversation.templateId;
    const activeVersionId = conversation.activeVersionId;
    if (templateDeleted)
      conversation = await this.options.store.retainConversationTemplate(
        userId,
        conversationId,
        this.now(),
        sourceTemplateId ?? templateId
      );
    const latestVersionId = conversation.templateDeleted
      ? undefined
      : this.templates.latestAvailableTemplateVersionId(conversation.templateId);
    const displayVersionId = latestVersionId ?? conversation.activeVersionId;
    const version = await this.templates.loadTemplateVersion(
      displayVersionId,
      conversation.templateId
    );
    // Browser policy follows the accepted version, not a pending publication.
    const active =
      version.id === activeVersionId
        ? version
        : await this.templates.loadTemplateVersion(activeVersionId, templateId);
    const models = networkModels(conversationModels(availableModels), version.draft.networkMode);
    if (models.length > 0 && !requiresModelReselection(availableModels, conversation.modelId)) {
      const configuredModelId = conversation.modelId;
      const selected = selectModel(version, availableModels, undefined, conversation.modelId);
      if (selected.id !== conversation.modelId)
        conversation = await this.options.store.updateConversation(conversation.id, (current) =>
          current.templateId === templateId &&
          current.activeVersionId === activeVersionId &&
          current.modelId === configuredModelId
            ? { ...current, modelId: selected.id }
            : current
        );
    }
    const paths = this.options.store.pathsForConversation(userId, conversation.id);
    // The trusted probe still validates the owner and template, but never supplies page content.
    // Runtime freezes live text synchronously at history entry. Cover that same prefix
    // with the watermark so a later batch cannot replay it on top of the snapshot.
    if (!ownerProbe) this.runs.flushPendingText(conversationId);
    const snapshotSequence = this.workbenchSequence;
    const history = ownerProbe
      ? { turns: [], nextCursor: null }
      : await this.options.runtime.history({
          ...this.historyTarget(conversation, paths, version),
          limit: RECENT_HISTORY_TURN_LIMIT
        });
    const current = this.options.store.requireConversation(userId, conversationId);
    if (current.templateId !== templateId || current.activeVersionId !== activeVersionId)
      throw new Error('CONVERSATION_TEMPLATE_CONFLICT');
    const browser =
      current.status === 'ACTIVE'
        ? conversationBrowserCapability(this.options.browser, active.draft.networkMode)
        : undefined;
    return conversationRuntimeSnapshotSchema.parse({
      nodeAppVersion: this.options.nodeAppVersion?.() ?? 'unknown',
      // Always publish the current runtime summary after the history read.
      conversation: this.runs.summary(current),
      ...(!ownerProbe ? { queue: this.runs.queue(current.id) } : {}),
      ...(browser && { browser }),
      template: templateSummary(current, version.draft),
      run: this.runs.current(current.id)?.run ?? null,
      turns: history.turns,
      ...('pruned' in history && history.pruned ? { pruned: true as const } : {}),
      historyNextCursor: history.nextCursor,
      historyVersion: `${this.historyEpoch}:${this.historyVersions.get(conversationId) ?? 0}`,
      fileListing: 'paged',
      files: [],
      models: models.map(modelSummary),
      error: null,
      snapshotSequence
    });
  }

  private async watch(raw: unknown): Promise<unknown> {
    if (this.closing) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
    const payload = conversationRequest(raw);
    const input = conversationWatchInputSchema.parse(payload.data);
    const conversation = this.options.store.requireConversation(
      payload.userId,
      input.conversationId
    );
    this.assertTemplateContext(payload, conversation);
    if (this.cleanupLocks.has(conversation.id)) throw new Error('CONVERSATION_STATE_INVALID');
    const sessionHash = requireWatchSessionHash(payload.sessionHash);
    return this.conversationWatch.watch(
      input,
      sessionHash,
      payload.userId,
      conversation.templateId,
      () => runtimeModels(payload.models)
    );
  }

  private unwatch(raw: unknown): unknown {
    const payload = conversationRequest(raw);
    const input = conversationUnwatchInputSchema.parse(payload.data);
    this.options.store.requireConversation(payload.userId, input.conversationId);
    return this.conversationWatch.unwatch(
      input,
      requireWatchSessionHash(payload.sessionHash),
      payload.userId
    );
  }

  publishRuntimeEvent(conversationId: string, event: ConversationRuntimeEvent): boolean {
    return this.conversationWatch.publishEvent(conversationId, {
      conversationId,
      kind: 'runtime',
      runtimeEvent: event
    });
  }

  isConversationInUse(conversationId: string): boolean {
    return (
      this.cleanupLocks.has(conversationId) ||
      this.historyMutations.has(conversationId) ||
      this.runs.busy(conversationId) ||
      this.fileOperations.busy(conversationId) ||
      this.conversationWatch.hasConversation(conversationId) ||
      this.conversationUploads.busy(conversationId)
    );
  }

  beginConversationCleanup(conversationId: string): (() => void) | undefined {
    if (this.isConversationInUse(conversationId)) return undefined;
    this.cleanupLocks.add(conversationId);
    return () => {
      this.cleanupLocks.delete(conversationId);
    };
  }

  async releaseConversationForCleanup(conversation: ConversationManifest): Promise<void> {
    await this.options.browser?.close(conversation.id);
    const paths = this.options.store.pathsForManifest(conversation);
    await this.options.runtime
      .releaseSession({
        conversationId: conversation.id,
        sessionId: conversation.sessionId,
        homeDirectory: paths.homeDirectory
      })
      .catch(() => undefined);
    this.options.runtime.invalidateWebStorage?.(paths.homeDirectory);
  }

  dispose(): Promise<void> {
    if (this.closing) return this.closing;
    this.disablePrepared = true;
    this.fileStreamGrants.clear();
    this.fileStreamLifetime.abort();
    const runs = this.runs.close();
    this.htmlPages.clear();
    this.conversationWatch.close();
    this.closing = (async () => {
      const results = await Promise.allSettled([
        runs,
        this.options.browser?.close(),
        (async () => {
          await this.fileOperations.close();
          await this.conversationUploads.close();
        })()
      ]);
      const failure = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      );
      if (failure) throw failure.reason;
    })();
    return this.closing;
  }

  private async fileWrite<T extends { conversationId: string; uploadId?: string }>(
    raw: unknown,
    schema: { parse(value: unknown): T },
    operation: (input: T, userId: number) => Promise<unknown>
  ): Promise<unknown> {
    const payload = conversationRequest(raw);
    const input = schema.parse(payload.data);
    if (this.closing) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
    this.requireWritableConversation(payload.userId, input.conversationId);
    return this.fileOperations.write(input.conversationId, input.uploadId, () =>
      operation(input, payload.userId)
    );
  }

  consumeFileStream(
    kind: string,
    grant: string,
    direct?: { binding: string; signal: AbortSignal }
  ): NodeStreamHandler | undefined {
    return this.fileStreamGrants.consume(kind, grant, direct);
  }

  clearFileStreamGrants(): void {
    this.fileStreamGrants.clear();
  }

  private prepareUploadStream(raw: unknown): { grant: string } {
    const payload = conversationRequest(raw);
    const { conversationId, uploadId } = conversationUploadControlInputSchema.parse(payload.data);
    this.assertUploadStreamContext(payload, conversationId, uploadId);
    // Preparing a grant does not acquire the writer or open the temporary file.
    return {
      grant: this.fileStreamGrants.issue(
        'conversation-file-upload',
        async (stream, signal) => {
          try {
            this.assertUploadStreamContext(payload, conversationId, uploadId);
            await this.receiveUploadStream(raw, stream, signal);
          } catch (error) {
            if (!signal.aborted) {
              const code = safeErrorCode(error, 'FILE_STREAM_FAILED');
              stream.reset(code.length <= 96 ? code : 'FILE_STREAM_FAILED');
            }
          }
        },
        payload.transportId
      )
    };
  }

  private assertUploadStreamContext(
    payload: ConversationRequestPayload,
    conversationId: string,
    uploadId: string
  ): void {
    if (this.disablePrepared) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
    this.assertTemplateContext(
      payload,
      this.requireWritableConversation(payload.userId, conversationId)
    );
    this.conversationUploads.assertUploadPending(payload.userId, conversationId, uploadId);
  }

  /** Hosted owns the writer and commit; closing Hosted must wake a stalled stream reader. */
  private async receiveUploadStream(
    raw: unknown,
    stream: NodeStream,
    signal: AbortSignal
  ): Promise<void> {
    const lifetime = this.fileStreamLifetime.signal;
    const close = () => stream.reset('CONVERSATION_HOSTING_UNAVAILABLE');
    lifetime.addEventListener('abort', close, { once: true });
    try {
      await this.fileWrite(raw, conversationUploadControlInputSchema, () =>
        this.conversationUploads.receiveUpload(raw, stream, signal)
      );
      await stream.endWrite();
    } finally {
      lifetime.removeEventListener('abort', close);
    }
  }

  private async waitForFileWrites(conversationId: string): Promise<void> {
    await this.fileOperations.wait(conversationId);
  }

  private message(raw: unknown): Promise<unknown> {
    if (this.disablePrepared) return Promise.reject(new Error('CONVERSATION_HOSTING_UNAVAILABLE'));
    const payload = conversationRequest(raw);
    const input = conversationMessageInputSchema.parse(payload.data);
    if (
      payload.automation &&
      (payload.automation.executionId !== input.clientMessageId ||
        input.deliveryIntent ||
        input.attachmentIds.length)
    )
      throw new Error('SCHEDULE_DISPATCH_INVALID');
    const conversation = this.options.store.requireConversation(
      payload.userId,
      input.conversationId
    );
    this.assertTemplateContext(payload, conversation);
    if (this.historyMutations.has(input.conversationId))
      return Promise.reject(new Error('CONVERSATION_STATE_INVALID'));
    if (this.cleanupLocks.has(input.conversationId)) throw new Error('CONVERSATION_STATE_INVALID');
    this.options.assertCanStartWork?.();
    if (payload.directoryBaseline)
      this.options.store.restoreDirectoryBinding(
        payload.userId,
        conversation,
        payload.directoryBaseline
      );
    if (
      payload.miniAppDelivery &&
      (payload.miniAppDelivery.deliveryId !== input.clientMessageId ||
        input.deliveryIntent ||
        input.attachmentIds.length ||
        payload.automation)
    )
      throw Error('APP_DELIVERY_INVALID');
    return this.runs.admitMessage(
      payload.userId,
      input.conversationId,
      input.clientMessageId,
      payload.automation,
      input.deliveryIntent === 'REPLACE_CURRENT',
      input.prompt,
      async (queuedExecution, prompt, immediate, goalTurn) => {
        // Queued inputs cross another lifecycle boundary before acquiring resources.
        if (queuedExecution) this.options.assertCanStartWork?.();
        const models = runtimeModels(payload.models);
        const connectors = connectorsForScene(payload.connectors ?? [], 'HOSTED');
        if (connectors.length > 0 && this.options.acquireConnectors === undefined)
          throw new Error('CONNECTOR_VERSION_UNAVAILABLE');
        const connectorReferences =
          connectors.length === 0
            ? []
            : await this.options.acquireConnectors!(connectors, 'HOSTED');
        if (!connectorReferencesMatch(connectors, connectorReferences)) {
          await Promise.allSettled(connectorReferences.map((reference) => reference.release()));
          throw new Error('CONNECTOR_VERSION_UNAVAILABLE');
        }
        const admittedPayload = {
          ...payload,
          models,
          connectors,
          connectorReferences,
          ...(goalTurn ? { goalTurn } : {}),
          queuedExecution
        };
        try {
          const message = {
            ...input,
            prompt,
            ...(goalTurn
              ? {
                  clientMessageId: goalTurn.clientMessageId,
                  attachmentIds: goalTurn.first ? input.attachmentIds : []
                }
              : {})
          };
          return immediate || input.deliveryIntent === 'REPLACE_CURRENT'
            ? await this.replaceCurrentMessage(admittedPayload, message)
            : await this.startMessage(admittedPayload, message);
        } catch (error) {
          await Promise.allSettled(connectorReferences.map((reference) => reference.release()));
          throw error;
        }
      },
      payload.queueSource,
      payload.miniAppDelivery,
      input.goal,
      payload.workWake ? payload.personalAgentRevision : undefined
    );
  }

  replayActiveConversations(): void {
    this.runs.replayActiveConversations();
  }

  /** Authoritative Hosted idle truth: pending admissions, active Runs and unsettled outcomes. */
  get active(): boolean {
    return this.runs.active;
  }

  private async replaceCurrentMessage(
    payload: ConversationMessagePayload,
    input: ReturnType<typeof conversationMessageInputSchema.parse>
  ): Promise<unknown> {
    const conversation = this.options.store.requireConversation(
      payload.userId,
      input.conversationId
    );
    if (
      this.cleanupLocks.has(conversation.id) ||
      this.historyMutations.has(conversation.id) ||
      conversation.status !== 'ACTIVE'
    )
      throw new Error('CONVERSATION_STATE_INVALID');
    return this.runs.replaceMessage(payload, input, conversation, (steerPrompt) =>
      this.startMessage(payload, input, steerPrompt)
    );
  }

  private async startMessage(
    payload: ConversationMessagePayload,
    input: ReturnType<typeof conversationMessageInputSchema.parse>,
    steerPrompt?: string
  ): Promise<unknown> {
    if (this.disablePrepared) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
    const conversation = this.options.store.requireConversation(
      payload.userId,
      input.conversationId
    );
    this.assertTemplateContext(payload, conversation);
    if (
      this.cleanupLocks.has(conversation.id) ||
      this.historyMutations.has(conversation.id) ||
      conversation.status !== 'ACTIVE'
    )
      throw new Error('CONVERSATION_STATE_INVALID');
    if (this.runs.current(conversation.id) || this.runs.settlement(conversation.id))
      throw new Error('CONVERSATION_RUN_ACTIVE');
    return this.runs.startMessage(payload, input, conversation, steerPrompt);
  }

  private rollback(raw: unknown): Promise<unknown> {
    if (this.disablePrepared) return Promise.reject(new Error('CONVERSATION_HOSTING_UNAVAILABLE'));
    const payload = conversationRequest(raw);
    const input = conversationRollbackInputSchema.parse(payload.data);
    const conversation = this.options.store.requireConversation(
      payload.userId,
      input.conversationId
    );
    this.assertTemplateContext(payload, conversation);
    if (
      conversation.status !== 'ACTIVE' ||
      this.cleanupLocks.has(conversation.id) ||
      this.historyMutations.has(conversation.id)
    )
      return Promise.reject(new Error('CONVERSATION_STATE_INVALID'));
    if (this.runs.activity(conversation.id).status !== 'IDLE' || this.runs.busy(conversation.id))
      return Promise.reject(new Error('CONVERSATION_RUN_ACTIVE'));
    return this.withConversationChange(conversation.id, () =>
      this.rollbackConversation(payload, conversation, input)
    );
  }

  private async rollbackConversation(
    payload: ConversationRequestPayload,
    conversation: ConversationManifest,
    input: ReturnType<typeof conversationRollbackInputSchema.parse>
  ): Promise<unknown> {
    const paths = this.options.store.pathsForConversation(payload.userId, conversation.id);
    const target = await this.findHistoryTurn(conversation, paths, input.turnId);
    const selectedInput =
      target === undefined ? undefined : resolveSessionRollbackTarget(target, input.itemId);
    if (
      target === undefined ||
      !terminalHostedTurnStatus(target.status) ||
      selectedInput === undefined ||
      target.rewind?.before !== input.boundary
    )
      throw new Error('CONVERSATION_ROLLBACK_TARGET_INVALID');
    let rolledBack: { readonly lastActivityAt: number };
    try {
      rolledBack = await this.options.runtime.rollback({
        conversationId: conversation.id,
        sessionId: conversation.sessionId,
        homeDirectory: paths.homeDirectory,
        modelId: conversation.modelId,
        boundaryTurnId: input.boundary,
        ...(selectedInput.clientMessageId === undefined
          ? {}
          : {
              beforeInput: {
                turnId: target.rewind!.after,
                clientMessageId: selectedInput.clientMessageId
              }
            })
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'MAR_AGENT_ROLLBACK_TARGET_INVALID')
        throw new Error('CONVERSATION_ROLLBACK_TARGET_INVALID', { cause: error });
      throw error;
    }
    this.advanceHistoryVersion(conversation.id);
    await this.options.store.advanceLastActivity(
      conversation.id,
      Math.max(this.now(), rolledBack.lastActivityAt)
    );
    const snapshot = await this.snapshot(
      payload.userId,
      conversation.id,
      runtimeModels(payload.models),
      payload,
      true
    );
    this.conversationWatch.publishSnapshot(conversation.id, snapshot);
    return snapshot;
  }

  private async findHistoryTurn(
    conversation: ConversationManifest,
    paths: ConversationPaths,
    turnId: string
  ) {
    const target = this.historyTarget(conversation, paths);
    let cursor: string | undefined;
    do {
      const page = conversationHistoryPageSchema.parse(
        await this.options.runtime.history({
          ...target,
          ...(cursor === undefined ? { limit: RECENT_HISTORY_TURN_LIMIT } : { cursor, limit: 100 })
        })
      );
      const turn = page.turns.find((candidate) => candidate.id === turnId);
      if (turn !== undefined) return turn;
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return undefined;
  }

  approvalPending(userId: number, id: string, runId: string, approvalId: string) {
    const handle = this.runs.current(id);
    if (handle?.run.id !== runId || !handle.approvals?.pending(approvalId)) return false;
    return this.options.store.requireConversation(userId, id).id === id;
  }
  private decideApproval(raw: unknown) {
    const payload = conversationRequest(raw);
    const { conversationId, runId, approvalId, decision } =
      conversationApprovalDecisionSchema.parse(payload.data);
    this.requireWritableConversation(payload.userId, conversationId);
    const handle = this.runs.current(conversationId);
    if (handle?.run.id !== runId || !handle.approvals?.decide(approvalId, decision))
      throw new Error('APPROVAL_NOT_FOUND');
    return { decided: true };
  }

  private interrupt(raw: unknown): unknown {
    const payload = conversationRequest(raw);
    const input = conversationIdInputSchema.parse(payload.data);
    const conversation = this.options.store.requireConversation(
      payload.userId,
      input.conversationId
    );
    return { interrupted: this.runs.interruptRun(payload.userId, conversation) };
  }

  private switchTemplate(raw: unknown): Promise<unknown> {
    if (this.closing || this.disablePrepared) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
    const payload = conversationRequest(raw);
    const input = conversationTemplateSwitchInputSchema.parse(payload.data);
    const conversation = this.requireWritableConversation(payload.userId, input.conversationId);
    if (this.fileOperations.busy(conversation.id) || this.conversationUploads.busy(conversation.id))
      throw new Error('CONVERSATION_STATE_INVALID');
    if (this.runs.busy(conversation.id)) throw new Error('CONVERSATION_RUN_ACTIVE');
    const template = conversationTemplateSummarySchema.parse(payload.template);
    if (
      template.id !== input.templateId ||
      template.nodeId !== conversation.nodeId ||
      template.status !== 'ACTIVE' ||
      !template.available ||
      template.currentVersionId === null
    )
      throw new Error('CONVERSATION_TEMPLATE_UNAVAILABLE');
    return this.withConversationChange(conversation.id, async () => {
      const current = this.options.store.requireConversation(payload.userId, conversation.id);
      const unchanged = current.templateId === input.templateId;
      if (!unchanged && current.templateId !== input.expectedTemplateId)
        throw new Error('CONVERSATION_TEMPLATE_CONFLICT');
      if (payload.directoryBaseline)
        this.options.store.restoreDirectoryBinding(
          payload.userId,
          current,
          payload.directoryBaseline
        );
      const version = await this.templates.loadTemplateVersion(
        unchanged ? current.activeVersionId : template.currentVersionId!,
        template.id
      );
      const models = networkModels(
        conversationModels(runtimeModels(payload.models)),
        version.draft.networkMode
      );
      let saved = current;
      if (!unchanged) {
        const selected = selectModel(version, models, undefined, current.modelId);
        const paths = this.options.store.pathsForConversation(payload.userId, current.id);
        const scratch = await this.options.store.prepareScratch(current);
        this.templates.pathMounts(paths, version, scratch);
        this.templates.processExecutor(paths, version, scratch);
        await this.options.browser?.close(current.id);
        await this.options.runtime.releaseSession({
          conversationId: current.id,
          sessionId: current.sessionId,
          homeDirectory: paths.homeDirectory
        });
        const updatedAt = this.now();
        saved = await this.options.store.updateConversation(current.id, (latest) => ({
          ...latest,
          templateId: template.id,
          templateName: template.name,
          templateDeleted: false,
          activeVersionId: version.id,
          modelId: selected.id,
          quota: { ...latest.quota, maxBytes: version.draft.quotas.maxStorageBytes },
          updatedAt,
          lastActivityAt: updatedAt
        }));
        try {
          this.conversationWatch.publishEvent(saved.id, {
            conversationId: saved.id,
            kind: 'template-changed'
          });
        } catch {
          // Committed configuration does not depend on best-effort Watch delivery.
        } finally {
          this.htmlPages.clear(saved.id);
          this.conversationWatch.removeConversation(saved.id);
        }
      }
      return conversationRuntimeTemplateSwitchResultSchema.parse({
        conversation: this.runs.summary(saved),
        template: templateSummary(saved, version.draft),
        models: models.map(modelSummary)
      });
    });
  }

  private withConversationChange(
    conversationId: string,
    change: () => Promise<unknown>
  ): Promise<unknown> {
    if (this.historyMutations.has(conversationId)) throw new Error('CONVERSATION_STATE_INVALID');
    const operation = Promise.resolve().then(change);
    this.historyMutations.set(conversationId, operation);
    void operation
      .finally(() => {
        if (this.historyMutations.get(conversationId) === operation)
          this.historyMutations.delete(conversationId);
      })
      .catch(() => undefined);
    return operation;
  }

  private updateConfiguration(raw: unknown): Promise<unknown> {
    const payload = conversationRequest(raw);
    const input = conversationConfigUpdateInputSchema.parse(payload.data);
    const conversation = this.requireWritableConversation(payload.userId, input.conversationId);
    this.assertTemplateContext(payload, conversation);
    return this.withConversationChange(conversation.id, () =>
      this.saveConfiguration(payload, input, conversation)
    );
  }

  private async saveConfiguration(
    payload: ConversationRequestPayload,
    input: ReturnType<typeof conversationConfigUpdateInputSchema.parse>,
    conversation: ConversationManifest
  ): Promise<unknown> {
    if (this.cleanupLocks.has(conversation.id)) throw new Error('CONVERSATION_STATE_INVALID');
    const latestVersionId = conversation.templateDeleted
      ? undefined
      : this.templates.latestAvailableTemplateVersionId(conversation.templateId);
    const displayVersionId = latestVersionId ?? conversation.activeVersionId;
    const version = await this.templates.loadTemplateVersion(
      displayVersionId,
      conversation.templateId
    );
    const models = runtimeModels(payload.models);
    const selected = selectModel(version, models, input.modelId);
    const updatedAt = this.now();
    const saved = await this.options.store.updateConversation(conversation.id, (current) => ({
      ...current,
      modelId: selected.id,
      updatedAt,
      lastActivityAt: updatedAt
    }));
    this.conversationWatch.publishEvent(conversation.id, {
      conversationId: conversation.id,
      kind: 'configuration',
      conversation: this.runs.summary(saved)
    });
    return { conversation: this.runs.summary(saved) };
  }

  private async listFiles(raw: unknown): Promise<unknown> {
    const payload = conversationRequest(raw);
    const input = conversationFilesInputSchema.parse(payload.data);
    return this.options.store.filePage(payload.userId, input);
  }

  private async readToolResource(raw: unknown): Promise<unknown> {
    const payload = conversationRequest(raw);
    const { conversationId } = conversationIdInputSchema.parse(payload.data);
    const conversation = this.options.store.requireConversation(payload.userId, conversationId);
    const paths = this.options.store.pathsForConversation(payload.userId, conversation.id);
    const data = payload.data as Record<string, unknown>;
    const input = toolResultResourceInputSchema.parse({
      resourceRef: data.resourceRef,
      cursor: data.cursor,
      maxBytes: data.maxBytes
    });
    if (!this.options.runtime.readToolResultResource) throw new Error('TOOL_RESOURCE_UNSUPPORTED');
    return toolResultResourcePageSchema.parse(
      await this.options.runtime.readToolResultResource({
        ...this.templates.fileSource(conversation.activeVersionId, conversation.templateId),
        homeDirectory: paths.homeDirectory,
        sessionId: conversation.sessionId,
        ...input
      })
    );
  }

  private async readImage(raw: unknown): Promise<unknown> {
    const payload = conversationRequest(raw);
    const input = conversationImageReadInputSchema.parse(payload.data);
    this.options.store.requireConversation(payload.userId, input.conversationId);
    if (input.runId !== conversationImageRunId(input.conversationId))
      throw new Error('CONVERSATION_NOT_AUTHORIZED');
    const image = await this.options.readImage(
      input.runId,
      input.imageRef,
      input.preview !== undefined && 'originalGif' in input.preview
    );
    if (image === undefined) throw new Error('RUN_IMAGE_NOT_FOUND');
    return {
      image:
        input.preview === undefined ? image : await imagePreviews.fromImage(image, input.preview)
    };
  }

  private async htmlPreview(raw: unknown) {
    const payload = conversationRequest(raw);
    const { conversationId, previewId, close } = conversationPreviewSchema.parse(payload.data);
    this.assertTemplateContext(
      payload,
      this.options.store.requireConversation(payload.userId, conversationId)
    );
    return this.htmlPages.wait(conversationId, payload.userId, previewId, close);
  }

  private async readHtmlPreview(raw: unknown) {
    const payload = conversationRequest(raw);
    const { conversationId, previewId, path, offset, limit } = conversationPreviewReadSchema.parse(
      payload.data
    );
    const site = this.htmlPages.open(
      conversationId,
      payload.userId,
      previewId,
      (changed) =>
        new ConversationHtmlPreview(
          previewId,
          (file) => this.fileSource(payload, { conversationId, path: '/workspace/files/' + file }),
          changed
        )
    );
    return site.read(path, offset, limit);
  }

  private async fileSource(payload: ConversationRequestPayload, target: ConversationFileSource) {
    const { path, file } = await this.fileLocation(payload, target);
    return withConversationFileSource(path, file, async (source) => ({ path, file: source.file }));
  }

  private async fileLocation(payload: ConversationRequestPayload, target: ConversationFileSource) {
    const { store } = this.options;
    const conversation = store.requireConversation(payload.userId, target.conversationId);
    this.assertTemplateContext(payload, conversation);
    if ('path' in target)
      return resolveConversationLink(store, this.templates, conversation, target.path);
    const file = await this.conversationUploads.resolveFile(
      payload.userId,
      target.conversationId,
      target.fileId
    );
    return { file, path: this.conversationUploads.attachmentPath(payload.userId, file) };
  }

  private async readFile(raw: unknown): Promise<unknown> {
    const payload = conversationRequest(raw);
    const input = conversationFileReadInputSchema.parse(payload.data);
    const { file, path } = await this.fileLocation(payload, input);
    const offset = input.offset ?? 0;
    const limit = Math.min(input.limit ?? MAX_FILE_READ_BYTES, MAX_FILE_READ_BYTES);
    return withConversationFileSource(path, file, async (source) => {
      const { size } = source.file;
      if (input.preview !== undefined) {
        const bytes = await source.readImage(imagePreviewSourceLimit(input.preview));
        return { image: await imagePreviews.create(bytes, input.preview) };
      }
      if (offset > size) throw new Error('CONVERSATION_FILE_RANGE_INVALID');
      const bytes = await source.read(offset, Math.min(limit, size - offset));
      const next = offset + bytes.byteLength;
      const eof = next >= size;
      return conversationFileReadResultSchema.parse({
        file: source.file,
        bytes,
        offset,
        nextOffset: eof ? null : next,
        eof
      });
    });
  }

  private describeFile(raw: unknown): Promise<ConversationFileProjection> {
    const payload = conversationRequest(raw);
    const target = conversationFileSourceSchema.parse(payload.data);
    return this.fileSource(payload, target).then(({ file }) => file);
  }

  private async prepareFileDownload(raw: unknown): Promise<{ grant: string }> {
    const payload = conversationRequest(raw);
    const target = conversationFileStreamInputSchema.parse(payload.data);
    if (this.disablePrepared) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
    this.assertTemplateContext(
      payload,
      this.options.store.requireConversation(payload.userId, target.conversationId)
    );
    return {
      grant: this.fileStreamGrants.issue(
        'conversation-file-download',
        async (stream, signal) => {
          const lifetime = this.fileStreamLifetime.signal;
          const close = () => stream.reset('CONVERSATION_HOSTING_UNAVAILABLE');
          lifetime.addEventListener('abort', close, { once: true });
          try {
            if (this.disablePrepared) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
            const { path } = await this.fileLocation(payload, target);
            await withConversationFileRange(path, target.range, async (chunks, length) => {
              await sendFileDownload(stream, chunks, length, signal);
            });
          } catch (error) {
            if (!signal.aborted) {
              const code = safeErrorCode(error, 'FILE_STREAM_FAILED');
              stream.reset(code.length <= 96 ? code : 'FILE_STREAM_FAILED');
            }
          } finally {
            lifetime.removeEventListener('abort', close);
          }
        },
        payload.transportId
      )
    };
  }

  private async deleteFile(raw: unknown): Promise<unknown> {
    const payload = conversationRequest(raw);
    const input = conversationFileDeleteInputSchema.parse(payload.data);
    this.requireWritableConversation(payload.userId, input.conversationId);
    const deleteKey = `${input.conversationId}\0${input.fileId}`;
    this.fileOperations.beginDelete(deleteKey);
    try {
      await this.options.store.deleteFile(
        payload.userId,
        input.conversationId,
        input.fileId,
        input.expectedRevision,
        this.now()
      );
      const result = conversationFileDeleteResultSchema.parse({
        deletedFileId: input.fileId,
        files: []
      });
      this.conversationWatch.publishEvent(input.conversationId, {
        conversationId: input.conversationId,
        kind: 'files',
        files: result.files,
        error: null
      });
      return result;
    } finally {
      this.fileOperations.endDelete(deleteKey);
    }
  }

  private async delete(raw: unknown): Promise<unknown> {
    if (this.closing) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
    const payload = conversationRequest(raw);
    const input = conversationIdInputSchema.parse(payload.data);
    const conversation = this.options.store.requireConversation(
      payload.userId,
      input.conversationId
    );
    if (this.cleanupLocks.has(conversation.id) || this.historyMutations.has(conversation.id))
      throw new Error('CONVERSATION_STATE_INVALID');
    this.cleanupLocks.add(conversation.id);
    try {
      this.runs.interruptRun(payload.userId, conversation);
      await this.waitForPendingMessageStarts(conversation.id);
      this.runs.discardQueued(conversation.id);
      await this.waitForFileWrites(conversation.id);
      await this.conversationUploads.cancelConversationUploads(payload.userId, conversation.id);
      const paths = this.options.store.pathsForConversation(payload.userId, conversation.id);
      await this.options.runtime
        .releaseSession({
          conversationId: conversation.id,
          sessionId: conversation.sessionId,
          homeDirectory: paths.homeDirectory
        })
        .catch(() => undefined);
      await this.runs.settlement(conversation.id)?.catch(() => undefined);
      this.htmlPages.clear(conversation.id);
      this.conversationWatch.removeConversation(conversation.id);
      await this.options.browser?.close(conversation.id);
      await this.options.store.permanentDeleteConversation(conversation.id);
      this.options.runtime.invalidateWebStorage?.(paths.homeDirectory);
      this.options.recentRuns?.forgetConversation(payload.userId, conversation.id);
      this.runs.forgetActivity(conversation.id);
      this.historyVersions.delete(conversation.id);
      return conversationDeleteResultSchema.parse({
        deletedConversationId: conversation.id
      });
    } finally {
      this.cleanupLocks.delete(conversation.id);
    }
  }

  private async waitForPendingMessageStarts(conversationId: string): Promise<void> {
    await this.runs.waitForAdmissions(conversationId);
  }

  private makeWorkbenchEvent(payload: unknown): WorkbenchEvent | undefined {
    const event = this.options.nextWorkbenchEvent?.(payload) ?? {
      sequence: this.workbenchSequence + 1,
      category: 'conversation' as const,
      payload
    };
    // Hosted snapshots and live Items must use the same Workbench sequence domain.
    this.workbenchSequence = event.sequence;
    return event;
  }

  private publishWorkbenchEvent(payload: unknown): void {
    const event = this.makeWorkbenchEvent(payload);
    if (event !== undefined) this.options.emitWorkbenchEvent?.(event);
  }

  private requireWritableConversation(
    userId: number,
    conversationId: string
  ): ConversationManifest {
    const conversation = this.options.store.requireConversation(userId, conversationId);
    if (this.cleanupLocks.has(conversation.id) || this.historyMutations.has(conversation.id))
      throw new Error('CONVERSATION_STATE_INVALID');
    if (conversation.status !== 'ACTIVE') throw new Error('CONVERSATION_STATE_INVALID');
    return conversation;
  }

  private assertTemplateContext(
    payload: ConversationRequestPayload,
    conversation: ConversationManifest
  ): void {
    if (
      payload.sourceTemplateId !== undefined &&
      payload.sourceTemplateId !== conversation.templateId
    )
      throw new Error('CONVERSATION_TEMPLATE_CONFLICT');
  }
}

interface SnapshotContext {
  readonly ownerProbe?: boolean;
  readonly templateDeleted?: boolean;
  readonly transportId?: string;
  readonly sourceTemplateId?: string;
}

interface ConversationRequestPayload extends SnapshotContext {
  readonly directoryBaseline?: ConversationDirectoryBaseline;
  readonly queuedExecution?: boolean;
  readonly miniAppDelivery?: import('@myagentroam/protocol').MiniAppDeliveryHint;
  readonly queueSource?: ConversationWorkSource;
  readonly automation?: ConversationAutomation;
  readonly workWake?: import('@myagentroam/protocol').WorkWake;
  readonly personalAgentRevision?: number;
  readonly consumedMemoryVersion?: number;
  readonly memory?: import('@myagentroam/protocol').PreparedMemory;
  readonly processResources?: HostedProcessResources;
  readonly projectContext?: import('@myagentroam/protocol').ProjectContext;
  readonly personalInstructions?: string;
  readonly conversationWeb?: import('@myagentroam/protocol').ConversationWeb | undefined;
  readonly intelligentUi?: boolean;
  readonly browserUseEnabled?: boolean;
  readonly searchBackendAvailable?: boolean;
  readonly usageGrant?: import('@myagentroam/protocol').ModelUsageGrant;
  readonly compact?: unknown;
  readonly data: unknown;
  readonly userId: number;
  readonly template?: unknown;
  readonly model?: unknown;
  readonly models?: unknown;
  readonly runtimeScopeId?: string;
  readonly connectors?: readonly PreparedConnector[];
  readonly connectorReferences?: readonly ConnectorVersionReference[];
  readonly sessionHash?: unknown;
}

type ConversationMessagePayload = ConversationRequestPayload & {
  readonly models: readonly MarAgentRuntimeModelConfiguration[];
};

function conversationRequest(raw: unknown): ConversationRequestPayload {
  if (!record(raw)) throw new Error('CONVERSATION_NOT_AUTHORIZED');
  const {
    __automation,
    __queueSource,
    __miniAppDelivery,
    __usageGrant,
    __requestUserId,
    __template,
    __marAgentModel,
    __marAgentModels,
    __marAgentCompact,
    __marAgentRuntimeScopeId,
    __marAgentConnectors,
    __browserUseEnabled,
    __searchBackendAvailable,
    __projectContext,
    __memory,
    __workWake,
    __personalAgentRevision,
    __consumedMemoryVersion,
    __hostedProcess,
    __conversationWeb,
    __intelligentUi,
    personalInstructions,
    __workspaceWatchSessionHash,
    __conversationDirectoryBaseline,
    __conversationOwnerProbe,
    __templateDeleted,
    __transportId,
    __sourceTemplateId,
    ...data
  } = raw;
  if (
    typeof __requestUserId !== 'number' ||
    !Number.isSafeInteger(__requestUserId) ||
    __requestUserId <= 0
  )
    throw new Error('CONVERSATION_NOT_AUTHORIZED');
  const connectors =
    __marAgentConnectors === undefined
      ? undefined
      : preparedConnectorsSchema.parse(__marAgentConnectors);
  if (__templateDeleted !== undefined && __templateDeleted !== true)
    throw new Error('CONVERSATION_NOT_AUTHORIZED');
  if (__searchBackendAvailable !== undefined && typeof __searchBackendAvailable !== 'boolean')
    throw new Error('CONVERSATION_NOT_AUTHORIZED');
  if (
    __sourceTemplateId !== undefined &&
    (typeof __sourceTemplateId !== 'string' || __sourceTemplateId.length === 0)
  )
    throw new Error('CONVERSATION_NOT_AUTHORIZED');
  if (
    __marAgentRuntimeScopeId !== undefined &&
    (typeof __marAgentRuntimeScopeId !== 'string' || __marAgentRuntimeScopeId.length === 0)
  )
    throw new Error('CONVERSATION_NOT_AUTHORIZED');
  return {
    data,
    ...(__workWake ? { workWake: __workWake as import('@myagentroam/protocol').WorkWake } : {}),
    ...(__miniAppDelivery === undefined
      ? {}
      : { miniAppDelivery: miniAppDeliveryHintSchema.parse(__miniAppDelivery) }),
    ...(__queueSource === undefined
      ? {}
      : { queueSource: conversationWorkSourceSchema.parse(__queueSource) }),
    ...(__automation === undefined
      ? {}
      : { automation: conversationAutomationSchema.parse(__automation) }),
    ...(__conversationDirectoryBaseline === undefined
      ? {}
      : {
          directoryBaseline: conversationDirectoryBaselineSchema.parse(
            __conversationDirectoryBaseline
          )
        }),
    ...(__conversationOwnerProbe === true ? { ownerProbe: true } : {}),
    ...(__hostedProcess ? { processResources: __hostedProcess as HostedProcessResources } : {}),
    ...(typeof __personalAgentRevision === 'number'
      ? { personalAgentRevision: __personalAgentRevision }
      : {}),
    ...(typeof __consumedMemoryVersion === 'number'
      ? { consumedMemoryVersion: __consumedMemoryVersion }
      : {}),
    ...(__projectContext ? { projectContext: projectContextSchema.parse(__projectContext) } : {}),
    ...(__memory ? { memory: preparedMemorySchema.parse(__memory) } : {}),
    ...(typeof personalInstructions === 'string' ? { personalInstructions } : {}),
    conversationWeb: __conversationWeb as ConversationRequestPayload['conversationWeb'],
    ...(__intelligentUi === true ? { intelligentUi: true } : {}),
    ...(__browserUseEnabled === true ? { browserUseEnabled: true } : {}),
    ...(__searchBackendAvailable === undefined
      ? {}
      : { searchBackendAvailable: __searchBackendAvailable }),
    ...(typeof __transportId === 'string' ? { transportId: __transportId } : {}),
    ...(__sourceTemplateId === undefined ? {} : { sourceTemplateId: __sourceTemplateId }),
    ...(__usageGrant === undefined
      ? {}
      : { usageGrant: modelUsageGrantSchema.parse(__usageGrant) }),
    userId: __requestUserId,
    ...(__template === undefined ? {} : { template: __template }),
    ...(__marAgentModel === undefined ? {} : { model: __marAgentModel }),
    ...(__marAgentModels === undefined ? {} : { models: __marAgentModels }),
    ...(__marAgentCompact === undefined ? {} : { compact: __marAgentCompact }),
    ...(connectors === undefined ? {} : { connectors }),
    ...(__marAgentRuntimeScopeId === undefined ? {} : { runtimeScopeId: __marAgentRuntimeScopeId }),
    ...(__workspaceWatchSessionHash === undefined
      ? {}
      : { sessionHash: __workspaceWatchSessionHash }),
    ...(__templateDeleted === true ? { templateDeleted: true } : {})
  };
}

function requireWatchSessionHash(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0)
    throw new Error('CONVERSATION_NOT_AUTHORIZED');
  return value;
}

function templateSummary(
  conversation: ConversationManifest,
  draft: TemplateDraftSnapshot
): ConversationTemplateSummary {
  return conversationTemplateSummarySchema.parse({
    id: conversation.templateId,
    nodeId: conversation.nodeId,
    name: conversation.templateName,
    description: draft.description,
    status: conversation.templateDeleted ? 'DELETED' : 'ACTIVE',
    currentVersionId: conversation.activeVersionId,
    available: !conversation.templateDeleted,
    createdAt: conversation.createdAt,
    updatedAt: draft.updatedAt
  });
}

function modelSummary(
  model: MarAgentRuntimeModelConfiguration,
  index: number
): MarAgentNodeModelSummary {
  return {
    ...(model.hostedPersonal ? { hostedPersonal: true as const } : {}),
    id: model.id,
    name: model.name,
    protocol: model.protocol,
    baseUrl: model.baseUrl,
    modelId: model.modelId,
    contextWindowTokens: model.contextWindowTokens,
    maxOutputTokens: model.maxOutputTokens,
    inputCapabilities: model.inputCapabilities,
    outputCapabilities: model.outputCapabilities,
    reasoningEfforts: model.reasoningEfforts,
    defaultReasoningEffort: resolveMarAgentDefaultReasoningEffort(
      model.defaultReasoningEffort,
      model.reasoningEfforts
    ),
    titleGeneration: model.titleGeneration,
    codeMode: model.codeMode,
    contextGcMode: model.contextGcMode ?? 'off',
    ...(model.serviceTier === undefined ? {} : { serviceTier: model.serviceTier }),
    hostedWebSearch: model.hostedWebSearch,
    ...(model.responsesTransport === undefined
      ? {}
      : { responsesTransport: model.responsesTransport }),
    ...(model.inputCapabilities.includes('VIDEO')
      ? {
          responsesNativeVideo: model.responsesNativeVideo ?? model.protocol === 'OPENAI_RESPONSES'
        }
      : {}),
    responsesPreviousResponseId: model.responsesPreviousResponseId,
    enabled: model.enabled,
    sortOrder: index
  };
}

function terminalHostedTurnStatus(status: string): boolean {
  return (
    status === 'SUCCEEDED' ||
    status === 'FAILED' ||
    status === 'CANCELLED' ||
    status === 'INTERRUPTED' ||
    status === 'LOST'
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

import { acquireSandboxMarpa } from '../service/sandbox-marpa.js';
import { acquireSandboxGit } from '../service/sandbox-git.js';
import { parseSecretEnvironment } from '../mcp/secret-environment.js';
import { openRegularFile } from './conversation-file-identity.js';
import { TextDeltaBuffer } from '../service/text-delta-buffer.js';
import { isPlainRecord } from '../util/records.js';
import { readBoundedFileBytes } from '../util/bounded-file-read.js';
import {
  isRunnerImageMime,
  MAX_COMPOSER_ATTACHMENT_BYTES,
  MAX_COMPOSER_ATTACHMENTS_BYTES
} from '../session/attachments.js';
import { hostedPackages } from '../runner/mar-agent/runtime-packages.js';
import { mkdir } from 'node:fs/promises';
import { readConversationPreferences } from './conversation-preferences.js';
import { AgentError } from '@myagentroam/agent';
import {
  personalAgentReadOnly,
  type MarAgentRuntimeModelConfiguration
} from '@myagentroam/protocol';
import {
  marAgentGeneratedImagesDirectory,
  conversationGeneratedImagesDisplayDirectory
} from '../runner/mar-agent/generated-images.js';
import {
  allowedModels,
  selectModel,
  networkModels,
  runtimeModels,
  systemInstruction,
  type TemplateVersionSnapshot,
  type ConversationTemplates
} from './conversation-templates.js';
import type { ConversationRuntime } from './runtime-contracts.js';
import type { ConnectorVersionReference } from '../connectors/sync.js';
import {
  connectorBindingsForScene,
  hostedConnectorDirectory
} from '../connectors/version-reference.js';
import {
  conversationMessageInputSchema,
  steerComposerMessage,
  type ConversationFileProjection
} from '@myagentroam/protocol';
import type { ConversationUploads } from './conversation-uploads.js';
import {
  conversationRuntimeSummarySchema,
  serializeComposerTag,
  type ConversationAutomation,
  type ConversationActivity,
  type ConversationActivityProjection,
  type ConversationManifest,
  type ConversationRuntimeSummary
} from '@myagentroam/protocol';
import { sessionTitleFromFirstMessage } from '../session/input-validation.js';
import { safeErrorCode } from '../util/safe-error.js';
import type { ConversationStore } from './conversation-store.js';
import type { ConversationWatch } from './conversation-watch.js';
import type {
  ConversationRuntimeEvent,
  ConversationRuntimeHandle,
  ConversationRuntimeRun,
  ConversationRuntimeRunInput
} from './runtime-contracts.js';

/** Keep startup events private until the run has been admitted. */
class HostedRunEvents {
  private accepted = false;
  private readonly pending: ConversationRuntimeEvent[] = [];
  constructor(private readonly deliver: (event: ConversationRuntimeEvent) => void) {}
  readonly emit = (event: ConversationRuntimeEvent): void => {
    if (this.accepted) this.deliver(event);
    else this.pending.push(event);
  };
  accept(): void {
    this.accepted = true;
    for (const event of this.pending) this.deliver(event);
    this.pending.length = 0;
  }
}

export type HostedProcessResources = Pick<
  import('@myagentroam/protocol').PreparedExecution,
  'environment' | 'gitConfiguration'
>;

interface HostedRunAdmission {
  readonly personalAgentRevision: number | undefined;
  readonly automation?: ConversationAutomation;
  readonly consumedMemoryVersion?: number;
  readonly memory?: import('@myagentroam/protocol').PreparedMemory;

  readonly userId: number;
  readonly conversation: ConversationManifest;
  readonly clientMessageId: string;
  readonly handle: ConversationRuntimeHandle;
  readonly settlementResult: ConversationRuntimeHandle['completion'];
  readonly events: HostedRunEvents;
}

export type ConversationScheduling = Pick<
  import('../application/automation-execution-admission.js').AutomationExecutionAdmission,
  'beginConversation' | 'observeConversation'
> & { wake(): void; supportsAutomation(): boolean; supportsNotification(): boolean };
interface ConversationRunsOptions {
  readonly notify?:
    import('../runner/mar-agent/conversation-automation-tools.js').ConversationNotify | undefined;
  readonly relayServerUrl?: string | undefined;
  readonly personalAgentTool?: import('./marpa.js').PersonalAgentRelay | undefined;
  readonly automationTool?:
    | import('../runner/mar-agent/conversation-automation-tools.js').ConversationScheduleTool
    | undefined;
  readonly scheduling?: ConversationScheduling | undefined;
  readonly onHistoryPruned: (conversationId: string) => void;
  readonly recentRuns?: Pick<
    import('../service/recent-run-projection-service.js').RecentRunProjectionService,
    'projectConversation'
  >;
  readonly memoryRecall?: import('../runner/mar-agent/memory-tools.js').Recall | undefined;

  readonly store: ConversationStore;
  readonly conversationWatch: ConversationWatch;
  readonly now: () => number;
  readonly nodeId: () => string;
  readonly publishWorkbenchEvent: (payload: unknown) => void;
  readonly uploads: ConversationUploads;
  readonly runtime: ConversationRuntime;
  readonly templates: ConversationTemplates;
  readonly modelUsage:
    | ((
        grant: import('@myagentroam/protocol').ModelUsageGrant,
        usage: import('@myagentroam/agent').ModelUsageObservation
      ) => void)
    | undefined;
}

type InterruptionCause = 'interrupt' | 'replace' | 'shutdown';

interface StartingRun {
  readonly controller: AbortController;
  handle?: ConversationRuntimeHandle;
}

function abortStartup(startup: StartingRun): void {
  if (!startup.controller.signal.aborted)
    startup.controller.abort(
      new AgentError('CONVERSATION_START_CANCELLED', 'Hosted conversation startup was cancelled.')
    );
}

/** Owns Hosted Run preparation, message admission, settlements and interruption intent. */
export class ConversationRuns {
  // Native steering appends user inputs to the existing execution, not a new Run.
  private readonly steeredMemory = new WeakMap<
    ConversationRuntimeHandle,
    import('@myagentroam/protocol').MemoryReady['memory'][]
  >();
  private readonly activities = new Map<string, ConversationActivityProjection>();
  constructor(private readonly options: ConversationRunsOptions) {}
  forgetActivity(id: string): void {
    this.activities.delete(id);
  }

  private readonly text = new TextDeltaBuffer<
    ConversationRuntimeEvent & { payload: Record<string, unknown> }
  >(
    (a, b) =>
      a.executionId === b.executionId &&
      a.turnId === b.turnId &&
      a.payload.itemId === b.payload.itemId &&
      a.payload.phase === b.payload.phase,
    (conversationId, event, text) =>
      this.publishRuntimeEvent(conversationId, { ...event, payload: { ...event.payload, text } })
  );

  flushPendingText(conversationId: string): void {
    this.text.flush(conversationId);
  }

  runtimeEvents(conversationId: string): HostedRunEvents {
    return new HostedRunEvents((event) => {
      const { payload } = event;
      if (event.kind === 'DELTA' && isPlainRecord(payload) && typeof payload.text === 'string') {
        this.text.enqueue(conversationId, { ...event, payload }, payload.text);
        return;
      }
      this.text.flush(conversationId);
      this.publishRuntimeEvent(conversationId, event);
    });
  }

  private publishRuntimeEvent(conversationId: string, event: ConversationRuntimeEvent): void {
    this.options.conversationWatch.publishEvent(conversationId, {
      conversationId,
      kind: 'runtime',
      runtimeEvent: event
    });
  }

  adopt(input: HostedRunAdmission): void {
    const { conversation, handle, userId } = input;
    this.accept(conversation.id, handle, input.personalAgentRevision);
    this.options.conversationWatch.publishEvent(conversation.id, {
      conversationId: conversation.id,
      kind: 'run',
      run: handle.run
    });
    input.events.accept();
    // Acceptance queues the temporary candidate before this formal candidate, even if already resolved.
    const unprojectedTitle = handle.automaticTitle
      ?.then(async (value) => {
        try {
          await this.applyAutomaticTitle(conversation.id, value);
          return undefined;
        } catch {
          // Reuse the SDK result at settlement if durable queueing failed here.
          return value;
        }
      })
      .catch(() => undefined);
    const settlement = Promise.resolve().then(async () => {
      try {
        const completion = await input.settlementResult.finally(() =>
          this.text.flush(conversation.id)
        );
        await this.waitForNativeAdmission(handle);
        const memory = [
          ...(input.memory
            ? [
                {
                  progressId: input.memory.progressId,
                  recallId: input.memory.recallId,
                  clientMessageId: input.clientMessageId
                }
              ]
            : []),
          ...(this.steeredMemory.get(handle) ?? [])
        ];
        await this.finishRun(
          userId,
          conversation.id,
          handle.run,
          completion,
          unprojectedTitle,
          memory,
          input.automation
        );
        await this.pruneSessionHistory(input, memory.length);
      } catch {
        // Settlement failures must not leave the conversation permanently busy.
      } finally {
        this.release(conversation.id, handle, settlement);
        this.options.scheduling?.wake();
        // Include Watches opened during bookkeeping. Only after release do both the
        // activity and the current Run reflect settlement in a fresh snapshot.
        void this.options.conversationWatch.refreshReadySnapshots(conversation.id, handle.run.id);
      }
    });
    this.trackSettlement(conversation.id, settlement);
    void settlement;
  }

  async startMessage(
    payload: {
      readonly automation?: ConversationAutomation;
      readonly workWake?: import('@myagentroam/protocol').WorkWake;
      readonly personalAgentRevision?: number;
      readonly consumedMemoryVersion?: number;
      readonly userId: number;
      readonly models?: unknown;
      readonly compact?: unknown;
      readonly searchBackendAvailable?: boolean;
      readonly memory?: import('@myagentroam/protocol').PreparedMemory;
      readonly processResources?: HostedProcessResources;
      readonly personalInstructions?: string;
      readonly intelligentUi?: boolean;
      readonly runtimeScopeId?: string;
      readonly connectors?: readonly import('@myagentroam/protocol').PreparedConnector[];
      readonly connectorReferences?: readonly ConnectorVersionReference[];
      readonly usageGrant?: import('@myagentroam/protocol').ModelUsageGrant;
    },
    input: ReturnType<typeof conversationMessageInputSchema.parse>,
    conversation: ConversationManifest,
    assertRuntimeAdmission: () => void,
    steerPrompt?: string
  ): Promise<unknown> {
    const temporaryTitle = sessionTitleFromFirstMessage(input.prompt);
    const firstNonEmptyMessage =
      temporaryTitle.length > 0 &&
      !this.options.store.hasNonEmptyUserMessage(payload.userId, conversation.id);
    const models = runtimeModels(payload.models);
    const paths = this.options.store.pathsForConversation(payload.userId, conversation.id);
    let version: TemplateVersionSnapshot;
    let selected: MarAgentRuntimeModelConfiguration;
    let upgrade:
      | {
          readonly previousVersionId: string;
          readonly targetVersionId: string;
        }
      | undefined;
    const scratch = await this.options.store.prepareScratch(conversation);
    const latestVersionId = conversation.templateDeleted
      ? undefined
      : this.options.templates.latestAvailableTemplateVersionId(conversation.templateId);
    if (latestVersionId !== undefined && latestVersionId !== conversation.activeVersionId) {
      const previousVersionId = conversation.activeVersionId;
      const targetVersionId = latestVersionId;
      try {
        version = await this.options.templates.loadTemplateVersion(
          targetVersionId,
          conversation.templateId
        );
        selected = selectModel(version, models, input.modelId, conversation.modelId);
        this.options.templates.pathMounts(paths, version, scratch);
        this.options.templates.processExecutor(paths, version, scratch);
        upgrade = { previousVersionId, targetVersionId };
      } catch (error) {
        this.publishUpgradeFailure(conversation, previousVersionId, targetVersionId, error);
        throw new Error('CONVERSATION_UPGRADE_FAILED');
      }
    } else {
      version = await this.options.templates.loadTemplateVersion(
        conversation.activeVersionId,
        conversation.templateId
      );
      selected = selectModel(version, models, input.modelId ?? conversation.modelId);
    }
    if (
      input.reasoningEffort !== undefined &&
      !selected.reasoningEfforts.includes(input.reasoningEffort)
    )
      throw new Error('CONVERSATION_INPUT_INVALID');
    // The Node may observe a new publication after Server preparation. Never widen the selected version.
    const connectors = (payload.connectors ?? []).filter((c) =>
      version.draft.connectorIds.includes(c.instanceId)
    );
    const references = payload.connectorReferences ?? [];
    const selectedPackages = new Set(connectors.map((c) => c.packageId));
    const pins = references.filter((ref) => selectedPackages.has(ref.package.id));
    await Promise.allSettled(
      references.filter((ref) => !selectedPackages.has(ref.package.id)).map((ref) => ref.release())
    );
    const packageRuntime = pins.length ? await hostedPackages() : undefined;
    const connectorMounts = pins.map((ref) => ({
      physicalPath: ref.directory,
      logicalPath: hostedConnectorDirectory(ref.package.id),
      writable: false
    }));
    const attachments = await Promise.all(
      input.attachmentIds.map((fileId) =>
        this.options.uploads.requireAttachment(payload.userId, conversation.id, fileId)
      )
    );
    const sources = await this.prepareAttachments(
      payload.userId,
      attachments,
      selected.inputCapabilities.includes('IMAGE')
    );
    const prompt = payload.automation
      ? serializeComposerTag('mar_automation', { objective: input.prompt })
      : attachmentPrompt(steerPrompt ?? input.prompt, attachments);
    const generatedImagesDirectory = marAgentGeneratedImagesDirectory(
      paths.homeDirectory,
      conversation.sessionId
    );
    const generatedImagesLogicalPath = conversationGeneratedImagesDisplayDirectory(
      conversation.sessionId
    );
    if (generatedImagesDirectory === undefined || generatedImagesLogicalPath === undefined)
      throw new Error('CONVERSATION_SESSION_INVALID');
    await mkdir(generatedImagesDirectory, { recursive: true, mode: 0o700 });
    const conversationPreferences = await readConversationPreferences(paths.filesDirectory);
    const pathMounts = this.options.templates.pathMounts(
      paths,
      version,
      scratch,
      generatedImagesDirectory,
      generatedImagesLogicalPath
    );
    const runtimeEvents = this.runtimeEvents(conversation.id);
    let marpa: Awaited<ReturnType<typeof acquireSandboxMarpa>> | undefined;
    let handle: ConversationRuntimeHandle;
    let restoreQuota: (() => Promise<void>) | undefined;
    const startup: StartingRun = { controller: new AbortController() };
    const environment = parseSecretEnvironment(payload.processResources?.environment);
    const git =
      payload.processResources?.gitConfiguration === undefined
        ? undefined
        : await acquireSandboxGit(
            payload.userId,
            payload.processResources.gitConfiguration,
            environment,
            paths.temporaryRootDirectory
          );
    const releaseResources = async () => {
      await Promise.all([git?.close(), marpa?.close()]);
    };
    try {
      const { personalAgentRevision: revision } = payload;
      const { personalAgentTool, automationTool, notify, scheduling } = this.options;
      if (revision && personalAgentTool) {
        marpa = await acquireSandboxMarpa(
          paths.temporaryRootDirectory,
          (command, signal) => {
            if (payload.automation && !personalAgentReadOnly(command))
              throw new AgentError(
                'RESOURCE_ACCESS_DENIED',
                'Scheduled runs can only read work data.'
              );
            return personalAgentTool(
              {
                userId: payload.userId,
                conversationId: conversation.id,
                source: payload.automation ? 'SCHEDULED' : 'MANUAL',
                ...(payload.workWake?.kind === 'notification' ? { wake: payload.workWake } : {}),
                messageId: payload.workWake?.messageId ?? input.clientMessageId,
                revision,
                command
              },
              signal
            );
          },
          this.options.relayServerUrl
        );
      }
      // Preparation can yield to deletion; check once after all resources are ready.
      if (this.closed) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
      assertRuntimeAdmission();
      const runInput: ConversationRuntimeRunInput = {
        ...(marpa ? { marpa: true } : {}),
        ...(notify && scheduling?.supportsNotification()
          ? {
              notify: (request) =>
                notify({
                  ...request,
                  userId: payload.userId,
                  conversationId: conversation.id,
                  templateId: conversation.templateId,
                  source: payload.automation ? 'SCHEDULED' : 'MANUAL'
                })
            }
          : {}),
        ...(!payload.automation && scheduling?.supportsAutomation() && automationTool
          ? {
              automationTool: (command, signal) =>
                automationTool(
                  {
                    userId: payload.userId,
                    conversationId: conversation.id,
                    templateId: conversation.templateId,
                    command
                  },
                  signal
                )
            }
          : {}),
        executionEnvironment: git?.environment ?? environment,
        ...(payload.usageGrant === undefined || this.options.modelUsage === undefined
          ? {}
          : { onModelUsage: (usage) => this.options.modelUsage!(payload.usageGrant!, usage) }),
        conversationId: conversation.id,
        signal: startup.controller.signal,
        sessionId: conversation.sessionId,
        clientMessageId: input.clientMessageId,
        userPrompt: payload.automation ? prompt : input.prompt,
        prompt,
        attachmentIds: input.attachmentIds,
        ...sources,
        access: 'auto',
        modelId: selected.id,
        ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
        models: networkModels(allowedModels(version, models), version.draft.networkMode),
        ...(payload.searchBackendAvailable === undefined
          ? {}
          : { searchBackendAvailable: payload.searchBackendAvailable }),
        ...(payload.compact === undefined ? {} : { compact: payload.compact }),
        ...(payload.runtimeScopeId === undefined ? {} : { runtimeScopeId: payload.runtimeScopeId }),
        connectors,
        connectorReferences: pins,
        systemInstruction: systemInstruction(version, generatedImagesLogicalPath),
        ...(payload.memory
          ? { memory: payload.memory, memoryRecall: this.options.memoryRecall }
          : {}),
        ...(payload.personalInstructions
          ? { personalInstructions: payload.personalInstructions }
          : {}),
        ...(conversationPreferences !== undefined ? { conversationPreferences } : {}),
        intelligentUi: payload.intelligentUi === true,
        homeDirectory: paths.homeDirectory,
        workspaceDirectory: version.templateDirectory,
        temporaryDirectory: scratch.temporaryDirectory,
        sourceWorkspacePath: version.sourceWorkspacePath,
        pathMounts: [...pathMounts, ...connectorMounts],
        processExecutor: this.options.templates.processExecutor(
          paths,
          version,
          scratch,
          generatedImagesDirectory,
          generatedImagesLogicalPath,
          connectorMounts,
          packageRuntime,
          [git, marpa].flatMap((lease) => (lease ? [lease.profile] : []))
        ),
        webAccess: version.draft.networkMode !== 'NONE',
        onApproval: (runId, id) =>
          this.publishNotification(payload.userId, conversation, runId, this.options.now(), {
            kind: 'APPROVAL_REQUIRED',
            attentionId: id,
            notificationId: `approval:${this.options.nodeId()}:${conversation.id}:${runId}:${id}`
          }),
        onEvent: runtimeEvents.emit
      };
      // Enforce reductions before the SDK can write. Increases wait for acceptance so a
      // failed start cannot spend space that the old template would not allow.
      if (
        upgrade &&
        this.options.store.usesProjectQuota &&
        version.draft.quotas.maxStorageBytes < conversation.quota.maxBytes
      ) {
        restoreQuota = await this.options.store.stageQuota(
          conversation,
          version.draft.quotas.maxStorageBytes
        );
        if (this.closed) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
        assertRuntimeAdmission();
      }
      let reserveExecution: (() => void) | undefined;
      if (payload.automation) {
        if (!this.options.scheduling) throw new Error('CAPABILITY_UNAVAILABLE');
        reserveExecution = await this.options.scheduling.beginConversation(
          payload.automation.executionId,
          startup.controller.signal
        );
        if (this.closed) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
        assertRuntimeAdmission();
      }
      // Stop can arrive as soon as the activity is published, before the SDK owns an Execution.
      this.startingRuns.set(conversation.id, startup);
      this.publishActivity(payload.userId, conversation, 'RUNNING', this.options.now());
      handle = await this.options.runtime.startRun(
        reserveExecution ? { ...runInput, reserveExecution } : runInput
      );
      startup.handle = handle;
    } catch (error) {
      await releaseResources();
      if (this.startingRuns.delete(conversation.id))
        this.publishActivity(payload.userId, conversation, 'IDLE', this.options.now());
      await restoreQuota?.();
      startup.controller.signal.throwIfAborted();
      if (upgrade !== undefined) {
        this.publishUpgradeFailure(
          conversation,
          upgrade.previousVersionId,
          upgrade.targetVersionId,
          error
        );
        throw new Error('CONVERSATION_UPGRADE_FAILED');
      }
      throw error;
    }
    const startedAt = handle.run.startedAt;
    let messageCreated = false;
    // Keep the native handle intact. Both acceptance paths wait for the same resource cleanup.
    const settlementResult = handle.completion
      .catch(() => ({
        status: 'FAILED' as const,
        completedAt: this.options.now()
      }))
      .finally(releaseResources);
    let accepted: {
      readonly conversation: ConversationManifest;
    };
    try {
      // A native handle can arrive just as preparation is cancelled. It still owns settlement.
      if (startup.controller.signal.aborted)
        this.interruptActiveRun(
          payload.userId,
          conversation,
          handle,
          this.closed ? 'shutdown' : 'interrupt'
        );
      this.options.store.createMessage({
        conversationId: conversation.id,
        clientMessageId: input.clientMessageId,
        runId: handle.run.id,
        userTextPresent: temporaryTitle.length > 0,
        status: 'RUNNING',
        createdAt: startedAt,
        updatedAt: startedAt
      });
      messageCreated = true;
      const configuredAt = this.options.now();
      accepted = await this.options.store.saveMessageAcceptance({
        conversationId: conversation.id,
        modelId: selected.id,
        activityAt: configuredAt,
        ...(upgrade === undefined
          ? {}
          : {
              templateVersion: {
                expectedActiveVersionId: upgrade.previousVersionId,
                activeVersionId: upgrade.targetVersionId,
                maxStorageBytes: version.draft.quotas.maxStorageBytes,
                quotaStaged: restoreQuota !== undefined
              }
            }),
        ...(firstNonEmptyMessage ? { temporaryTitle } : {})
      });
    } catch (error) {
      try {
        handle.cancel();
      } catch {
        // Preserve the original persistence failure.
      }
      const completion = await settlementResult;
      if (messageCreated)
        try {
          this.options.store.finishMessage(
            conversation.id,
            input.clientMessageId,
            completion.status,
            completion.completedAt
          );
        } catch {
          // Preserve the original persistence failure.
        }
      this.startingRuns.delete(conversation.id);
      this.clearInterruption(conversation.id, handle.run.id);
      this.publishActivity(payload.userId, conversation, 'IDLE', completion.completedAt);
      await restoreQuota?.();
      if (upgrade !== undefined)
        this.publishUpgradeFailure(
          conversation,
          upgrade.previousVersionId,
          upgrade.targetVersionId,
          error
        );
      throw error;
    }
    conversation = accepted.conversation;
    if (upgrade !== undefined)
      this.options.conversationWatch.publishEvent(conversation.id, {
        conversationId: conversation.id,
        kind: 'upgrade',
        upgrade: {
          status: 'SUCCEEDED',
          previousVersionId: upgrade.previousVersionId,
          targetVersionId: upgrade.targetVersionId,
          activeVersionId: conversation.activeVersionId,
          conversation: this.summary(conversation),
          error: null
        }
      });
    this.projectActiveRun(payload.userId, conversation.id, handle, input.prompt);
    if (payload.automation)
      this.options.scheduling!.observeConversation(
        payload.automation.executionId,
        payload.userId,
        conversation.id,
        handle.run.id,
        startedAt
      );
    this.adopt({
      personalAgentRevision: payload.personalAgentRevision,
      ...(payload.automation ? { automation: payload.automation } : {}),
      ...(payload.consumedMemoryVersion !== undefined
        ? { consumedMemoryVersion: payload.consumedMemoryVersion }
        : {}),
      ...(payload.memory ? { memory: payload.memory } : {}),
      userId: payload.userId,
      conversation,
      clientMessageId: input.clientMessageId,
      handle,
      settlementResult,
      events: runtimeEvents
    });
    this.startingRuns.delete(conversation.id);
    return {
      conversation: this.summary(conversation),
      run: handle.run
    };
  }

  private projectActiveRun(
    userId: number,
    conversationId: string,
    handle: ConversationRuntimeHandle,
    userMessage?: string
  ): void {
    const { id: runId, startedAt } = handle.run;
    this.options.recentRuns?.projectConversation({
      userId,
      nodeId: this.options.nodeId(),
      conversationId,
      runId,
      startedAt,
      status: this.expectsInterruption(conversationId, runId) ? 'CANCELLING' : 'RUNNING',
      ...(userMessage === undefined ? {} : { userMessage })
    });
  }

  private publishUpgradeFailure(
    conversation: ConversationManifest,
    previousVersionId: string,
    targetVersionId: string,
    error: unknown
  ): void {
    this.options.conversationWatch.publishEvent(conversation.id, {
      conversationId: conversation.id,
      kind: 'upgrade',
      upgrade: {
        status: 'FAILED',
        previousVersionId,
        targetVersionId,
        activeVersionId: conversation.activeVersionId,
        conversation: this.summary(conversation),
        error: {
          code: safeErrorCode(error, 'CONVERSATION_UPGRADE_FAILED'),
          message: 'The conversation template upgrade failed.'
        }
      }
    });
  }

  private readonly pendingMessages = new Map<string, Promise<unknown>>();
  private readonly startingRuns = new Map<string, StartingRun>();
  private readonly activeRuns = new Map<
    string,
    Pick<HostedRunAdmission, 'handle' | 'personalAgentRevision'>
  >();
  private readonly settlements = new Map<string, Promise<void>>();
  private readonly nativeAdmissions = new Map<ConversationRuntimeHandle, Promise<void>>();
  private readonly expectedInterruptions = new Map<string, InterruptionCause>();
  private closed = false;

  // Only admitted uploads can become inline images. Oversized files remain available by path.
  private async prepareAttachments(
    userId: number,
    files: readonly ConversationFileProjection[],
    acceptsImages: boolean
  ) {
    const images: import('@myagentroam/agent').RunInputImage[] = [];
    let remaining = MAX_COMPOSER_ATTACHMENTS_BYTES;
    for (const file of files) {
      if (isRunnerImageMime(file.mimeType)) {
        if (
          !acceptsImages ||
          images.length >= 5 ||
          file.size === 0 ||
          file.size > Math.min(remaining, MAX_COMPOSER_ATTACHMENT_BYTES)
        )
          continue;
        const { handle } = await openRegularFile(this.options.uploads.attachmentPath(userId, file));
        try {
          const bytes = await readBoundedFileBytes(handle, file.size, 'CONVERSATION_FILE_INVALID');
          if (bytes.length !== file.size) throw new Error('CONVERSATION_FILE_INVALID');
          remaining -= bytes.length;
          images.push({
            name: file.displayName,
            mimeType: file.mimeType,
            dataBase64: bytes.toString('base64')
          });
        } finally {
          await handle.close();
        }
      }
    }
    return images.length ? { images } : {};
  }

  async replaceMessage(
    payload: {
      readonly personalAgentRevision?: number;
      readonly memory?: import('@myagentroam/protocol').PreparedMemory;
      readonly userId: number;
      readonly runtimeScopeId?: string;
      readonly connectors?: readonly import('@myagentroam/protocol').PreparedConnector[];
      readonly connectorReferences?: readonly ConnectorVersionReference[];
    },
    input: {
      readonly prompt: string;
      readonly clientMessageId: string;
      readonly attachmentIds: readonly string[];
      readonly modelId?: string | undefined;
    },
    conversation: ConversationManifest,
    start: (steerPrompt?: string) => Promise<unknown>
  ): Promise<unknown> {
    const active = this.activeRuns.get(conversation.id);
    if (active === undefined) {
      if (this.settlement(conversation.id)) throw new Error('CONVERSATION_RUN_ACTIVE');
      return start();
    }
    // A native steer inherits the original tool snapshot and shares its transcript.
    // A role switch must neither append to that Run nor silently cancel it.
    if (active.personalAgentRevision !== payload.personalAgentRevision)
      throw new Error('CONVERSATION_RUN_ACTIVE');
    const { handle } = active;
    const steerPrompt = steerComposerMessage(input.prompt);
    if (handle.steer) {
      const barrier = Promise.withResolvers<void>();
      this.beginNativeAdmission(handle, barrier.promise);
      let result: import('@myagentroam/agent').SteerResult;
      try {
        const attachments = await Promise.all(
          input.attachmentIds.map((fileId) =>
            this.options.uploads.requireAttachment(payload.userId, conversation.id, fileId)
          )
        );
        const sources = await this.prepareAttachments(
          payload.userId,
          attachments,
          handle.acceptsImages === true
        );
        // Stop may be accepted while resolving attachments. Do not dispatch a new steer after it.
        if (this.expectsInterruption(conversation.id, handle.run.id))
          throw new Error('CONVERSATION_RUN_ACTIVE');
        result = await handle.steer({
          prompt: input.prompt,
          modelText: attachmentPrompt(steerPrompt, attachments),
          ...sources,
          clientMessageId: input.clientMessageId,
          ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
          ...(payload.runtimeScopeId === undefined
            ? {}
            : { runtimeScopeId: payload.runtimeScopeId }),
          connectorBindings: connectorBindingsForScene(payload.connectors ?? [], 'HOSTED')
        });
        if (result.status !== 'notAccepted') {
          await Promise.allSettled(
            (payload.connectorReferences ?? []).map((reference) => reference.release())
          );
          const now = this.options.now();
          this.options.store.createMessage({
            conversationId: conversation.id,
            clientMessageId: input.clientMessageId,
            runId: handle.run.id,
            userTextPresent:
              result.status === 'accepted' && sessionTitleFromFirstMessage(input.prompt).length > 0,
            status: 'RUNNING',
            createdAt: handle.run.startedAt,
            updatedAt: now
          });
          const accepted = await this.options.store.saveMessageAcceptance({
            conversationId: conversation.id,
            modelId: conversation.modelId,
            activityAt: now
          });
          if (result.status === 'accepted')
            this.projectActiveRun(payload.userId, conversation.id, handle, input.prompt);
          if (result.status === 'accepted' && payload.memory) {
            const entries = this.steeredMemory.get(handle) ?? [];
            entries.push({
              progressId: payload.memory.progressId,
              recallId: payload.memory.recallId,
              clientMessageId: input.clientMessageId
            });
            this.steeredMemory.set(handle, entries);
          }
          return { conversation: this.summary(accepted.conversation), run: handle.run };
        }
      } finally {
        barrier.resolve();
        this.endNativeAdmission(handle);
      }
    }
    if (!this.interruptActiveRun(payload.userId, conversation, handle, 'replace'))
      throw new Error('CONVERSATION_RUN_ACTIVE');
    await this.settlement(conversation.id)?.catch(() => undefined);
    return start(steerPrompt);
  }

  admitMessage(
    userId: number,
    conversationId: string,
    clientMessageId: string,
    begin: () => Promise<unknown>
  ): Promise<unknown> {
    const key = `${conversationId}\0${clientMessageId}`;
    const pending = this.pending(key);
    if (pending !== undefined) return pending;
    const existing = this.options.store.findMessage(userId, conversationId, clientMessageId);
    if (existing !== undefined) {
      const conversation = this.options.store.requireConversation(userId, conversationId);
      return Promise.resolve({
        conversation: this.summary(conversation),
        run: {
          id: existing.runId,
          status: existing.status,
          startedAt: existing.createdAt,
          completedAt: existing.status === 'RUNNING' ? null : existing.updatedAt
        }
      });
    }
    if (this.hasPending(conversationId))
      return Promise.reject(new Error('CONVERSATION_RUN_ACTIVE'));
    const operation = begin();
    this.acceptMessage(key, operation);
    return operation;
  }

  get active(): boolean {
    return this.pendingMessages.size > 0 || this.activeRuns.size > 0 || this.settlements.size > 0;
  }

  current(conversationId: string): ConversationRuntimeHandle | undefined {
    return this.activeRuns.get(conversationId)?.handle;
  }

  settlement(conversationId: string): Promise<void> | undefined {
    return this.settlements.get(conversationId);
  }

  pending(key: string): Promise<unknown> | undefined {
    return this.pendingMessages.get(key);
  }

  hasPending(conversationId: string): boolean {
    const prefix = `${conversationId}\0`;
    return [...this.pendingMessages.keys()].some((key) => key.startsWith(prefix));
  }

  busy(conversationId: string): boolean {
    return (
      this.activeRuns.has(conversationId) ||
      this.settlements.has(conversationId) ||
      this.hasPending(conversationId)
    );
  }

  acceptMessage(key: string, operation: Promise<unknown>): void {
    this.pendingMessages.set(key, operation);
    void operation.finally(() => this.pendingMessages.delete(key)).catch(() => undefined);
  }

  async waitForAdmissions(conversationId: string): Promise<void> {
    const prefix = `${conversationId}\0`;
    const pending = [...this.pendingMessages.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, operation]) => operation);
    await Promise.allSettled(pending);
  }

  accept(
    conversationId: string,
    handle: ConversationRuntimeHandle,
    personalAgentRevision?: number
  ): void {
    this.activeRuns.set(conversationId, {
      handle,
      personalAgentRevision
    });
  }

  trackSettlement(conversationId: string, settlement: Promise<void>): void {
    this.settlements.set(conversationId, settlement);
  }

  beginNativeAdmission(handle: ConversationRuntimeHandle, barrier: Promise<void>): void {
    this.nativeAdmissions.set(handle, barrier);
  }

  endNativeAdmission(handle: ConversationRuntimeHandle): void {
    this.nativeAdmissions.delete(handle);
  }

  waitForNativeAdmission(handle: ConversationRuntimeHandle): Promise<void> | undefined {
    return this.nativeAdmissions.get(handle);
  }

  release(
    conversationId: string,
    handle: ConversationRuntimeHandle,
    settlement: Promise<void>
  ): void {
    this.clearInterruption(conversationId, handle.run.id);
    if (this.settlements.get(conversationId) === settlement)
      this.settlements.delete(conversationId);
    if (this.current(conversationId) === handle) this.activeRuns.delete(conversationId);
  }

  markInterruption(
    conversationId: string,
    runId: string,
    reason: InterruptionCause = 'interrupt'
  ): void {
    this.expectedInterruptions.set(`${conversationId}\0${runId}`, reason);
  }

  clearInterruption(conversationId: string, runId: string): void {
    this.expectedInterruptions.delete(`${conversationId}\0${runId}`);
  }

  expectsInterruption(conversationId: string, runId: string): boolean {
    return this.expectedInterruptions.has(`${conversationId}\0${runId}`);
  }

  interruptRun(userId: number, conversation: ConversationManifest): boolean {
    const startup = this.startingRuns.get(conversation.id);
    const handle = this.current(conversation.id) ?? startup?.handle;
    if (handle !== undefined) return this.interruptActiveRun(userId, conversation, handle);
    if (startup === undefined || startup.controller.signal.aborted) return false;
    abortStartup(startup);
    this.publishActivity(userId, conversation, 'CANCELLING', this.options.now());
    return true;
  }

  interruptActiveRun(
    userId: number,
    conversation: ConversationManifest,
    handle: ConversationRuntimeHandle,
    reason: InterruptionCause = 'interrupt'
  ): boolean {
    // A pending steer cannot use the caller's earlier Stop to start a replacement.
    if (this.expectsInterruption(conversation.id, handle.run.id)) return false;
    this.markInterruption(conversation.id, handle.run.id, reason);
    try {
      const interrupted = handle.cancel(reason === 'shutdown' ? 'shutdown' : 'interrupt');
      if (!interrupted) {
        this.clearInterruption(conversation.id, handle.run.id);
        return false;
      }
      if (this.activeRuns.has(conversation.id))
        this.projectActiveRun(userId, conversation.id, handle);
      if (this.activity(conversation.id).status !== 'CANCELLING')
        this.publishActivity(userId, conversation, 'CANCELLING', this.options.now());
      return true;
    } catch (error) {
      this.clearInterruption(conversation.id, handle.run.id);
      throw error;
    }
  }

  cancelAll(cancelled: Set<ConversationRuntimeHandle>, errors: unknown[]): void {
    const handles = new Map<string, ConversationRuntimeHandle>();
    for (const [id, active] of this.activeRuns) handles.set(id, active.handle);
    for (const [conversationId, startup] of this.startingRuns) {
      if (startup.handle === undefined) abortStartup(startup);
      else handles.set(conversationId, startup.handle);
    }
    for (const [conversationId, handle] of handles) {
      if (cancelled.has(handle)) continue;
      cancelled.add(handle);
      const alreadyStopping = this.expectsInterruption(conversationId, handle.run.id);
      if (!alreadyStopping) this.markInterruption(conversationId, handle.run.id, 'shutdown');
      try {
        // Shutdown may still stop title work, but a declined repeat cannot undo an earlier Stop.
        if (!handle.cancel('shutdown') && !alreadyStopping)
          this.clearInterruption(conversationId, handle.run.id);
      } catch (error) {
        if (!alreadyStopping) this.clearInterruption(conversationId, handle.run.id);
        errors.push(error);
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const cancelled = new Set<ConversationRuntimeHandle>();
    const errors: unknown[] = [];
    this.cancelAll(cancelled, errors);
    await Promise.allSettled(this.pendingMessages.values());
    this.cancelAll(cancelled, errors);
    await Promise.allSettled(this.settlements.values());
    if (errors.length > 0) throw errors[0];
  }
  async finishRun(
    userId: number,
    conversationId: string,
    run: ConversationRuntimeRun,
    completion: {
      readonly status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
      readonly completedAt: number;
    },
    unprojectedTitle: Promise<string | undefined> | undefined,
    memory: readonly import('@myagentroam/protocol').MemoryReady['memory'][] = [],
    automation?: ConversationAutomation
  ): Promise<void> {
    const expectedInterruption = this.expectedInterruptions.get(`${conversationId}\0${run.id}`);
    let conversation: ConversationManifest | undefined;
    try {
      this.options.store.finishRunMessages(
        conversationId,
        run.id,
        completion.status,
        completion.completedAt
      );
      try {
        const files = await this.options.store.reconcileFiles(userId, conversationId);
        this.options.conversationWatch.publishEvent(conversationId, {
          conversationId,
          kind: 'files',
          files,
          error: null
        });
      } catch (error) {
        this.options.conversationWatch.publishEvent(conversationId, {
          conversationId,
          kind: 'files',
          files: this.options.store.listFiles(userId, conversationId),
          error: {
            code: safeErrorCode(error, 'CONVERSATION_FILE_RECONCILE_FAILED'),
            message: 'Hosted conversation file projection failed.'
          }
        });
      }
      this.options.conversationWatch.publishEvent(conversationId, {
        conversationId,
        kind: 'run',
        run: {
          id: run.id,
          status: completion.status,
          startedAt: run.startedAt,
          completedAt: completion.completedAt
        }
      });
      const title = await unprojectedTitle;
      if (title !== undefined)
        await this.applyAutomaticTitle(conversationId, title).catch(() => undefined);
      await this.options.store.advanceLastActivity(conversationId, completion.completedAt);
      conversation = this.options.store.requireConversation(userId, conversationId);
      for (const entry of memory) this.options.store.reportMemory(conversation, entry);
    } finally {
      this.clearInterruption(conversationId, run.id);
      if (conversation === undefined)
        try {
          conversation = this.options.store.requireConversation(userId, conversationId);
        } catch {
          // The conversation may have been deleted while the Run was settling.
        }
      if (automation)
        this.options.scheduling!.observeConversation(
          automation.executionId,
          userId,
          conversationId,
          run.id,
          completion.completedAt,
          completion.status
        );
      // Directory, file or memory bookkeeping failures must not suppress the
      // independent terminal notification for an already settled execution.
      if (conversation !== undefined) {
        this.publishActivity(userId, conversation, 'IDLE', completion.completedAt);
        const userStop =
          completion.status === 'INTERRUPTED' && expectedInterruption === 'interrupt';
        if (
          automation?.notifyOnTerminal !== false &&
          (completion.status !== 'INTERRUPTED' || expectedInterruption === undefined)
        )
          this.publishTerminalNotification(userId, conversation, run.id, completion);
        this.options.recentRuns?.projectConversation({
          userId,
          nodeId: this.options.nodeId(),
          conversationId,
          runId: run.id,
          startedAt: run.startedAt,
          ...completion,
          userStop
        });
      }
    }
  }

  private async pruneSessionHistory(
    input: HostedRunAdmission,
    reportedInputs: number
  ): Promise<void> {
    const { conversation, userId, consumedMemoryVersion } = input;
    try {
      // One local revision per input. Wait for the previous batch (including outbox
      // changes), and keep this batch available to the asynchronous consumer.
      const version = this.options.store.memoryVersion(conversation.id);
      if (reportedInputs) {
        if (
          !input.memory ||
          consumedMemoryVersion === undefined ||
          version !== consumedMemoryVersion + reportedInputs
        )
          return;
      } else if (version !== 0) {
        // Preparation can fail independently of an earlier outstanding batch.
        return;
      }
      const paths = this.options.store.pathsForConversation(userId, conversation.id);
      const result = await this.options.runtime.pruneSessionHistory({
        ...(reportedInputs ? { requiredClientMessageId: input.clientMessageId } : {}),
        homeDirectory: paths.homeDirectory,
        sessionId: conversation.sessionId
      });
      if (result.pruned) this.options.onHistoryPruned(conversation.id);
    } catch (error) {
      console.warn(
        'HOSTED_CONVERSATION_HISTORY_PRUNE_FAILED',
        safeErrorCode(error, 'HOSTED_CONVERSATION_HISTORY_PRUNE_FAILED')
      );
    }
  }

  private async applyAutomaticTitle(
    conversationId: string,
    value: string | undefined
  ): Promise<void> {
    const title = automaticConversationTitle(value);
    if (title === undefined) return;
    await this.options.store.recordTitleCandidate(conversationId, title, true);
  }

  activity(conversationId: string): ConversationActivity {
    return (
      this.activities.get(conversationId)?.activity ?? {
        status: 'IDLE',
        version: 0,
        updatedAt: 0
      }
    );
  }

  summary(conversation: ConversationManifest): ConversationRuntimeSummary {
    return conversationSummary(conversation, this.activity(conversation.id));
  }

  publishActivity(
    userId: number,
    conversation: ConversationManifest,
    status: ConversationActivity['status'],
    updatedAt: number
  ): void {
    const current = this.activity(conversation.id);
    const activity: ConversationActivity = {
      status,
      version: current.version + 1,
      updatedAt
    };
    const projection = {
      userId,
      templateId: conversation.templateId,
      conversationId: conversation.id,
      activity
    };
    this.activities.set(conversation.id, projection);
    this.options.publishWorkbenchEvent({ kind: 'activity', ...projection });
  }

  // A new control connection starts with an empty directory projection, not a new Run.
  replayActiveConversations(): void {
    for (const projection of this.activities.values()) {
      if (projection.activity.status !== 'IDLE')
        this.options.publishWorkbenchEvent({ kind: 'activity', ...projection });
    }
  }

  private publishTerminalNotification(
    userId: number,
    conversation: ConversationManifest,
    runId: string,
    completion: {
      readonly status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
      readonly completedAt: number;
    }
  ): void {
    this.publishNotification(userId, conversation, runId, completion.completedAt, {
      kind: 'RUN_TERMINAL',
      outcome: completion.status,
      notificationId: `run:${this.options.nodeId()}:${conversation.id}:${runId}`
    });
  }
  private publishNotification(
    userId: number,
    conversation: ConversationManifest,
    runId: string,
    occurredAt: number,
    detail: { notificationId: string } & (
      { kind: 'RUN_TERMINAL'; outcome: string } | { kind: 'APPROVAL_REQUIRED'; attentionId: string }
    )
  ) {
    this.options.publishWorkbenchEvent({
      kind: 'notification',
      event: {
        runId,
        sequence: 1,
        eventType: 'notification',
        payload: {
          targetType: 'CONVERSATION',
          userId,
          templateId: conversation.templateId,
          conversationId: conversation.id,
          runId,
          ...detail,
          occurredAt
        },
        createdAt: occurredAt
      }
    });
  }
}

function conversationSummary(
  manifest: ConversationManifest,
  activity?: ConversationActivity
): ConversationRuntimeSummary {
  return conversationRuntimeSummarySchema.parse({
    id: manifest.id,
    nodeId: manifest.nodeId,
    sessionId: manifest.sessionId,
    templateId: manifest.templateId,
    templateName: manifest.templateName,
    activeVersionId: manifest.activeVersionId,
    status: manifest.status,
    modelId: manifest.modelId,
    createdAt: manifest.createdAt,
    updatedAt: manifest.updatedAt,
    lastActivityAt: manifest.lastActivityAt,
    ...(activity === undefined ? {} : { activity })
  });
}

function automaticConversationTitle(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const title = sessionTitleFromFirstMessage(value);
  if (
    title.length === 0 ||
    /^(?:new|untitled) session(?:\s*[-–—:]\s*\d{4}-\d{2}-\d{2}.*)?$/iu.test(title)
  )
    return undefined;
  return title;
}

export function attachmentPrompt(
  prompt: string,
  attachments: readonly ConversationFileProjection[]
): string {
  if (attachments.length === 0) return prompt;
  const suffix = attachments
    .map(
      (file) =>
        `- ${file.category === 'ATTACHMENT' ? '/tmp/attachments' : '/workspace/files'}/${file.relativePath}`
    )
    .join('\n');
  return `${prompt}${prompt.trim().length === 0 ? '' : '\n\n'}Attachments:\n${suffix}`;
}

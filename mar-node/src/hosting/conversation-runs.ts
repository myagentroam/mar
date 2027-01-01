import { conversationHelp } from './conversation-help.js';
import { ConversationGoals, type HostedGoalTurn } from './conversation-goals.js';
import type { MiniAppDeliveryHint, ConversationMessageInput } from '@myagentroam/protocol';
import type {
  ConversationQueue,
  ConversationQueueCommand,
  ConversationQueueSource,
  ConversationWorkSource
} from '@myagentroam/protocol';
import { randomUUID } from 'node:crypto';
import { SessionInputQueue } from '../session/runtime/input-queue.js';
import { nodeLog } from '../operational.js';
import { automationPrompt } from '../service/automation-prompt.js';
import { conversationFilePathSchema } from '@myagentroam/protocol';
import { resolveConversationLink } from './conversation-linked-file.js';
import { withConversationFileSource } from './conversation-file-reader.js';
import { acquireSandboxMarapp } from '../service/sandbox-marapp.js';
import { acquireSandboxMarctl } from '../service/sandbox-marctl.js';
import {
  conversationBrowserCapability,
  prepareConversationBrowser,
  type ConversationBrowserAccess
} from './conversation-browser-access.js';
import { commandVersions } from '../bundled-commands.js';
import { acquireSandboxGit } from '../service/sandbox-git.js';
import { parseSecretEnvironment, executionEnvironment } from '../mcp/secret-environment.js';
import { prepareConversationAttachments } from './conversation-attachments.js';
import { TextDeltaBuffer } from '../service/text-delta-buffer.js';
import { isPlainRecord } from '../util/records.js';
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
  requiresModelReselection,
  selectModel,
  networkModels,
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
  nodeErrorSchema,
  steerComposerMessage
} from '@myagentroam/protocol';
import type { ConversationUploads } from './conversation-uploads.js';
import {
  type RunPerformance,
  conversationRuntimeSummarySchema,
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

type HostedObservation = ConversationRuntimeEvent | RunPerformance;

/** Keep startup events private until the run has been admitted. */
class HostedRunEvents {
  private accepted = false;
  private readonly pending: HostedObservation[] = [];
  constructor(private readonly deliver: (event: HostedObservation) => void) {}
  readonly emit = (event: HostedObservation): void => {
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
  readonly goalTurn?: HostedGoalTurn;
  readonly settlementResult: ConversationRuntimeHandle['completion'];
  readonly events: HostedRunEvents;
}

export type ConversationScheduling = Pick<
  import('../application/automation-execution-admission.js').AutomationExecutionAdmission,
  'beginConversation' | 'observeConversation' | 'removeConversationQueueItem'
> & { wake(): void; supportsAutomation(): boolean; supportsNotification(): boolean };
interface ConversationRunsOptions {
  readonly browser?: ConversationBrowserAccess | undefined;
  readonly temporaryEnvironment?:
    import('../mcp/secret-environment.js').TemporaryEnvironmentReader | undefined;
  readonly notify?:
    import('../runner/mar-agent/conversation-automation-tools.js').ConversationNotify | undefined;
  readonly relayServerUrl?: string | undefined;
  readonly personalAgentTool?: import('./marctl.js').PersonalAgentRelay | undefined;
  readonly operator?:
    import('../service/workbench-operator.js').WorkbenchOperatorControl | undefined;
  readonly miniApps?: import('./runtime-contracts.js').MiniAppRelay | undefined;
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
  readonly isDeleting: (conversationId: string) => boolean;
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

// Preparation may throw an SDK error or a bare Node code. Never forward arbitrary text.
function goalPreparationCode(error: unknown): string {
  const value = error instanceof Error || isPlainRecord(error) ? error : undefined;
  const code = value && 'code' in value ? value.code : value?.message;
  if (code === 'CONVERSATION_MODEL_NOT_AVAILABLE') return code;
  return nodeErrorSchema.shape.code.safeParse(code).data ?? 'CONVERSATION_START_FAILED';
}

type InterruptionCause = 'interrupt' | 'replace' | 'shutdown';

// Keep only the locator authorized by the automation context setting, never the delivery.
function queueSource(
  automation?: ConversationAutomation,
  work?: ConversationWorkSource
): ConversationQueueSource {
  if (!automation) return work ?? { kind: 'user' };
  const context = automation.webhookContext;
  if (!context) return { kind: 'webhook' };
  const { provider, target } = context;
  return {
    kind: 'webhook',
    provider,
    ...(target ? { sha: target.sha.slice(0, 7) } : {}),
    ...(target && target.event !== 'push' ? { number: target.number } : {})
  };
}
class ReceiptRevoked extends Error {
  constructor() {
    super('RESOURCE_ACCESS_DENIED');
  }
}
class ReceiptDeferred extends Error {}
interface HostedInput {
  miniApp?: boolean;
  readonly source: ConversationQueueSource;
  readonly createdAt: number;
  id: string;
  sessionId: string;
  clientMessageId: string;
  userId: number;
  automation: ConversationAutomation | undefined;
  content: string;
  failed?: boolean;
  receiptRetry?: NodeJS.Timeout;
  receiptRevision?: number;
  resumeAfterStop?: number;
  begin: (
    queued: boolean,
    prompt: string,
    immediate?: boolean,
    goalTurn?: HostedGoalTurn
  ) => Promise<unknown>;
}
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
  private readonly goals: ConversationGoals;
  constructor(private readonly options: ConversationRunsOptions) {
    this.goals = new ConversationGoals(
      (id) => this.publishQueue(id, false),
      options.now,
      (id) => this.drain(id)
    );
  }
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
      if ('runId' in event) {
        this.text.flush(conversationId);
        this.options.conversationWatch.publishEvent(conversationId, {
          conversationId,
          kind: 'performance',
          performance: event
        });
        return;
      }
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
    // Coalesced text carries only the public progress clock, not repeated request usage.
    const progress = this.current(conversationId)?.performance;
    this.options.conversationWatch.publishEvent(conversationId, {
      conversationId,
      kind: 'runtime',
      ...(progress?.runId === event.executionId && progress.lastVisibleResponseAt !== undefined
        ? {
            performance: {
              runId: progress.runId,
              lastVisibleResponseAt: progress.lastVisibleResponseAt
            }
          }
        : {}),
      runtimeEvent: event
    });
  }

  adopt(input: HostedRunAdmission): void {
    const { conversation, handle, userId } = input;
    this.accept(conversation, handle, input.personalAgentRevision, input.automation);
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
          input.automation,
          input.goalTurn
        );
        await this.pruneSessionHistory(input, memory.length);
      } catch {
        input.goalTurn?.finish('INTERRUPTED');
        // Settlement failures must not leave the conversation permanently busy.
      } finally {
        this.release(conversation.id, handle, settlement);
        // IDLE is an admission signal. Publish only after settlement releases the slot.
        this.publishActivity(userId, conversation, 'IDLE', this.options.now());
        this.drain(conversation.id);
        this.options.scheduling?.wake();
        // Include Watches opened during bookkeeping. Only after release do both the
        // activity and the current Run reflect settlement in a fresh snapshot.
        void this.options.conversationWatch.refreshReadySnapshots(conversation.id, handle.run.id);
      }
    });
    this.trackSettlement(conversation.id, settlement);
    void settlement;
  }

  private assertRuntimeAdmission(conversationId: string): void {
    if (this.closed) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
    if (this.options.isDeleting(conversationId)) throw new Error('CONVERSATION_STATE_INVALID');
  }

  async startMessage(
    payload: {
      readonly goalTurn?: HostedGoalTurn;
      readonly queuedExecution?: boolean;
      readonly miniAppDelivery?: MiniAppDeliveryHint;
      readonly automation?: ConversationAutomation;
      readonly workWake?: import('@myagentroam/protocol').WorkWake;
      readonly personalAgentRevision?: number;
      readonly consumedMemoryVersion?: number;
      readonly userId: number;
      readonly models: readonly MarAgentRuntimeModelConfiguration[];
      readonly compact?: unknown;
      readonly browserUseEnabled?: boolean;
      readonly searchBackendAvailable?: boolean;
      readonly memory?: import('@myagentroam/protocol').PreparedMemory;
      readonly processResources?: HostedProcessResources;
      readonly projectContext?: import('@myagentroam/protocol').ProjectContext;
      readonly personalInstructions?: string;
      readonly conversationWeb?: import('@myagentroam/protocol').ConversationWeb | undefined;
      readonly intelligentUi?: boolean;
      readonly runtimeScopeId?: string;
      readonly connectors?: readonly import('@myagentroam/protocol').PreparedConnector[];
      readonly connectorReferences?: readonly ConnectorVersionReference[];
      readonly usageGrant?: import('@myagentroam/protocol').ModelUsageGrant;
    },
    input: ReturnType<typeof conversationMessageInputSchema.parse>,
    conversation: ConversationManifest,
    steerPrompt?: string
  ): Promise<unknown> {
    const { goalTurn } = payload;
    const temporaryTitle = sessionTitleFromFirstMessage(input.prompt);
    const firstNonEmptyMessage =
      temporaryTitle.length > 0 &&
      !this.options.store.hasNonEmptyUserMessage(payload.userId, conversation.id);
    const { models } = payload;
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
      if (input.modelId === undefined && requiresModelReselection(models, conversation.modelId))
        throw new Error('CONVERSATION_MODEL_NOT_AVAILABLE');
      selected = selectModel(version, models, input.modelId, conversation.modelId);
    }
    assertSupportedEffort(selected, input.reasoningEffort);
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
    const sources = await prepareConversationAttachments(
      this.options.uploads,
      payload.userId,
      conversation.id,
      input.attachmentIds,
      selected.inputCapabilities.includes('IMAGE')
    );
    const delivery = payload.miniAppDelivery;
    const prompt = delivery
      ? `MAR Mini App ${delivery.appId}. ${delivery.callback ? `Report using marapp callback ${delivery.deliveryId} --status success|failed [--stdin] (JSON data).` : 'No callback requested.'} Application input follows as data:\n${input.prompt}`
      : payload.automation
        ? automationPrompt(input.prompt, payload.automation.webhookContext)
        : sources.modelText(goalTurn?.prompt ?? steerPrompt ?? input.prompt);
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
    let operator: Awaited<
      ReturnType<import('../service/workbench-operator.js').WorkbenchOperatorControl['hosted']>
    >;
    let marapp: Awaited<ReturnType<typeof acquireSandboxMarapp>> | undefined;
    let marctl: Awaited<ReturnType<typeof acquireSandboxMarctl>> | undefined;
    let handle: ConversationRuntimeHandle;
    let restoreQuota: (() => Promise<void>) | undefined;
    const startup: StartingRun = { controller: new AbortController() };
    const environment = parseSecretEnvironment(payload.processResources?.environment);
    const commandRoot = { conversationRoot: paths.temporaryRootDirectory };
    const git =
      payload.processResources?.gitConfiguration === undefined
        ? undefined
        : await acquireSandboxGit(
            payload.userId,
            payload.processResources.gitConfiguration,
            environment,
            commandRoot
          );
    const browserLifetime = new AbortController();
    const releaseResources = async () => {
      browserLifetime.abort();
      await Promise.all([git?.close(), marctl?.close(), marapp?.close(), operator?.close()]);
    };
    try {
      const { personalAgentRevision: revision } = payload;
      const { personalAgentTool, automationTool, miniApps, notify, scheduling } = this.options;
      if (revision && personalAgentTool) {
        marctl = await acquireSandboxMarctl(
          commandRoot,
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
      const manualDebug = !payload.automation && !payload.workWake && !delivery;
      if (manualDebug)
        operator = await this.options.operator?.hosted(
          payload.userId,
          conversation.id,
          input.clientMessageId,
          commandRoot
        );
      if (miniApps?.available()) {
        marapp = await acquireSandboxMarapp(commandRoot, async (command, signal, zip) => {
          if (
            command.action === 'callback' &&
            (!delivery?.callback || delivery.deliveryId !== command.deliveryId)
          )
            throw new AgentError(
              'APP_CALLBACK_INVALID',
              'This execution does not own that delivery.'
            );
          await this.options.store.waitForDirectoryBinding(conversation.id, signal);
          signal.throwIfAborted();
          return miniApps.invoke(
            {
              command,
              userId: payload.userId,
              conversationId: conversation.id,
              templateId: conversation.templateId
            },
            signal,
            zip
          );
        });
      }
      const help = await conversationHelp(payload.conversationWeb?.locale);
      // Preparation can yield to deletion; check once after all resources are ready.
      this.assertRuntimeAdmission(conversation.id);
      const { bundled, browserUse } = await prepareConversationBrowser({
        owner: this.options.browser,
        present: () =>
          this.options.conversationWatch.publishEvent(conversation.id, {
            kind: 'browser-present',
            conversationId: conversation.id,
            userId: payload.userId
          }),
        network: version.draft.networkMode,
        enabled: payload.browserUseEnabled === true,
        interactive: !payload.automation,
        userId: payload.userId,
        conversation,
        root: paths.temporaryRootDirectory,
        sourceWorkspacePath: version.sourceWorkspacePath,
        signal: browserLifetime.signal
      });
      const runInput: ConversationRuntimeRunInput = {
        ...(marctl ? { marctl: true } : {}),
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
        deliver: async ({ path, title }) => {
          const logical = conversationFilePathSchema.parse(path.replace(/^(?:\.\/)+/u, ''));
          const source = await resolveConversationLink(
            this.options.store,
            this.options.templates,
            conversation,
            logical
          );
          return withConversationFileSource(source.path, source.file, async ({ file }) => ({
            path: file.sitePath ? '/workspace/files/' + file.sitePath : logical,
            ...(title ? { title } : {})
          }));
        },
        ...(marapp
          ? {
              marapp: {
                bind: marapp.bind,
                ...(input.miniAppPalette ? { palette: input.miniAppPalette } : {})
              }
            }
          : {}),
        ...(!payload.automation && scheduling?.supportsAutomation() && automationTool
          ? {
              automationTool: async (command, signal) => {
                // Only create and resume bind a task to the Server's current directory template.
                if (command.action === 'create' || command.action === 'resume') {
                  await this.options.store.waitForDirectoryBinding(conversation.id, signal);
                  signal.throwIfAborted();
                }
                return automationTool(
                  {
                    userId: payload.userId,
                    conversationId: conversation.id,
                    templateId: conversation.templateId,
                    command
                  },
                  signal
                );
              }
            }
          : {}),
        ...(browserUse && { browserUse }),
        guaranteedCommands: commandVersions(bundled.commands),
        ...(payload.usageGrant === undefined || this.options.modelUsage === undefined
          ? {}
          : { onModelUsage: (usage) => this.options.modelUsage!(payload.usageGrant!, usage) }),
        conversationId: conversation.id,
        signal: startup.controller.signal,
        sessionId: conversation.sessionId,
        clientMessageId: input.clientMessageId,
        ...(goalTurn ? { goal: goalTurn.tools } : {}),
        userPrompt: payload.automation
          ? prompt
          : sources.displayText(goalTurn?.userPrompt ?? input.prompt),
        prompt,
        attachmentIds: input.attachmentIds,
        ...sources.inline,
        access: 'auto',
        modelId: selected.id,
        ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
        models: networkModels(models, version.draft.networkMode),
        ...(payload.searchBackendAvailable === undefined
          ? {}
          : { searchBackendAvailable: payload.searchBackendAvailable }),
        ...(payload.compact === undefined ? {} : { compact: payload.compact }),
        ...(payload.runtimeScopeId === undefined ? {} : { runtimeScopeId: payload.runtimeScopeId }),
        connectors,
        connectorReferences: pins,
        systemInstruction: systemInstruction(
          version,
          generatedImagesLogicalPath,
          payload.conversationWeb?.origin
        ),
        ...(payload.memory
          ? { memory: payload.memory, memoryRecall: this.options.memoryRecall }
          : {}),
        ...(payload.projectContext ? { projectContext: payload.projectContext } : {}),
        ...(payload.personalInstructions
          ? { personalInstructions: payload.personalInstructions }
          : {}),
        ...(conversationPreferences !== undefined ? { conversationPreferences } : {}),
        intelligentUi: payload.intelligentUi === true,
        homeDirectory: paths.homeDirectory,
        workspaceDirectory: version.templateDirectory,
        temporaryDirectory: scratch.temporaryDirectory,
        sourceWorkspacePath: version.sourceWorkspacePath,
        pathMounts: [...pathMounts, ...connectorMounts, ...(help ? [help] : [])],
        ...(help ? { helpDirectory: help.physicalPath } : {}),
        processExecutor: this.options.templates.processExecutor(paths, version, scratch, {
          generatedImagesDirectory,
          generatedImagesLogicalPath,
          ...(help ? { helpMount: help } : {}),
          ...(connectorMounts.length ? { connectorMounts } : {}),
          ...(packageRuntime ? { packageRuntime } : {}),
          mountedCommands: [git, marctl, marapp, operator].flatMap((lease) =>
            lease ? [lease.profile] : []
          ),
          bundled
        }),
        webAccess: version.draft.networkMode !== 'NONE',
        onApproval: (runId, id) =>
          this.publishNotification(payload.userId, conversation, runId, this.options.now(), {
            kind: 'APPROVAL_REQUIRED',
            attentionId: id,
            notificationId: `approval:${this.options.nodeId()}:${conversation.id}:${runId}:${id}`
          }),
        onPerformance: runtimeEvents.emit,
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
        this.assertRuntimeAdmission(conversation.id);
      }
      let reserveExecution = goalTurn?.reserve;
      if (payload.automation && !payload.queuedExecution) {
        if (!this.options.scheduling) throw new Error('CAPABILITY_UNAVAILABLE');
        reserveExecution = await this.options.scheduling.beginConversation(
          payload.automation.executionId,
          startup.controller.signal
        );
        this.assertRuntimeAdmission(conversation.id);
      }
      const temporary = await this.options.temporaryEnvironment?.({
        userId: payload.userId,
        conversationId: conversation.id
      });
      this.assertRuntimeAdmission(conversation.id);
      const dispatchInput = {
        ...runInput,
        // Only user secrets share the quota. Host bindings take precedence afterwards.
        executionEnvironment: {
          ...executionEnvironment(environment, temporary),
          ...(git?.environment ?? {}),
          ...bundled.environment
        }
      };
      // Stop can arrive as soon as the activity is published, before the SDK owns an Execution.
      this.startingRuns.set(conversation.id, startup);
      this.publishActivity(payload.userId, conversation, 'RUNNING', this.options.now());
      handle = await this.options.runtime.startRun(
        reserveExecution ? { ...dispatchInput, reserveExecution } : dispatchInput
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
    if (delivery)
      void settlementResult.then(({ status, completedAt }) => {
        this.options.store.miniAppAdmission.finish(
          delivery.deliveryId,
          status === 'SUCCEEDED'
            ? 'missing_callback'
            : status === 'INTERRUPTED'
              ? 'cancelled'
              : 'failed',
          completedAt
        );
        this.options.miniApps?.changed();
      });
    conversation = accepted.conversation;
    if (upgrade !== undefined) {
      const browser = conversationBrowserCapability(
        this.options.browser,
        version.draft.networkMode
      );
      // closeMatching fences new access synchronously. Never delay or abandon
      // ownership of an already committed Run while draining the old browser.
      if (version.draft.networkMode === 'NONE') {
        const conversationId = conversation.id;
        void this.options.browser?.close(conversationId).catch((error: unknown) =>
          nodeLog('conversation.browser.close.failed', {
            conversationId,
            errorCode: safeErrorCode(error, 'BROWSER_CLOSE_FAILED')
          })
        );
      }
      this.options.conversationWatch.publishEvent(conversation.id, {
        conversationId: conversation.id,
        kind: 'upgrade',
        upgrade: {
          status: 'SUCCEEDED',
          ...(browser && { browser }),
          previousVersionId: upgrade.previousVersionId,
          targetVersionId: upgrade.targetVersionId,
          activeVersionId: conversation.activeVersionId,
          conversation: this.summary(conversation),
          error: null
        }
      });
    }
    this.projectActiveRun(payload.userId, conversation.id, handle, input.prompt);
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
      ...(goalTurn ? { goalTurn } : {}),
      events: runtimeEvents
    });
    this.startingRuns.delete(conversation.id);
    const { automation } = payload;
    if (automation)
      this.options.scheduling!.observeConversation(
        automation.executionId,
        payload.userId,
        conversation.id,
        handle.run.id,
        startedAt
      );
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

  // A pending start owns the Run slot. A queued permit only blocks its own FIFO position.
  private readonly pendingMessages = new Map<string, Map<string, Promise<unknown>>>();
  private readonly pendingStarts = new Set<string>();
  private readonly startingRuns = new Map<string, StartingRun>();
  private readonly activeRuns = new Map<
    string,
    Pick<HostedRunAdmission, 'handle' | 'personalAgentRevision' | 'automation'> &
      Pick<ConversationManifest, 'modelId'>
  >();
  private readonly settlements = new Map<string, Promise<void>>();
  private readonly nativeAdmissions = new Map<ConversationRuntimeHandle, Promise<void>>();
  private readonly expectedInterruptions = new Map<string, InterruptionCause>();
  private closed = false;

  async replaceMessage(
    payload: {
      readonly personalAgentRevision?: number;
      readonly memory?: import('@myagentroam/protocol').PreparedMemory;
      readonly userId: number;
      readonly models: readonly MarAgentRuntimeModelConfiguration[];
      readonly connectors?: readonly import('@myagentroam/protocol').PreparedConnector[];
      readonly connectorReferences?: readonly ConnectorVersionReference[];
    },
    input: ReturnType<typeof conversationMessageInputSchema.parse>,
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
    // A new message must still have a grant for its target. Reject invalid input
    // before touching the running response, even when the SDK could reuse its provider.
    // A refresh can change the saved preference without rebinding the active provider.
    const modelId = input.modelId ?? active.modelId;
    const target = payload.models.find((model) => model.id === modelId);
    if (!target?.enabled || target.conversationModel === false)
      throw new Error('CONVERSATION_MODEL_NOT_AVAILABLE');
    assertSupportedEffort(target, input.reasoningEffort);
    const { handle } = active;
    const steerPrompt = steerComposerMessage(input.prompt);
    if (handle.steer) {
      const barrier = Promise.withResolvers<void>();
      this.beginNativeAdmission(handle, barrier.promise);
      let result: import('@myagentroam/agent').SteerResult;
      try {
        const sources = await prepareConversationAttachments(
          this.options.uploads,
          payload.userId,
          conversation.id,
          input.attachmentIds,
          handle.acceptsImages === true
        );
        // Stop may be accepted while resolving attachments. Do not dispatch a new steer after it.
        if (this.expectsInterruption(conversation.id, handle.run.id))
          throw new Error('CONVERSATION_RUN_ACTIVE');
        result = await handle.steer({
          prompt: sources.displayText(input.prompt),
          modelText: sources.modelText(steerPrompt),
          ...sources.inline,
          clientMessageId: input.clientMessageId,
          modelId,
          ...(input.reasoningEffort === undefined ? {} : { effort: input.reasoningEffort }),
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

  private readonly inputs = new SessionInputQueue<HostedInput>();
  private readonly queueLifetime = new AbortController();
  queue(id: string): ConversationQueue {
    return {
      goal: this.goals.state(id),
      version: this.inputs.version(id),
      paused: this.inputs.paused(id),
      items: this.inputs.ids(id).flatMap((queueItemId) => {
        const item = this.inputs.get(queueItemId)!;
        return this.inputs.isReceiving(queueItemId)
          ? []
          : [
              {
                queueItemId,
                source: item.source,
                createdAt: item.createdAt,
                content: item.content,
                ...(item.failed ? { failed: true } : {})
              }
            ];
      })
    };
  }
  private publishQueue(id: string, orderChanged?: boolean) {
    if (orderChanged !== undefined) this.inputs.bump(id, orderChanged);
    this.options.conversationWatch.publishEvent(id, {
      conversationId: id,
      kind: 'queue',
      queue: this.queue(id)
    });
  }
  private pause(id: string) {
    this.inputs.pause(id);
    this.publishQueue(id);
  }
  private resume(id: string, epoch: number | undefined) {
    if (epoch !== undefined && this.inputs.resume(id, epoch)) this.publishQueue(id);
  }
  async changeQueue(id: string, command: ConversationQueueCommand) {
    if (command.action === 'reorder') {
      this.inputs.reorderAtVersion(id, command.expectedVersion, command.queueItemIds);
      this.publishQueue(id);
      return;
    }
    const item = this.inputs.get(command.queueItemId);
    if (!item || item.sessionId !== id) throw new Error('QUEUE_ITEM_INVALID');
    if (this.inputs.isReceiving(item.id)) {
      const pending = this.pendingMessages.get(id)?.get(item.clientMessageId);
      if (command.action === 'execute' && pending && this.pendingStarts.has(id)) {
        await pending;
        return;
      }
      throw new Error('QUEUE_ITEM_RECEIVING');
    }
    if (command.action === 'delete') {
      this.inputs.remove(item);
      this.removed(item);
      this.publishQueue(id, true);
      this.drain(id);
      return;
    }
    if (item.miniApp) throw Error('QUEUE_ITEM_INVALID');
    if (command.action === 'edit') {
      // Deferred admission resumes the same queue item, including the latest user edit.
      item.content = command.content;
      this.publishQueue(id, false);
      return;
    }
    const active = this.activeRuns.get(id);
    // Automation occurrences must retain their own execution and approval context.
    if (
      active &&
      (active.automation || item.automation || this.expectsInterruption(id, active.handle.run.id))
    ) {
      throw new Error('CONVERSATION_RUN_ACTIVE');
    }
    if (this.pendingStarts.has(id) || (!active && this.settlement(id)))
      throw new Error('CONVERSATION_RUN_ACTIVE');
    await this.startQueued(item, true);
  }
  // A post-stop input can claim the next start, not release the paused backlog.
  // A pending permit holds its place; a failed start only retries on explicit execution.
  private nextInput(id: string, epoch: number | undefined) {
    return this.inputs.ids(id).find((key) => {
      const item = this.inputs.get(key)!;
      return !item.failed && (epoch === undefined || item.resumeAfterStop === epoch);
    });
  }
  private drain(conversationId: string) {
    if (
      this.closed ||
      this.options.isDeleting(conversationId) ||
      this.current(conversationId) ||
      this.settlement(conversationId) ||
      this.pendingStarts.has(conversationId)
    )
      return;
    const epoch = this.inputs.pauseVersion(conversationId);
    // A retry still owns priority. Ordinary FIFO resumes only after the Goal exits.
    if (this.goals.active(conversationId)) {
      this.launchGoal(conversationId, 'background');
      return;
    }
    const key = this.nextInput(conversationId, epoch);
    if (key && !this.inputs.isReceiving(key)) void this.startQueued(this.inputs.get(key)!, false);
  }
  private launchGoal(id: string, source: 'direct' | 'background') {
    const claim = this.goals.claim(id, source);
    if (!claim) return;
    const epoch = this.inputs.pauseVersion(id);
    const operation = claim.run().then((result) => {
      this.resume(id, epoch);
      return result;
    });
    this.acceptMessage(id, claim.clientMessageId, operation);
    return operation;
  }
  // Only a lost read-only check can be retried, never an unconfirmed start.
  private resumeReceipt(item: HostedInput) {
    if (!item.receiptRetry) return;
    clearTimeout(item.receiptRetry);
    delete item.receiptRetry;
    delete item.failed;
    this.drain(item.sessionId);
    // A busy or paused queue keeps the recovered item visible. An immediate
    // reservation already published its removal from the visible queue.
    if (!this.inputs.isReceiving(item.id)) this.publishQueue(item.sessionId, false);
  }
  private async beginQueued(item: HostedInput, immediate: boolean) {
    const { receiptRevision: revision, sessionId: conversationId, clientMessageId, userId } = item;
    if (revision !== undefined) {
      if (!this.options.personalAgentTool) throw new ReceiptRevoked();
      const receipt = await this.options
        .personalAgentTool(
          {
            userId,
            conversationId,
            revision,
            source: 'MANUAL',
            command: { action: 'receipt.check', subscriptionId: clientMessageId }
          },
          this.queueLifetime.signal
        )
        .catch((error: unknown) => {
          const code = safeErrorCode(error, 'PERSONAL_AGENT_SERVER_UNAVAILABLE');
          if (code === 'RESOURCE_ACCESS_DENIED') throw new ReceiptRevoked();
          // The Server owns the decision. A failed read cannot prove denial, even
          // when a storage or transport error keeps its original error code.
          throw new ReceiptDeferred(code);
        });
      if (!isPlainRecord(receipt) || typeof receipt.allowed !== 'boolean')
        throw new ReceiptDeferred('NODE_RESPONSE_INVALID');
      if (!receipt.allowed) throw new ReceiptRevoked();
      this.assertRuntimeAdmission(conversationId);
    }
    return item.begin(true, item.content, immediate);
  }
  private startQueued(item: HostedInput, immediate: boolean) {
    if (item.receiptRetry) {
      clearTimeout(item.receiptRetry);
      delete item.receiptRetry;
    }
    const { sessionId: id, clientMessageId } = item;
    const epoch = this.inputs.pauseVersion(id);
    const release = this.inputs.reserve(item.id);
    this.publishQueue(id, true);
    const operation = this.beginQueued(item, immediate)
      .then((result) => {
        this.inputs.remove(item);
        this.resume(id, epoch);
        return result;
      })
      .catch((error: unknown) => {
        if (this.inputs.get(item.id) === item) {
          if (
            error instanceof ReceiptRevoked ||
            item.miniApp ||
            item.automation ||
            this.options.store.findMessage(item.userId, id, clientMessageId)
          ) {
            this.inputs.remove(item);
            this.removed(item);
          } else {
            // Stop can win after the item is reserved but before steer is accepted.
            const stopped =
              immediate &&
              this.inputs.pauseVersion(id) !== epoch &&
              safeErrorCode(error, 'CONVERSATION_START_FAILED') === 'CONVERSATION_RUN_ACTIVE';
            if (!stopped) item.failed = true;
            if (error instanceof ReceiptDeferred && !this.closed)
              item.receiptRetry = setTimeout(() => this.resumeReceipt(item), 10000).unref();
          }
        }
        nodeLog('conversation.queue.start.failed', {
          conversationId: id,
          errorCode: safeErrorCode(error, 'CONVERSATION_START_FAILED')
        });
        throw error;
      })
      .finally(() => {
        release();
        if (!this.closed && !this.options.isDeleting(id)) this.publishQueue(id, true);
      });
    this.acceptMessage(id, clientMessageId, operation);
    return operation;
  }
  discardQueued(conversationId: string) {
    this.goals.clear(conversationId);
    this.inputs.clear(conversationId, (item) => this.removed(item));
  }
  private removed(item: {
    receiptRetry?: NodeJS.Timeout;
    miniApp?: boolean;
    clientMessageId: string;
    id: string;
    userId: number;
    automation: ConversationAutomation | undefined;
  }) {
    clearTimeout(item.receiptRetry);
    const { automation, userId, id } = item;
    if (item.miniApp && !this.closed)
      this.options.store.miniAppAdmission.finish(
        item.clientMessageId,
        'cancelled',
        this.options.now()
      );
    if (item.miniApp && !this.closed) this.options.miniApps?.changed();
    if (automation)
      this.options.scheduling!.removeConversationQueueItem(automation.executionId, userId, id);
  }
  admitMessage(
    userId: number,
    conversationId: string,
    clientMessageId: string,
    automation: ConversationAutomation | undefined,
    replace: boolean,
    content: string,
    begin: HostedInput['begin'],
    workSource?: ConversationWorkSource,
    delivery?: MiniAppDeliveryHint,
    goal?: ConversationMessageInput['goal'],
    receiptRevision?: number
  ): Promise<unknown> {
    const pending = this.pendingMessages.get(conversationId)?.get(clientMessageId);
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
    const queued = this.inputs.find(conversationId, clientMessageId);
    if (queued)
      return Promise.resolve({
        conversation: this.summary(this.options.store.requireConversation(userId, conversationId)),
        queueItemId: queued
      });
    const epoch = this.inputs.pauseVersion(conversationId);
    const idle =
      !this.current(conversationId) &&
      !this.settlement(conversationId) &&
      !this.pendingStarts.has(conversationId);
    const waiting = this.nextInput(conversationId, epoch) !== undefined;
    if (goal) {
      const conversation = this.options.store.requireConversation(userId, conversationId);
      if (this.closed || conversation.status !== 'ACTIVE' || automation || workSource || delivery)
        throw new Error('CONVERSATION_STATE_INVALID');
      if (goal === 'clear') {
        this.goals.clear(conversationId);
        this.drain(conversationId);
      } else if (goal === 'begin') this.goals.begin(conversationId);
      else {
        this.goals.start(
          conversationId,
          clientMessageId,
          content,
          (turn) => begin(!turn.first || !idle || waiting, content, false, turn),
          (goalId, revision, error) => {
            // No Run was created. Correlate the notification with the accepted Goal instead.
            this.publishNotification(userId, conversation, goalId, this.options.now(), {
              kind: 'GOAL_PREPARATION_FAILED',
              notificationId: `goal:${this.options.nodeId()}:${conversationId}:${goalId}:${revision}`,
              errorCode: goalPreparationCode(error)
            });
          }
        );
        if (idle) {
          const launched = this.launchGoal(conversationId, 'direct');
          if (launched) return launched;
        }
      }
      return Promise.resolve({ conversation: this.summary(conversation), goalAccepted: true });
    }
    const admit = () => {
      if (!delivery) return;
      const journal = this.options.store.miniAppAdmission;
      content = journal.admit({ ...delivery, userId, conversationId }, content, this.options.now());
      const launch = begin;
      begin = async (...args) => {
        journal.start(clientMessageId, this.options.now());
        try {
          return await launch(...args);
        } catch (error) {
          journal.finish(clientMessageId, 'failed', this.options.now());
          this.options.miniApps?.changed();
          throw error;
        }
      };
    };
    if (!replace && (!idle || waiting || this.goals.active(conversationId))) {
      if (automation && automation.source !== 'webhook')
        return Promise.reject(new Error('CONVERSATION_RUN_ACTIVE'));
      const conversation = this.options.store.requireConversation(userId, conversationId);
      if (this.closed || conversation.status !== 'ACTIVE')
        return Promise.reject(new Error('CONVERSATION_STATE_INVALID'));
      if (this.inputs.ids(conversationId).length >= 32 || this.inputs.size >= 1024)
        return Promise.reject(new Error('CONVERSATION_QUEUE_FULL'));
      admit();
      const item: HostedInput = {
        ...(receiptRevision === undefined ? {} : { receiptRevision }),
        miniApp: !!delivery,
        source: queueSource(automation, workSource),
        createdAt: this.options.now(),
        content,
        ...(epoch === undefined ? {} : { resumeAfterStop: epoch }),
        sessionId: conversationId,
        id: randomUUID(),
        clientMessageId,
        userId,
        automation,
        begin
      };
      const summary = this.summary(conversation);
      this.inputs.enqueue(item);
      // Reserve arrival order before the asynchronous permit; never start a provisional head.
      const release = this.inputs.reserve(item.id);
      const operation = (async () => {
        try {
          if (automation) {
            if (!this.options.scheduling) throw new Error('CAPABILITY_UNAVAILABLE');
            const reserve = await this.options.scheduling.beginConversation(
              automation.executionId,
              this.queueLifetime.signal
            );
            // A permit can arrive after deletion fenced new inputs. Do not commit that provisional item.
            this.assertRuntimeAdmission(conversationId);
            reserve({ sessionId: conversationId, queueItemId: item.id });
          }
          return { conversation: summary, queueItemId: item.id };
        } catch (error) {
          this.inputs.remove(item);
          throw error;
        } finally {
          release();
          if (this.inputs.get(item.id)) {
            this.publishQueue(conversationId, true);
          }
        }
      })();
      this.acceptMessage(conversationId, clientMessageId, operation, 'queue');
      return operation;
    }
    if (this.pendingStarts.has(conversationId))
      return Promise.reject(new Error('CONVERSATION_RUN_ACTIVE'));
    admit();
    const operation = begin(false, content).then((result) => {
      this.resume(conversationId, epoch);
      return result;
    });
    this.acceptMessage(conversationId, clientMessageId, operation);
    return operation;
  }

  get active(): boolean {
    return (
      this.goals.busy ||
      this.inputs.pendingCount > 0 ||
      this.pendingMessages.size > 0 ||
      this.activeRuns.size > 0 ||
      this.settlements.size > 0
    );
  }

  current(conversationId: string): ConversationRuntimeHandle | undefined {
    return this.activeRuns.get(conversationId)?.handle;
  }

  settlement(conversationId: string): Promise<void> | undefined {
    return this.settlements.get(conversationId);
  }

  hasPending(conversationId: string): boolean {
    return this.pendingMessages.has(conversationId);
  }

  busy(conversationId: string): boolean {
    return (
      this.goals.active(conversationId) ||
      this.inputs.ids(conversationId).length > 0 ||
      this.activeRuns.has(conversationId) ||
      this.settlements.has(conversationId) ||
      this.hasPending(conversationId)
    );
  }

  acceptMessage(
    conversationId: string,
    clientMessageId: string,
    operation: Promise<unknown>,
    kind: 'start' | 'queue' = 'start'
  ): void {
    const pending = this.pendingMessages.get(conversationId) ?? new Map<string, Promise<unknown>>();
    this.pendingMessages.set(conversationId, pending);
    pending.set(clientMessageId, operation);
    if (kind === 'start') this.pendingStarts.add(conversationId);
    void operation
      .finally(() => {
        if (kind === 'start') this.pendingStarts.delete(conversationId);
        pending.delete(clientMessageId);
        if (!pending.size) this.pendingMessages.delete(conversationId);
        this.drain(conversationId);
      })
      .catch(() => undefined);
  }

  async waitForAdmissions(conversationId: string): Promise<void> {
    await Promise.allSettled(this.pendingMessages.get(conversationId)?.values() ?? []);
  }

  accept(
    conversation: Pick<ConversationManifest, 'id' | 'modelId'>,
    handle: ConversationRuntimeHandle,
    personalAgentRevision?: number,
    automation?: ConversationAutomation
  ): void {
    this.activeRuns.set(conversation.id, {
      modelId: conversation.modelId,
      handle,
      ...(automation ? { automation } : {}),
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
    const hadGoal = this.goals.active(conversation.id);
    this.goals.clear(conversation.id);
    const startup = this.startingRuns.get(conversation.id);
    const handle = this.current(conversation.id) ?? startup?.handle;
    if (handle && this.interruptActiveRun(userId, conversation, handle)) return true;
    // A settled SDK handle can decline cancellation while the Goal still owns the queue.
    if (handle || startup === undefined || startup.controller.signal.aborted) {
      if (hadGoal) this.pause(conversation.id);
      return hadGoal;
    }
    this.pause(conversation.id);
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
      if (
        reason === 'interrupt' &&
        !this.startingRuns.get(conversation.id)?.controller.signal.aborted
      )
        this.pause(conversation.id);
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
    this.goals.close();
    this.queueLifetime.abort();
    const cancelled = new Set<ConversationRuntimeHandle>();
    const errors: unknown[] = [];
    this.cancelAll(cancelled, errors);
    await Promise.all(Array.from(this.pendingMessages.keys(), (id) => this.waitForAdmissions(id)));
    for (const id of this.inputs.sessions()) this.discardQueued(id);
    this.cancelAll(cancelled, errors);
    await Promise.allSettled(this.settlements.values());
    if (errors.length > 0) throw errors[0];
  }
  async finishRun(
    userId: number,
    conversationId: string,
    run: ConversationRuntimeRun,
    completion: Awaited<ConversationRuntimeHandle['completion']>,
    unprojectedTitle: Promise<string | undefined> | undefined,
    memory: readonly import('@myagentroam/protocol').MemoryReady['memory'][] = [],
    automation?: ConversationAutomation,
    goalTurn?: HostedGoalTurn
  ): Promise<void> {
    const expectedInterruption = this.expectedInterruptions.get(`${conversationId}\0${run.id}`);
    const continuingGoal = goalTurn?.finish(
      expectedInterruption === 'replace' ? 'REPLACED' : completion.status,
      completion.goalProgress
    );
    if (completion.status === 'INTERRUPTED' && expectedInterruption === undefined) {
      this.goals.clear(conversationId);
      this.pause(conversationId);
    }
    let conversation: ConversationManifest | undefined;
    try {
      this.options.store.finishRunMessages(
        conversationId,
        run.id,
        completion.status,
        completion.completedAt
      );
      try {
        await this.options.store.invalidateFilePages(userId, conversationId);
        this.options.conversationWatch.publishEvent(conversationId, {
          conversationId,
          kind: 'files',
          files: [],
          error: null
        });
      } catch (error) {
        this.options.conversationWatch.publishEvent(conversationId, {
          conversationId,
          kind: 'files',
          files: [],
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
        const userStop =
          completion.status === 'INTERRUPTED' && expectedInterruption === 'interrupt';
        if (
          !continuingGoal &&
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
    for (const id of this.inputs.sessions())
      for (const key of this.inputs.ids(id)) this.resumeReceipt(this.inputs.get(key)!);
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
      | { kind: 'RUN_TERMINAL'; outcome: string }
      | { kind: 'APPROVAL_REQUIRED'; attentionId: string }
      | { kind: 'GOAL_PREPARATION_FAILED'; errorCode: string }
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

function assertSupportedEffort(
  model: MarAgentRuntimeModelConfiguration,
  effort: import('@myagentroam/protocol').MarAgentReasoningEffort | undefined
): void {
  if (effort !== undefined && !model.reasoningEfforts.includes(effort))
    throw new Error('CONVERSATION_INPUT_INVALID');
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

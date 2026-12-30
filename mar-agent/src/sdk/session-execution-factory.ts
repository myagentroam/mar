import { ExecutionMedia } from '../tools/local/media.js';
import { mediaEnabled } from '../model/tool-declarations.js';
import type { ModelImage } from '../model/image.js';
import { restoreMessages } from '../runtime/context/restore.js';
import { latestModelUsage, reasoningEffortBaseline } from '../runtime/context/usage.js';
import { publicModelUsage } from '../runtime/event-projection.js';
import { truncateModelText } from '../runtime/token-budget.js';
import type { PreparedExecutionRound } from '../runtime/execution.js';
import type {
  SessionModelMessage as ModelMessage,
  SessionModelRequest as ModelRequest
} from '../session/model-request.js';
import type { SessionStore } from '../session/store/contracts.js';
import { MCP_DISCOVERY_DELIVERED } from '../session/mcp-discovery.js';
import type { ClientToolDefinition } from '../tools/contracts.js';
import {
  createStreamingToolRound,
  executeRoundTools,
  type RoundToolScope
} from '../tools/execution.js';
import { pairedMcpToolNames } from '../tools/mcp/history.js';
import {
  ExecutionToolPermissions,
  projectPermissionTool,
  projectResidentPermissionTool,
  resolvePermissionMode,
  withToolPermissions
} from '../tools/permissions.js';
import { createToolWaitInterrupt } from '../tools/wait.js';
import { createExecutionCompactExtension } from './execution-compact-extension.js';
import { generateExecutionCompaction } from './execution-compact-generation.js';
import {
  createExecutionCompactionFlight,
  type ExecutionCompactInput
} from './execution-compaction-flight.js';
import { latestPreparedCompact, legacyGcAdoptedCut } from '../session/prepared-compact.js';
import { createExecutionCompaction } from './execution-compaction.js';
import {
  ExecutionContextCoordinator,
  previousNaturalTurnGc
} from './execution-context-coordinator.js';
import { createExecutionInput, receiveInitialUserInput } from './execution-input.js';
import { createExecutionModelContext } from './execution-model-context.js';
import { ExecutionModelLifecycle } from './execution-model-lifecycle.js';
import { createExecutionModelRequest } from './execution-model-request.js';
import { createExecutionRoundPreparer } from './execution-round-preparation.js';
import { prepareExecutionRoundRequest } from './execution-round-request.js';
import { ExecutionToolCatalog, initializeExecutionToolCatalog } from './execution-tool-catalog.js';
import { createExecutionToolScope } from './execution-tool-scope.js';
import type { ResolvedModelConfiguration } from './model-runtime.js';
import { createNativeSteer } from './native-steer.js';
import {
  projectSessionRequestMessages,
  projectSessionRequestTools
} from './request-preparation.js';
import { ResourceInputProjection } from './resource-input.js';

import { createHash, randomUUID } from 'node:crypto';
import { AgentError, describeAgentError } from '../error.js';
import { transformCoreModelStream } from '../extensions/model-stream.js';
import type { ExtensionOperationContext } from '../extensions/operation.js';
import {
  SESSION_CONTEXT_PROVIDER,
  type ExtensionRequestContext
} from '../extensions/session-context.js';
import { invokeCorePromptSubmission } from '../extensions/prompt-input.js';
import {
  SessionInputCoordinator,
  type ExtensionCompactInput,
  type ExtensionSessionActionResult,
  type ExtensionSessionRequest,
  type SessionInputEntry
} from '../extensions/session-input.js';
import type { HostDescription, AgentHost } from '../host/contracts.js';
import type { ModelAdapter, ModelAttemptDiagnostic, ModelEvent } from '../model/contracts.js';
import type { ModelProgressDiagnostic, ModelProgressReporter } from '../runtime/model-progress.js';
import { prepareModelConfiguration } from '../model/request-configuration.js';
import type { EnvironmentContextState } from '../prompts/core.js';
import { MAR_AGENT_PROMPT_VERSION, buildSystemPromptSections } from '../prompts/index.js';
import { autoPermissionPrompt } from '../prompts/permissions.js';
import { renderPromptSections } from '../prompts/prompt-sections.js';
import {
  retainedSessionResourcesSnapshot,
  type RetainedSessionResources
} from '../prompts/resources.js';
import type { CompactFlight } from '../runtime/compaction/coordinator.js';
import { CompactionOperation } from '../runtime/compaction/operation.js';
import { currentLocalTimeContext } from '../runtime/context/environment.js';
import { ContextGcRuntime } from '../runtime/context/gc-runtime.js';
import {
  loadAgentInstructions,
  renderAgentInstructions,
  skillBindings
} from '../runtime/context/instructions.js';
import { normalizeMessagesForModel } from '../runtime/context/normalize.js';
import { compactSummaryFromCheckpoint } from '../session/record-projection.js';
import type { ToolHost, ToolRuntimeImage } from '../tools/runtime-context.js';
import { ExecutionToolSources } from './extension-tools.js';
import {
  SessionExecution,
  type ExecutionEventPayload,
  type InternalExecutionHandle,
  type InternalExecutionOptions
} from './session-execution.js';
import { SessionRuntime } from './session-runtime.js';
import type { ExecutionMode, RunInput } from './types.js';

import type { AgentSessionComposition, SessionServices } from './session-composition.js';

type ModelAttemptPurpose = 'EXECUTION' | 'COMPACTION' | 'TITLE' | 'SUBAGENT';

/** Composes the execution-owned workflow from Session capabilities. */
export function createSessionExecutionFactory(ports: {
  assertCanStart: SessionServices['assertCanStart'];
  extensions: Pick<SessionServices['extensions'], 'operations' | 'prepare' | 'session'>;
  baseTools: SessionServices['extensions']['options']['baseTools'];
  hasCustomAdapters: boolean;
  modelState: SessionServices['modelState'];
  host: ToolHost &
    Pick<
      AgentHost,
      | 'emit'
      | 'requestToolApproval'
      | 'listSessionResources'
      | 'modelUsage'
      | 'listMcpToolCatalog'
      | 'listMcpTools'
      | 'prepareExecution'
      | 'listExecutionExtensions'
    >;
  store: Pick<
    SessionStore,
    | 'acquireSessionLease'
    | 'append'
    | 'readExecutionState'
    | 'readContextualWorldState'
    | 'hasRetainedSessionLease'
    | 'readResource'
    | 'persistMedia'
    | 'readMedia'
    | 'writeContextualWorldState'
    | 'persistInputImages'
    | 'readInputImages'
    | 'persistResource'
    | 'setResourceUrl'
    | 'writeToolResultResource'
    | 'readCodeModeStateSnapshot'
    | 'retainSessionLease'
    | 'commitCodeModeState'
    | 'commitContextGc'
    | 'readPage'
    | 'compact'
  >;
  description: HostDescription;
  settings: SessionServices['settings'];
  sessionWriterOwner: object;
  activeExecutionAdapters: AgentSessionComposition['activeExecutionAdapters'];
  sessionId: string;
  sessionRuntime: Pick<
    SessionRuntime,
    | 'acknowledgeMcpDiscovery'
    | 'pendingMcpDiscoveryNames'
    | 'mcpDiscoveryRevision'
    | 'publishMcpDiscovery'
    | 'assertCanExecute'
    | 'bindExecutionContext'
    | 'commitContextualWorldState'
    | 'ensureCompactTailSource'
    | 'deactivateExecution'
    | 'joinRecordProjection'
    | 'pendingSkillContext'
    | 'registerExecution'
    | 'publishEvent'
    | 'publishSkillContext'
    | 'restoreExecutionState'
    | 'scheduleTool'
    | 'sessionBackend'
    | 'unbindExecutionContext'
    | 'unregisterExecution'
    | 'recordRequest'
    | 'completeRequest'
  >;
  sessionSource: Awaited<ReturnType<SessionStore['getSession']>>['source'];
  logicalWorkspace: string;
  instructionWorkspace: string;
  currentEnvironment: EnvironmentContextState;
  buildSessionPromptSections: (
    tools: readonly ClientToolDefinition[],
    mode: ExecutionMode,
    instruction: string | undefined
  ) => ReturnType<typeof buildSystemPromptSections>;
  sessionAdapter(
    modelId: string,
    models: ReadonlyMap<string, ResolvedModelConfiguration>
  ): ModelAdapter;
  refreshSessionAdapters(generation: number): Promise<void>;
  sessionInputs(): SessionInputCoordinator;
  withRecordProjection<T>(action: () => Promise<T>): Promise<T>;
  appendExtensionMessage(
    entry: SessionInputEntry,
    request: Extract<ExtensionSessionRequest, { kind: 'append' }>,
    call: ExtensionOperationContext
  ): Promise<ExtensionSessionActionResult>;
}) {
  const {
    assertCanStart,
    extensions: extensionManager,
    baseTools: extensionBaseTools,
    hasCustomAdapters,
    modelState,
    host,
    store,
    description,
    settings,
    sessionWriterOwner,
    activeExecutionAdapters,
    sessionId,
    sessionRuntime,
    sessionSource,
    logicalWorkspace,
    instructionWorkspace,
    currentEnvironment,
    buildSessionPromptSections,
    sessionAdapter,
    refreshSessionAdapters,
    sessionInputs,
    withRecordProjection,
    appendExtensionMessage
  } = ports;
  const execution = (
    mode: ExecutionMode,
    input: RunInput,
    internal: InternalExecutionOptions = {}
  ): InternalExecutionHandle => {
    assertCanStart(sessionId);
    sessionRuntime.assertCanExecute();
    const {
      models: executionModels,
      defaultModelId: executionDefaultModelId,
      generation: executionModelGeneration
    } = modelState();
    if (
      mode !== 'compact' &&
      executionModels.get(input.modelId ?? executionDefaultModelId)?.conversationModel === false
    )
      throw new AgentError(
        'MAR_AGENT_MODEL_DISABLED',
        'The selected model is not a conversation model.'
      );
    const executionId = randomUUID(),
      turnId = internal.turnId ?? randomUUID(),
      executionOwner = new SessionExecution(
        sessionId,
        executionId,
        turnId,
        mode,
        sessionSource.type,
        {
          modelId: input.modelId ?? executionDefaultModelId,
          mode: mode === 'compact' ? 'run' : mode,
          models: executionModels,
          generation: executionModelGeneration,
          instruction: settings.systemInstruction
        },
        activeExecutionAdapters
      ),
      controller = executionOwner.controller;
    const compactCoordinator = executionOwner.compact;
    const publishHistory = <T>(action: () => Promise<T>) =>
      compactCoordinator.publishHistory(action);
    const messageSources = new WeakMap<
      ModelMessage,
      import('../session/store/index.js').SessionRecord
    >();
    const compactRequests = executionOwner.compactRequests;
    const permissionPolicy = new ExecutionToolPermissions(
      mode === 'compact' ? 'full-access' : resolvePermissionMode(input.permissionMode),
      { sessionId, executionId },
      host.requestToolApproval
        ? {
            request: (request, signal) => host.requestToolApproval!(request, signal),
            signal: controller.signal
          }
        : undefined
    );
    const projectTools = (tools: readonly ClientToolDefinition[]) =>
      permissionPolicy.mode === 'auto' ? tools.map(projectPermissionTool) : tools;
    const abortSource = () => executionOwner.cancel(internal.signal?.reason);
    internal.signal?.addEventListener('abort', abortSource, { once: true });
    if (internal.signal?.aborted) abortSource();
    let executionEnvironment: EnvironmentContextState = {
      ...currentEnvironment,
      ...currentLocalTimeContext()
    };
    const executionSystemInstruction = executionOwner.snapshot.instruction;
    const executionContext = executionOwner.context;
    sessionRuntime.bindExecutionContext(executionContext);
    const manualCompactionId = mode === 'compact' ? randomUUID() : undefined;
    sessionRuntime.registerExecution(executionOwner);
    const inputs = sessionInputs();
    let exhaustedModelAttempt: number | undefined;
    // Compact-only diagnostics must not advance the writer boundary between GC planning
    // and commit. Leave ordinary input appends and Host publication outside the lane.
    const appendCompactDiagnostic = (record: Parameters<typeof store.append>[1]) =>
      publishHistory(() => store.append(sessionId, record));
    let workHistory: import('../session/model-switch.js').ModelWorkHistory | undefined;
    const persistEvent = async (
      full: import('./types.js').AgentEvent,
      persistent: import('./types.js').AgentEvent,
      completedMessage?: ModelMessage
    ) => {
      const draft = {
        type: full.type,
        payload: persistent,
        executionId,
        turnId
      };
      const record =
        full.type === 'context.compacting' ||
        full.type === 'context.compact_failed' ||
        (full.type === 'usage.updated' && full.purpose === 'compact')
          ? await appendCompactDiagnostic(draft)
          : await store.append(sessionId, draft);
      workHistory?.observe(record);
      if (completedMessage) messageSources.set(completedMessage, record);
    };
    const eventPorts = {
      hasRetainedLease: () => store.hasRetainedSessionLease(sessionId, sessionWriterOwner),
      persist: persistEvent,
      observe: (event: import('./types.js').AgentEvent) => sessionRuntime.publishEvent(event),
      ...(internal.publishHostEvents === false
        ? {}
        : { publish: (full: import('./types.js').AgentEvent) => host.emit(full) })
    };
    const emit = (event: ExecutionEventPayload, assertLive?: () => void) =>
      executionOwner.emit(event, eventPorts, assertLive);
    const recordModelDiagnostic = (
      type: 'model.attempt' | 'model.progress',
      purpose: ModelAttemptPurpose,
      diagnostic: ModelAttemptDiagnostic | ModelProgressDiagnostic
    ) =>
      executionOwner.orderEvent(async () => {
        const record = { type, payload: { purpose, ...diagnostic }, executionId, turnId };
        if (purpose === 'COMPACTION') await appendCompactDiagnostic(record);
        else await store.append(sessionId, record);
      });
    const recordModelProgress =
      (purpose: ModelAttemptPurpose): ModelProgressReporter =>
      (sample) =>
        recordModelDiagnostic('model.progress', purpose, sample);
    const recordModelAttempt =
      (purpose: ModelAttemptPurpose) => (diagnostic: ModelAttemptDiagnostic) => {
        if (purpose === 'EXECUTION' || purpose === 'COMPACTION') {
          if (
            (diagnostic.state === 'STARTED' && diagnostic.attempt === 1) ||
            diagnostic.state === 'SUCCEEDED'
          )
            exhaustedModelAttempt = undefined;
          else if (
            diagnostic.state === 'FAILED' &&
            diagnostic.willRetry === false &&
            diagnostic.attempt > 1
          )
            exhaustedModelAttempt = diagnostic.attempt;
        }
        return recordModelDiagnostic('model.attempt', purpose, diagnostic);
      };
    const createCompactionOperation = (
      compactionId: string,
      signal: AbortSignal = controller.signal
    ) =>
      new CompactionOperation(signal, (progress) => {
        const operation = executionOwner.orderEvent(async () => {
          await appendCompactDiagnostic({
            type: 'compact.progress',
            payload: { compactionId, ...progress },
            executionId,
            turnId
          });
        });
        return operation;
      });
    let finalAnswer = '';
    let executionToolSources: ExecutionToolSources | undefined;
    let releaseImageBytes: (() => void) | undefined;
    const contextGc = new ContextGcRuntime();
    let selectedAdapter: ModelAdapter | undefined;
    executionOwner.start({
      scope: (run) => withToolPermissions(permissionPolicy, run),
      prepareProgram: async () => {
        await executionOwner.prepare({
          acquireLease: () => store.acquireSessionLease(sessionId, sessionWriterOwner),
          waitForInputs: () => (inputs.executing ? Promise.resolve() : inputs.idle()),
          bindCommittedInputs: () => {
            executionOwner.bindViews({
              appendedMessages: {
                append(record, message) {
                  // Live appends must carry the same durable source as a restored projection.
                  messageSources.set(message, record);
                  executionOwner.appendCommittedMessage(record.recordId, message);
                }
              }
            });
          }
        });
        const received =
          mode !== 'compact' && internal.inputSource === undefined
            ? await receiveInitialUserInput({
                store,
                sessionId,
                executionId,
                turnId,
                request: input,
                source: internal.extensionSource,
                signal: controller.signal,
                recordCommit: (state, timestamp) =>
                  executionOwner.recordInitialInputCommit(state, timestamp)
              })
            : undefined;
        controller.signal.throwIfAborted();
        await host.prepareExecution?.(sessionId, controller.signal);
        await refreshSessionAdapters(executionModelGeneration);
        const {
          contextRecords: storedContextRecords,
          generation: contextualWorldStateGeneration,
          world: initialContextualWorldState
        } = await sessionRuntime.restoreExecutionState(store);
        // A just-received input is not part of the prior model context or usage boundary.
        const contextRecords =
          received === undefined
            ? storedContextRecords
            : storedContextRecords.filter((record) => record.recordId !== received.recordId);
        const compactMayContainAgentInstructions = contextRecords.some(
          (record) => compactSummaryFromCheckpoint(record) !== undefined
        );
        const restored = await restoreMessages(store, sessionId, contextRecords, {
          messageSources,
          // Restore references only; each request projects media from its visual window.
          includeImages: true
        });
        workHistory = restored.workHistory;
        let applyCompactBoundary: (value: number) => void = () => {};
        const executionModelId = input.modelId ?? executionDefaultModelId;
        const selectedModel = executionModels.get(executionModelId)!;
        const modelContext = createExecutionModelContext({
          restored,
          supportsImages: selectedModel?.inputCapabilities.includes('IMAGE') ?? false,
          initialContextualWorldState,
          store,
          sessionId,
          executionId,
          turnId,
          mode,
          contextRecords,
          contextualWorldStateGeneration,
          compactMayContainAgentInstructions,
          messageSources,
          persistWorldState: (state, options) =>
            sessionRuntime.commitContextualWorldState(store, state, options),
          environment: () => executionEnvironment,
          instructionSnapshot: () => currentInstructionSnapshot,
          renderInstructions: (previous) => renderAgentInstructions(instructionEntries, previous),
          retainedResourceSnapshot: async () =>
            retainedSessionResourcesSnapshot(await loadRetainedSessionResources()),
          mcpNavigation: () => mcpRegistry.discovery(),
          pendingSkills: () => sessionRuntime.pendingSkillContext(),
          skillBindings: () => skillSources,
          skillNavigation: () =>
            instructionContext.skillCatalog
              ? { content: instructionContext.skillCatalog, items: instructionContext.skillItems }
              : undefined,
          reportSidecarFailure: () =>
            coreExtensions.diagnose({
              code: 'MAR_AGENT_COMPACT_SIDECAR_PERSIST_FAILED',
              sessionId
            }),
          resetGc: () => contextGc.reset(),
          restoreMcp: () => restoreMcpDiscovery(),
          resetContinuation: () => selected.resetContinuation?.(),
          replaceResources: (items) => resourceInput.replace(items),
          adoptGcResources: (state) => resourceInput.adoptGc(state),
          clearAppendedMessages: () => executionOwner.clearAppendedMessages(),
          appendedAfter: (boundary, ids) => executionOwner.appendedAfter(boundary, ids)
        });
        const messages = modelContext.messages;
        const media = new ExecutionMedia(host.media, store, sessionId, selectedModel);
        const pendingInputs = restored.pendingInputs;
        const waitInterrupt = createToolWaitInterrupt(() => pendingInputs.size > 0);
        const restoredRecordIds = new Set(contextRecords.map((record) => record.recordId));
        executionOwner.connectMessageProjection(messages, restoredRecordIds);
        let compactContext!: (input?: ExecutionCompactInput) => Promise<boolean>;
        let startCompact!: (input?: ExecutionCompactInput) => CompactFlight;
        const { startInitialInput, receiveSteer, appendExtensionContext, appendMailboxMessages } =
          createExecutionInput({
            host,
            store,
            sessionId,
            executionId,
            turnId,
            controller,
            inputs,
            messages,
            pendingInputs,
            messageSources,
            modelContext,
            model: () => selectedModel,
            withRecordProjection,
            appendExtensionMessage,
            startCompact: () => startCompact,
            compactContext: () => compactContext
          });
        const hasRestoredUserImages = messages.some(
          (message) => message.role === 'user' && Boolean(message.images?.length)
        );
        let modelInputImages: ModelImage[] | undefined;
        const inputImageBytes = new Map<string, ModelImage>();
        const currentExecutionToolImages: ToolRuntimeImage[] = [];
        await emit({
          type: 'execution.started',
          mode,
          permissionMode: permissionPolicy.mode
        });
        if (restored.ignoredImages > 0)
          await store.append(sessionId, {
            type: 'context.warning',
            payload: {
              code: 'MAR_AGENT_INPUT_IMAGE_IGNORED',
              message: 'One or more corrupt historical input images were ignored.',
              ignoredImages: restored.ignoredImages
            },
            executionId,
            turnId
          });
        selectedAdapter = sessionAdapter(executionModelId, executionModels);
        const restoredMessageCount = messages.length;
        const resourceInput = new ResourceInputProjection(
          selectedModel.useResourceUrl === true,
          store,
          sessionId,
          messages,
          {
            records: contextRecords,
            audio: mediaEnabled(selectedModel, 'audio_read'),
            video: mediaEnabled(selectedModel, 'video_read'),
            localVideo: mediaEnabled(selectedModel, 'view_video'),
            persist: async (state) => {
              await withRecordProjection(() =>
                store.append(sessionId, {
                  type: 'resource.window',
                  payload: state,
                  executionId,
                  turnId
                })
              );
            }
          }
        );
        releaseImageBytes = () => resourceInput.releaseBytes();
        const selected = executionOwner.openMainTurn(
          selectedAdapter,
          hasCustomAdapters && selectedAdapter.createTurnSession === undefined,
          internal.modelRunLifetime === undefined
            ? undefined
            : {
                runLifetime: internal.modelRunLifetime,
                // Restoration can change the live prefix even without a Compact/GC checkpoint.
                contextGeneration: JSON.stringify([
                  contextualWorldStateGeneration,
                  restored.lastReprojectedContextRecordId
                ])
              },
          recordModelProgress('EXECUTION')
        );
        const initialUsage = latestModelUsage(contextRecords, selectedModel.id);
        const reasoningEffort = input.reasoningEffort ?? selectedModel.defaultReasoningEffort;
        const catalogContext = {
          sessionId,
          executionId,
          modelId: selectedModel.id,
          ...(sessionSource.type === 'subagent'
            ? internal.mcpExecutionScopeId === undefined
              ? {}
              : { executionScopeId: internal.mcpExecutionScopeId }
            : { claimExecutionScope: true })
        };
        const {
          catalog: mcpCatalog,
          registry: mcpRegistry,
          extensions,
          supplemental: supplementalBindings,
          sources
        } = await initializeExecutionToolCatalog({
          host,
          context: catalogContext,
          model: selectedModel,
          messages,
          supplemental: (names) =>
            extensionBaseTools?.(sessionId, { executionId })?.filter(
              (binding) => !names.has(binding.definition.name)
            ) ?? []
        });
        executionToolSources = sources;
        const sourceBindings = sources.bindings;
        const selectedModelForTools = executionModels.get(
          input.modelId ?? executionDefaultModelId
        )!;
        const coreExtensions = await extensionManager.prepare(
          sessionId,
          controller.signal,
          sourceBindings,
          sessionSource.type === 'user' && !internal.automaticInput
        );
        executionOwner.bindViews({ toolSources: sources });
        const operation = <T>(
          run: (call: ExtensionOperationContext) => T,
          signal?: AbortSignal
        ): T =>
          extensionManager.operations.run(
            {
              sessionId,
              sessionEpoch: coreExtensions.epoch,
              executionId,
              turnId,
              actor: 'sdk',
              entry: 'native-api',
              signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
            },
            run
          );
        if (mode !== 'compact') {
          // Missing entries prepend in reverse order; warm entries retain their FIFO position.
          for (const record of [...pendingInputs.values()].reverse()) {
            operation((call) =>
              inputs.restoreSteer(
                record.recordId,
                (record.payload as { prompt: string }).prompt,
                call
              )
            );
          }
        }
        await operation((call) => coreExtensions.ready(call));
        const captureTools = () =>
          operation((call) => {
            return coreExtensions.capture(
              call,
              false,
              sourceBindings.filter(
                (binding) =>
                  !supplementalBindings.includes(binding) || binding.available?.(call) !== false
              )
            );
          });
        const streamModel = (
          start: (signal: AbortSignal) => AsyncIterable<ModelEvent>,
          signal: AbortSignal = controller.signal
        ) =>
          transformCoreModelStream(
            start,
            signal,
            (event, signal) =>
              operation((call) =>
                coreExtensions.modelEvent(event, Object.freeze({ ...call, signal }))
              ),
            () =>
              coreExtensions.diagnose({
                code: 'MAR_AGENT_MODEL_STREAM_CLEANUP_FAILED',
                sessionId
              })
          );

        const modelLifecycle = new ExecutionModelLifecycle({
          modelId: selectedModel.id,
          signal: controller.signal,
          messages,
          turn: selected,
          runtime: sessionRuntime,
          resources: resourceInput,
          stream: streamModel,
          updateBoundary: (value) => applyCompactBoundary(value),
          initialUsage
        });
        const transformModelRequest = createExecutionModelRequest({
          sessionId,
          executionId,
          modelId: selectedModel.id,
          source: sessionSource.type,
          compact: mode === 'compact',
          autoPermission: permissionPolicy.mode === 'auto',
          turn: selected,
          hooks: coreExtensions.hooks,
          host,
          capture: captureTools,
          operation,
          usageFailed: () =>
            coreExtensions.diagnose({ code: 'MAR_AGENT_MODEL_USAGE_FAILED', sessionId })
        });
        const rootExecution = sessionSource.type !== 'subagent' && mode !== 'compact';
        let hasSkills = false;
        const toolCatalog = new ExecutionToolCatalog({
          toolsDisabled: input.toolsDisabled === true,
          catalog: mcpCatalog,
          registry: mcpRegistry,
          messages,
          model: selectedModelForTools,
          child: sessionSource.type === 'subagent',
          mode,
          codeExecute: description.capabilities.includes('code.execute'),
          capture: captureTools,
          servers: () => coreExtensions.mcp.servers(),
          deferredTools: extensions.deferredTools ?? [],
          hasSkills: () => hasSkills
        });
        const updateMcpRegistry = () => toolCatalog.updateRegistry();
        updateMcpRegistry();
        const availableTools = toolCatalog.available();
        const instructionContext = await loadAgentInstructions({
          home: description.homeDirectory,
          workspace: instructionWorkspace,
          availableTools: new Set(availableTools.map((tool) => tool.name)),
          hostSkills: extensions.skills ?? [],
          skillCatalogs: rootExecution ? (extensions.skillCatalogs ?? []) : [],
          toolDescriptions: new Map(availableTools.map((t) => [t.name, t.description])),
          ...(settings.workspaceMapping === undefined
            ? {}
            : { workspaceDisplayPath: logicalWorkspace })
        });
        const instructionEntries = instructionContext.entries;
        const currentInstructionSnapshot = renderAgentInstructions(instructionEntries, false);
        const skillSources = skillBindings(instructionContext.skills);
        hasSkills = [...instructionContext.skills.values()].some(
          (skill) => skill.source === 'host' || !skill.catalog?.loader
        );
        const baseTools = () => toolCatalog.base();
        const residentRequestTools = () => {
          const resident = mcpRegistry.projectDirect(baseTools());
          return permissionPolicy.mode === 'auto'
            ? resident.map(projectResidentPermissionTool)
            : resident;
        };
        let discoveryRevision: number;
        const restoreMcpDiscovery = () => {
          toolCatalog.restore();
          discoveryRevision = sessionRuntime.mcpDiscoveryRevision;
        };
        restoreMcpDiscovery();
        const loadRetainedSessionResources = async (): Promise<RetainedSessionResources> => {
          const hostResources = (await host.listSessionResources?.(sessionId)) ?? {
            processes: [] as const
          };
          const provider = coreExtensions.services.resolve(SESSION_CONTEXT_PROVIDER);
          const extensions = (await provider?.resources?.(controller.signal)) ?? [];
          controller.signal.throwIfAborted();
          return {
            ...(hostResources.idleTtlMs === undefined
              ? {}
              : { idleTtlMs: hostResources.idleTtlMs }),
            processes: hostResources.processes,
            ...(hostResources.codeCells ? { codeCells: hostResources.codeCells } : {}),
            extensions: extensions
              .slice(0, 8)
              .map((value) => truncateModelText(value, 32768, 'extension resource').content)
          };
        };
        await modelContext.initializeWorldState();
        const buildExecutionPromptSections = (
          availableTools: readonly ClientToolDefinition[] = toolCatalog.tools,
          promptMode: ExecutionMode = mode
        ) => buildSessionPromptSections(availableTools, promptMode, executionSystemInstruction);
        const buildExecutionSystemPrompt = (
          availableTools: readonly ClientToolDefinition[] = toolCatalog.tools,
          promptMode: ExecutionMode = mode
        ) => renderPromptSections(buildExecutionPromptSections(availableTools, promptMode));
        const promptComposition = (
          availableTools: readonly ClientToolDefinition[],
          promptMode: ExecutionMode
        ) => ({
          sections: buildExecutionPromptSections(availableTools, promptMode),
          facts: {
            modelId: selectedModel.id,
            mode: promptMode,
            tools: availableTools.map((tool) => tool.name)
          }
        });
        if (mode !== 'compact') await modelContext.syncCatalogWorldState();
        const performCompact = (
          input: ExtensionCompactInput,
          leaf: (
            input: ExtensionCompactInput,
            call: ExtensionOperationContext
          ) => Promise<ExtensionSessionActionResult>
        ) =>
          operation((call) =>
            inputs.performCompact(input, call, (commit) =>
              coreExtensions.hooks.invoke(
                'session.compact',
                input,
                call,
                async (input, effective) => {
                  effective.signal.throwIfAborted();
                  if (input.focus !== undefined && typeof input.focus !== 'string')
                    throw new AgentError(
                      'MAR_AGENT_SESSION_INPUT_INVALID',
                      'Compaction focus is invalid.'
                    );
                  const outcome = await leaf(input, effective);
                  commit(outcome);
                  return outcome;
                }
              )
            )
          );
        const captureRoundToolScope = createExecutionToolScope({
          media,
          store,
          host,
          sessionId,
          executionId,
          turnId,
          mode,
          controller,
          sessionWriterOwner,
          selectedModel,
          permissionPolicy,
          waitInterrupt,
          skills: instructionContext.skills,
          publishSkillContext: (name, content, signal) =>
            sessionRuntime.publishSkillContext(store, name, content, signal),
          withRecordProjection,
          publishMcpDiscovery: async (names, signal) => {
            const message: ModelMessage = {
              role: 'user',
              contextKind: 'contextual',
              content: '',
              mcpDiscovery: { id: randomUUID(), names }
            };
            const record = await store.append(
              sessionId,
              { type: 'model.context', payload: message, executionId, turnId },
              { signal }
            );
            sessionRuntime.publishMcpDiscovery(record, message);
          },
          coreExtensions,
          operations: extensionManager.operations,
          scheduleTool: sessionRuntime.scheduleTool,
          sources,
          mcpRegistry,
          autoPermissionPrompt,
          currentExecutionToolImages,
          inputImageBytes,
          snapshotTools: () => projectTools(toolCatalog.tools),
          eligible: (tool) => toolCatalog.eligible(tool),
          captureTools,
          promptComposition,
          modelInputImages: () => modelInputImages,
          operation,
          emit
        });
        sources.bind(captureRoundToolScope().toolScope);
        let preparingRequestMessages: readonly ModelMessage[] | undefined;
        let preparingRequestBaseLength = 0;
        executionOwner.bindViews({
          requestMessages: {
            read: () =>
              preparingRequestMessages !== undefined
                ? normalizeMessagesForModel(
                    [...preparingRequestMessages, ...messages.slice(preparingRequestBaseLength)],
                    {
                      supportsImages: selectedModel.inputCapabilities.includes('IMAGE'),
                      supportsVideo: mediaEnabled(selectedModel, 'video_read')
                    }
                  )
                : projectSessionRequestMessages(
                    // The live projection owns attachment placement even after GC inserts history.
                    messages,
                    modelContext.worldState.entries,
                    mode !== 'compact' && selectedModel.inputCapabilities.includes('IMAGE'),
                    baseTools().some((tool) => tool.name === 'run_code'),
                    permissionPolicy.mode === 'auto',
                    projectTools(toolCatalog.tools),
                    mediaEnabled(selectedModel, 'video_read')
                  )
          }
        });
        if (mode !== 'compact') {
          await modelContext.recordModelSwitch(selectedModel.modelId);
          const entered = await startInitialInput({
            input,
            internal,
            recordInitialInputCommit: (state) => executionOwner.recordInitialInputCommit(state),
            notifyInitialUserInput: () => emit({ type: 'input.committed' }),
            received,
            restoredImages: hasRestoredUserImages,
            operation,
            admit: (content, call, write) =>
              invokeCorePromptSubmission(coreExtensions.hooks, content, call, write),
            enqueue: (content, call) =>
              sessionRuntime.sessionBackend!.enqueue(
                { kind: 'submit', input: { ...content, delivery: 'idle' } },
                call,
                (request, effective, next) => next(request, effective)
              ),
            project: (actual, metadata) => {
              modelInputImages = actual.images?.map((image) => ({ ...image }));
              messages.push({
                role: 'user',
                content: actual.modelText ?? actual.text,
                metadata,
                ...(modelInputImages?.length ? { images: modelInputImages } : {})
              });
            }
          });
          if (!entered) return { inputHandled: true as const };
          await executionOwner.acceptSteer(
            createNativeSteer({
              executionId,
              inputs,
              admissionSignal: executionOwner.steerAdmissionSignal,
              operation,
              admit: (content, call, write) =>
                invokeCorePromptSubmission(coreExtensions.hooks, content, call, write),
              receive: receiveSteer,
              notify: (entry) => emit({ type: 'input.received', entry }),
              wake: () => waitInterrupt.notify(),
              diagnose: () =>
                coreExtensions.diagnose({
                  code: 'MAR_AGENT_STEER_POST_COMMIT_FAILED',
                  sessionId
                })
            })
          );
        }
        const modelConfiguration = prepareModelConfiguration(selectedModel, reasoningEffort, {
          baselineEffort: reasoningEffortBaseline(contextRecords, selectedModel.id),
          messages
        });
        let requestReasoningEffort = modelConfiguration.requestReasoningEffort;
        if (mode !== 'compact')
          for (const update of modelConfiguration.updates) {
            messages.push(update);
            await store.append(sessionId, {
              type: 'model.context',
              payload: update,
              executionId,
              turnId
            });
          }
        const runPreparedExecution = async (
          compactFocus: string = input.prompt,
          compactSignal: AbortSignal = controller.signal
        ): Promise<void> => {
          const initialSystemPrompt =
            mode === 'compact'
              ? buildExecutionSystemPrompt(toolCatalog.tools, 'run')
              : buildExecutionSystemPrompt();
          const generateCompactExtension = createExecutionCompactExtension({
            modelId: selectedModel.id,
            contextWindowTokens: selectedModel.contextWindowTokens,
            maxOutputTokens: selectedModel.maxOutputTokens,
            hasInterceptor: () => coreExtensions.hooks.hasInterceptors('compact.generate'),
            invoke: (context, signal) =>
              operation((call) =>
                coreExtensions.hooks.invoke(
                  'compact.generate',
                  Object.freeze({ ...context, operationId: call.operationId }),
                  Object.freeze({ ...call, signal }),
                  async () => undefined
                )
              ),
            ...(host.modelUsage === undefined
              ? {}
              : {
                  reportUsage: (usage) =>
                    host.modelUsage!({
                      ...usage,
                      sessionId,
                      executionId,
                      purpose: 'compact',
                      agentRole: sessionSource.type === 'subagent' ? 'subagent' : 'root'
                    })
                })
          });
          restored.workHistory.observe(
            await store.append(sessionId, {
              type: 'execution.header',
              payload: {
                promptVersion: MAR_AGENT_PROMPT_VERSION,
                promptHash: createHash('sha256').update(initialSystemPrompt).digest('hex'),
                modelId: selectedModel.id,
                // Shared homes can span hosts whose configuration IDs differ.
                upstreamModelId: selectedModel.modelId,
                modelName: selectedModel.name,
                reasoningEffort,
                contextWindowTokens: selectedModel.contextWindowTokens,
                mode
              },
              executionId,
              turnId
            })
          );
          const contextGcMode = selectedModel.contextGcMode ?? 'off';
          const compactBase = contextRecords.findLast(
            (record) => compactSummaryFromCheckpoint(record) !== undefined
          )?.recordId;
          const prepared = latestPreparedCompact(contextRecords, compactBase)?.value;
          const contextCoordinator = new ExecutionContextCoordinator({
            initialBoundary: restoredMessageCount,
            messages,
            resources: resourceInput,
            execution: executionOwner,
            model: modelLifecycle,
            context: modelContext,
            compact: compactCoordinator,
            requests: compactRequests,
            signal: controller.signal,
            window: selectedModel.contextWindowTokens,
            recentRolloutTokens: () => modelContext.rollouts.tokens,
            contextGcMode,
            naturalTurnGc:
              contextGcMode !== 'off' && mode !== 'compact' && internal.inputSource === undefined
                ? previousNaturalTurnGc(contextRecords, selectedModel)
                : undefined,
            gc: contextGc,
            gcBase: {
              activeExecutionId: executionId,
              store,
              sessionId,
              modelId: selectedModel.id,
              contextWindowTokens: selectedModel.contextWindowTokens,
              ...modelConfiguration.contextProjection,
              workspace: logicalWorkspace,
              platform: description.platform
            },
            start: (value) => startCompact(value),
            wait: (value) => compactContext(value),
            preparedId: () => compactLeaf.preparedId(),
            canReclaim: () => compactLeaf.canReclaim(),
            reservePreparation: () => compactLeaf.reservePreparation(),
            publishHistory,
            onGc: () => {
              compactLeaf.rebaseAfterGc();
              modelLifecycle.invalidate();
            },
            activeProcesses: async () => {
              const resources = await host.listSessionResources?.(sessionId).catch(() => undefined);
              return new Set(
                (resources?.processes ?? [])
                  .filter((process) => process.status === 'running')
                  .map((process) => process.processId)
              );
            }
          });
          applyCompactBoundary = (value) => contextCoordinator.setBoundary(value);
          const invalidateCompactUsage = () => {
            contextCoordinator.invalidateNaturalTurnGc();
            modelLifecycle.invalidate();
            requestReasoningEffort = prepareModelConfiguration(selectedModel, reasoningEffort, {
              checkpointAdopted: true
            }).requestReasoningEffort;
          };
          const compactLeaf = createExecutionCompaction({
            recentDialogueLimits: settings.recentDialogueLimits,
            mode,
            sessionId,
            executionId,
            turnId,
            model: selectedModel,
            messages,
            pendingInputs,
            messageSources,
            modelContext,
            resourceInput,
            store,
            history: {
              base: compactBase,
              prepared:
                prepared &&
                !legacyGcAdoptedCut(contextRecords, prepared.cut, restored.summaryReceipts)
                  ? prepared
                  : undefined,
              lastPreparedCut: prepared?.cut
            },
            coordinator: compactCoordinator,
            ensureCompactTailSource: () => sessionRuntime.ensureCompactTailSource(store),
            rollouts: modelContext.rollouts,
            boundary: () => contextCoordinator.boundary,
            updateBoundary: (value) => {
              contextCoordinator.setBoundary(value);
            },
            snapshotTools: () => {
              const resident = new Set(
                mcpRegistry.projectDirect(baseTools()).map(({ name }) => name)
              );
              const paired = pairedMcpToolNames(messages);
              return projectTools(
                toolCatalog.tools.filter(({ name }) => resident.has(name) || paired.has(name))
              );
            },
            projectRequest: (history, tools, worldEntries) => ({
              messages: projectSessionRequestMessages(
                history,
                worldEntries.filter(
                  ({ kind, discovery }) => kind !== 'provided-context' && !discovery
                ),
                selectedModel.inputCapabilities.includes('IMAGE'),
                tools.some((tool) => tool.name === 'run_code'),
                permissionPolicy.mode === 'auto',
                tools,
                mediaEnabled(selectedModel, 'video_read'),
                []
              ),
              tools: projectSessionRequestTools(selectedModel, tools, residentRequestTools())
            }),
            usage: () => modelLifecycle.usage,
            effort: () => requestReasoningEffort ?? reasoningEffort,
            environment: () => executionEnvironment,
            // Compose the ordinary prompt for prefix reuse; Compact adds its own control message.
            compose: (tools) =>
              operation((call) =>
                coreExtensions.composeModelSystem(promptComposition(tools, 'run'), call)
              ),
            generate: (snapshot, compactionId, signal) =>
              generateExecutionCompaction({
                snapshot,
                createOperation: () => createCompactionOperation(compactionId, signal),
                withTurn: (run) =>
                  executionOwner.withCompactTurn(
                    selectedAdapter!,
                    run,
                    recordModelProgress('COMPACTION')
                  ),
                generateExtension: generateCompactExtension,
                transformRequest: (request) =>
                  transformModelRequest(request, undefined, selectedModel.id, 'compact'),
                stream: streamModel,
                observeUsage: (usage) =>
                  emit({ type: 'usage.updated', purpose: 'compact', ...publicModelUsage(usage) }),
                onAttemptDiagnostic: recordModelAttempt('COMPACTION')
              }),
            retainedResources: async () =>
              retainedSessionResourcesSnapshot(await loadRetainedSessionResources()),
            withProjection: withRecordProjection,
            pendingDiscoveryNames: (message) => sessionRuntime.pendingMcpDiscoveryNames(message),
            recordCommit: (recordId) =>
              inputs.recordCompactCommit({ changed: true, recordId, executionId }),
            invalidateContext: (error) => executionOwner.invalidateContext(error),
            invalidateUsage: invalidateCompactUsage,
            emit
          });
          ({ start: startCompact, wait: compactContext } = createExecutionCompactionFlight({
            coordinator: compactCoordinator,
            executionId,
            manualId: manualCompactionId,
            mode,
            executionSignal: controller.signal,
            compactSignal,
            currentManual: () => Boolean(inputs.currentCompact()),
            compact: compactLeaf.run,
            preparedId: compactLeaf.preparedId,
            perform: performCompact,
            emit
          }));
          compactRequests.bind((input) =>
            compactCoordinator.pending && !compactCoordinator.speculative
              ? startCompact({
                  ...(input.prompt === undefined ? {} : { focus: input.prompt }),
                  async: input.async === true,
                  manual: true
                })
              : undefined
          );
          if (mode === 'compact') {
            startCompact({ focus: compactFocus });
            compactRequests.drain((input) =>
              startCompact({
                ...(input.prompt === undefined ? {} : { focus: input.prompt }),
                async: input.async === true,
                manual: true
              })
            );
            await compactCoordinator.checkpoint(true);
            compactRequests.seal();
            compactRequests.drain((input) =>
              startCompact({
                ...(input.prompt === undefined ? {} : { focus: input.prompt }),
                async: input.async === true,
                manual: true
              })
            );
            await compactCoordinator.checkpoint(true);
            return;
          }
          const preparedAcknowledgements = new WeakMap<
            ModelRequest['messages'],
            {
              request?: () => Promise<void>;
              skills?: () => Promise<void>;
              discovery?: () => Promise<void>;
            }
          >();
          // A rebuilt candidate must not select context on the basis of input removed by a request hook.
          const excludedContextInputs = new Set<string>();
          // Until a provider accepts an outputs-only batch, neither input nor maintenance can replace its prefix.
          let outputsOnly = false;
          let discoveryBoundary = 0;
          const prepareRound = createExecutionRoundPreparer<
            {
              candidateRequest: ModelRequest;
              request: ModelRequest;
              toolScope: RoundToolScope;
              discoveryRevision: number;
              acceptRequestContext: ExtensionRequestContext['accept'];
              acknowledgeRequestContext: (() => Promise<void>) | undefined;
              acknowledgeSkillContext: (() => Promise<void>) | undefined;
              acknowledgeDiscovery: (() => Promise<void>) | undefined;
            },
            PreparedExecutionRound<RoundToolScope>
          >({
            prepareInputs: (includeSessionContext) =>
              outputsOnly
                ? Promise.resolve()
                : contextCoordinator.prepareInputs({
                    includeSessionContext,
                    appendMailbox: appendMailboxMessages,
                    appendSessionContext: async () => {
                      await appendExtensionContext(
                        coreExtensions.services.resolve(SESSION_CONTEXT_PROVIDER)
                      );
                    },
                    refreshTools: () => {
                      updateMcpRegistry();
                      if (discoveryRevision !== sessionRuntime.mcpDiscoveryRevision)
                        restoreMcpDiscovery();
                      else toolCatalog.refresh();
                    },
                    updateEnvironment: () => {
                      executionEnvironment = {
                        ...currentEnvironment,
                        ...currentLocalTimeContext()
                      };
                    }
                  }),
            buildCandidate: async () => {
              // Keep the accepted discovery prefix across chained output submissions. New
              // receipts remain in the journal for the next ordinary projection.
              if (!outputsOnly) discoveryBoundary = messages.length;
              // A previous cell can finish after admission. Validate new Skill loads only
              // when the request can carry and acknowledge them.
              const skillLoads = outputsOnly
                ? new Map<string, string>()
                : sessionRuntime.pendingSkillContext();
              const withdrawn = new Map<string, string>();
              for (const [key, content] of skillLoads) {
                if (skillSources.has(key)) continue;
                withdrawn.set(key, content);
                skillLoads.delete(key);
              }
              if (withdrawn.size)
                await modelContext.commitWorldState(modelContext.worldState, withdrawn);
              const capturedDiscoveryRevision = discoveryRevision;
              const provider = coreExtensions.services.resolve(SESSION_CONTEXT_PROVIDER);
              const candidate = await prepareExecutionRoundRequest({
                messages: outputsOnly
                  ? messages.filter(
                      (message, index) => index < discoveryBoundary || !message.mcpDiscovery
                    )
                  : messages,
                outputsOnly,
                skillLoads,
                skillBindings: skillSources,
                ...(!outputsOnly && provider?.requestContext
                  ? {
                      requestContext: async () =>
                        provider.requestContext!({
                          signal: controller.signal,
                          contextGeneration: modelContext.worldState.generation,
                          clientMessageIds: messages.flatMap((message) => {
                            const id = message.metadata?.clientMessageId;
                            return message.role === 'user' &&
                              id !== undefined &&
                              !excludedContextInputs.has(id)
                              ? [id]
                              : [];
                          })
                        })
                    }
                  : {}),
                model: selectedModel,
                requestBase: {
                  promptCacheKey: sessionId,
                  reasoningEffort,
                  ...(requestReasoningEffort === undefined ? {} : { requestReasoningEffort }),
                  ...(modelInputImages?.length ? { images: modelInputImages } : {}),
                  onAttemptDiagnostic: recordModelAttempt('EXECUTION')
                },
                residentTools: residentRequestTools,
                autoPermission: permissionPolicy.mode === 'auto',
                signal: controller.signal,
                capture: () => captureRoundToolScope(outputsOnly),
                bind: (scope) => sources.bind(scope),
                world: () => modelContext.worldState,
                commitWorld: modelContext.commitWorldState,
                preparing: (next, baseLength) => {
                  preparingRequestMessages = next;
                  preparingRequestBaseLength = baseLength;
                },
                transform: (candidate, bindings) => transformModelRequest(candidate, bindings)
              });
              return { ...candidate, discoveryRevision: capturedDiscoveryRevision };
            },
            adoptLateInput: async () => {
              if (outputsOnly) return false;
              const lateCoreChange =
                inputs.hasBoundaryCompactPending && (await appendMailboxMessages());
              const lateBlocking = compactRequests.drain((input) =>
                startCompact({
                  ...(input.prompt === undefined ? {} : { focus: input.prompt }),
                  async: input.async === true,
                  manual: true
                })
              );
              const lateAdopted = lateBlocking && (await compactCoordinator.checkpoint(true));
              return Boolean(lateCoreChange || lateAdopted);
            },
            prepareResources: async ({
              candidateRequest,
              request,
              toolScope,
              discoveryRevision: capturedDiscoveryRevision,
              acceptRequestContext,
              acknowledgeRequestContext,
              acknowledgeSkillContext,
              acknowledgeDiscovery
            }) => {
              if (!outputsOnly && capturedDiscoveryRevision !== sessionRuntime.mcpDiscoveryRevision)
                return { retry: true as const };
              resourceInput.observe(candidateRequest.messages);
              if (
                !outputsOnly &&
                (await contextCoordinator.prepareRequest(
                  { request, toolScope },
                  request.messages,
                  modelLifecycle.usage,
                  (hardOnly) =>
                    resourceInput.gcCandidate(request, candidateRequest.images, hardOnly)
                ))
              )
                return { retry: true as const };
              const prepared = await resourceInput.prepare(
                request,
                candidateRequest.images,
                candidateRequest.messages
              );
              controller.signal.throwIfAborted();
              if (!outputsOnly && capturedDiscoveryRevision !== sessionRuntime.mcpDiscoveryRevision)
                return { retry: true as const };
              if (
                acceptRequestContext?.((id) => {
                  if (
                    prepared.messages.some(
                      (message) =>
                        message.role === 'user' && message.metadata?.clientMessageId === id
                    )
                  )
                    return true;
                  excludedContextInputs.add(id);
                  return false;
                }) === false
              )
                return { retry: true as const };
              excludedContextInputs.clear();
              if (acknowledgeRequestContext || acknowledgeSkillContext || acknowledgeDiscovery)
                preparedAcknowledgements.set(prepared.messages, {
                  ...(acknowledgeRequestContext && { request: acknowledgeRequestContext }),
                  ...(acknowledgeSkillContext && { skills: acknowledgeSkillContext }),
                  ...(acknowledgeDiscovery && { discovery: acknowledgeDiscovery })
                });
              return { round: { request: prepared, toolScope } };
            }
          });
          const completed = await executionOwner.runMainLoop({
            mode,
            sourceType: sessionSource.type,
            permissionStop: () => permissionPolicy.stop,
            signal: controller.signal,
            model: selectedModel,
            messages,
            toolImages: currentExecutionToolImages,
            publish: (event, completedMessage) =>
              completedMessage === undefined
                ? emit(event)
                : executionOwner.emit(event, {
                    ...eventPorts,
                    persist: (full, persistent) => persistEvent(full, persistent, completedMessage)
                  }),
            appendContext: (message, projected) =>
              withRecordProjection(async () => {
                const stored = await store.append(sessionId, {
                  type: 'model.context',
                  payload: message,
                  executionId,
                  turnId
                });
                restored.workHistory.observe(stored);
                messageSources.set(projected ?? message, stored);
              }),
            prepareRound,
            runTools: executeRoundTools,
            ...(mode === 'run' && process.env.MAR_AGENT_EARLY_EXEC !== '0'
              ? {
                  openToolRound: (scope) =>
                    createStreamingToolRound(scope, async (call) => {
                      await withRecordProjection(() =>
                        store.append(sessionId, {
                          type: 'tool.early_admitted',
                          payload: { callId: call.callId },
                          executionId,
                          turnId
                        })
                      );
                    })
                }
              : {}),
            startModel: async function* (request) {
              let contextAcknowledgementFailed = false;
              yield* modelLifecycle.start(request, async () => {
                const acknowledgements = preparedAcknowledgements.get(request.messages);
                if (acknowledgements) {
                  for (const [acknowledge, code] of [
                    [acknowledgements.request, 'MAR_AGENT_REQUEST_CONTEXT_ACK_PERSIST_FAILED'],
                    [acknowledgements.skills, 'MAR_AGENT_SKILL_CONTEXT_ACK_PERSIST_FAILED'],
                    [acknowledgements.discovery, 'MAR_AGENT_MCP_DISCOVERY_ACK_PERSIST_FAILED']
                  ] as const) {
                    if (!acknowledge) continue;
                    try {
                      await acknowledge();
                    } catch {
                      contextAcknowledgementFailed = true;
                      coreExtensions.diagnose({ code, sessionId });
                    }
                  }
                }
                await sessionRuntime.acknowledgeMcpDiscovery(request.messages, (receipts) =>
                  store.append(sessionId, {
                    type: MCP_DISCOVERY_DELIVERED,
                    payload: { receipts },
                    executionId,
                    turnId
                  })
                );
              });
              // A failed sidecar commit may change the next projection. Invalidate after the
              // adapter finishes the stream and publishes its new continuation baseline.
              if (contextAcknowledgementFailed) selected.resetContinuation?.();
            },
            recoverySignal: () => controller.signal,
            compactContext: () => compactContext({ overflowRecovery: true }),
            afterModel: async (runningTools, closedPrefixLength, request, locked) => {
              outputsOnly = !!locked;
              media.startBatch(outputsOnly ? request : undefined);
              await modelLifecycle.afterModel(closedPrefixLength, request);
              if (runningTools && !outputsOnly) contextCoordinator.prepareDuringTools();
            },
            observeContextTokens: (tokens) => modelLifecycle.observeTokens(tokens),
            observeUsage: (usage) => modelLifecycle.observeUsage(usage),
            closeRollout: () =>
              withRecordProjection(() => modelContext.closeRollout(controller.signal)),
            checkpoint: (latestUsage, thoughtCallIds) =>
              contextCoordinator.checkpoint(latestUsage, thoughtCallIds),
            mailbox: {
              hasPending: () => inputs.hasBoundaryPending && !inputs.executing,
              append: appendMailboxMessages,
              close: () => executionOwner.closeSteerAdmission()
            }
          });
          compactRequests.seal();
          compactRequests.drain((input) =>
            startCompact({
              ...(input.prompt === undefined ? {} : { focus: input.prompt }),
              async: input.async === true,
              manual: true
            })
          );
          if (compactCoordinator.speculative) {
            // Do not hold a completed run open to wait for a speculative model request.
            await compactCoordinator.close(
              new AgentError('MAR_AGENT_CANCELLED', 'Execution finished below the Compact gate.')
            );
          } else
            await compactCoordinator.checkpoint(true).catch(() => {
              controller.signal.throwIfAborted();
              executionOwner.assertContextValid();
            });
          finalAnswer = completed.finalAnswer;
        };
        return {
          run: runPreparedExecution,
          performManualCompact: (run) =>
            performCompact({ focus: input.prompt }, async (effective, call) => {
              await run(effective.focus, call.signal);
              return { changed: true, executionId };
            }),
          finalAnswer: () => finalAnswer,
          permissionStop: () => permissionPolicy.stop
        };
      },
      beforeFailure: async (error) => {
        executionOwner.stopSteer();
        await sessionRuntime.joinRecordProjection();
        await compactCoordinator.close(error).catch(() => undefined);
        executionOwner.retireCompactRequests(
          new AgentError('MAR_AGENT_CANCELLED', 'Execution ended.')
        );
      },
      diagnostic: (error) => modelAttemptFailureDiagnostic(error, exhaustedModelAttempt),
      emit,
      endParent: () => {},
      finalize: (failed) =>
        executionOwner.finish({
          failed,
          reason:
            controller.signal.reason ?? new AgentError('MAR_AGENT_CANCELLED', 'Execution ended.'),
          releaseImageBytes: () => releaseImageBytes?.(),
          revokeBindings: () => {
            executionOwner.revokeViews(new AgentError('MAR_AGENT_CANCELLED', 'Execution ended.'));
          },
          closeToolSources: () => {
            executionToolSources?.close();
            executionOwner.detachToolSources();
          },
          detachAbort: () => internal.signal?.removeEventListener('abort', abortSource),
          endParent: () => {},
          deactivate: () => {
            sessionRuntime.unbindExecutionContext(executionContext);
            sessionRuntime.deactivateExecution(executionOwner);
            sessionRuntime.sessionBackend?.kick();
          }
        }),
      settle: (status) => {
        inputs.settleExecution(executionId, status);
        sessionRuntime.unregisterExecution(executionOwner);
      }
    });
    return executionOwner.handle(eventPorts);
  };
  return execution;
}

function modelAttemptFailureDiagnostic(
  error: unknown,
  exhaustedAttempts: number | undefined
): { code: string; message: string } {
  const diagnostic = describeAgentError(error, 'MAR_AGENT_EXECUTION_FAILED');
  // Watchdog failures carry their own request snapshot, independent of diagnostic
  // delivery and any concurrent background compaction.
  const observed =
    error instanceof AgentError && error.code === 'MAR_AGENT_MODEL_TIMEOUT'
      ? error.details?.modelAttempts
      : undefined;
  const attempts = typeof observed === 'number' ? observed : exhaustedAttempts;
  if (attempts === undefined || attempts <= 1) return diagnostic;
  const prefix = `Model request failed after ${attempts} attempts (${attempts - 1} ${attempts === 2 ? 'retry' : 'retries'}). `;
  const availableCharacters = Math.max(0, 1_000 - [...prefix].length);
  return {
    code: diagnostic.code,
    message: `${prefix}${[...diagnostic.message].slice(0, availableCharacters).join('')}`
  };
}

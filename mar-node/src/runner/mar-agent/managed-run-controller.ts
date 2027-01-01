import { workbenchDebugSkill } from './workbench-debug-skill.js';
import {
  marAgentEnvelopeInput,
  matchesSteerConfiguration,
  resolveMarAgentExecutionInput,
  type MarAgentExecutionInput
} from './execution-input.js';
export { resolveRunModels } from './execution-input.js';
import type { ResolvedMcpServer } from '../../mcp/model.js';
import type { RunnerExecutionStatus } from '../contracts.js';
import { NODE_MCP, NODE_COMPUTER_WAIT_TOOL_NAME } from '../../mcp/naming.js';
import { computerUseHostSkill } from './computer-use-skill.js';
import { workspacePackages } from './runtime-packages.js';
import { marctlExecutionEnvironment, marctlHostSkill } from './marctl-skill.js';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { nodeLog } from '../../operational.js';
import {
  createAgent,
  generateSessionTitle,
  type ExecutionResult,
  type ToolApprovalRequest,
  type ToolApprovalDecision,
  type AgentEvent,
  type AgentRun,
  type AgentSession,
  type RunInput
} from '@myagentroam/agent';
import type { LocalAgentExecutionMcpBinding } from '@myagentroam/agent/host';
import type { SessionStore } from '@myagentroam/agent/session-store';
import {
  marAgentReasoningEffortSchema,
  projectModelQuotes,
  type MarAgentRuntimeModelConfiguration,
  type NodeEnvelope,
  type PreparedConnector
} from '@myagentroam/protocol';
import type { RunnerCommandDescriptor, RunnerCommandState } from '@myagentroam/protocol';
import type { NodeAgentSession } from '../../session/contracts.js';
import type { NodeAgentRun } from '../../runtime-model.js';
import { boundedConversationItemId } from '../normalization.js';
import { MarAgentRunner } from '../mar-agent-runner.js';
import { parseSecretEnvironment } from '../../mcp/secret-environment.js';
import {
  CONNECTOR_EXECUTION_RESOURCES,
  type ConnectorExecutionResourceCarrier,
  type RunnerCommandContext
} from '../contracts.js';
import { ExecutionMcpClient } from './delivery-event.js';
import { MarAgentMcpClientCache } from '@myagentroam/agent/host/mcp';
import {
  marInputTime,
  MarAgentConversationNormalizer,
  normalizeMarAgentUsage,
  type MarAgentGeneratedImageArtifact
} from './conversation-normalizer.js';
import {
  observeMarAgentCompactEvent,
  startMarAgentTitleObservation,
  type MarAgentStatusRecorder
} from './system-status-events.js';
import { parseRunnerImageAttachments } from '../../session/attachments.js';
import { runnerErrorProjection } from '../runner-error.js';
import {
  MarAgentRuntimeModelFactory,
  sdkModelConfigurations,
  type MarAgentRuntimeModel
} from './runtime-model-factory.js';
import { createWebToolsExtensions } from './web-tools-extensions.js';
import { createBrowserUseExtensions } from './browser-use-extensions.js';
import { openBrowserCliScope } from '../../browser/browser-cli-scope.js';
import { combineExecutionExtensions } from './execution-extensions.js';
import { webSessionScope, type WebFetchHandler } from '../../service/web-fetch-contracts.js';
import {
  MarAgentSessionRuntimeRegistry,
  type MarAgentRuntimeUse
} from './session-runtime-registry.js';
import { isExecutionScopedMcp, type MarAgentSessionRuntime } from './session-runtime.js';
import type { ComputerUseExecutionBinding, ComputerUseExecutionProvider } from './computer-use.js';
import { connectorBindingsForScene } from '../../connectors/version-reference.js';
import { ConnectorExecutionLoader } from '../../connectors/execution-loader.js';
import type { LoadedConnectorExecution } from '../../connectors/execution-loader.js';
import type { ConnectorVersionReference } from '../../connectors/sync.js';
import { marAgentGeneratedImagesDirectory } from './generated-images.js';

interface TitleUsageRecorder {
  readonly record: (payload: unknown) => void;
  readonly release: () => void;
}

interface MarAgentRunHost {
  operator?: import('../../service/workbench-operator.js').WorkbenchOperatorControl;
  createApproval?(input: {
    runId: string;
    approvalId: string;
    payload: unknown;
    expiresAt: number;
  }): unknown;
  publishApproval?(input: {
    runId: string;
    approvalId: string;
    payload: unknown;
    expiresAt: number;
  }): void;
  isExecutionActive(runId: string): boolean;
  executionAccepted(runId: string): void;
  adopt(input: {
    runId: string;
    sessionId: string;
    runner: 'mar-agent';
    cwd: string;
    externalSessionId?: string;
  }): void;
  promote(sessionId: string, nativeSessionId: string): void;
  customTitle?(sessionId: string): string | null | undefined;
  syncTitle(nativeSessionId: string, cwd: string): Promise<boolean>;
  captureTitleUsage?(runId: string): TitleUsageRecorder | undefined;
  emit(
    runId: string,
    eventType: string,
    payload: unknown,
    status?: RunnerExecutionStatus,
    uncommittedClientMessageId?: string
  ): void;
  recordExecutionModel?(sessionId: string, modelId: string, upstreamModelId: string): void;
  settleSdkInitialInput?(
    executionId: string,
    outcome: 'committed' | 'handled' | 'unconfirmed',
    rewindBefore?: string,
    receivedAt?: number
  ): void;
  emitItem(
    runId: string,
    item: {
      itemId: string;
      startedAt?: number;
      sourceExecutionId?: string;
      kind:
        | 'user_message'
        | 'assistant_message'
        | 'command_execution'
        | 'file_change'
        | 'tool_call'
        | 'plan'
        | 'context_compaction'
        | 'reasoning'
        | 'user_input_request'
        | 'error';
      status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED';
      payload: Record<string, unknown>;
      permissionStop?: NonNullable<ExecutionResult['permissionStop']>;
      merge?: boolean;
    }
  ): void;
  refreshContext?(runId: string, options: { republish: boolean }): void;
  run(runId: string): NodeAgentRun | undefined;
  commandState(sessionId: string, commandId: string): RunnerCommandState | undefined;
  setCommandState(sessionId: string, state: RunnerCommandState): void;
  clearCommandState(sessionId: string, commandId: string): void;
  commandStates(sessionId: string): readonly RunnerCommandState[];
  webSearch(
    input: { query: string; maxResults: number },
    signal: AbortSignal
  ): Promise<import('@myagentroam/agent').ToolExecutionResult>;
  webFetch?: WebFetchHandler;
  browserUse?: (
    runId: string,
    cliScope: string,
    signal: AbortSignal
  ) => Promise<Parameters<typeof createBrowserUseExtensions>[0]['execute'] | undefined>;
  registerGeneratedImages?(
    runId: string,
    sessionId: string,
    images: readonly MarAgentGeneratedImageArtifact[]
  ): readonly Record<string, unknown>[];
  recordSystemStatus?: MarAgentStatusRecorder;
}

interface PendingQuestion {
  readonly runId: string;
  readonly settle: (
    status: 'COMPLETED' | 'CANCELLED' | 'FAILED',
    answers?: Record<string, unknown>
  ) => void;
}

interface MarAgentManagedRunControllerOptions {
  readonly resourceIdleTtlMs?: number;
  readonly retainEnvironment?: (environment: Readonly<Record<string, string>>) => () => void;
  readonly createAgent?: typeof createAgent;
  readonly openSessionStore?: () => Promise<SessionStore>;
  readonly modelFactory?: Pick<MarAgentRuntimeModelFactory, 'create'>;
  readonly computerUse?: ComputerUseExecutionProvider;
  readonly connectorLoader?: ConnectorExecutionLoader;
  readonly generateTitle?: typeof generateSessionTitle;
  readonly publishModelResource?: import('./session-runtime.js').NodeModelResourcePublisher;
  readonly attachOrchestrationContext?: import('./session-runtime.js').MarAgentRuntimeResources['attachOrchestrationContext'];
}

type ManagedSteer = (
  input: import('../contracts.js').RunnerSteerInput
) => Promise<import('../contracts.js').RunnerSteerResult>;

/** Owns workspace SDK bindings and the shared Store; the runtime registry owns each Agent. */
export class MarAgentManagedRunController {
  readonly #mcpClients = new MarAgentMcpClientCache();
  readonly #runs = new Map<
    string,
    { session: AgentSession; handle: AgentRun; releaseRuntime: () => void }
  >();
  readonly #executions = new Map<
    string,
    {
      cancel(): void;
      settled: Promise<void>;
      steer: Promise<ManagedSteer | undefined>;
    }
  >();
  readonly #runtimes: MarAgentSessionRuntimeRegistry;
  readonly #questions = new Map<string, PendingQuestion>();
  readonly #approvals = new Map<
    string,
    {
      readonly runId: string;
      readonly resolve: (decision: ToolApprovalDecision) => void;
      readonly cleanup: () => void;
    }
  >();
  readonly #normalizers = new Map<string, MarAgentConversationNormalizer>();
  readonly #compactStarts = new Map<string, number>();
  readonly #computerUse: ComputerUseExecutionProvider | undefined;
  readonly #connectorLoader: ConnectorExecutionLoader | undefined;
  readonly #generateTitle: typeof generateSessionTitle;
  #sessionStore: Promise<SessionStore> | undefined;
  #disposePromise?: Promise<void>;
  #disposed = false;
  constructor(
    private readonly runner: MarAgentRunner,
    private readonly host: MarAgentRunHost,
    options: MarAgentManagedRunControllerOptions = {}
  ) {
    const createRuntimeAgent = options.createAgent ?? createAgent;
    const openSessionStore = options.openSessionStore;
    this.#runtimes = new MarAgentSessionRuntimeRegistry(
      {
        mcpClients: this.#mcpClients,
        resourceIdleTtlMs: options.resourceIdleTtlMs ?? 10 * 60_000,
        ...(options.retainEnvironment === undefined
          ? {}
          : { retainEnvironment: options.retainEnvironment }),
        createAgent:
          openSessionStore === undefined
            ? createRuntimeAgent
            : async (input) =>
                createRuntimeAgent({ ...input, sessionStore: await this.#store(openSessionStore) }),
        modelFactory:
          options.modelFactory ??
          new MarAgentRuntimeModelFactory({
            resolve: async () => {
              throw new Error('MAR_AGENT_RUNTIME_CREDENTIALS_UNSUPPORTED');
            }
          }),
        customTitle: (sessionId) => this.host.customTitle?.(sessionId) ?? undefined,
        ...(options.attachOrchestrationContext === undefined
          ? {}
          : {
              attachOrchestrationContext: options.attachOrchestrationContext
            }),
        modelUsage: (runId, usage) =>
          this.host.emit(runId, 'run.usage', normalizeMarAgentUsage(usage)),
        publishModelResource: options.publishModelResource!,
        question: (runId, request, signal) => this.requestQuestion(runId, request, signal),
        ...(this.host.createApproval && this.host.publishApproval
          ? {
              approval: (runId: string, request: ToolApprovalRequest, signal: AbortSignal) =>
                this.requestApproval(runId, request, signal)
            }
          : {})
      },
      (sessionId, nativeId) => this.host.promote(sessionId, nativeId),
      async (sessionId) => {
        await this.#computerUse?.releaseSession(sessionId);
      }
    );
    this.#computerUse = options.computerUse;
    this.#connectorLoader = options.connectorLoader;
    this.#generateTitle = options.generateTitle ?? generateSessionTitle;
  }

  #store(open: () => Promise<SessionStore>): Promise<SessionStore> {
    // Session idle eviction must not reset storage recovery for the whole workspace domain.
    return (this.#sessionStore ??= open().catch((error) => {
      this.#sessionStore = undefined;
      throw error;
    }));
  }

  dispose(): Promise<void> {
    if (this.#disposePromise !== undefined) return this.#disposePromise;
    this.#disposed = true;
    this.#disposePromise = Promise.resolve().then(async () => {
      for (const execution of this.#executions.values()) execution.cancel();
      const results = await Promise.allSettled([
        this.#runtimes.dispose(),
        ...[...this.#executions.values()].map((execution) => execution.settled)
      ]);
      for (const runId of this.#runs.keys()) this.closeRun(runId);
      results.push(...(await Promise.allSettled([this.#mcpClients.close()])));
      // All borrowing Agents have settled before the Store can be closed.
      const store = this.#sessionStore;
      this.#sessionStore = undefined;
      results.push(
        ...(await Promise.allSettled([
          this.#computerUse?.dispose(),
          store?.then((value) => value.close())
        ]))
      );
      const failure = results.find((result) => result.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
    });
    return this.#disposePromise;
  }

  releaseSession(sessionId: string): Promise<void> {
    return this.#runtimes.releaseSession(sessionId);
  }

  closeRun(runId: string): void {
    const binding = this.#runs.get(runId);
    if (!binding) return;
    this.#runs.delete(runId);
    try {
      binding.handle.close();
    } finally {
      binding.releaseRuntime();
    }
  }

  #executionTarget(executionId: string, use: MarAgentRuntimeUse): AgentSession | AgentRun {
    const { session } = use.runtime;
    const run = this.host.run(executionId);
    if (run === undefined || run.completedAt !== null || run.status === 'CANCELLING')
      return session;
    const binding = this.#runs.get(run.id);
    if (binding?.session === session) return binding.handle;
    if (binding !== undefined) this.closeRun(run.id);
    const handle = session.openRun();
    this.#runs.set(run.id, { session, handle, releaseRuntime: use.retainForRun() });
    return handle;
  }

  async executeCommand(
    session: NodeAgentSession,
    command: RunnerCommandDescriptor,
    _input: string,
    context: RunnerCommandContext
  ): Promise<unknown> {
    if (command.id === 'plan') {
      const current = this.host.commandState(session.id, 'plan');
      if (current?.active) this.host.clearCommandState(session.id, 'plan');
      else
        this.host.setCommandState(session.id, {
          commandId: 'plan',
          active: true,
          label: 'Plan Mode',
          detail: 'Subsequent messages run in read-only Plan Mode.',
          closable: true,
          closeInput: '/plan',
          continuation: { label: 'Implement', prompt: 'Implement the plan above.' }
        });
      return { command: command.id, states: this.host.commandStates(session.id) };
    }
    if (command.id !== 'compact') throw new Error('RUNNER_COMMAND_UNAVAILABLE');
    if (session.externalSessionId === null || session.nativeControl !== 'MAR_MANAGED')
      throw new Error('RUNNER_COMMAND_UNAVAILABLE');
    const execution = context.executionContext;
    const resolved = resolveMarAgentExecutionInput(
      execution?.runner === 'mar-agent'
        ? (execution.runnerInput as MarAgentExecutionInput | undefined)
        : undefined,
      session.modelId ?? ''
    );
    if (resolved === undefined) throw new Error('RUNNER_COMMAND_UNAVAILABLE');
    const runId = randomUUID();
    void this.run({
      runId,
      sessionId: session.id,
      // The no-argument command is not a custom SDK compaction focus.
      input: '',
      cwd: session.cwd,
      ...resolved,
      effort: session.effort ?? '',
      mode: command.id,
      secretEnvironment: context.secretEnvironment,
      externalSessionId: session.externalSessionId,
      mcpServers: this.#resolveMcpServers(context.mcpInstallations, context.secretEnvironment),
      images: [],
      ...(context.initiatedByUserId === undefined
        ? {}
        : { initiatedByUserId: context.initiatedByUserId })
    });
    return {
      command: command.id,
      run: this.host.run(runId),
      states: this.host.commandStates(session.id)
    };
  }

  async steer(
    input: import('../contracts.js').RunnerSteerInput
  ): Promise<import('../contracts.js').RunnerSteerResult> {
    const target = await this.#executions.get(input.expectedExecutionId)?.steer;
    return target?.(input) ?? { status: 'notAccepted' };
  }

  start(envelope: NodeEnvelope): void {
    const payload = envelope.payload as Record<string, unknown>;
    const connectorReferences =
      (payload as typeof payload & ConnectorExecutionResourceCarrier)[CONNECTOR_EXECUTION_RESOURCES]
        ?.references ?? [];
    const releaseConnectorReferences = () =>
      Promise.allSettled(connectorReferences.map((reference) => reference.release()));
    if (
      payload.runner !== 'mar-agent' ||
      typeof payload.runId !== 'string' ||
      typeof payload.sessionId !== 'string' ||
      typeof payload.input !== 'string' ||
      typeof payload.cwd !== 'string' ||
      typeof payload.model !== 'string' ||
      this.host.isExecutionActive(payload.runId)
    ) {
      void releaseConnectorReferences();
      return;
    }
    const resolved = resolveMarAgentExecutionInput(marAgentEnvelopeInput(payload), payload.model);
    if (resolved === undefined) {
      void releaseConnectorReferences();
      this.host.emit(
        payload.runId,
        'run.rejected',
        { code: 'MAR_AGENT_MODEL_CONFIG_INVALID' },
        'FAILED'
      );
      return;
    }
    let mcpServers: readonly import('../../mcp/model.js').ResolvedMcpServer[];
    let images: ReturnType<typeof parseRunnerImageAttachments>;
    let secretEnvironment: Readonly<Record<string, string>>;
    try {
      secretEnvironment = parseSecretEnvironment(payload.secretEnvironment);
      mcpServers = this.#resolveMcpServers(
        payload.mcpInstallations,
        {
          ...secretEnvironment,
          MAR_USERNAME: secretEnvironment['MAR_USERNAME'] ?? ''
        },
        payload.executionMcpServers as readonly ResolvedMcpServer[] | undefined
      );
      images = parseRunnerImageAttachments(payload.attachments);
    } catch {
      void releaseConnectorReferences();
      this.host.emit(
        payload.runId,
        'run.rejected',
        { code: 'MAR_AGENT_MCP_CONFIG_INVALID' },
        'FAILED'
      );
      return;
    }
    const mode = payload.collaborationMode === 'plan' ? 'plan' : 'run';
    void this.run({
      runId: payload.runId,
      sessionId: payload.sessionId,
      input: payload.input,
      secretEnvironment,
      cwd: payload.cwd,
      ...resolved,
      effort: typeof payload.effort === 'string' ? payload.effort : '',
      ...(payload.access === undefined ? {} : { access: payload.access }),
      mode,
      connectorReferences,
      mcpServers,
      images: images.map((image) => ({
        name: image.name,
        mimeType: image.mime,
        dataBase64: image.dataBase64
      })),
      ...(typeof payload.clientMessageId === 'string'
        ? { clientMessageId: payload.clientMessageId }
        : {}),
      ...(typeof payload.externalSessionId === 'string'
        ? { externalSessionId: payload.externalSessionId }
        : {}),
      intelligentUi: payload.intelligentUi,
      ...(typeof payload.personalInstructions === 'string'
        ? { personalInstructions: payload.personalInstructions }
        : {}),
      computerUseEnabled: payload.computerUse === true
    });
  }

  cancel(runId: string, intent: 'CANCEL' | 'INTERRUPT'): boolean {
    const execution = this.#executions.get(runId);
    if (!execution) return false;
    execution.cancel();
    this.host.emit(runId, 'run.cancelling', { intent });
    return true;
  }
  respondUserInput(runId: string, requestId: string, answers: Record<string, unknown>): boolean {
    const pending = this.#questions.get(requestId);
    if (!pending || pending.runId !== runId) return false;
    pending.settle(
      'COMPLETED',
      Object.fromEntries(
        Object.entries(answers).map(([id, answer]) => [
          id,
          Array.isArray(answer) && answer.length === 1 ? answer[0] : answer
        ])
      )
    );
    return true;
  }

  private async run(input: {
    runId: string;
    sessionId: string;
    input: string;
    cwd: string;
    model: MarAgentRuntimeModelConfiguration;
    models: MarAgentRuntimeModelConfiguration[];
    compact?: unknown;
    runtimeScopeId?: string;
    searchBackendAvailable?: boolean;
    effort: string;
    access?: unknown;
    mode: 'run' | 'plan' | 'compact';
    secretEnvironment?: Readonly<Record<string, string>>;
    externalSessionId?: string;
    personalInstructions?: string;
    intelligentUi?: unknown;
    mcpServers: readonly import('../../mcp/model.js').ResolvedMcpServer[];
    images: readonly { name: string; mimeType: string; dataBase64: string }[];
    clientMessageId?: string;
    initiatedByUserId?: number;
    browserUseEnabled?: boolean;
    connectors?: readonly PreparedConnector[];
    connectorReferences?: readonly ConnectorVersionReference[];
    computerUseEnabled?: boolean;
  }) {
    const controller = new AbortController();
    const browserUseLifetime = new AbortController();
    let operator: Awaited<
      ReturnType<import('../../service/workbench-operator.js').WorkbenchOperatorControl['local']>
    >;
    let browserCli: Awaited<ReturnType<typeof openBrowserCliScope>> | undefined;
    const steerTarget = Promise.withResolvers<ManagedSteer | undefined>();
    if (input.mode === 'compact') steerTarget.resolve(undefined);
    let clearPreparation: (() => void) | undefined;
    let cancelExecution: (() => void) | undefined;
    let sdkExecutionId: string | undefined;
    // Own cancellation before any asynchronous preparation, not only after SDK admission.
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const execution = {
      cancel: () => {
        if (controller.signal.aborted) return;
        controller.abort();
        steerTarget.resolve(undefined);
        cancelExecution?.();
      },
      settled,
      steer: steerTarget.promise
    };
    this.#executions.set(input.runId, execution);
    let runtime: MarAgentSessionRuntime | undefined;
    let use: MarAgentRuntimeUse | undefined;
    let terminalEvent:
      | {
          readonly eventType: string;
          readonly payload: unknown;
          readonly status: RunnerExecutionStatus;
        }
      | undefined;
    let executionMcp: ExecutionMcpClient | undefined;
    let executionMcpBinding: LocalAgentExecutionMcpBinding | undefined;
    let computerUseBinding: ComputerUseExecutionBinding | undefined;
    let executionModels: readonly MarAgentRuntimeModel[] = [];
    let connectorExecution: LoadedConnectorExecution | undefined;
    let connectorResourcesTransferred = false;
    let cancelledDuringPreparation = false;
    let cancelledBeforeInput = false;
    try {
      this.host.executionAccepted(input.runId);
      this.host.adopt({
        runId: input.runId,
        sessionId: input.sessionId,
        runner: 'mar-agent',
        cwd: input.cwd,
        ...(input.externalSessionId ? { externalSessionId: input.externalSessionId } : {}),
        ...(input.initiatedByUserId === undefined
          ? {}
          : { initiatedByUserId: input.initiatedByUserId })
      });
      this.host.emit(input.runId, 'run.started', {}, 'STARTING');
      if (this.#disposed) throw new Error('MAR_AGENT_RUN_CONTROLLER_DISPOSED');
      controller.signal.throwIfAborted();
      const run = this.host.run(input.runId);
      const manualDebug =
        run?.initiatedByUserId && run.source !== 'SCHEDULED' && input.mode === 'run';
      if (manualDebug)
        operator = await this.host.operator?.local(
          run.initiatedByUserId,
          run.workspaceId,
          input.sessionId,
          input.runId,
          input.cwd
        );
      const runtimeInput =
        run?.initiatedByUserId === undefined
          ? input
          : {
              ...input,
              mcpAuthorizationScope: JSON.stringify([
                'workspace',
                run.workspaceId,
                run.initiatedByUserId
              ])
            };
      use = await this.#runtimes.acquire(runtimeInput, {
        runId: input.runId,
        sdkExecutionId: () => sdkExecutionId,
        signal: controller.signal,
        cancel: execution.cancel,
        settled
      });
      const runtimeUse = use;
      runtime = runtimeUse.runtime;
      executionModels = runtime.models;
      runtimeUse.assertUsable();
      // Tool preparation belongs to the SDK Execution after the initial input is stored.
      clearPreparation = runtime.host.stageExecutionPreparation(
        runtime.session.id,
        async (sdkSignal) => {
          const marctlSkill = marctlHostSkill(input.secretEnvironment);
          const executionMcpServers = input.mcpServers
            .filter(isExecutionScopedMcp)
            .map((server) => ({ ...server, lifecycle: 'EXECUTION' as const }));
          const sessionId = runtimeUse.runtime.session.id;
          const preparationSignal = AbortSignal.any([controller.signal, sdkSignal]);
          computerUseBinding = await this.#computerUse?.bind({
            runId: input.runId,
            sessionId,
            mode: input.mode,
            enabled: input.computerUseEnabled === true,
            signal: preparationSignal,
            modelSupportsImages: input.model.inputCapabilities.includes('IMAGE')
          });
          preparationSignal.throwIfAborted();
          runtimeUse.assertUsable();
          if (executionMcpServers.length > 0) {
            executionMcp = new ExecutionMcpClient({
              servers: executionMcpServers,
              cwd: input.cwd,
              clientCache: this.#mcpClients,
              connection: { authorizationScope: sessionId }
            });
            await executionMcp.prepare(preparationSignal);
            if (
              executionMcp
                .catalog()
                .tools.some(({ definition }) => definition.name.startsWith('mcp__mar_computer__'))
            )
              throw new Error('MAR_AGENT_MCP_RESERVED_NAMESPACE');
          }
          runtimeUse.assertUsable();
          const nodeTools = computerUseBinding?.tools ?? [];
          const browserCliScope = randomUUID().replaceAll('-', '');
          const browserUse =
            input.mode === 'run' && input.browserUseEnabled === true
              ? await this.host.browserUse?.(
                  input.runId,
                  browserCliScope,
                  AbortSignal.any([controller.signal, browserUseLifetime.signal])
                )
              : undefined;
          runtimeUse.assertUsable();
          // A missing temporary CLI scope must not prevent unrelated work.
          if (input.mode === 'run')
            browserCli = await openBrowserCliScope(browserCliScope).catch(() => undefined);
          runtimeUse.assertUsable();
          // Pin the current release per execution, not per retained Session. Include these
          // paths as additions so a login profile can still provide its own tools.
          const packages = await workspacePackages(runtimeUse.runtime.commandEnvironment);
          runtimeUse.assertUsable();
          const commandPath = packages['PATH'];
          const browserExtensions =
            browserCli &&
            createBrowserUseExtensions({
              runId: input.runId,
              cliScope: browserCliScope,
              commandPath,
              nodePath: packages['NODE_PATH'] ?? runtimeUse.runtime.commandEnvironment['NODE_PATH'],
              ...(browserUse ? { execute: browserUse } : {})
            });
          if (
            (input.mode === 'run' || input.mode === 'plan') &&
            (input.connectors?.length ?? 0) > 0
          ) {
            if (!this.#connectorLoader || !input.runtimeScopeId)
              throw new Error('CONNECTOR_EXECUTION_UNAVAILABLE');
            const imageDirectory = marAgentGeneratedImagesDirectory(homedir(), runtime!.session.id);
            if (imageDirectory === undefined) throw new Error('CONNECTOR_EXECUTION_UNAVAILABLE');
            connectorResourcesTransferred = true;
            connectorExecution = await this.#connectorLoader.load(input.connectors!, {
              scene: input.mode === 'plan' ? 'PLAN' : 'RUN',
              runtimeScopeId: input.runtimeScopeId,
              executionId: input.runId,
              references: input.connectorReferences ?? [],
              signal: controller.signal,
              sessionDirectory: dirname(imageDirectory),
              readImage: async (imagePath, executionContext) => {
                const result = await runtime!.host.executeTool(
                  { name: 'view_image', arguments: { path: imagePath } },
                  executionContext
                );
                const image = result.images?.length === 1 ? result.images[0] : undefined;
                if (image?.dataBase64 === undefined)
                  throw new Error('MAR_AGENT_TOOL_OUTPUT_INVALID');
                return { mimeType: image.mimeType, data: Buffer.from(image.dataBase64, 'base64') };
              }
            });
          }
          const extensions = combineExecutionExtensions(
            ...(connectorExecution === undefined ? [] : [connectorExecution.extensions]),
            ...(browserExtensions ? [browserExtensions] : []),
            createWebToolsExtensions({
              enabled: true,
              ...(input.searchBackendAvailable === undefined
                ? {}
                : { searchBackendAvailable: input.searchBackendAvailable }),
              conversationSearchModelIds: executionModels
                .filter((model) => model.hostedWebSearch)
                .map((model) => model.id),
              hostedWebSearch:
                executionModels.find((model) => model.id === input.model.id)?.hostedWebSearch ??
                false,
              webSearch: (request, signal) => this.host.webSearch(request, signal),
              ...(this.host.webFetch === undefined
                ? {}
                : {
                    webFetch: (request, signal, sessionId) =>
                      this.host.webFetch!(
                        request,
                        signal,
                        webSessionScope('workspace', homedir(), sessionId)
                      )
                  })
            })
          );
          executionMcpBinding = runtimeUse.runtime.host.bindExecutionExtensions(
            {
              ...extensions,
              environment: {
                ...marctlExecutionEnvironment(input.secretEnvironment),
                ...packages,
                ...browserExtensions?.environment,
                ...connectorExecution?.environment,
                ...(operator
                  ? {
                      ...operator.environment,
                      PATH: [
                        operator.environment.PATH,
                        browserExtensions?.environment?.PATH ?? packages['PATH']
                      ]
                        .filter(Boolean)
                        .join(process.platform === 'win32' ? ';' : ':')
                    }
                  : {})
              },
              appendSearchPaths: ['PATH', 'PYTHONPATH', 'NODE_PATH', 'XDG_DATA_DIRS'],
              skills: [
                ...(extensions.skills ?? []),
                computerUseHostSkill,
                workbenchDebugSkill,
                ...(marctlSkill === undefined ? [] : [marctlSkill])
              ]
            },
            {
              tools: nodeTools,
              catalog: () => ({
                revision: input.runId,
                servers: nodeTools.length
                  ? [{ id: NODE_MCP.computer.name, name: NODE_MCP.computer.name }]
                  : [],
                tools: nodeTools.map((definition) => ({
                  definition,
                  serverId: NODE_MCP.computer.name,
                  rawName:
                    definition.name === NODE_COMPUTER_WAIT_TOOL_NAME
                      ? NODE_MCP.computer.tools.wait
                      : NODE_MCP.computer.tools.exec,
                  sourceIdentity: `node:${input.runId}:computer`,
                  definitionRevision: createHash('sha256')
                    .update(JSON.stringify(definition))
                    .digest('hex'),
                  lifetime: 'execution' as const,
                  exposure: 'direct' as const
                }))
              }),
              call: (call, signal) => computerUseBinding!.call(call, signal)
            },
            executionMcp
          );
        }
      );
      const session = runtime.session;
      const agent = runtime.agent;
      const reasoningEffort = input.effort
        ? marAgentReasoningEffortSchema.parse(input.effort)
        : undefined;
      const modelText = input.mode === 'compact' ? input.input : projectModelQuotes(input.input);
      const runInput = {
        prompt: input.input,
        ...(modelText === input.input ? {} : { modelText }),
        ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
        modelId: input.model.id,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        ...(input.mode === 'compact' || input.access === undefined || input.access === null
          ? {}
          : { permissionMode: input.access as NonNullable<RunInput['permissionMode']> }),
        images: input.images
      };
      const metadata =
        input.mode === 'compact' || !runtime.automaticTitleEnabled
          ? undefined
          : await agent.getSession(session.id).catch(() => undefined);
      use.assertUsable();
      controller.signal.throwIfAborted();
      const target = input.mode === 'compact' ? session : this.#executionTarget(input.runId, use);
      const handle =
        input.mode === 'plan'
          ? target.plan(runInput)
          : input.mode === 'compact'
            ? session.compact(runInput)
            : target.run(runInput);
      sdkExecutionId = handle.executionId;
      cancelExecution = () => handle.cancel();
      const initialInput = handle.initialInputCommit().then((committed) => {
        if (committed === true) {
          this.host.recordExecutionModel?.(session.id, input.model.id, input.model.modelId);
          this.host.settleSdkInitialInput?.(
            input.runId,
            'committed',
            handle.turnId ? MarAgentRunner.beforeTurnPrefix + handle.turnId : undefined,
            marInputTime(handle.initialInputTimestamp)
          );
        }
        return committed;
      });
      const steerNormalizer = runtime.normalizer;
      const bindings = connectorBindingsForScene(
        input.connectors ?? [],
        input.mode === 'plan' ? 'PLAN' : 'RUN'
      );
      if (input.mode !== 'compact')
        steerTarget.resolve(async (request) => {
          if (
            controller.signal.aborted ||
            !matchesSteerConfiguration(input.model, reasoningEffort, bindings, request) ||
            (request.access !== null && request.access !== (input.access ?? 'auto')) ||
            request.collaborationMode !== (input.mode === 'plan' ? 'plan' : 'default')
          )
            return { status: 'notAccepted' };
          const result = await session.steer({
            expectedExecutionId: handle.executionId,
            prompt: request.prompt,
            modelText: projectModelQuotes(request.modelText),
            clientMessageId: request.clientMessageId,
            images: request.images
          });
          return result.status === 'accepted'
            ? { status: 'accepted', item: steerNormalizer.input(result.entry) }
            : result;
        });
      this.host.emit(input.runId, 'run.running', {}, 'RUNNING');
      const sdkSettled = Promise.withResolvers<void>();
      const syncTitle = async (signal?: AbortSignal) => {
        if (signal?.aborted) return false;
        try {
          return await this.host.syncTitle(session.id, input.cwd);
        } catch (error) {
          if (!signal?.aborted)
            nodeLog('runner.mar-agent.title.failed', {
              sessionId: session.id,
              runId: input.runId,
              stage: 'sync',
              code: runnerErrorProjection(error, 'MAR_AGENT_TITLE_SYNC_FAILED').code
            });
          return false;
        }
      };
      let titleStarted = false;
      const consumeEvents = async () => {
        for await (const event of handle) {
          // The SDK consumes title eligibility with the first committed input. Do not
          // reread the whole catalog on later warm Runs, or consume it on a failed send.
          if (event.type === 'input.committed') runtimeUse.runtime.automaticTitleEnabled = false;
          if (
            event.type === 'input.committed' &&
            metadata?.automaticTitlePending &&
            !titleStarted
          ) {
            // Capture attribution before dispatching work that can outlive this Run.
            const usage = this.host.captureTitleUsage?.(input.runId);
            titleStarted = runtimeUse.startTitle(async (signal, modelSignal, priorRefresh) => {
              const saved = await this.#generateAndSaveTitle({
                agent,
                sessionId: session.id,
                executionId: handle.executionId,
                runId: input.runId,
                expectedTitle: metadata.title,
                models: executionModels,
                currentModelId: input.model.id,
                prompt: modelText,
                modelSignal,
                usage
              });
              if (signal.aborted) return;
              // Publish immediately when possible. Recovery may depend on the SDK's final flush,
              // but only the title task waits for that flush; the Run never waits in return.
              await priorRefresh;
              if (saved && (await syncTitle(signal))) return;
              if (signal.aborted) return;
              await sdkSettled.promise;
              await syncTitle(signal);
            });
            if (!titleStarted) usage?.release();
          }
          this.project(input.runId, event);
        }
      };
      const [eventsResult, executionResult] = await Promise.allSettled([
        consumeEvents(),
        (async () => {
          try {
            return await handle.result();
          } finally {
            // Revoke tool authority at SDK completion, before the Node Run's async cleanup.
            sdkExecutionId = undefined;
          }
        })()
      ]).finally(sdkSettled.resolve);
      if (input.mode !== 'compact') {
        // A rejected result or event stream does not establish whether the SDK wrote the input.
        const committed = await initialInput;
        cancelledBeforeInput =
          committed === false &&
          (executionResult.status === 'fulfilled'
            ? executionResult.value.status === 'cancelled'
            : controller.signal.aborted);
        if (
          committed !== true &&
          executionResult.status === 'fulfilled' &&
          executionResult.value.inputHandled
        )
          this.host.settleSdkInitialInput?.(input.runId, 'handled');
        else if (committed === undefined)
          this.host.settleSdkInitialInput?.(input.runId, 'unconfirmed');
      }
      if (eventsResult.status === 'rejected') throw eventsResult.reason;
      if (executionResult.status === 'rejected') throw executionResult.reason;
      const result = executionResult.value;
      if (!titleStarted)
        runtimeUse.refreshTitle(async () => {
          await syncTitle();
        });
      const permissionStop = result.status === 'completed' ? result.permissionStop : undefined;
      const status =
        permissionStop !== undefined
          ? 'INTERRUPTED'
          : result.status === 'completed'
            ? 'SUCCEEDED'
            : result.status === 'cancelled'
              ? 'CANCELLED'
              : 'FAILED';
      use?.terminal();
      terminalEvent = {
        eventType:
          status === 'SUCCEEDED'
            ? 'run.completed'
            : status === 'CANCELLED'
              ? 'run.cancelled'
              : status === 'FAILED'
                ? 'run.failed'
                : 'run.completed',
        payload: {
          status,
          ...(result.errorCode ? { code: result.errorCode } : {}),
          ...(result.errorMessage ? { message: result.errorMessage } : {}),
          ...(permissionStop === undefined
            ? {}
            : {
                permissionStop,
                code:
                  permissionStop.action === 'ask'
                    ? 'MAR_AGENT_PERMISSION_ASK'
                    : 'MAR_AGENT_PERMISSION_DENIED',
                message: permissionStop.reason
              })
        },
        status
      };
    } catch (error) {
      if (terminalEvent !== undefined) {
        nodeLog('runner.mar-agent.run.cleanup_failed', {
          runId: input.runId,
          code: 'MAR_AGENT_RUN_CLEANUP_FAILED'
        });
      } else if (controller.signal.aborted && cancelExecution === undefined) {
        // Keep the Run owned until preparation and its resources actually settle.
        cancelledDuringPreparation = true;
      } else if (cancelledBeforeInput) {
        // Once Stop and a non-write are known, later SDK errors cannot undo that receipt.
        nodeLog('runner.mar-agent.run.cancelled_observation_failed', {
          runId: input.runId,
          code: runnerErrorProjection(error, 'MAR_AGENT_RUN_FAILED').code
        });
      } else {
        use?.terminal();
        const projected = runnerErrorProjection(error, 'MAR_AGENT_RUN_FAILED');
        this.host.emitItem(input.runId, {
          itemId: boundedConversationItemId('mar-agent-error', input.runId),
          kind: 'error',
          status: 'FAILED',
          payload: {
            ...projected,
            recoverable: true,
            retryAfterMs: null
          }
        });
        terminalEvent = { eventType: 'run.failed', payload: projected, status: 'FAILED' };
      }
    } finally {
      sdkExecutionId = undefined;
      clearPreparation?.();
      browserUseLifetime.abort();
      const cleanup = [
        async () => {
          await operator?.close();
          if (connectorExecution !== undefined) await connectorExecution.dispose();
          else if (!connectorResourcesTransferred)
            await Promise.allSettled(
              (input.connectorReferences ?? []).map((reference) => reference.release())
            );
        },
        async () => {
          await browserCli?.close();
        },
        async () => {
          await computerUseBinding?.close();
        },
        async () => {
          this.clearInteractions(input.runId);
        },
        async () => {
          runtime?.host.unbindExecutionMcp(executionMcpBinding);
        },
        async () => {
          await executionMcp?.close();
        }
      ];
      try {
        for (const close of cleanup) {
          try {
            await close();
          } catch {
            nodeLog('runner.mar-agent.run.cleanup_failed', {
              runId: input.runId,
              code: 'MAR_AGENT_RUN_CLEANUP_FAILED'
            });
          }
        }
      } finally {
        use?.terminal();
        this.#normalizers.delete(input.runId);

        this.#executions.delete(input.runId);
        steerTarget.resolve(undefined);
        if (terminalEvent === undefined && (cancelledDuringPreparation || cancelledBeforeInput))
          terminalEvent = {
            eventType: 'run.cancelled',
            payload: { status: 'CANCELLED' },
            status: 'CANCELLED'
          };
        try {
          if (terminalEvent !== undefined)
            this.host.emit(
              input.runId,
              terminalEvent.eventType,
              terminalEvent.payload,
              terminalEvent.status,
              ...(input.mode !== 'compact' &&
              input.clientMessageId !== undefined &&
              (cancelledDuringPreparation || cancelledBeforeInput)
                ? [input.clientMessageId]
                : [])
            );
        } finally {
          resolveSettled();
        }
      }
    }
  }

  async #generateAndSaveTitle(input: {
    agent: Awaited<ReturnType<typeof createAgent>>;
    sessionId: string;
    executionId: string;
    runId: string;
    expectedTitle: string;
    models: readonly MarAgentRuntimeModel[];
    currentModelId: string;
    prompt: string;
    modelSignal: AbortSignal;
    usage: TitleUsageRecorder | undefined;
  }): Promise<boolean> {
    const { agent, sessionId, executionId, runId, modelSignal, usage } = input;
    const record = startMarAgentTitleObservation(this.host.recordSystemStatus);
    let title: string | undefined;
    try {
      if (modelSignal.aborted) {
        record('cancelled');
        return false;
      }
      title = await this.#generateTitle({
        models: sdkModelConfigurations(input.models),
        currentModelId: input.currentModelId,
        prompt: input.prompt,
        ...(usage && {
          onModelUsage: (observation) =>
            usage.record(
              normalizeMarAgentUsage({
                ...observation,
                sessionId,
                executionId,
                purpose: 'title',
                agentRole: 'root'
              })
            )
        }),
        signal: modelSignal
      });
    } catch (error) {
      if (!modelSignal.aborted)
        nodeLog('runner.mar-agent.title.failed', {
          sessionId,
          runId,
          stage: 'generate',
          code: runnerErrorProjection(error, 'MAR_AGENT_TITLE_GENERATION_FAILED').code
        });
      record(modelSignal.aborted ? 'cancelled' : 'generation');
      return false;
    } finally {
      usage?.release();
    }
    if (modelSignal.aborted) {
      record('cancelled');
      return false;
    }
    if (!title) {
      record('invalid_title');
      return false;
    }
    try {
      const saved = await agent.setSessionTitle(sessionId, title, {
        automatic: true,
        expectedTitle: input.expectedTitle,
        executionId
      });
      record(saved ? 'saved' : 'condition_miss');
      return saved;
    } catch (error) {
      nodeLog('runner.mar-agent.title.failed', {
        sessionId,
        runId,
        stage: 'persist',
        code: runnerErrorProjection(error, 'MAR_AGENT_TITLE_PERSIST_FAILED').code
      });
      record('persistence');
      return false;
    }
  }

  #resolveMcpServers(
    installations: unknown,
    environment: Readonly<Record<string, string>>,
    executionServers: readonly ResolvedMcpServer[] = []
  ): readonly ResolvedMcpServer[] {
    const servers = this.runner.mcpConfiguration(
      installations,
      environment,
      executionServers
    ) as readonly ResolvedMcpServer[];
    return servers;
  }

  private requestQuestion(
    runId: string,
    request: { requestId: string; questions: unknown[] },
    signal: AbortSignal = new AbortController().signal
  ) {
    const questions = normalizeQuestions(request.questions);
    if (questions.length === 0) return Promise.resolve({});
    const { requestId } = request;
    const itemId = boundedConversationItemId('mar-agent-question', requestId);
    return new Promise<Record<string, unknown>>((resolve) => {
      const cancel = () => settle('CANCELLED');
      const settle: PendingQuestion['settle'] = (status, answers = {}) => {
        if (!this.#questions.delete(requestId)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        resolve(answers);
        // Clear the original Node Item as soon as the SDK callback is settled, without waiting for Run completion.
        this.host.emitItem(runId, {
          itemId,
          kind: 'user_input_request',
          status,
          payload: status === 'FAILED' ? { errorCode: 'USER_INPUT_EXPIRED' } : {},
          merge: true
        });
      };
      const timer = setTimeout(() => settle('FAILED'), 10 * 60_000);
      timer.unref();
      signal.addEventListener('abort', cancel, { once: true });
      this.#questions.set(requestId, { runId, settle });
      this.host.emitItem(runId, {
        itemId,
        kind: 'user_input_request',
        status: 'PENDING',
        payload: { requestId, questions }
      });
      if (signal.aborted) cancel();
    });
  }

  decideApproval(input: {
    runId: string;
    approvalId: string;
    decision: ToolApprovalDecision;
  }): boolean {
    const pending = this.#approvals.get(input.approvalId);
    if (!pending || pending.runId !== input.runId) return false;
    pending.cleanup();
    pending.resolve(input.decision);
    return true;
  }

  private requestApproval(runId: string, request: ToolApprovalRequest, signal: AbortSignal) {
    signal.throwIfAborted();
    return new Promise<ToolApprovalDecision>((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener('abort', cancel);
        this.#approvals.delete(request.approvalId);
      };
      const cancel = () => {
        cleanup();
        const reason: unknown = signal.reason;
        if (reason instanceof Error && 'code' in reason) {
          if (reason.code === 'MAR_AGENT_APPROVAL_EXPIRED')
            this.host.emit(runId, 'approval.expired', { approvalId: request.approvalId });
          if (reason.code === 'MAR_AGENT_APPROVAL_INTERRUPTED')
            this.host.emit(runId, 'approval.withdrawn', { approvalId: request.approvalId });
        }
        reject(signal.reason);
      };
      const input = {
        runId,
        approvalId: request.approvalId,
        expiresAt: request.expiresAt,
        payload: {
          toolName: request.source.toolName,
          input: request.input,
          reason: request.reason,
          source: request.source
        }
      };
      try {
        this.host.createApproval!(input);
        this.#approvals.set(request.approvalId, { runId, resolve, cleanup });
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
        else this.host.publishApproval!(input);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  private clearInteractions(runId: string): void {
    for (const pending of this.#approvals.values()) {
      if (pending.runId !== runId) continue;
      pending.cleanup();
      pending.resolve('REJECTED');
    }
    for (const pending of this.#questions.values())
      if (pending.runId === runId) pending.settle('CANCELLED');
  }

  private project(runId: string, event: AgentEvent) {
    if (this.host.recordSystemStatus !== undefined)
      observeMarAgentCompactEvent(event, this.#compactStarts, this.host.recordSystemStatus);
    if (contextUsageChanged(event))
      this.host.refreshContext?.(runId, { republish: event.type === 'context.compacted' });
    if (event.type === 'model.performance')
      this.host.emit(runId, 'run.performance', {
        ...(event.latencyMs === undefined ? {} : { latencyMs: event.latencyMs }),
        ...(event.tokensPerSecond === undefined ? {} : { tokensPerSecond: event.tokensPerSecond })
      });
    else if (event.type === 'message.delta')
      this.host.emit(runId, 'text.delta', {
        text: event.delta,
        phase: event.phase,
        itemId: boundedConversationItemId('mar-agent-message', event.itemId)
      });
    else {
      let normalizer =
        this.#normalizers.get(runId) ?? this.#runtimes.findRuntime(event.sessionId)?.normalizer;
      if (normalizer === undefined) {
        normalizer = new MarAgentConversationNormalizer();
        this.#normalizers.set(runId, normalizer);
      }
      for (const item of normalizer.normalize(event, {
        publicItemIdPrefix: runId,
        nodeExecutionId: runId
      })) {
        const attachments =
          item.generatedImages === undefined
            ? []
            : (this.host.registerGeneratedImages?.(runId, event.sessionId, item.generatedImages) ??
              []);
        this.host.emitItem(runId, {
          itemId: item.itemId,
          ...(item.startedAt === undefined ? {} : { startedAt: item.startedAt }),
          ...(item.sourceExecutionId !== undefined && item.sourceExecutionId !== runId
            ? { sourceExecutionId: item.sourceExecutionId }
            : {}),
          kind: item.kind,
          status: item.status,
          payload: attachments.length === 0 ? item.payload : { ...item.payload, attachments },
          ...(item.permissionStop === undefined ? {} : { permissionStop: item.permissionStop }),
          ...(item.merge === undefined ? {} : { merge: item.merge }),
          ...(item.append === undefined ? {} : { append: item.append })
        });
      }
    }
  }
}

function contextUsageChanged(event: AgentEvent): boolean {
  return (
    event.type === 'context.compacted' ||
    (event.type === 'usage.updated' &&
      event.purpose !== 'compact' &&
      (event.contextInputTokens !== undefined || event.inputTokens !== undefined))
  );
}

function normalizeQuestions(raw: unknown[]): Array<{
  id: string;
  prompt: string;
  input: 'SINGLE_SELECT' | 'MULTI_SELECT' | 'SHORT_TEXT';
  options: Array<{ value: string; label: string; description: string | null }>;
  allowOther: boolean;
  multiSelect?: boolean;
}> {
  return raw.flatMap((value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
    const question = value as Record<string, unknown>;
    if (typeof question.id !== 'string' || typeof question.question !== 'string') return [];
    const options = Array.isArray(question.options)
      ? question.options.flatMap((option) => {
          if (option === null || typeof option !== 'object' || Array.isArray(option)) return [];
          const record = option as Record<string, unknown>;
          if (typeof record.label !== 'string') return [];
          return [
            {
              value: record.label,
              label: record.label,
              description: typeof record.description === 'string' ? record.description : null
            }
          ];
        })
      : [];
    const multiSelect = question.multiSelect === true;
    return [
      {
        id: question.id,
        prompt: question.question,
        input: options.length === 0 ? 'SHORT_TEXT' : multiSelect ? 'MULTI_SELECT' : 'SINGLE_SELECT',
        options,
        allowOther: true,
        ...(multiSelect ? { multiSelect: true } : {})
      }
    ];
  });
}

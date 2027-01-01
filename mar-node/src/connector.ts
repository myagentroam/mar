import { createHash } from 'node:crypto';
import { WorkbenchOperatorControl } from './service/workbench-operator.js';
import { invokeMarapp } from './service/marapp-relay.js';
import { MemoryRecallChannel } from './runner/mar-agent/memory-tools.js';
import { composeWorkspaceApplication } from './application/workspace-application.js';
import { CuaDriverAdapter } from './computer-use/cua-adapter.js';
import { BrowserUseControl } from './browser/browser-use-control.js';
import { composeSessionProjection } from './application/session-projection-composition.js';
import { composeWorkspaceResources } from './application/workspace-composition.js';
import { composeRunners } from './application/runner-composition.js';
import { ExecutionLifecycle } from './application/execution-lifecycle.js';
import { NodeOperationAdmission } from './application/node-operation-admission.js';
import { TcpForwardingService } from './service/tcp-forwarding-service.js';
import { tcpForwardControlKind, tcpForwardDataKind } from '@myagentroam/protocol/tcp-forward';
import { normalizeMarAgentUsage } from './runner/mar-agent/conversation-normalizer.js';
import { NodeLifecycle } from './application/node-lifecycle.js';
import { ScheduledExecutionService } from './application/scheduled-execution-service.js';
import { AutomationExecutionAdmission } from './application/automation-execution-admission.js';
import { isImageAttachment } from './session/attachments.js';
import { ModelUsageOutbox } from './service/model-usage-outbox.js';
import { NodeModelUsageService } from './service/model-usage-service.js';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { openJsonlSessionStore } from '@myagentroam/agent/session-store';
import WebSocket from 'ws';
import { AutomationSessionRemovals } from './application/automation-session-removals.js';
import {
  createEnvelope,
  directNodeCommandSchema,
  remoteDesktopDescriptionSchema,
  remoteDesktopDescribeInputSchema,
  miniAppsApiVersion,
  automationExecutionApiVersion,
  type NodeCapabilities,
  type NodeEnvelope,
  type WorkbenchEventCategory
} from '@myagentroam/protocol';
import {
  loadNodeConfig,
  directTransferUdpPortRange,
  nodeDataDirectory,
  nodeDatabasePath,
  type NodeConfig
} from './config.js';
import { NodeMetrics, nodeLog } from './operational.js';
import { SystemStatusReporter } from './service/system-status-reporter.js';
import { assertLocalSqlitePath } from './storage.js';
import { resolveWorkspaceExecutionDirectory } from './workspace/path-access.js';
import { detectCapabilitiesAsync, unavailableCapabilities } from './capabilities.js';
import { NodeDatabase } from './database.js';
import type { NodeAgentSession } from './session/contracts.js';
import { TerminalManager } from './terminal.js';
import { NodeRuntimeState } from './runtime-state.js';
import { CommandStateStore } from './runner-command-engine.js';
import { GoalRuntime } from './service/goal-runtime.js';
import { GoalContinuationCoordinator } from './service/goal-continuation-coordinator.js';
import { MarctlGuideMcp } from './mcp/marctl-guide.js';
import { GoalMcpBridge } from './service/goal-mcp-bridge.js';
import { NodeOrchestration } from './orchestration/node-orchestration.js';
import { WhiteboardService } from './orchestration/whiteboard/whiteboard-service.js';
import { WhiteboardStore } from './orchestration/whiteboard/whiteboard-store.js';
import { invokeWhiteboard } from './orchestration/whiteboard/whiteboard-tool.js';
import { requireOrchestrationExecution } from './orchestration/execution-actor.js';
import { assertSessionControlOwner } from './service/run-ownership-policy.js';
import { AgentNetworkObservations } from './orchestration/agent-network/agent-network-observations.js';
import { AgentNetworkRunProjection } from './orchestration/agent-network/agent-network-run-projection.js';
import { createNodeAgentNetwork } from './orchestration/agent-network/agent-network-bindings.js';
import {
  agentNetworkExecutionCommand,
  agentNetworkInvoke
} from './orchestration/agent-network/agent-network-invoke.js';
import type { AgentNetworkService } from './orchestration/agent-network/agent-network-service.js';
import { RunnerUsageReader } from './runner-usage.js';
import { ClaudeCodeRunner } from './runner/claude-code-runner.js';
import { ClaudeManagedRunController } from './runner/claude/managed-run-controller.js';
import { CodexRunner } from './runner/codex-runner.js';
import { CodexManagedRunController } from './runner/codex/managed-run-controller.js';
import { FakeTestRunner } from './runner/fake-test-runner.js';
import type { RunnerExecutionStatus } from './runner/contracts.js';
import { RunnerRegistry } from './runner/runner-registry.js';
import { OpenCodeRunner } from './runner/opencode-runner.js';
import { MarAgentRunner } from './runner/mar-agent-runner.js';
import { MarAgentManagedRunController } from './runner/mar-agent/managed-run-controller.js';
import { MarComputerUseProvider } from './runner/mar-agent/computer-use.js';
import { ManagedComputerUseRuntime } from './computer-use-runtime.js';
import { OpenCodeManagedRunController } from './runner/opencode/managed-run-controller.js';
import { NodeOperationRouter } from './connection/node-operation-router.js';
import { SkillNodeOperationService } from './service/skill-node-operation-service.js';
import { McpNodeOperationService } from './service/mcp-node-operation-service.js';
import type { NodeConnectorOptions } from './application/node-connector-options.js';
export type { NodeConnectorOptions } from './application/node-connector-options.js';
import { RunnerService } from './service/runner-service.js';
import { TerminalService } from './service/terminal-service.js';
import { GitExecutionService } from './service/git-execution-service.js';
import { GitOperationService } from './service/git-operation-service.js';
import { WorkspaceService } from './service/workspace-service.js';
import { DirectTransferService } from './connection/direct-transfer-service.js';
import { nodeDesktopRelayEndpoint } from './connection/endpoints.js';
import { BrowserNodeService } from './browser/browser-node-service.js';
import { RelayDesktopService } from './remote-desktop/relay-desktop-service.js';
import {
  DesktopAttachmentRegistry,
  type DesktopPrepare
} from './remote-desktop/desktop-service-core.js';
import { X11RemoteDesktopRuntime } from './remote-desktop/x11-remote-desktop-runtime.js';
import { WindowsRemoteDesktopRuntime } from './remote-desktop/windows-remote-desktop-runtime.js';
import { windowsManagedDesktopBinaries } from './remote-desktop/windows-managed-binaries.js';
import { MacosRemoteDesktopRuntime } from './remote-desktop/macos-remote-desktop-runtime.js';
import { macosManagedDesktopBinaries } from './remote-desktop/macos-managed-binaries.js';
import { linuxManagedDesktopBinaries } from './remote-desktop/linux-managed-binaries.js';
import { RemoteDesktopError } from './remote-desktop/desktop-error.js';
import { WorkspaceChangeService } from './workspace/workspace-change-service.js';
import { WorkbenchEventService } from './service/workbench-event-service.js';
import { RecentRunProjectionService } from './service/recent-run-projection-service.js';
import { sessionGroupChangedSchema, type SessionGroupChanged } from '@myagentroam/protocol';
import { RunEventService } from './service/run-event-service.js';
import {
  RunAttachmentService,
  type RunnerImageAttachment
} from './service/run-attachment-service.js';
import { NodeFileChannel } from './service/node-file-channel.js';
import { NodeDataChannel } from './service/node-data-channel.js';
import { WorkspaceWorkbenchService } from './workspace/workspace-workbench-service.js';
import { browserTool } from './browser/browser-agent-access.js';
import { NativeSessionWatchService } from './service/native-session-watch-service.js';
import { SessionWatchSlotCoordinator } from './service/session-watch-slot-coordinator.js';
import { SessionContextService } from './session/session-context-service.js';
import { RunWorkbenchService } from './service/run-workbench-service.js';
import { SessionQueryService } from './session/session-query-service.js';
import { marctlSessionProgress } from './service/session-recent-activity.js';
import { WorkspaceQueueWorkbenchService } from './workspace/workspace-queue-workbench-service.js';
import { ContinuousRunCoordinator } from './service/continuous-run-coordinator.js';
import { SessionIdentityService } from './session/session-identity-service.js';
import { NativeSessionProjectionService } from './session/native-session-projection-service.js';
import {
  ConversationHistoryService,
  hasActiveRun
} from './service/conversation-history-service.js';
import {
  ConversationSegmentService,
  conversationSegments
} from './service/conversation-segment-service.js';
import { SessionHistoryQueryService } from './service/session-history-query-service.js';
import { RunnerInteractionService } from './service/runner-interaction-service.js';
import { SessionLifecycleService } from './session/session-lifecycle-service.js';
import { ExternalSessionResumeService } from './service/external-session-resume-service.js';
import { SessionMessageService } from './session/session-message-service.js';
import { WorkSignals } from './service/work-signals.js';
import { RunAuthorizationControl } from './service/run-authorization-control.js';
import {
  PlannedRestartHandoff,
  plannedRestartCaptureDiagnostic
} from './service/planned-restart-handoff.js';
import { NodeUpgradeCredentialControl } from './service/node-upgrade-credential-control.js';
import { RestartSessionRestorer } from './service/restart-session-restorer.js';
import { ScheduleMcpBridge } from './service/schedule-mcp-bridge.js';
import { NotificationChannelControl } from './service/notification-channel-control.js';
import { MarctlExecutionCredentialControl } from './service/marctl-execution-credential-control.js';
import { authorizeMarctlExecutionOperation, resolveMarctlCaller } from './service/marctl-caller.js';
import { MarMcpBridge, resolveMarCapability } from './service/mar-mcp-bridge.js';
import { SessionCatalogService } from './session/session-catalog-service.js';
import { SessionCommandService } from './session/session-command-service.js';
import {
  SessionPresentationService,
  sessionGroup
} from './session/session-presentation-service.js';
import { isPlainRecord } from './util/records.js';
import { isRunnerImageAttachment, parseRunnerImageAttachments } from './session/attachments.js';
import { WebToolService } from './service/web-tool-service.js';
import { webSessionScope } from './service/web-fetch-contracts.js';
import { ModelResourcePublicationService } from './service/model-resource-publication-service.js';
import { ConnectorSyncService } from './connectors/sync.js';
import { ConnectorCredentialIpcService } from './connectors/credential-ipc-service.js';
import { ConnectorExecutionLoader } from './connectors/execution-loader.js';
import {
  acquireConnectorVersions,
  connectorCredentialResolver
} from './connectors/execution-resources.js';

export { nodeConnectEndpoint, validatedCapabilities } from './connection/endpoints.js';
import { NodeControlChannel } from './service/node-control-channel.js';
import { NodeControlMessageService } from './service/node-control-message-service.js';
import { NodeRequestService } from './service/node-request-service.js';
import { WorkbenchManifestService } from './service/workbench-manifest-service.js';
import { NodeRunEventBridge } from './service/node-run-event-bridge.js';
import { workbenchPayloadSessionId } from './service/workbench-event-projection.js';
import { NodeWorkspaceCoordinator } from './service/node-workspace-coordinator.js';
import { FakeManagedRunService } from './service/fake-managed-run-service.js';
import { ManagedRunnerSessionService } from './service/managed-runner-session-service.js';
import { NodeConnectionLifecycleService } from './service/node-connection-lifecycle-service.js';
import {
  NodeUpgradeCoordinator,
  upgradeMetadata,
  nodeUpgradeRequestPath
} from './service/node-upgrade-coordinator.js';
import {
  probeBubblewrap,
  type ConversationHostingProbe
} from './service/conversation-hosting-capability-service.js';
import { ConversationHostingLifecycleService } from './service/conversation-hosting-lifecycle-service.js';
import { ConversationHostingEnablementService } from './service/conversation-hosting-enablement-service.js';
import { ComputerUseEnablementService } from './service/computer-use-enablement-service.js';
import { RemoteComputerPipe } from './computer-use/remote-pipe.js';
import { NodeConfigMutations } from './service/node-config-mutations.js';
import { safeErrorCode } from './util/safe-error.js';
import { RuntimeCredentialControlService } from './service/runtime-credential-control-service.js';
import { MarAgentRuntimeModelFactory } from './runner/mar-agent/runtime-model-factory.js';
import { PromptCompletionNodeService } from './service/prompt-completion-node-service.js';
import { PromptCompletionWorkspaceSource } from './service/prompt-completion-workspace-source.js';
import { MarAgentModelTransportTestService } from './service/mar-agent-model-transport-test-service.js';
import { ChatgptLoginService } from './service/chatgpt-login-service.js';

const HEARTBEAT_MS = 15_000;
const CAPABILITY_REFRESH_MS = 60_000;
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 30_000;
const CLAUDE_APPROVAL_TIMEOUT_MS = 10 * 60_000;
const CONVERSATION_TEMPLATE_OPERATIONS = [
  'conversation.template.source.inspect',
  'conversation.template.publish',
  'conversation.template.publish.status',
  'conversation.template.version.inspect'
] as const;

const CONVERSATION_OPERATIONS = [
  'conversation.runtime.model-options',
  'conversation.runtime.create',
  'conversation.runtime.get',
  'conversation.runtime.memory',
  'conversation.runtime.history',
  'conversation.runtime.watch',
  'conversation.runtime.unwatch',
  'conversation.runtime.message',
  'conversation.runtime.rollback',
  'conversation.runtime.miniAppStatus',
  'conversation.runtime.queue',
  'conversation.runtime.interrupt',
  'conversation.runtime.approval',
  'conversation.runtime.config.update',
  'conversation.runtime.template.switch',
  'conversation.runtime.image.read',
  'conversation.runtime.tool-resource.read',
  'conversation.runtime.files.list',
  'conversation.runtime.file.read',
  'conversation.runtime.file.describe',
  'conversation.runtime.html.preview',
  'conversation.runtime.html.read',
  'conversation.runtime.file.stream.prepare',
  'conversation.runtime.file.stream.revoke',
  'conversation.runtime.file.delete',
  'conversation.runtime.directory.delete',
  'conversation.runtime.files.upload.preflight',
  'conversation.runtime.files.upload.create',
  'conversation.runtime.files.upload.status',
  'conversation.runtime.files.upload.stream.prepare',
  'conversation.runtime.files.upload.complete',
  'conversation.runtime.files.upload.cancel',
  'conversation.runtime.delete'
] as const;
const CONVERSATION_HOSTING_MAINTENANCE_OPERATIONS = [
  'conversation.hosting.storage.inspect',
  'conversation.hosting.cleanup.preview',
  'conversation.hosting.cleanup.execute'
] as const;

export function nextReconnectDelay(attempt: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.min(Math.max(attempt, 0), 16));
}

/** Application composition and resource-lifetime root, not a domain workflow owner.
 * Field initializers create local state/ports; the constructor creates domain owners, connects
 * runtime event feedback, registers operations, then connects lifecycle. Callbacks for genuine
 * Session/Workspace feedback are dormant until composition completes; start() activates resources.
 * Session queries, Agent observations and execution preparation stay with their respective owners.
 */
export class NodeConnector {
  private usageOutbox: ModelUsageOutbox | undefined;
  private readonly modelUsage = new NodeModelUsageService(
    () => this.usageOutbox,
    () => this.config?.nodeId
  );

  private nodeGeneration = crypto.randomUUID().replace(/-/g, '');
  private nodeGenerationRetired = false;
  private readonly controlChannel: NodeControlChannel;
  private readonly controlMessages: NodeControlMessageService;
  private readonly workSignals = new WorkSignals(
    () => this.database?.raw,
    (type, data) => this.scheduledRunAuthorization.workSignal(type, data),
    (runId, approvalId, itemId) => {
      if (
        !this.runtime
          .listApprovals(runId)
          .some((item) => item.id === approvalId && item.status === 'PENDING')
      )
        return;
      const turn = this.runtime.conversationTurnForRun(runId);
      if (
        !turn ||
        turn.completedAt !== null ||
        turn.items.some((item) => item.id === runId + ':' + itemId)
      )
        return;
      this.runEventBridge.emitRun(runId, 'conversation.item', {
        itemId,
        kind: 'warning',
        status: 'COMPLETED',
        payload: {
          code: 'WORK_APPROVAL_UNDELIVERED',
          message:
            'Delivery to the Personal Agent could not be confirmed. Check this pending approval in Work.',
          recoverable: true
        }
      });
    }
  );
  private readonly scheduledRunAuthorization: RunAuthorizationControl;
  private readonly restartHandoff: PlannedRestartHandoff;
  private readonly operationAdmission: NodeOperationAdmission;
  private readonly executionLifecycle: ExecutionLifecycle;
  private readonly pendingSessionGroups = new Map<string, SessionGroupChanged>();
  private readonly notificationChannelControl = new NotificationChannelControl((envelope) =>
    this.sendEnvelope(envelope)
  );
  private readonly marctlExecutionCredentials = new MarctlExecutionCredentialControl((envelope) =>
    this.sendEnvelope(envelope)
  );
  private readonly operator = new WorkbenchOperatorControl((frame) => this.sendEnvelope(frame));
  private readonly browserUse = new BrowserUseControl((envelope) => this.sendEnvelope(envelope));
  private readonly upgradeCredentials = new NodeUpgradeCredentialControl((envelope) =>
    this.sendEnvelope(envelope)
  );
  private readonly nodeRequests: NodeRequestService;
  private readonly connectionLifecycle: NodeConnectionLifecycleService;
  private readonly connectorSync: ConnectorSyncService;
  private readonly connectorIpc = new ConnectorCredentialIpcService();
  private readonly memoryChannel = new MemoryRecallChannel((payload) =>
    this.send('conversation.memory.recall', payload)
  );
  private readonly runtimeCredentials = new RuntimeCredentialControlService({
    send: (envelope) => this.sendEnvelope(envelope)
  });
  private readonly marAgentRuntimeModels = new MarAgentRuntimeModelFactory(this.runtimeCredentials);
  private readonly webToolService = new WebToolService(() => this.config);
  private readonly marAgentModelTransportTests = new MarAgentModelTransportTestService({
    modelFactory: this.marAgentRuntimeModels
  });
  private readonly chatgptLogins = new ChatgptLoginService(() => {
    if (!this.config) throw new Error('NODE_CONFIG_UNAVAILABLE');
    return nodeDataDirectory(this.config, this.configPath);
  });
  private readonly lifecycle: NodeLifecycle<
    NonNullable<Awaited<ReturnType<PlannedRestartHandoff['capture']>>>
  >;
  private get stopped(): boolean {
    return this.lifecycle.stopped;
  }
  private config: NodeConfig | undefined;
  private readonly capabilitiesProvided: boolean;
  private capabilities: NodeCapabilities;
  private readonly systemStatus = new SystemStatusReporter();
  private readonly capabilityDetector: () => NodeCapabilities | Promise<NodeCapabilities>;
  private readonly conversationHostingProbe: ConversationHostingProbe;
  private readonly conversationHosting: ConversationHostingLifecycleService;
  private readonly configPath: string | undefined;
  private readonly reconnect: boolean;
  private readonly claudeApprovalTimeoutMs: number;
  private readonly workbenchEventService: WorkbenchEventService = new WorkbenchEventService({
    send: (envelope) => this.sendEnvelope(envelope),
    accepts: (category, payload) => {
      const sessionId = workbenchPayloadSessionId(
        (id) => this.runtime.getRun(id),
        category,
        payload
      );
      return sessionId === undefined || !this.sessionIdentityService.bootstrapIds.has(sessionId);
    },
    projection: {
      getRun: (id) => this.runtime.getRun(id),
      conversationTurnForRun: (id) => this.runtime.conversationTurnForRun(id),
      progress: (sessionId) => marctlSessionProgress(this.runtime, sessionId)
    },
    emitRealtime: (sessionId, event) =>
      this.nativeSessionWatchService.emitRealtime(sessionId, event)
  });
  private readonly fakeRunner: FakeTestRunner | undefined;
  private readonly fakeScript: NodeConnectorOptions['fakeScript'];
  private readonly runEventBridge: NodeRunEventBridge;
  private readonly workspaceCoordinator: NodeWorkspaceCoordinator;
  private readonly sessionIdentityService: SessionIdentityService;
  private readonly nativeSessionProjectionService: NativeSessionProjectionService;
  private readonly conversationHistoryService: ConversationHistoryService;
  private readonly promptCompletion: PromptCompletionNodeService;
  private readonly conversationSegmentService: ConversationSegmentService;
  private readonly runnerInteractionService: RunnerInteractionService;
  private readonly managedRunnerSessions: ManagedRunnerSessionService;
  private readonly sessionPresentationService: SessionPresentationService;
  private readonly sessionLifecycleService: SessionLifecycleService;
  private readonly externalSessionResumeService: ExternalSessionResumeService;
  private readonly sessionMessageService: SessionMessageService;
  private readonly agentNetworkService: AgentNetworkService;
  private readonly sessionCatalogService: SessionCatalogService;
  private readonly sessionCommandService: SessionCommandService;
  private readonly runAttachmentService: RunAttachmentService;
  private readonly modelResourcePublicationService: ModelResourcePublicationService;
  private readonly fileChannel: NodeFileChannel;
  private readonly dataChannel: NodeDataChannel;
  private readonly codexClient: CodexRunner;
  private readonly codexRunController: CodexManagedRunController<RunnerImageAttachment>;
  private readonly claudeClient: ClaudeCodeRunner;
  private readonly openCodeClient: OpenCodeRunner;
  private readonly marAgentClient: MarAgentRunner;
  private readonly marAgentRunController: MarAgentManagedRunController;
  private readonly computerUseProvider: MarComputerUseProvider;
  private readonly desktopAttachmentRegistry = new DesktopAttachmentRegistry();
  private readonly computerUseEnablement: ComputerUseEnablementService;
  private readonly configMutations = new NodeConfigMutations();
  private readonly openCodeRunController: OpenCodeManagedRunController;
  private readonly claudeRunController: ClaudeManagedRunController<RunnerImageAttachment>;
  private readonly runners: RunnerRegistry;
  private readonly sessionContextService: SessionContextService;
  private readonly runWorkbenchService: RunWorkbenchService;
  private readonly sessionQueryService: SessionQueryService;
  private readonly continuousRunCoordinator: ContinuousRunCoordinator<RunnerImageAttachment>;
  private readonly workspaceQueueWorkbenchService: WorkspaceQueueWorkbenchService;
  private readonly operationRouter = new NodeOperationRouter();
  private readonly automationAdmission: AutomationExecutionAdmission;
  private readonly automationSessionRemovals: AutomationSessionRemovals;
  private gitExecutionService: GitExecutionService | undefined;
  private readonly gitOperationService = new GitOperationService({
    git: () => this.gitExecution(),
    workspace: async (input) => {
      const session =
        typeof input.sessionId === 'string'
          ? (this.runtime.getAgentSession(input.sessionId) ??
            (await this.nativeSessionProjectionService.resolveCurrent(input.sessionId)))
          : undefined;
      const workspaceId =
        session?.workspaceId ??
        (typeof input.workspaceId === 'string' ? input.workspaceId : undefined);
      return workspaceId === undefined ? undefined : this.database?.getWorkspace(workspaceId);
    },
    runActive: (id) => {
      const run = this.runtime.getRun(id);
      return run !== undefined && !['SUCCEEDED', 'FAILED', 'INTERRUPTED'].includes(run.status);
    }
  });
  private readonly runnerService: RunnerService;
  private readonly workbenchManifestService: WorkbenchManifestService;
  private readonly terminalService: TerminalService;
  private readonly workspaceService: WorkspaceService;
  private readonly commandStates = new CommandStateStore();
  private readonly goalRuntime = new GoalRuntime(() => undefined);
  private readonly marctlGuideMcp = new MarctlGuideMcp(
    (scope) => this.runtime.getAgentSession(scope.sessionId)?.workspaceId === scope.workspaceId
  );
  private readonly goalMcpBridge = new GoalMcpBridge(
    this.goalRuntime,
    (sessionId) => this.goalCoordinator.changed(sessionId),
    (capability) => this.runtime.resolveMcpExecution(capability)?.sessionId
  );
  private readonly scheduleMcpBridge = new ScheduleMcpBridge(
    async (capability) => {
      const scope = { ...capability, userId: capability.actorUserId };
      const run = this.runtime.resolveMcpExecution(scope);
      if (run === undefined) return undefined;
      const session = this.runtime.getAgentSession(run.sessionId);
      if (session === undefined) return undefined;
      const sessionId =
        session.externalSessionId ?? (await this.sessionIdentityService.wait(session.id));
      return this.runtime.resolveMcpExecution(scope)?.sessionId === sessionId
        ? sessionId
        : undefined;
    },
    (scope, action, payload, signal) => {
      const session = this.runtime.getAgentSession(scope.sessionId);
      if (session === undefined || session.workspaceId !== scope.workspaceId)
        throw new Error('SCHEDULE_CAPABILITY_STALE');
      return this.scheduledRunAuthorization
        .invokeAutomationTool(
          {
            workspaceId: scope.workspaceId,
            sessionId: scope.sessionId,
            runner: session.runner,
            userId: scope.actorUserId,
            command: { ...(payload as Record<string, unknown>), action }
          },
          signal
        )
        .then((result) => {
          if (
            action === 'update' &&
            isPlainRecord(payload) &&
            isPlainRecord(result) &&
            result.status === 'PENDING' &&
            typeof result.proposalId === 'string'
          )
            this.send('automation.notification', {
              kind: 'proposal',
              workspaceId: scope.workspaceId,
              taskId: payload.taskId,
              proposalId: result.proposalId
            });
          return result;
        });
    }
  );
  private readonly marMcpBridge = new MarMcpBridge(
    (capability) => resolveMarCapability(this.runtime, capability),
    {
      supported: () => this.notificationChannelControl.supportsChannels(),
      send: (request) => this.notificationChannelControl.notification(request)
    },
    (workspaceId) => this.database?.getWorkspace(workspaceId)?.path
  );
  private readonly runnerUsageReader: RunnerUsageReader;
  private readonly terminalManager: TerminalManager;
  private readonly upgradeCoordinator: NodeUpgradeCoordinator;
  private readonly workspaceResources: ReturnType<typeof composeWorkspaceResources>;
  private readonly workspaceWatchService: ReturnType<typeof composeWorkspaceResources>['watch'];
  private readonly workspaceSessionService: ReturnType<
    typeof composeWorkspaceResources
  >['sessions'];
  private readonly workspaceFileService: ReturnType<typeof composeWorkspaceResources>['files'];
  private readonly workspaceUploadService: ReturnType<typeof composeWorkspaceResources>['uploads'];
  private readonly invalidateWorkspaceFiles: ReturnType<
    typeof composeWorkspaceResources
  >['invalidateFiles'];
  private directTransferService: DirectTransferService | undefined;
  private browserService: BrowserNodeService | undefined;
  private relayDesktopService: RelayDesktopService | undefined;
  private desktopRuntime:
    X11RemoteDesktopRuntime | WindowsRemoteDesktopRuntime | MacosRemoteDesktopRuntime | undefined;
  private desktopDiscovery: Promise<void> | undefined;
  private desktopStarting: Promise<void> | undefined;
  private desktopDiscoveryAbort: AbortController | undefined;
  private desktopDiscoveryEpoch = 0;

  private attachmentTemporaryRoot(): string {
    if (this.config === undefined) throw new Error('NODE_CONFIG_UNAVAILABLE');
    return resolve(nodeDataDirectory(this.config, this.configPath), 'temp-files');
  }
  private readonly workspaceChangeService = new WorkspaceChangeService();
  private readonly workspaceWorkbenchService: WorkspaceWorkbenchService;
  private readonly publishWorkspaceSession: (payload: unknown) => void;
  private database: NodeDatabase | undefined;
  private readonly recentRunProjectionService = new RecentRunProjectionService((message) =>
    this.send('recent-runs', message)
  );
  /** Runtime/session state is intentionally not persisted to Node SQLite. */
  private readonly runtime = new NodeRuntimeState(
    () => this.config?.nodeId ?? 'runtime-node',
    (workspaceId) => this.database?.getWorkspace(workspaceId),
    Date.now,
    (run, session, userMessage, pendingAttention) => {
      this.recentRunProjectionService.record(run, session, userMessage, pendingAttention);
      if (run.completedAt !== null) {
        if (run.runner === 'mar-agent') this.marAgentRunController.closeRun(run.id);
        this.orchestration.release(run.id, run.workspaceId);
      }
    }
  );
  private readonly orchestration = new NodeOrchestration(
    new WhiteboardService({
      store: () => {
        if (!this.database) throw new Error('NODE_DATABASE_UNAVAILABLE');
        return new WhiteboardStore(this.database.raw);
      },
      activeRun: (id) => {
        const run = this.runtime.getRun(id);
        if (
          run?.id === id &&
          run.runner === 'mar-agent' &&
          run.completedAt === null &&
          run.status !== 'CANCELLING' &&
          Number.isSafeInteger(run.initiatedByUserId) &&
          this.runtime.activeSessionRun(run.sessionId)?.id === id &&
          this.database?.getWorkspace(run.workspaceId)
        )
          return run;
        return undefined;
      },
      activeOwnerRunId: (owner) => this.runtime.activeSessionRun(owner)?.id,
      boardInWorkspace: (owner, workspaceId) => {
        const session = this.database?.getSessionRecord(owner);
        return session?.workspaceId === workspaceId && session.runner === 'mar-agent';
      },
      changed: (workspaceId, kind) => {
        // A sharing change can update the entry badge even with the network dialog closed.
        void this.workspaceWorkbenchService?.invalidateTopic(
          workspaceId,
          kind === 'sharing' ? 'sessionNavigation' : 'collaboration'
        );
      },
      canRecover: (run, owner) => {
        if (this.database?.getSessionRecord(owner)?.workspaceId !== run.workspaceId) return false;
        try {
          assertSessionControlOwner(this.runtime, owner, run.initiatedByUserId);
          return true;
        } catch {
          return false;
        }
      }
    })
  );
  private readonly goalCoordinator: GoalContinuationCoordinator;
  private readonly metrics = new NodeMetrics();
  private readonly agentNetworkObservations = new AgentNetworkObservations();
  private readonly agentNetworkProjection: AgentNetworkRunProjection;
  private readonly runEventService: RunEventService;

  private readonly sessionWatchSlots = new SessionWatchSlotCoordinator();
  private readonly nativeSessionWatchService: NativeSessionWatchService;

  private serverHttpOrigin() {
    if (!this.config) return undefined;
    const url = new URL(this.config.serverUrl);
    if (url.protocol === 'ws:') url.protocol = 'http:';
    if (url.protocol === 'wss:') url.protocol = 'https:';
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : undefined;
  }

  constructor(options: NodeConnectorOptions = {}) {
    this.automationSessionRemovals = new AutomationSessionRemovals(
      () => (this.controlChannel.connected() ? this.database?.raw : undefined),
      (removal) => this.send('automation.session.removed', removal)
    );
    this.config = options.config;
    this.systemStatus.staggerByNode(this.config?.nodeId);
    this.configPath = options.configPath;
    this.connectorSync = new ConnectorSyncService({
      config: () => this.config,
      ...(this.configPath === undefined ? {} : { configPath: this.configPath }),
      onCapabilityChange: () => void this.connectionLifecycle?.refreshCapabilities()
    });
    const connectorLoader = new ConnectorExecutionLoader({
      credentialIpc: this.connectorIpc,
      resolveStaticCredential: connectorCredentialResolver(() => this.config),
      createCodexProvider: (ticket, context) =>
        this.marAgentRuntimeModels.createConnectorCredentialProvider(ticket, context)
    });
    const acquireConnectors = (selected: Parameters<typeof acquireConnectorVersions>[1]) =>
      acquireConnectorVersions(this.connectorSync, selected);
    this.claudeApprovalTimeoutMs = options.claudeApprovalTimeoutMs ?? CLAUDE_APPROVAL_TIMEOUT_MS;
    this.capabilitiesProvided = options.capabilities !== undefined;
    this.capabilities = {
      ...(options.capabilities ?? unavailableCapabilities()),
      miniApps: { apiVersion: miniAppsApiVersion },
      automationExecution: {
        apiVersion: automationExecutionApiVersion,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone
      },
      systemStatus: { apiVersion: 1 }
    };
    this.conversationHostingProbe = options.conversationHostingProbe ?? probeBubblewrap;
    this.conversationHosting = new ConversationHostingLifecycleService({
      config: () => this.config,
      configPath: this.configPath,
      database: () => this.database,
      capabilities: () => this.capabilities,
      probe: this.conversationHostingProbe,
      runtime: {
        recordSystemStatus: (...args) => this.systemStatus.record(...args),
        publishModelResource: (image, context) =>
          this.modelResourcePublicationService.publish(
            {
              conversationId: context.conversationId,
              sessionId: context.sessionId,
              homeDirectory: context.homeDirectory
            },
            image
          ),
        webSearch: (input, signal) => this.webToolService.webSearch(input, signal),
        webFetch: (input, signal, scope) =>
          this.webToolService.webFetch(input, signal, scope, false),
        invalidateWebSession: (home, sessionId) => {
          if (sessionId === undefined) this.webToolService.clearHostedStorage(home);
          else this.webToolService.clearSession(webSessionScope('hosted', home, sessionId));
        },
        connectorLoader,
        modelFactory: this.marAgentRuntimeModels,
        registerNativeImages: (runId, roots, images) =>
          this.runAttachmentService.registerNativeImages(runId, roots, images, {
            reuseCachedRunImages: false
          })
      },
      host: {
        browser: {
          capability: () => this.browserCapability().browser,
          close: async (id) => this.browserService?.closeConversation(id),
          allowed: (scope, signal) => this.browserUse.allowed(scope, signal),
          execute: async (...args) => {
            if (!this.browserService) throw new Error('BROWSER_UNAVAILABLE');
            return this.browserService.agentAction(...args);
          }
        },
        temporaryEnvironment: (target) =>
          this.scheduledRunAuthorization.temporaryEnvironment(target),
        personalAgentTool: (request, signal) =>
          this.scheduledRunAuthorization.invokePersonalAgent(request, signal),
        operator: this.operator,
        miniApps: {
          changed: () => this.scheduledRunAuthorization.miniAppChanged(),
          available: () => this.scheduledRunAuthorization.supportsMiniApps(),
          invoke: (request, signal, zip) =>
            invokeMarapp(this.config, this.serverHttpOrigin(), request, signal, zip)
        },
        automationTool: (request, signal) =>
          this.scheduledRunAuthorization.invokeAutomationTool(request, signal),
        allowedConversationCleanup: (id) =>
          this.scheduledRunAuthorization.allowedConversationCleanup(id),
        notify: (request) => this.notificationChannelControl.notification(request),
        scheduling: {
          supportsAutomation: () => this.scheduledRunAuthorization.supportsConversation(),
          supportsNotification: () => this.notificationChannelControl.supportsConversation(),
          wake: () => this.wakeAutomationScheduler(),
          beginConversation: (...args) => this.automationAdmission.beginConversation(...args),
          removeConversationQueueItem: (...args) =>
            this.automationAdmission.removeConversationQueueItem(...args),
          observeConversation: (...args) => this.automationAdmission.observeConversation(...args)
        },
        acquireConnectors,
        modelUsage: (grant, usage) => {
          const runId = usage.executionId ?? usage.requestId;
          this.modelUsage.bind(runId, grant, usage.sessionId, 'mar-agent');
          this.modelUsage.record(runId, normalizeMarAgentUsage(usage));
          this.modelUsage.release(runId);
        },
        nodeGeneration: () => this.nodeGeneration,
        sessionWatchSlots: this.sessionWatchSlots,
        emitWatchEvent: (payload) => this.send('watch.event', payload),
        recentRuns: this.recentRunProjectionService,
        nextWorkbenchEvent: (payload) => this.workbenchEventService.next('conversation', payload),
        emitWorkbenchEvent: (event) => this.workbenchEventService.publish(event),
        memoryRecall: this.memoryChannel.recall,
        sendConversationDirectoryChange: (type, payload) => this.send(type, payload),
        controlConnected: () => this.controlChannel.connected(),
        readImage: (runId, imageRef, gifPreview) =>
          this.runAttachmentService.readNative(runId, imageRef, gifPreview),
        assertCanStartWork: () => {
          if (this.upgradeCoordinator.pending()) throw new Error('NODE_UPGRADE_PENDING');
        }
      }
    });
    const hasLiveUpgradeProgress = options.supervisorUpgradeHandoff !== undefined;
    const hasLegacyUpgrade =
      !hasLiveUpgradeProgress &&
      options.upgradeReady !== undefined &&
      process.env['MAR_NODE_SUPERVISED'] === '1' &&
      process.env['MAR_QUICK_START_OWNER'] !== '1';
    const projectUpgradeMetadata = (metadata: NodeCapabilities['metadata']) =>
      upgradeMetadata(
        metadata,
        this.upgradeCoordinator.snapshot(),
        hasLiveUpgradeProgress,
        hasLiveUpgradeProgress || hasLegacyUpgrade,
        this.upgradeCoordinator.legacyResult(),
        hasLegacyUpgrade ? this.upgradeCoordinator.legacyStartupEvidence() : undefined,
        this.upgradeCoordinator.installationResult()
      );
    this.upgradeCoordinator = new NodeUpgradeCoordinator(
      () => {
        if (this.config === undefined) throw new Error('NODE_CONFIG_UNAVAILABLE');
        return nodeUpgradeRequestPath(nodeDatabasePath(this.config, this.configPath));
      },
      () => this.runtime.activeExecutionCount(),
      () => {
        this.capabilities = {
          ...this.capabilities,
          metadata: projectUpgradeMetadata(this.capabilities.metadata)
        };
        this.controlChannel?.send('capabilities', this.capabilities);
      },
      options.upgradeReady ??
        (() => {
          throw new Error('NODE_UPGRADE_HANDOFF_UNAVAILABLE');
        }),
      Date.now,
      options.supervisorUpgradeHandoff === undefined
        ? undefined
        : async (attemptId, targetVersion) => {
            const credential = await this.upgradeCredentials.request(attemptId);
            await options.supervisorUpgradeHandoff!.handoff({
              attemptId,
              targetVersion,
              credential
            });
          },
      // Compose work owners other than active Runs, which the coordinator checks itself.
      // Each admission owner checks pending() before accepting work.
      () =>
        !this.operationAdmission.hasInFlightUpgradeGuardedWork() &&
        this.runtime.activeWorkspaceLeaseCount() === 0 &&
        this.runtime.pendingQueueItemCount() === 0 &&
        !this.runtime.hasSessionHistoryMutations() &&
        !this.goalCoordinator.hasPendingContinuations() &&
        !this.continuousRunCoordinator.hasPendingDispatches() &&
        !this.automationAdmission.hasPendingAdmissions() &&
        !this.terminalManager.hasActiveTerminals() &&
        !this.conversationHosting.hasActiveRuns(),
      hasLegacyUpgrade
        ? (attemptId) => this.upgradeCredentials.authorizeLegacy(attemptId)
        : undefined
    );
    this.capabilities = {
      ...this.capabilities,
      metadata: projectUpgradeMetadata(this.capabilities.metadata)
    };
    const detect = options.capabilityDetector ?? detectCapabilitiesAsync;
    this.capabilityDetector = async () => {
      const { browser: _reportedBrowser, ...capabilities } = await detect();
      if (!this.stopped) await this.initializeDesktopRuntime();
      return this.projectRemoteDesktopCapability(
        this.projectComputerUseCapability(
          await this.conversationHosting.project({
            ...capabilities,
            ...this.browserCapability(),
            miniApps: { apiVersion: miniAppsApiVersion },
            automationExecution: {
              apiVersion: automationExecutionApiVersion,
              timezone: Intl.DateTimeFormat().resolvedOptions().timeZone
            },
            metadata: projectUpgradeMetadata(capabilities.metadata)
          })
        )
      );
    };
    this.reconnect = options.reconnect ?? true;
    const composedRunners = composeRunners(options);
    this.fakeRunner = composedRunners.fake;
    this.fakeScript = options.fakeScript;
    this.runAttachmentService = new RunAttachmentService(
      (session) => this.runners.require(session.runner).nativeImageRoots(session),
      (sessionId) =>
        this.runtime.activeSessionRun(sessionId) !== undefined ||
        this.runtime.sessionQueue(sessionId).itemIds.length > 0,
      () => this.attachmentTemporaryRoot()
    );
    this.modelResourcePublicationService = new ModelResourcePublicationService({
      directory: () => resolve(nodeDataDirectory(this.config!, this.configPath), 'model-resources'),
      nodeId: () => this.config?.nodeId,
      origin: () => this.serverHttpOrigin()
    });
    this.codexClient = composedRunners.codex;
    this.codexRunController = new CodexManagedRunController(this.codexClient, {
      available: () => this.capabilities.codex.available,
      intercepted: () => this.fakeRunner !== undefined,
      isExecutionActive: (runId) => this.runtime.isExecutionActive(runId),
      executionAccepted: (runId) => this.runtime.executionAccepted(runId),

      adopt: (input) => this.runtime.adoptRun(input),
      session: (sessionId) => this.runtime.getAgentSession(sessionId),
      runStatus: (runId) => this.runtime.getRun(runId)?.status,
      run: (runId) => this.runtime.getRun(runId),
      interrupted: (runId) => this.runtime.isExecutionInterruptRequested(runId),
      parseAttachments: parseRunnerImageAttachments,
      materialize: (runId, attachments) =>
        this.runAttachmentService.materializeCodex(runId, attachments),
      completeCancelled: (runId) => this.runnerInteractionService.completeCancelledRun(runId),
      promoteSession: (sessionId, nativeSessionId) =>
        this.sessionIdentityService.promote(sessionId, nativeSessionId),
      send: (type, payload) => this.send(type, payload),
      emit: (runId, eventType, payload, status) =>
        this.runEventBridge.emitRun(runId, eventType, payload, status),
      nativeGoalUpdated: (runId, goal) => this.goalCoordinator.handleNativeGoalUpdate(runId, goal),
      cancel: (runId, threadId, turnId, cwd, status) =>
        this.runnerInteractionService.cancelCodexTurn(runId, threadId, turnId, cwd, status),
      createApproval: (input) => this.runnerInteractionService.createCodexApproval(input),
      publishApproval: (input) => this.runnerInteractionService.publishApproval(input),
      emitItem: (runId, item) => this.emitConversationItem(runId, item),
      appendImages: (runId, images) =>
        this.runAttachmentService.append(runId, images.filter(isRunnerImageAttachment)),
      syncTitle: async (sessionId, nativeSessionId, cwd) => {
        await this.managedRunnerSessions.refreshTitle(sessionId, nativeSessionId, cwd);
      },
      commandState: (sessionId, commandId) => this.commandStates.get(sessionId, commandId),
      setCommandState: (sessionId, state) => this.commandStates.set(sessionId, state),
      clearCommandState: (sessionId, commandId) => this.commandStates.clear(sessionId, commandId),
      commandStates: (sessionId) => this.commandStates.list(sessionId),
      hasActiveSessionLease: (sessionId) => this.runtime.hasActiveSessionLease(sessionId),
      fast: (input) =>
        this.executeNodeOperation('runner.command.execute', {
          runner: 'codex',
          commandId: 'fast',
          input
        })
    });
    this.codexClient.onNotification((notification) =>
      this.codexRunController.handleNotification(notification)
    );
    this.claudeClient = composedRunners.claude;
    this.openCodeClient = composedRunners.openCode;
    this.marAgentClient = composedRunners.marAgent;
    this.marAgentClient.setGeneratedImageRegistrar((session, images) =>
      this.runAttachmentService.registerNative(session, images)
    );
    const managedComputerUseRuntime = new ManagedComputerUseRuntime();
    this.computerUseProvider = new MarComputerUseProvider(
      () => this.config?.computerUse?.enabled === true,
      {
        createAdapter: async () =>
          new CuaDriverAdapter({
            runtimeDirectory: await managedComputerUseRuntime.directoryForExecution()
          })
      }
    );
    this.computerUseEnablement = new ComputerUseEnablementService({
      mutations: this.configMutations,
      config: () => this.config,
      setConfig: (config) => {
        this.config = config;
        this.systemStatus.staggerByNode(config.nodeId);
      },
      configPath: this.configPath,
      provider: this.computerUseProvider,
      publish: (capability) => {
        this.capabilities = { ...this.capabilities, computerUse: capability };
        this.send('capabilities', this.capabilities);
      }
    });
    this.capabilities = this.projectComputerUseCapability(this.capabilities);
    this.marAgentRunController = new MarAgentManagedRunController(
      this.marAgentClient,
      {
        createApproval: (input) => this.runtime.createApproval(input),
        publishApproval: (input) => this.runnerInteractionService.publishApproval(input),
        isExecutionActive: (runId) => this.runtime.isExecutionActive(runId),
        executionAccepted: (runId) => this.runtime.executionAccepted(runId),

        adopt: (input) => this.runtime.adoptRun(input),
        promote: (sessionId, nativeSessionId) => {
          this.sessionIdentityService.promote(sessionId, nativeSessionId);
          this.agentNetworkObservations.promote(sessionId, nativeSessionId);
        },
        customTitle: (sessionId) => this.runtime.getAgentSession(sessionId)?.customTitle,
        syncTitle: (nativeSessionId, cwd) =>
          this.managedRunnerSessions.refreshTitle(nativeSessionId, nativeSessionId, cwd),
        captureTitleUsage: (runId) => this.modelUsage.captureRecorder(runId),
        recordExecutionModel: (sessionId, modelId, upstreamModelId) =>
          this.runtime.recordExecutionModel(sessionId, modelId, upstreamModelId),
        settleSdkInitialInput: (...args) =>
          this.continuousRunCoordinator.settleSdkInitialInput(...args),
        emit: (runId, eventType, payload, status, uncommittedClientMessageId) =>
          this.runEventBridge.emitRun(
            runId,
            eventType,
            payload,
            status,
            uncommittedClientMessageId
          ),
        recordSystemStatus: (...args) => this.systemStatus.record(...args),
        emitItem: (executionId, item) => {
          if (item.sourceExecutionId === undefined)
            return this.emitConversationItem(executionId, item);
          this.runEventService.flushPendingText(executionId);
          const correction = this.runtime.settleEarlierItem(
            executionId,
            item.sourceExecutionId,
            item
          );
          if (correction !== undefined) this.emitWorkbenchEvent('conversation', correction);
        },
        refreshContext: (runId, options) => {
          const sessionId = this.runtime.getRun(runId)?.sessionId;
          if (sessionId !== undefined) this.sessionContextService.schedule(sessionId, options);
        },
        run: (runId) => this.runtime.getRun(runId),
        commandState: (sessionId, commandId) => this.commandStates.get(sessionId, commandId),
        setCommandState: (sessionId, state) => this.commandStates.set(sessionId, state),
        clearCommandState: (sessionId, commandId) => this.commandStates.clear(sessionId, commandId),
        commandStates: (sessionId) => this.commandStates.list(sessionId),
        webSearch: (input, signal) => this.webToolService.webSearch(input, signal),
        webFetch: (input, signal, scope) => this.webToolService.webFetch(input, signal, scope),
        operator: this.operator,
        browserUse: async (runId, cliScope, signal) => {
          const run = this.runtime.getRun(runId);
          const browser = this.browserService;
          if (
            !browser ||
            !run?.initiatedByUserId ||
            run.source === 'SCHEDULED' ||
            !this.runtime.getAgentSession(run.sessionId)
          )
            return;
          const scope = { workspaceId: run.workspaceId, userId: run.initiatedByUserId };
          const allowed = async (checkSignal: AbortSignal) =>
            this.browserService === browser && (await this.browserUse.allowed(scope, checkSignal));
          // The dispatch snapshot controls exposure; every actual use still checks current access.
          const execution = { cliScope, signal, allowed };
          return browserTool(
            (action, actionSignal) => browser.agentAction(scope, action, execution, actionSignal),
            () => {
              const event = this.workbenchEventService.next('conversation', {
                kind: 'browser-present',
                sessionId: run.sessionId,
                userId: scope.userId
              });
              // No broadcast fallback or history entry when no live pane owns this run.
              if (event) this.nativeSessionWatchService.emitRealtime(run.sessionId, event);
            }
          );
        },
        registerGeneratedImages: (runId, nativeSessionId, images) => {
          const turn = this.runtime.conversationTurnForRun(runId);
          const session =
            turn === undefined ? undefined : this.runtime.getAgentSession(turn.sessionId);
          return session === undefined
            ? []
            : this.marAgentClient.registerGeneratedImages(session, nativeSessionId, images);
        }
      },
      {
        connectorLoader,
        modelFactory: this.marAgentRuntimeModels,
        openSessionStore: () => openJsonlSessionStore(homedir()),
        attachOrchestrationContext: (sessionId, currentExecution) => {
          const observations = this.agentNetworkObservations.attach(sessionId);
          const current = () => {
            const executionId = currentExecution();
            if (executionId === undefined) return undefined;
            const run = this.runtime.getRun(executionId);
            return run && this.runtime.currentExecutionId(run.id) === executionId ? run : undefined;
          };
          return {
            collect: observations.collect.bind(observations),
            close: observations.close.bind(observations),
            ...this.orchestration.context(() => current()?.id, observations),
            invoke: agentNetworkInvoke({
              sessionId,
              runtime: this.runtime,
              coordinator: this.continuousRunCoordinator,
              service: this.agentNetworkService
            }),
            whiteboard: (
              executionId: string,
              input: import('./orchestration/whiteboard/whiteboard-tool.js').WhiteboardToolInput
            ) => {
              const { run } = requireOrchestrationExecution({
                sessionId,
                executionId,
                runtime: this.runtime,
                coordinator: this.continuousRunCoordinator
              });
              return invokeWhiteboard(this.orchestration.whiteboard, run.id, input, (ownerId) => {
                const live = this.runtime.getAgentSessionById(ownerId);
                const stored = this.database?.getSessionRecord(ownerId);
                const liveTitle = live?.workspaceId === run.workspaceId ? live : undefined;
                const storedTitle =
                  stored?.workspaceId === run.workspaceId ? stored.metadata : undefined;
                return (
                  liveTitle?.customTitle ??
                  storedTitle?.customTitle ??
                  liveTitle?.runnerTitle ??
                  storedTitle?.runnerTitle ??
                  undefined
                );
              });
            },
            resources: async (signal: AbortSignal) => {
              signal.throwIfAborted();
              const currentSession = this.runtime.getAgentSessionById(sessionId);
              if (!currentSession) return [];
              const currentSessionId = currentSession.id;
              const run = this.runtime.activeSessionRun(currentSessionId);
              if (!run || !run.initiatedByUserId) return [];
              const data = await this.sessionCatalogService.listRegisteredChildren(
                currentSession.workspaceId,
                currentSessionId
              );
              signal.throwIfAborted();
              const truncated = data.nextCursor != null;
              if (data.sessions.length === 0 && !truncated) return [];
              return [
                `Child Sessions (use agent_list for details): ${JSON.stringify({
                  sessions: data.sessions,
                  truncated
                }).replace(/[<>&]/g, (c) =>
                  c === '<' ? '\\u003c' : c === '>' ? '\\u003e' : '\\u0026'
                )}`
              ];
            }
          };
        },
        publishModelResource: (image, context) => {
          const session = this.runtime.getAgentSession(context.ownerSessionId);
          if (session === undefined) throw new Error('RUN_SESSION_NOT_FOUND');
          return this.modelResourcePublicationService.publish(
            {
              workspaceId: session.workspaceId,
              sessionId: context.sessionId,
              homeDirectory: context.homeDirectory
            },
            image
          );
        },
        retainEnvironment: (environment) => this.gitExecution().retain(environment),
        computerUse: this.computerUseProvider
      }
    );
    this.marAgentClient.setSessionResourceReleaser((sessionId) =>
      this.marAgentRunController.releaseSession(sessionId)
    );
    this.marAgentClient.setWebSessionInvalidator((sessionId) =>
      this.webToolService.clearSession(webSessionScope('workspace', homedir(), sessionId))
    );
    this.openCodeRunController = new OpenCodeManagedRunController(
      this.openCodeClient,
      {
        intercepted: () => this.fakeRunner !== undefined,
        isExecutionActive: (runId) => this.runtime.isExecutionActive(runId),
        executionAccepted: (runId) => this.runtime.executionAccepted(runId),

        parseAttachments: parseRunnerImageAttachments,
        persistAttachments: async (_cwd, runId, attachments) => {
          const run = this.runtime.getRun(runId);
          if (run === undefined) throw new Error('RUN_NOT_FOUND');
          const storageRunId = `${runId}-opencode-images`;
          const paths = await this.runAttachmentService.persistFiles(
            run.workspaceId,
            storageRunId,
            attachments
          );
          this.runAttachmentService.retainSessionFiles(run.sessionId, storageRunId);
          return paths;
        },
        emit: (runId, eventType, payload, status) =>
          this.runEventBridge.emitRun(runId, eventType, payload, status),
        emitItem: (runId, item) => this.emitConversationItem(runId, item),
        adopt: (input) => this.runtime.adoptRun(input),
        run: (runId) => {
          const run = this.runtime.getRun(runId);
          if (run === undefined) throw new Error('RUN_NOT_FOUND');
          return run;
        },
        hasActiveSessionLease: (sessionId) => this.runtime.hasActiveSessionLease(sessionId),
        promote: (sessionId, nativeSessionId) =>
          this.sessionIdentityService.promote(sessionId, nativeSessionId),
        rememberNative: (nativeSessionId, sessionId) =>
          this.managedRunnerSessions.remember(nativeSessionId, sessionId),
        send: (type, payload) => this.send(type, payload),
        createApproval: (input) => this.runtime.createApproval(input),
        expireApproval: (approvalId) => {
          this.runtime.expireApproval(approvalId);
        },
        publishApproval: (input) => this.runnerInteractionService.publishApproval(input),
        commandState: (sessionId, commandId) => this.commandStates.get(sessionId, commandId),
        setCommandState: (sessionId, state) => this.commandStates.set(sessionId, state),
        clearCommandState: (sessionId, commandId) => this.commandStates.clear(sessionId, commandId),
        commandStates: (sessionId) => this.commandStates.list(sessionId)
      },
      this.claudeApprovalTimeoutMs
    );
    this.claudeRunController = new ClaudeManagedRunController(this.claudeClient, {
      intercepted: () => this.fakeRunner !== undefined,
      isExecutionActive: (runId) => this.runtime.isExecutionActive(runId),
      executionAccepted: (runId) => this.runtime.executionAccepted(runId),

      parseAttachments: parseRunnerImageAttachments,
      emit: (runId, eventType, payload, status) =>
        this.runEventBridge.emitRun(runId, eventType, payload, status),
      adopt: (input) => this.runtime.adoptRun(input),
      run: (runId) => this.runtime.getRun(runId),
      hasActiveSessionLease: (sessionId) => this.runtime.hasActiveSessionLease(sessionId),
      session: (sessionId) => this.runtime.getAgentSession(sessionId),
      interrupted: (runId) => this.runtime.isExecutionInterruptRequested(runId),
      completeCancelled: (runId) => this.runnerInteractionService.completeCancelledRun(runId),
      requestUserInput: (runId, input, toolUseId) =>
        this.runnerInteractionService.requestClaudeUserInput(runId, input, toolUseId),
      requestApproval: (runId, toolName, input) =>
        this.runnerInteractionService.requestClaudeApproval(runId, toolName, input),
      rememberNative: (nativeSessionId, sessionId) =>
        this.managedRunnerSessions.remember(nativeSessionId, sessionId),
      promote: (sessionId, nativeSessionId) =>
        this.sessionIdentityService.promote(sessionId, nativeSessionId),
      send: (type, payload) => this.send(type, payload),
      emitItem: (runId, item) => this.emitConversationItem(runId, item),
      syncTitle: async (sessionId, nativeSessionId, cwd) => {
        await this.managedRunnerSessions.refreshTitle(sessionId, nativeSessionId, cwd);
      },
      commandState: (sessionId, commandId) => this.commandStates.get(sessionId, commandId),
      setCommandState: (sessionId, state) => this.commandStates.set(sessionId, state),
      clearCommandState: (sessionId, commandId) => this.commandStates.clear(sessionId, commandId),
      commandStates: (sessionId) => this.commandStates.list(sessionId)
    });
    this.runners = composedRunners.registry;
    this.managedRunnerSessions = new ManagedRunnerSessionService(
      this.runtime,
      this.runners,
      (session) =>
        this.emitSessionWorkbenchEvent({
          session: this.sessionPresentationService.present(session)
        })
    );
    this.runnerInteractionService = new RunnerInteractionService({
      runtime: this.runtime,
      codex: () => this.codexClient,
      settleCodexUsage: (runId, turnId) => this.codexRunController.settleUsage(runId, turnId),
      claude: () => this.claudeClient,
      runners: this.runners,
      emitRun: (runId, eventType, payload, status) =>
        this.runEventBridge.emitRun(runId, eventType, payload, status),
      emitItem: (runId, item) => this.emitConversationItem(runId, item),
      approvalTimeoutMs: this.claudeApprovalTimeoutMs,
      publishApproval: (input) => this.runEventBridge.publishApproval(input)
    });
    const sessionProjection = composeSessionProjection({
      database: () => this.database,
      nodeId: () => this.config?.nodeId ?? 'recorded-session',
      runtime: this.runtime,
      runners: this.runners,
      capabilities: () => this.capabilities,
      commands: this.commandStates,
      releaseResumeState: (directIds, projectionIds) =>
        this.externalSessionResumeService.forgetSessions(directIds, projectionIds)
    });
    this.sessionPresentationService = sessionProjection.presentation;
    this.nativeSessionProjectionService = sessionProjection.native;
    this.conversationHistoryService = new ConversationHistoryService({
      runtime: this.runtime,
      runners: this.runners,
      capabilities: () => this.capabilities,
      attachments: this.runAttachmentService,
      snapshotSequence: () => this.workbenchEventService.snapshotSequence(),
      hasActiveRun: (session) => hasActiveRun(this.runtime, session),
      setExternalActivity: (sessionId, activity) =>
        this.externalSessionResumeService.setActivity(sessionId, activity)
    });
    this.conversationSegmentService = new ConversationSegmentService((session, input) =>
      this.conversationHistoryService.read(session, input)
    );
    this.sessionContextService = new SessionContextService({
      runners: this.runners,
      session: (sessionId) => this.runtime.getAgentSession(sessionId),
      stopped: () => this.stopped,
      publish: (payload) => this.emitSessionWorkbenchEvent(payload)
    });
    this.runWorkbenchService = new RunWorkbenchService({
      conversationApprovalPending: (...args) => this.conversationHosting.approvalPending(...args),
      runtime: this.runtime,
      readImage: async (runId, selector, gifPreview) =>
        typeof selector === 'number'
          ? this.runAttachmentService.read(runId, selector)
          : this.runAttachmentService.readNative(runId, selector, gifPreview),
      readModelResource: (input) => this.modelResourcePublicationService.read(input),
      respondUserInput: (runId, requestId, answers) =>
        this.runnerInteractionService.respondUserInput(runId, requestId, answers),
      pauseQueue: (sessionId) => this.workspaceQueueWorkbenchService.pauseSessionQueue(sessionId),
      runInterrupted: (sessionId) => {
        const goalExit = this.goalCoordinator.clearGoalState(sessionId, 'stopped');
        return goalExit === undefined ? undefined : { goalExit };
      },
      emitRun: (runId, eventType, payload, status) =>
        this.runEventBridge.emitRun(runId, eventType, payload, status),
      control: (operation, payload) =>
        this.controlMessages.dispatch(createEnvelope(operation, payload)),
      markInterrupted: (runId) => this.runtime.requestExecutionInterrupt(runId)
    });
    // Session queries borrow Workspace discovery and the catalog through deferred ports;
    // neither port is called until both owners are wired and Node admits requests.
    this.sessionQueryService = new SessionQueryService({
      workSignals: this.workSignals,
      queuedCount: (sessionId) => this.workspaceQueueWorkbenchService.queuedCount(sessionId),
      workspace: (workspaceId) => this.database?.getWorkspace(workspaceId),
      goal: (sessionId) => this.goalRuntime.get(sessionId),
      runtime: this.runtime,
      runners: this.runners,
      resolve: (sessionId, registeredOnly) =>
        this.nativeSessionProjectionService.resolve(sessionId, registeredOnly),
      similar: (sessionId, workspaceId) =>
        this.nativeSessionProjectionService.similarSessionDetails(sessionId, workspaceId),
      present: (session) => this.sessionPresentationService.present(session),
      history: (session, input) => this.conversationHistoryService.read(session, input),
      segments: (session, input) => this.conversationSegmentService.read(session, input),
      historyQuery: {
        service: new SessionHistoryQueryService(
          (session, input) => this.conversationHistoryService.readSearchHistory(session, input),
          (sessions, input, accept) =>
            this.marAgentClient.scanPersistedHistory(sessions, input, accept),
          (session, input) => this.marAgentClient.historyCursorAfter(session, input)
        ),
        marctlCandidates: (workspaceId) =>
          this.sessionCatalogService.marctlHistorySearchCandidates(workspaceId),
        candidates: async (workspaceId, mode) =>
          this.sessionCatalogService.historySearchCandidates(
            workspaceId,
            await this.workspaceSessionService.searchSnapshot(workspaceId, mode)
          )
      },
      context: this.sessionContextService,
      discover: (runner, workspaceId) =>
        this.nativeSessionProjectionService.discover(runner, workspaceId),
      workspaceIdForCwd: (cwd) =>
        this.database?.listWorkspaces().find((candidate) => candidate.path === cwd)?.id
    });
    const resolveExecutionDirectory = async (session: NodeAgentSession): Promise<string> => {
      const workspace = this.database?.getWorkspace(session.workspaceId);
      if (workspace === undefined) throw new Error('WORKSPACE_NOT_FOUND');
      const directory = await resolveWorkspaceExecutionDirectory(workspace.path, session.cwd);
      if (this.database?.getWorkspace(workspace.id)?.path !== workspace.path)
        throw new Error('WORKSPACE_NOT_FOUND');
      return directory;
    };
    this.continuousRunCoordinator = new ContinuousRunCoordinator({
      temporaryEnvironment: (target) => this.scheduledRunAuthorization.temporaryEnvironment(target),
      resolveExecutionDirectory,
      runtime: this.runtime,
      prepareOrchestrationInput: (run, input) => {
        this.orchestration.prepareInput(run.id, input.clientMessageId, input.orchestrationSource);
      },
      mintMarctlExecutionCredential: (input) => this.marctlExecutionCredentials.request(input),
      supportsNativeSteer: (runner) =>
        this.runners.optional(runner)?.supportsNativeSteer() === true,
      steer: (prepared, item, executionId) => {
        const runner = this.runners.require(prepared.executionContext.runner);
        const run = this.runtime.getRun(executionId);
        const releaseOrchestration =
          run &&
          this.orchestration.prepareInput(
            run.id,
            item.clientMessageId,
            prepared.orchestrationSource
          );
        const images = item.attachments.filter(isImageAttachment).map((image) => ({
          name: image.name,
          mimeType: image.mime,
          dataBase64: image.dataBase64
        }));
        return runner
          .steerManagedRun({
            expectedExecutionId: executionId,
            prompt: item.content,
            modelText: prepared.input,
            clientMessageId: item.clientMessageId,
            modelId: prepared.modelId,
            effort: prepared.effort,
            access: prepared.access,
            collaborationMode: prepared.collaborationMode,
            ...(prepared.connectorBindings
              ? { connectorBindings: prepared.connectorBindings }
              : {}),
            images
          })
          .then(
            (result) => {
              if (result.status !== 'accepted') {
                releaseOrchestration?.();
                return result;
              }
              const attachments = this.runAttachmentService.append(
                executionId,
                item.attachments.filter(isImageAttachment)
              );
              return {
                ...result,
                item: {
                  ...result.item,
                  merge: true,
                  payload: {
                    ...result.item.payload,
                    ...(attachments.length ? { attachments } : {})
                  }
                }
              };
            },
            (error: unknown) => {
              releaseOrchestration?.();
              throw error;
            }
          );
      },
      emitQueue: (workspaceId, sessionId) => {
        if (this.runtime.sessionQueue(sessionId).itemIds.length === 0)
          this.wakeAutomationScheduler();
        this.runEventBridge.emitQueue(workspaceId, sessionId);
        this.runAttachmentService.refreshSession(sessionId);
      },
      queueItemRemoved: (item) => {
        if (this.database !== undefined) this.automationAdmission.queuedInputRemoved(item);
      },
      clearImages: (runId) => this.runAttachmentService.clear(runId),
      cleanupAttachments: (runId) => {
        this.runAttachmentService.cleanup(runId);
        void this.runAttachmentService.discardFiles(runId);
      },
      migrateAssets: (previousId, nextId) => this.runAttachmentService.move(previousId, nextId),
      emitRun: (runId, eventType, payload, status) =>
        this.runEventBridge.emitRun(runId, eventType, payload, status),
      emitConversation: (turn) => this.emitConversationTurn(turn),
      control: (operation, payload) =>
        this.controlMessages.dispatch(createEnvelope(operation, payload)),
      stopped: () => this.stopped,
      markInterrupted: (runId) => this.runtime.requestExecutionInterrupt(runId),
      keepRunActive: (sessionId) => this.goalCoordinator.keepRunActive(sessionId),
      executionTerminating: (executionId, status, stop) => {
        this.gitOperationService.executionFinished(executionId);
        return this.goalCoordinator.executionTerminating(executionId, status, stop);
      },
      mcps: (workspaceId) => this.database?.effectiveMcpInstallations(workspaceId) ?? [],
      retainEnvironment: (environment) => this.gitExecution().retain(environment),
      goalExecutionPrompt: (id, input) => this.goalRuntime.executionPrompt(id, input),
      goalCurrent: (input) =>
        input.goal === undefined ||
        this.goalCoordinator.goalGenerationCurrent(input.sessionId, input.goal),
      goalActive: (sessionId) => this.goalRuntime.get(sessionId)?.status === 'active',
      afterExecutionStarted: (input) => this.goalCoordinator.maintainGoalContinuation(input, true),
      afterExecutionSteered: (input) => this.goalCoordinator.maintainGoalContinuation(input, false),
      afterExecutionStartFailed: (input, error) => {
        nodeLog('goal.execution-start.failed', {
          sessionId: input.sessionId,
          runId: input.runId,
          goalId: input.goal?.id,
          revision: input.goal?.revision,
          code: safeErrorCode(error, 'GOAL_EXECUTION_START_FAILED')
        });
      },
      revokeExecutionMcps: (executionId) => this.executionLifecycle.revokeMcps(executionId),
      marctlGuideMcp: (scope) => this.marctlGuideMcp.prepare(scope),
      goalMcp: async (input) => {
        if (input.goal === undefined) throw new Error('GOAL_NOT_ACTIVE');
        const userId = this.runtime.activeSessionRun(input.sessionId)?.initiatedByUserId;
        return this.goalMcpBridge.prepare({
          executionId: input.runId,
          sessionId: input.sessionId,
          workspaceId: input.workspaceId,
          ...(userId === undefined ? {} : { userId }),
          goalId: input.goal.id,
          revision: input.goal.revision
        });
      },
      scheduleMcp: async (input) => {
        if (this.database === undefined) return undefined;
        const run = this.runtime.getRun(input.runId);
        if (run?.initiatedByUserId === undefined) return undefined;
        return this.scheduleMcpBridge.prepare({
          executionId: input.runId,
          sessionId: input.sessionId,
          workspaceId: input.workspaceId,
          actorUserId: run.initiatedByUserId
        });
      },
      marMcp: async (input) => {
        const run = this.runtime.getRun(input.runId);
        const session = this.runtime.getAgentSession(input.sessionId);
        if (
          run?.initiatedByUserId === undefined ||
          session === undefined ||
          // Use the target session's ancestry, including when a user resumes a child directly.
          (session.runner === 'mar-agent' && session.parentSessionId != null)
        )
          return undefined;
        return this.marMcpBridge.prepare({
          executionId: input.runId,
          sessionId: input.sessionId,
          workspaceId: input.workspaceId,
          userId: run.initiatedByUserId,
          source: run.source === 'SCHEDULED' ? 'SCHEDULED' : 'MANUAL'
        });
      }
    });
    this.workspaceQueueWorkbenchService = new WorkspaceQueueWorkbenchService({
      runtime: this.runtime,
      resolve: (sessionId, registeredOnly) =>
        this.nativeSessionProjectionService.resolve(sessionId, registeredOnly),
      coordinator: this.continuousRunCoordinator,
      emit: (workspaceId, sessionId) => this.runEventBridge.emitQueue(workspaceId, sessionId),
      prepareInput: (runner, input, collaborationMode) =>
        this.runners.require(runner).prepareMessageInput(input, collaborationMode)
    });
    this.sessionIdentityService = new SessionIdentityService({
      runtime: this.runtime,
      releaseAttachments: (sessionId) => {
        void this.runAttachmentService.releaseSession(sessionId);
      },
      persist: (session, nativeSessionId) => {
        this.database?.saveNativeSessionMetadata({
          ...(session.parentSessionId == null ? {} : { parentSessionId: session.parentSessionId }),
          initializeParent: session.externalSessionId === null,
          runner: session.runner,
          externalSessionId: nativeSessionId,
          workspaceId: session.workspaceId,
          ...(session.modelId === null ? {} : { modelId: session.modelId }),
          ...(session.effort === null ? {} : { effort: session.effort }),
          ...(session.access === null ? {} : { access: session.access }),
          ...(session.customTitle === null ? {} : { customTitle: session.customTitle }),
          ...(session.runnerTitle === null
            ? {}
            : { runnerTitle: session.runnerTitle.slice(0, 160) })
        });
      },
      validateCommands: (previousId, nextId) =>
        this.commandStates.validateSessionIdentityPromotion(previousId, nextId),
      migrateCommands: (previousId, nextId) =>
        this.commandStates.promoteSessionIdentity(previousId, nextId),
      migrateAttachments: (previousId, nextId) =>
        this.runAttachmentService.migrateSession(previousId, nextId),
      migrateGoal: (previousId, nextId) => {
        this.goalCoordinator.migrateSession(previousId, nextId);
      },
      migrateQueue: (previousId, nextId) =>
        this.continuousRunCoordinator.migrateSession(previousId, nextId),
      migrateRunnerState: (previousId, nextId) => {
        this.workSignals.promote(previousId, nextId);
        this.modelUsage.promoteSession(previousId, nextId);
        this.runners.migrateSessionIdentity(previousId, nextId);
      },
      emitSession: (session) => this.emitSessionWorkbenchEvent({ session }),
      emitRun: (run) => this.emitWorkbenchEvent('run', { run }),
      emitQueue: (sessionId) => this.continuousRunCoordinator.publish(sessionId),
      emitTurn: (turn) => this.emitConversationTurn(turn)
    });
    this.sessionLifecycleService = new SessionLifecycleService({
      workSignals: this.workSignals,
      parentCleared: (session) => {
        this.recentRunProjectionService.clearSessionParent(session.workspaceId, session.id);
        const change: SessionGroupChanged = {
          nodeId: session.nodeId,
          workspaceId: session.workspaceId,
          sessionId: session.id,
          sessionGroup: 'MAIN'
        };
        this.pendingSessionGroups.set(session.id, change);
        this.send('session.group.changed', change);
      },
      database: () => {
        if (this.database === undefined) throw new Error('NODE_DATABASE_UNAVAILABLE');
        return this.database;
      },
      runtime: this.runtime,
      runners: this.runners,
      projection: this.nativeSessionProjectionService,
      identity: this.sessionIdentityService,
      checkAutomationPin: (workspaceId, sessionId, receiptId) =>
        this.scheduledRunAuthorization.checkSessionPin(workspaceId, sessionId, receiptId),
      present: (session) => this.sessionPresentationService.present(session),
      emitSession: (session) =>
        this.publishWorkbenchEvent('session', {
          session: this.sessionPresentationService.present(session)
        }),
      invalidateWorkspaceSessions: (workspaceId) => {
        void this.workspaceWorkbenchService?.invalidateTopic(workspaceId, 'sessions');
      },
      execute: (operation, data) =>
        this.modelUsage.withGrant(isPlainRecord(data) ? data.__usageGrant : undefined, () =>
          this.executeNodeOperation(operation, data)
        ),
      interceptedSessionId: (clientMessageId) =>
        this.fakeRunner === undefined
          ? undefined
          : clientMessageId.length <= 123
            ? `fake:${clientMessageId}`
            : `fake-long:${createHash('sha256').update(clientMessageId).digest('hex')}`
    });
    this.externalSessionResumeService = new ExternalSessionResumeService({
      resolveExecutionDirectory,
      runtime: this.runtime,
      runners: this.runners,
      available: (runner) => this.runners.require(runner).available(this.capabilities),
      projectionFor: (session) => this.nativeSessionProjectionService.projectionForNative(session),
      managedAliasFor: (session) => this.nativeSessionProjectionService.managedForNative(session),
      ensureConfiguration: (session) =>
        this.nativeSessionProjectionService.ensureResumedConfiguration(session),
      configuration: (session) => this.nativeSessionProjectionService.resumedConfiguration(session),
      workspacePath: (workspaceId) => this.database?.getWorkspace(workspaceId)?.path,
      rememberNative: (nativeSessionId, sessionId) =>
        this.managedRunnerSessions.remember(nativeSessionId, sessionId),
      resolve: (sessionId) => this.nativeSessionProjectionService.resolve(sessionId)
    });
    this.sessionCommandService = new SessionCommandService({
      runtime: this.runtime,
      runners: this.runners,
      projection: this.nativeSessionProjectionService,
      resolveForCommand: (sessionId) =>
        this.externalSessionResumeService.resolveForMessage(sessionId),
      profiles: () => this.runnerService.profiles(),
      mcps: (workspaceId) => this.database?.effectiveMcpInstallations(workspaceId) ?? [],
      present: (session) => this.sessionPresentationService.present(session),
      resumeQueueAfterCommandRun: (sessionId) =>
        this.workspaceQueueWorkbenchService.resumeAfterCommandRun(sessionId),
      invalidateHistory: (sessionId) => this.nativeSessionWatchService.invalidate(sessionId),
      beginGoal: (session) => this.goalCoordinator.begin(session),
      goal: (input) => this.goalCoordinator.start(input),
      clearGoal: (session) => this.goalCoordinator.clear(session)
    });
    this.nativeSessionWatchService = new NativeSessionWatchService({
      resolve: async (sessionId) =>
        this.runtime.getAgentSession(sessionId) ??
        this.nativeSessionProjectionService.resolveCurrent(sessionId),
      hasActiveRun: (session) => hasActiveRun(this.runtime, session),
      suspended: (sessionId) => this.externalSessionResumeService.transitioning(sessionId),
      refreshActivity: (session) =>
        this.conversationHistoryService.refreshExternalActivity(session),
      present: (session) => this.sessionPresentationService.present(session),
      readPage: (session, limit) => this.conversationHistoryService.read(session, { limit }),
      readHistoryPage: (session, limit) =>
        this.conversationHistoryService.readHistoryPage(session, { limit }),
      projectEventSegment: (sessionId, target) => {
        const turn = this.runtime.conversationTurnForRun(target.runId);
        if (turn?.sessionId !== sessionId || turn.id !== target.turnId) return undefined;
        return conversationSegments(turn).find((segment) => segment.id === target.segmentId);
      },
      projectInitialPage: (session, page, _unit, limit) => {
        const context = this.sessionContextService.snapshot(session.id);
        this.sessionContextService.schedule(session);
        return {
          kind: 'session-watch-snapshot',
          sequence: this.workbenchEventService.snapshotSequence(),
          session: this.sessionPresentationService.present(session),
          runs: this.runtime.listRunsForSession(session.id, { includeTerminal: true }),
          progress: marctlSessionProgress(this.runtime, session.id),
          performance: this.runtime.sessionPerformance(session.id),
          queue: this.workspaceQueueWorkbenchService.snapshot(session.id),
          context,
          conversation: this.conversationSegmentService.projectInitial(session, page, limit)
        };
      },
      emitSession: (session) => this.emitSessionWorkbenchEvent({ session }),
      emitPage: (session, page) =>
        this.emitWorkbenchEvent('conversation', {
          sessionId: session.id,
          snapshot: this.conversationSegmentService.projectInitial(session, page, 3)
        }),
      nodeId: () => this.config?.nodeId ?? 'runtime-node',
      nodeGeneration: () => this.nodeGeneration,
      emitWatchEvent: (payload) => this.send('watch.event', payload),
      sessionWatchSlots: this.sessionWatchSlots,
      log: nodeLog
    });
    // Create the Session query owner, then connect its Workspace cache/observation ports below.
    this.sessionCatalogService = new SessionCatalogService({
      resolveExecutionDirectory,
      database: () => {
        if (this.database === undefined) throw new Error('NODE_DATABASE_UNAVAILABLE');
        return this.database;
      },
      nodeId: () => this.config?.nodeId ?? 'recorded-session',
      runtime: this.runtime,
      runners: this.runners,
      runnerAvailable: (runner) => this.runners.require(runner).available(this.capabilities),
      projection: this.nativeSessionProjectionService,
      cachedNative: () => this.nativeSessionProjectionService.cachedNative(),
      cachedWorkspace: (workspaceId) => this.workspaceSessionService.cached(workspaceId),
      quickOpen: {
        // Each keystroke refines the same catalog. Reuse even partial coverage until
        // invalidation or expiry rather than retrying a failed Runner on every query.
        snapshot: (workspaceId, settle) =>
          this.workspaceSessionService.searchSnapshot(
            workspaceId,
            settle ? 'quick-open-settle' : 'quick-open'
          ),
        present: (session, records) =>
          this.sessionPresentationService.catalogEntry(session, records)
      },
      discoveryPending: (workspaceId) => this.workspaceSessionService.discoveryPending(workspaceId),
      discoverWorkspace: (workspaceId, cleanup) =>
        this.nativeSessionProjectionService.discoverWorkspace(workspaceId, undefined, cleanup),
      present: (session, records) => this.sessionPresentationService.present(session, records),
      nativeIds: (session) => this.nativeSessionProjectionService.nativeIds(session),
      sessionRemoved: () => this.automationSessionRemovals.flush(),
      forget: (session, nativeIds) => {
        this.nativeSessionProjectionService.forget(session, nativeIds);
        this.promptCompletion.invalidateSession(session.workspaceId, session.id);
        void this.runAttachmentService.releaseSession(session.id);
      },
      refreshActivity: (session) =>
        this.conversationHistoryService.refreshExternalActivity(session),
      externalActivity: (sessionId) => this.externalSessionResumeService.activity(sessionId),
      isWatching: (sessionId) => this.nativeSessionWatchService.isWatching(sessionId),
      isRecovering: (sessionId) => this.restartHandoff.blocks(sessionId),
      history: (session, input) => this.conversationHistoryService.read(session, input),
      invalidateHistory: (sessionId, workspaceId) => {
        this.nativeSessionWatchService.invalidate(sessionId);
        this.promptCompletion.invalidateSession(workspaceId, sessionId);
      },
      onHistoryMutationSettled: (sessionId) => this.continuousRunCoordinator.schedule(sessionId),
      invalidateWorkspaceSessions: (workspaceId) => {
        this.workspaceSessionService.invalidateCache(workspaceId);
        void this.workspaceWorkbenchService?.invalidateTopic(workspaceId, 'sessions');
      },
      emitSession: (session) =>
        this.emitSessionWorkbenchEvent({
          session: this.sessionPresentationService.present(session)
        })
    });
    this.workspaceResources = composeWorkspaceResources({
      discover: (workspaceId, onRunnerDiscovered, signal, markIncomplete) =>
        this.discoverWorkspaceSessions(workspaceId, onRunnerDiscovered, signal, markIncomplete),
      listPage: (workspaceId, group) =>
        this.sessionCatalogService.listWorkspacePage(workspaceId, group),
      invalidateSessions: (workspaceId) =>
        void this.workspaceWorkbenchService?.invalidateTopic(workspaceId, 'sessions'),
      invalidateFiles: (workspaceId) => {
        this.workspaceWorkbenchService?.invalidateWorkspaceFiles(workspaceId);
        this.workspaceCoordinator.invalidate(workspaceId);
      },
      releaseWatch: (workspaceId) => this.workspaceWorkbenchService?.releaseWorkspace(workspaceId),
      removeWatch: (watch) => this.workspaceWorkbenchService?.cancelFilePrewarm(watch),
      temporaryRoot: () => this.attachmentTemporaryRoot(),
      attachmentResource: (id, path) => this.runAttachmentService.fileResource(id, path)
    });
    this.workspaceWatchService = this.workspaceResources.watch;
    this.workspaceSessionService = this.workspaceResources.sessions;
    this.workspaceFileService = this.workspaceResources.files;
    this.workspaceUploadService = this.workspaceResources.uploads;
    this.invalidateWorkspaceFiles = this.workspaceResources.invalidateFiles;
    this.sessionMessageService = new SessionMessageService({
      workSignals: this.workSignals,
      acquireConnectors,
      awaitsMarAgentInput: this.fakeRunner === undefined,
      resolveExecutionDirectory,
      runtime: this.runtime,
      uploads: this.workspaceUploadService,
      attachments: this.runAttachmentService,
      commands: this.commandStates,
      coordinator: this.continuousRunCoordinator,
      runners: this.runners,
      resolve: (sessionId) => this.externalSessionResumeService.acceptForMessage(sessionId),
      workspacePath: (workspaceId) => this.database?.getWorkspace(workspaceId)?.path,
      present: (session) => this.sessionPresentationService.present(session),
      emitSession: (session) =>
        this.emitSessionWorkbenchEvent({
          session: this.sessionPresentationService.present(session)
        }),
      goalMessage: (session, content, intent) =>
        this.goalCoordinator.goalMessage(session, content, intent),
      prepareGoalInsertion: (sessionId, submissionId, goal) =>
        this.goalCoordinator.prepareInsertion(sessionId, submissionId, goal),
      goalPreparationFailed: (session, goal, activated) =>
        this.goalCoordinator.handleGoalPreparationFailed(session, goal, activated)
    });
    this.goalCoordinator = new GoalContinuationCoordinator({
      goals: this.goalRuntime,
      runners: () => this.runners,
      runtime: this.runtime,
      commands: this.commandStates,
      queue: () => this.continuousRunCoordinator,
      submit: (input) => this.sessionMessageService.submitGoal(input),
      emitRun: (...args) => this.runEventBridge.emitRun(...args),
      present: (session) => this.sessionPresentationService.present(session),
      emitSession: (session) =>
        this.emitSessionWorkbenchEvent({
          session: this.sessionPresentationService.present(session)
        }),
      database: () => this.database
    });
    this.agentNetworkProjection = new AgentNetworkRunProjection(
      this.runtime,
      this.agentNetworkObservations
    );
    this.agentNetworkService = createNodeAgentNetwork({
      runtime: this.runtime,
      database: () => this.database,
      runners: this.runners,
      projection: this.nativeSessionProjectionService,
      resume: this.externalSessionResumeService,
      lifecycle: this.sessionLifecycleService,
      messages: this.sessionMessageService,
      coordinator: this.goalCoordinator,
      goals: this.goalRuntime,
      runs: this.runWorkbenchService,
      observations: this.agentNetworkObservations,
      ensureObservations: this.agentNetworkProjection.ensureObservations,
      withGrant: (actor, work) => this.modelUsage.withGrant(actor.usageGrant, work)
    });
    const inputState = (
      entry: import('./service/planned-restart-handoff.js').RestartSession,
      message: import('./service/planned-restart-handoff.js').RestartMessage
    ) => this.marAgentClient.restartInputState(entry.session.id, message.clientMessageId);
    const restorer = new RestartSessionRestorer({
      runtime: this.runtime,
      goals: this.goalRuntime,
      commands: this.commandStates,
      coordinator: this.continuousRunCoordinator,
      messages: this.sessionMessageService,
      resolve: (id) => this.externalSessionResumeService.resolveForMessage(id),
      inputState,
      withExecution: async (session, checkpoint, work) => {
        if (checkpoint.initiatedByUserId === undefined)
          throw new Error('RESTART_EXECUTION_USER_UNAVAILABLE');
        const context = await this.scheduledRunAuthorization.prepare({
          userId: checkpoint.initiatedByUserId,
          sessionId: session.id,
          workspaceId: session.workspaceId,
          runner: session.runner,
          modelId:
            checkpoint.configuration === undefined
              ? session.modelId
              : checkpoint.configuration.modelId
        });
        return this.gitOperationService.execute(
          'session.message',
          {
            sessionId: session.id,
            workspaceId: session.workspaceId,
            __requestUserId: checkpoint.initiatedByUserId,
            ...context
          },
          async (data) =>
            this.modelUsage.withGrant(context.usageGrant, () =>
              work({
                ...checkpoint,
                secretEnvironment: (data as { secretEnvironment: Record<string, string> })
                  .secretEnvironment,
                executionContext: this.runners
                  .require(session.runner)
                  .prepareExecutionContext({ ...context, marAgentConnectors: context.connectors }),
                ...(typeof context.personalInstructions === 'string'
                  ? { personalInstructions: context.personalInstructions }
                  : {}),
                ...(context.usageGrant === undefined ? {} : { usageGrant: context.usageGrant })
              })
            )
        );
      },
      publishGoal: (session, goal) => this.goalCoordinator.publishGoalState(session, goal),
      goalReference: (sessionId) => this.goalCoordinator.reference(sessionId),
      publishQueue: (session) => this.continuousRunCoordinator.publish(session.id)
    });
    this.restartHandoff = new PlannedRestartHandoff({
      directory: () => nodeDataDirectory(this.config!, this.configPath),
      identity: () => ({ nodeId: this.config!.nodeId!, serverUrl: this.config!.serverUrl }),
      credential: () => this.config!.credential!,
      runtime: this.runtime,
      coordinator: this.continuousRunCoordinator,
      goals: this.goalRuntime,
      goalExecution: (id) => this.goalCoordinator.restartExecution(id),
      commandActive: (id, command) => this.commandStates.get(id, command)?.active === true,
      inputState,
      restore: (entry, id) => restorer.restore(entry, id),
      onSessionsUnblocked: () => this.wakeAutomationScheduler(),
      diagnose: (code, sessionId, errorCode) =>
        nodeLog('node.restart.diagnostic', { code, sessionId, errorCode })
    });
    // Connect Runner control feedback after Session owners and Workspace resources exist.
    this.codexClient.bindControl({
      start: (envelope) => this.codexRunController.start(envelope),
      cancel: (runId, intent) => {
        const run = this.codexClient.execution.runs.get(runId);
        if (run?.turnId === undefined) return false;
        void this.runnerInteractionService.cancelCodexTurn(
          runId,
          run.threadId,
          run.turnId,
          run.cwd,
          intent === 'CANCEL' ? 'CANCELLED' : 'INTERRUPTED'
        );
        return true;
      },
      decideApproval: (input) =>
        this.runnerInteractionService.decideCodexApproval(input.approvalId, input.decision)
    });
    this.claudeClient.bindControl({
      start: (envelope) => this.claudeRunController.start(envelope),
      cancel: (runId, intent) => this.runnerInteractionService.cancelClaudeRun(runId, intent),
      decideApproval: (input) =>
        this.runnerInteractionService.decideClaudeApproval(input.approvalId, input.decision)
    });
    this.openCodeClient.bindControl({
      start: (envelope) => this.openCodeRunController.start(envelope),
      cancel: (runId, intent) => this.openCodeRunController.cancel(runId, intent),
      decideApproval: (input) => this.openCodeRunController.decideApproval(input),
      respondUserInput: (runId, requestId, answers) =>
        this.openCodeRunController.respondUserInput(runId, requestId, answers)
    });
    this.marAgentClient.bindControl({
      steer: (input) => this.marAgentRunController.steer(input),
      decideApproval: (input) => this.marAgentRunController.decideApproval(input),
      start: (envelope) => this.marAgentRunController.start(envelope),
      cancel: (runId, intent) => this.marAgentRunController.cancel(runId, intent),
      respondUserInput: (runId, requestId, answers) =>
        this.marAgentRunController.respondUserInput(runId, requestId, answers)
    });
    this.codexClient.bindCommandControl({
      execute: (session, command, input, context) =>
        this.codexRunController.executeCommand(session, command, input, context)
    });
    this.claudeClient.bindCommandControl({
      execute: (session, command, input, context) =>
        this.claudeRunController.executeCommand(session, command, input, context)
    });
    this.openCodeClient.bindCommandControl({
      execute: (session, command, _input, context) =>
        this.openCodeRunController.executeCommand(session, command, context)
    });
    this.marAgentClient.bindCommandControl({
      execute: (session, command, input, context) =>
        this.marAgentRunController.executeCommand(session, command, input, context)
    });
    const fakeRuns =
      this.fakeRunner === undefined || this.fakeScript === undefined
        ? undefined
        : new FakeManagedRunService({
            runner: this.fakeRunner,
            script: this.fakeScript,
            runners: this.runners,
            runtime: this.runtime,
            emitRun: (runId, type, payload, status) =>
              this.runEventBridge.emitRun(runId, type, payload, status),
            publishApproval: (input) => this.runnerInteractionService.publishApproval(input),
            disconnect: () => this.controlChannel.close(4010, 'FAKE_RUNNER_DISCONNECT')
          });
    this.fakeRunner?.bindControl({
      start: (envelope) => fakeRuns?.start(envelope),
      cancel: (runId, intent) =>
        intent === 'CANCEL'
          ? (this.fakeRunner?.cancel(runId) ?? false)
          : (this.fakeRunner?.interrupt(runId) ?? false),
      decideApproval: (input) =>
        this.fakeRunner?.decide(input.runId, input.approvalId, input.decision) ?? false
    });
    this.runnerUsageReader = options.runnerUsageReader ?? new RunnerUsageReader();
    this.database = options.database;
    this.terminalManager =
      options.terminalManager ??
      new TerminalManager({
        platform:
          this.capabilities.platform === 'windows'
            ? 'win32'
            : this.capabilities.platform === 'macos'
              ? 'darwin'
              : 'linux',
        // Default terminal manager owns the gate for direct spawns as well as routed requests.
        assertCanOpen: () => {
          if (this.upgradeCoordinator.pending()) throw new Error('NODE_UPGRADE_PENDING');
        }
      });
    this.terminalManager.onSummary((summary, kind) => {
      if (kind === 'terminal') this.workspaceCoordinator.persistTerminal(summary);
    });
    this.controlChannel = new NodeControlChannel({
      config: () => this.config,
      capabilities: () => this.capabilities,
      stopped: () => this.stopped,
      reconnect: this.reconnect,
      reconnectDelay: nextReconnectDelay,
      onConnecting: (attempt) => {
        this.metrics.connectedAttempt();
        nodeLog('node.connecting', { attempt });
      },
      onReconnectScheduled: () => this.metrics.reconnectScheduled(),
      onMessage: (raw) => this.handleMessage(raw),
      onCapabilitiesReport: () => this.systemStatus.setEnabled(false),
      onClose: (code, reason) => {
        this.systemStatus.resetConnection();
        this.connectorSync.disconnected();
        this.conversationHosting.controlDisconnected();
        this.nodeRequests.disconnect();
        this.promptCompletion?.disconnect();
        this.usageOutbox?.disconnected();
        this.directTransferService?.close('DIRECT_TRANSFER_CONTROL_UNAVAILABLE');
        void this.browserService?.disconnect();
        this.relayDesktopService?.invalidate('DESKTOP_TRANSPORT_ERROR');
        this.memoryChannel.close();
        this.runtimeCredentials.disconnected();
        this.chatgptLogins.close();
        this.scheduledRunAuthorization.disconnected();
        this.notificationChannelControl.disconnected();
        this.marctlExecutionCredentials.disconnected();
        this.operator.disconnect();
        this.browserUse.disconnect();
        this.upgradeCredentials.disconnect();
        this.fileChannel.disconnect();
        this.dataChannel.disconnect();
        this.terminalService.streams.clear();
        this.workspaceWorkbenchService.fileStreams.clear();
        this.conversationHosting.clearFileStreamGrants();
        if (code === 4000 && reason === 'NODE_CONNECTION_REPLACED')
          nodeLog('node.connection.replaced', {
            message:
              'This Node connection was replaced by a newer instance with the same identity. Check for duplicate processes.'
          });
        // Credential revocation ends terminals, but the control channel can still reconnect.
        // Only final Node disposal shuts down the manager and its idle collector.
        if (code === 4003) void this.terminalManager.closeAll();
      }
    });
    // Both registration and authentication must first win the current socket's
    // readiness check. Only then can we negotiate features and replay state.
    const onControlReady = (payload: unknown) => {
      this.recentRunProjectionService.connected(payload);
      this.scheduledRunAuthorization.setFeatures(payload);
      this.notificationChannelControl.setFeatures(payload);
      this.marctlExecutionCredentials.setFeatures(payload);
      this.browserUse.setFeatures(payload);
      this.upgradeCredentials.setFeatures(payload);
      this.usageOutbox?.connected(payload);
      for (const change of this.pendingSessionGroups.values())
        this.send('session.group.changed', change);
    };
    this.controlMessages = new NodeControlMessageService({
      config: () => this.config,
      register: async (nodeId, credential, payload) => {
        const connection = this.controlChannel.connection();
        if (connection === undefined) return;
        await this.configMutations.run(() =>
          this.connectionLifecycle.register(
            nodeId,
            credential,
            () => onControlReady(payload),
            connection
          )
        );
      },
      usageAck: (payload) => this.usageOutbox?.handle(createEnvelope('usage.ack', payload)),
      conversationDirectoryAck: (payload, replyTo) =>
        this.conversationHosting.directoryChangeAck(payload, replyTo),
      sessionGroupAck: (payload) => {
        const parsed = sessionGroupChangedSchema.safeParse(payload);
        if (!parsed.success) return;
        const pending = this.pendingSessionGroups.get(parsed.data.sessionId);
        if (
          pending?.nodeId === parsed.data.nodeId &&
          pending.workspaceId === parsed.data.workspaceId
        )
          this.pendingSessionGroups.delete(parsed.data.sessionId);
      },
      automationSessionRemovalAck: (payload) => this.automationSessionRemovals.acknowledge(payload),
      bindUsage: (payload) => {
        if (
          !isPlainRecord(payload) ||
          typeof payload.runId !== 'string' ||
          typeof payload.sessionId !== 'string'
        )
          return;
        const runner = this.runtime.getAgentSession(payload.sessionId)?.runner;
        if (runner)
          this.modelUsage.bind(payload.runId, payload.usageGrant, payload.sessionId, runner);
      },
      connected: (payload) =>
        this.connectionLifecycle.connected(undefined, () => onControlReady(payload)),
      capabilitiesAck: (requestId, bindings) => {
        // An empty legacy ACK must not consume a pending binding. Reporting is already paused.
        const hasBinding = bindings.file !== undefined || bindings.relay !== undefined;
        if (!hasBinding && !bindings.systemStatus) return;
        if (!this.controlChannel.acceptCapabilitiesAck(requestId)) return;
        this.systemStatus.setEnabled(bindings.systemStatus?.apiVersion === 1);
        if (hasBinding) this.automationSessionRemovals.flush(true);
        if (bindings.file !== undefined) this.fileChannel.connect(bindings.file);
        if (bindings.relay !== undefined) this.dataChannel.connect(bindings.relay);
      },
      close: (code, reason) => this.controlChannel.close(code, reason),
      inspectWorkspace: (envelope) => this.workspaceCoordinator.inspect(envelope),
      handleNodeRequest: (envelope) => this.nodeRequests.handle(envelope),
      cancelNodeWait: (requestId) => this.nodeRequests.cancelWait(requestId),
      handleMemoryResponse: (e) => this.memoryChannel.receive(e),
      handleRuntimeCredentialResponse: (envelope) => this.runtimeCredentials.handle(envelope),
      handleScheduledRunAuthorizeResponse: (envelope) =>
        this.scheduledRunAuthorization.handle(envelope),
      handleNotificationResponse: (envelope) => this.notificationChannelControl.handle(envelope),
      handleMarctlExecutionCredentialResponse: (envelope) =>
        this.marctlExecutionCredentials.handle(envelope),
      handleOperator: (frame) => this.operator.handle(frame),
      handleBrowserUseResponse: (envelope) => this.browserUse.handle(envelope),
      handleUpgradeCredentialResponse: (envelope) => this.upgradeCredentials.handle(envelope),
      handleDirectTransfer: (envelope) => this.handleDirectTransfer(envelope),
      handleTerminalDirect: (envelope) => this.handleTerminalDirect(envelope),
      handleDesktopDirect: (envelope) => this.handleDesktopDirect(envelope),
      handleDesktopRelay: (envelope) => this.handleDesktopRelay(envelope),
      runners: this.runners,
      completeUncontrolledCancellation: (runId) => {
        const run = this.runtime.getRun(runId);
        if (run?.status === 'CANCELLING') this.runnerInteractionService.completeCancelledRun(runId);
      },
      send: (type, payload, replyTo) => this.send(type, payload, replyTo)
    });
    this.nodeRequests = new NodeRequestService({
      nodeId: () => this.config?.nodeId,
      databaseAvailable: () => this.database !== undefined,
      executeAutomation: (dispatch, signal) => this.automationAdmission.execute(dispatch, signal),
      fenceAutomation: (id) => this.automationAdmission.fence(id),
      pinAutomationSession: (pin) => this.sessionLifecycleService.pinForAutomation(pin),
      resolveMarctlCaller: (caller, userId, data) =>
        resolveMarctlCaller({
          caller,
          userId,
          data,
          runtime: this.runtime,
          coordinator: this.continuousRunCoordinator
        }),
      authorizeMarctlOperation: (caller, operation, data, userId) =>
        authorizeMarctlExecutionOperation({
          caller,
          operation,
          data,
          userId,
          runtime: this.runtime,
          resolveSession: (sessionId) =>
            this.nativeSessionProjectionService.resolve(sessionId, true)
        }),
      execute: (operation, data) =>
        this.modelUsage.withGrant(isPlainRecord(data) ? data.__usageGrant : undefined, () =>
          this.executeNodeOperation(operation, data)
        ),
      send: (type, payload, replyTo) => this.send(type, payload, replyTo)
    });
    this.fileChannel = new NodeFileChannel({
      config: () => this.config,
      controlConnected: () => !this.stopped && this.controlChannel.connected(),
      reconnect: this.reconnect,
      reconnectDelay: nextReconnectDelay,
      request: (envelope, reply) => this.nodeRequests.handle(envelope, reply)
    });
    const tcpForwarding = new TcpForwardingService();
    this.dataChannel = new NodeDataChannel({
      config: () => this.config,
      controlConnected: () => !this.stopped && this.controlChannel.connected(),
      reconnect: this.reconnect,
      reconnectDelay: nextReconnectDelay,
      accept: async ({ kind, grant }) =>
        kind === tcpForwardControlKind || kind === tcpForwardDataKind
          ? tcpForwarding.accept({ kind, grant })
          : kind === 'terminal'
            ? this.terminalService.streams.consume(grant)
            : kind === 'conversation-file-upload' || kind === 'conversation-file-download'
              ? this.conversationHosting.consumeFileStream(kind, grant)
              : kind === 'browser-rfb'
                ? this.browserService?.consumePictureStream(grant, { type: 'relay' })
                : kind === 'browser-file-download' || kind === 'browser-file-upload'
                  ? this.browserService?.consumeFileStream(kind, grant)
                  : this.workspaceWorkbenchService.fileStreams.consume(kind, grant)
    });
    const workspaceApplication = composeWorkspaceApplication({
      config: () => this.config,
      database: () => this.database,
      runtime: this.runtime,
      terminals: this.terminalManager,
      resources: this.workspaceResources,
      changes: this.workspaceChangeService,
      listSessions: (workspaceId, sessionGroup) =>
        this.workspaceSessionService.listPage(workspaceId, sessionGroup),
      sessionNavigation: async (workspaceId, query, userId) =>
        this.sessionCatalogService.navigation(
          { workspaceId, ...query },
          userId === undefined ? undefined : { userId, whiteboard: this.orchestration.whiteboard }
        ),
      invalidatePrompt: (id) => this.promptCompletion?.invalidateWorkspace(id),
      nodeId: () => this.config?.nodeId ?? 'runtime-node',
      nodeGeneration: () => this.nodeGeneration,
      send: (type, payload, replyTo) => this.send(type, payload, replyTo),
      emitWatchEvent: (payload) => this.send('watch.event', payload),
      publishSession: (payload) => this.emitWorkbenchEvent('session', payload)
    });
    this.workspaceCoordinator = workspaceApplication.coordinator;
    this.workspaceService = workspaceApplication.workspace;
    this.workspaceWorkbenchService = workspaceApplication.workbench;
    this.publishWorkspaceSession = workspaceApplication.publishSession;
    // Connect normalized event projection and terminal feedback; no execution starts here.
    this.runEventService = new RunEventService({
      workSignals: this.workSignals,
      runtime: this.runtime,
      metrics: this.metrics,
      isBootstrapSession: (sessionId) => this.sessionIdentityService.bootstrapIds.has(sessionId),
      presentSession: (session) => this.sessionPresentationService.present(session),
      rejectBootstrap: (sessionId, code) => this.sessionIdentityService.reject(sessionId, code),
      emitWorkbench: (category, payload) => this.publishWorkbenchEvent(category, payload),
      cleanupAttachments: (runId) => this.runAttachmentService.cleanup(runId),
      resetConversationWatch: (sessionId) => this.nativeSessionWatchService.invalidate(sessionId),
      refreshAttachments: (sessionId) => this.runAttachmentService.refreshSession(sessionId),
      expireImages: (runId) => this.runAttachmentService.expire(runId),
      scheduleContextRefresh: (sessionId) => this.sessionContextService.schedule(sessionId),
      refreshWorkspaceSessions: (workspaceId) =>
        this.workspaceWorkbenchService.ensureTopicSnapshot(workspaceId, 'sessions'),
      invalidateSessionNavigation: (workspaceId) => {
        void this.workspaceWorkbenchService.invalidateTopic(workspaceId, 'sessionNavigation');
      },
      onRunStarted: (run, at) => {
        if (this.database !== undefined)
          this.automationAdmission.observe(
            run,
            at,
            this.runtime.getAgentSession(run.sessionId)?.externalSessionId ?? undefined
          );
      },
      onTerminalRun: (run, status, at, reason) => {
        const session = this.runtime.getAgentSession(run.sessionId);
        const id = session?.externalSessionId;
        if (this.database !== undefined)
          this.automationAdmission.observe(
            run,
            at,
            id ?? undefined,
            status,
            reason,
            session && id && id.length <= 128
              ? {
                  id,
                  title: (session.customTitle || session.runnerTitle || id).slice(0, 160),
                  group: sessionGroup(session)
                }
              : undefined
          );
        this.executionLifecycle.terminal(run);
        this.wakeAutomationScheduler();
      },
      observeAgentEvent: this.agentNetworkProjection.accept,
      dispatchQueue: (sessionId, delayMs) =>
        this.executionLifecycle.dispatchQueue(sessionId, delayMs),
      executionStarted: (executionId) =>
        this.continuousRunCoordinator.executionStarted(executionId),
      acceptExecutionTerminal: (input) =>
        this.continuousRunCoordinator.acceptExecutionTerminal(input),
      publishGoalUpdate: ({ session, goal }) =>
        this.goalCoordinator.publishGoalState(session, goal),
      publishQueueChange: (sessionId) => this.continuousRunCoordinator.publish(sessionId),
      releaseExecution: (executionId) => this.executionLifecycle.release(executionId)
    });
    this.runEventBridge = new NodeRunEventBridge({
      bindModelUsage: (runId) => {
        const run = this.runtime.getRun(runId);
        const session = run ? this.runtime.getAgentSession(run.sessionId) : undefined;
        if (session) this.modelUsage.bindInherited(runId, session.id, session.runner);
      },
      modelUsage: (runId, payload) => this.modelUsage.record(runId, payload),
      events: this.runEventService,
      emitWorkbench: (category, payload) => this.publishWorkbenchEvent(category, payload),
      queues: this.workspaceQueueWorkbenchService,
      send: (type, payload, replyTo) => this.send(type, payload, replyTo)
    });
    this.connectionLifecycle = new NodeConnectionLifecycleService({
      config: () => this.config,
      setConfig: (config) => (this.config = config),
      configPath: this.configPath,
      capabilities: () => this.capabilities,
      detectCapabilities: this.capabilityDetector,
      capabilitiesProvided: this.capabilitiesProvided,
      stopped: () => this.stopped,
      setCapabilities: (capabilities) =>
        (this.capabilities = this.projectRemoteDesktopCapability({
          ...capabilities,
          metadata: projectUpgradeMetadata(capabilities.metadata)
        })),
      mergeCapabilities: (detected) => ({
        ...detected,
        ...(this.directTransferService && { conversationDirectGeneration: this.nodeGeneration }),
        connectors: this.connectorSync.capability(),
        systemStatus: { apiVersion: 1 }
      }),
      control: this.controlChannel,
      metrics: this.metrics,
      heartbeatMs: HEARTBEAT_MS,
      refreshMs: CAPABILITY_REFRESH_MS,
      onRegistered: async () => {
        await this.conversationHosting.initialize();
        this.capabilities = await this.conversationHosting.project(this.capabilities);
        if (!this.stopped) this.initializeDesktopRelay();
        this.capabilities = this.projectRemoteDesktopCapability(this.capabilities);
      },
      onConnected: () => {
        if (this.upgradeCoordinator.installerIdle()) options.supervisorUpgradeHandoff?.online();
        // The durable outbox checks channel readiness on both registration and reconnect.
        this.conversationHosting.controlConnected();
        this.connectorSync.connected();
        this.runtimeCredentials.connected();
        this.scheduledRunAuthorization.connected();
        void this.workSignals.flush();
        if (!this.stopped) void this.restartHandoff.recover();
        this.notificationChannelControl.connected();
        this.marctlExecutionCredentials.connected();
      },
      onHeartbeat: () => {
        this.automationSessionRemovals.flush(true);
        this.systemStatus.flush((delta) =>
          this.controlChannel.sendNormalIfDirect('system.status.delta', delta)
        );
      }
    });
    const requireDatabase = () => {
      if (this.database === undefined) throw new Error('NODE_DATABASE_UNAVAILABLE');
      return this.database;
    };
    this.scheduledRunAuthorization = new RunAuthorizationControl((envelope) =>
      this.controlChannel.sendEnvelope(envelope)
    );
    const scheduledExecution = new ScheduledExecutionService({
      runtime: this.runtime,
      projection: this.nativeSessionProjectionService,
      runners: this.runners,
      git: this.gitOperationService,
      messages: this.sessionMessageService,
      lifecycle: this.sessionLifecycleService
    });
    this.automationAdmission = new AutomationExecutionAdmission({
      publishFact: (fact) => this.send('automation.execution.fact', fact),
      notifyTerminal: (notification) =>
        this.send('automation.notification', { ...notification, kind: 'terminal' }),
      database: () => requireDatabase().raw,
      execution: scheduledExecution,
      prepare: (request, signal) =>
        this.scheduledRunAuthorization.prepareAutomation(request, signal),
      permit: (id, signal) => this.scheduledRunAuthorization.beginAutomation(id, signal),
      checkAvailability: ({ target }) => {
        if (this.stopped || this.upgradeCoordinator.pending() || !this.controlChannel.connected())
          throw new Error('SCHEDULE_CONTROL_UNAVAILABLE');
        if (target.kind === 'existing' && this.restartHandoff.blocks(target.sessionId))
          throw new Error('SCHEDULE_SESSION_BUSY');
      }
    });
    this.executionLifecycle = new ExecutionLifecycle(
      this.continuousRunCoordinator,
      this.goalCoordinator,
      this.modelUsage,
      this.runtime,
      this.runEventBridge,
      this.upgradeCoordinator
    );
    // Register public operations only after domain workflows are connected.
    this.runnerService = new RunnerService(
      requireDatabase,
      () => this.capabilities,
      this.runners,
      this.runnerUsageReader
    );
    this.workbenchManifestService = new WorkbenchManifestService({
      capabilities: () => this.capabilities,
      nodeGeneration: () => this.nodeGeneration,
      runners: this.runnerService,
      terminals: this.terminalManager
    });
    this.terminalService = new TerminalService(
      requireDatabase,
      this.terminalManager,
      (environment) => this.gitExecution().retain(environment),
      () => this.config?.nodeId
    );
    const completionWorkspace = new PromptCompletionWorkspaceSource({
      requireWorkspace: (workspaceId) => this.workspaceCoordinator.require(workspaceId),
      observesWorkspace: (workspaceId, actor, connectionId) =>
        this.workspaceWatchService.observes(workspaceId, actor.sessionHash, connectionId),
      observesSession: (workspaceId, sessionId, actor, connectionId) =>
        this.nativeSessionWatchService.observes(
          actor.sessionHash,
          connectionId,
          workspaceId,
          sessionId
        ),
      resolveSession: (sessionId) => this.nativeSessionProjectionService.resolve(sessionId),
      cachedSessions: (workspaceId) => this.workspaceSessionService.cachedSnapshot(workspaceId),
      readHistory: (session, limit) => this.conversationHistoryService.read(session, { limit })
    });
    this.promptCompletion = new PromptCompletionNodeService({
      generation: () => this.nodeGeneration,
      readAttentionFile: (input, _actor, event) => {
        return this.workspaceWorkbenchService.readPredictionFile(
          input.target.workspaceId,
          event.path,
          event.worktreePath
        );
      },
      taskState: (input) => {
        const id = input.sessionId;
        if (!id || !this.runtime.getAgentSession(id)) return { goal: 'UNKNOWN', queue: 'UNKNOWN' };
        const queue = this.runtime.sessionQueue(id);
        const run = this.runtime.activeSessionRun(id) ?? this.runtime.listRunsForSession(id)[0];
        const goal = this.goalRuntime.get(id);
        return {
          ...(run ? { runStatus: run.status } : {}),
          goal: goal
            ? {
                id: goal.id,
                objective: goal.objective,
                status: goal.status,
                revision: goal.revision
              }
            : null,
          queue: {
            version: queue.version,
            paused: queue.paused,
            items: queue.itemIds.flatMap((itemId) => {
              const item = this.runtime.getQueueItem(itemId);
              return item ? [{ queueItemId: item.id, content: item.content }] : [];
            })
          }
        };
      },
      modelFactory: this.marAgentRuntimeModels,
      usage: this.modelUsage,
      observed: (input, actor) => completionWorkspace.observed(input, actor),
      readPage: (input, actor, signal) => completionWorkspace.readPage(input, actor, signal),
      references: (workspaceId, _actor, signal) =>
        completionWorkspace.references(workspaceId, signal)
    });
    this.operationRouter.register(
      'agent.network',
      agentNetworkExecutionCommand({
        runtime: this.runtime,
        coordinator: this.continuousRunCoordinator,
        service: this.agentNetworkService,
        observations: this.agentNetworkObservations
      })
    );
    for (const operation of ['resource', 'profile', 'attachment', 'upload', 'download'] as const) {
      this.operationRouter.register(`browser.${operation}`, (data) => {
        if (!this.browserService) throw new Error('BROWSER_UNAVAILABLE');
        return this.browserService.execute(operation, data);
      });
    }
    this.operationRouter.register('desktop.describe', async (data) => {
      if (!isPlainRecord(data)) throw new RemoteDesktopError('DESKTOP_TOPOLOGY_UNAVAILABLE');
      const {
        __workspaceWatchSessionHash: _sessionHash,
        __requestUserId: _userId,
        __usageGrant: _usageGrant,
        __marctlCaller: _caller,
        ...input
      } = data;
      const parsed = remoteDesktopDescribeInputSchema.safeParse(input);
      if (!parsed.success) throw new RemoteDesktopError('DESKTOP_TOPOLOGY_UNAVAILABLE');
      const selection = parsed.data;
      const runtime = this.desktopRuntime;
      if (!runtime) throw new RemoteDesktopError('DESKTOP_UNAVAILABLE');
      if (runtime instanceof WindowsRemoteDesktopRuntime)
        await runtime.refresh(AbortSignal.timeout(10_000), selection.desktopGeneration);
      else if (runtime instanceof MacosRemoteDesktopRuntime)
        await runtime.refresh(AbortSignal.timeout(10_000));
      const description = remoteDesktopDescriptionSchema.safeParse(
        runtime instanceof MacosRemoteDesktopRuntime
          ? runtime.describe(selection)
          : runtime.describe()
      );
      if (!description.success) throw new RemoteDesktopError('DESKTOP_TOPOLOGY_UNAVAILABLE');
      if (
        (selection.desktopGeneration !== undefined &&
          selection.desktopGeneration !== description.data.desktopGeneration) ||
        (selection.displayId !== undefined &&
          !description.data.displays.some((display) => display.displayId === selection.displayId))
      )
        throw new RemoteDesktopError('DESKTOP_TOPOLOGY_UNAVAILABLE');
      return description.data;
    });
    this.operationRouter.registerAll(this.promptCompletion.operations());
    for (const operation of CONVERSATION_TEMPLATE_OPERATIONS)
      this.operationRouter.register(operation, (data) => {
        const handler = this.conversationHosting.handler(operation);
        if (handler === undefined) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
        return handler(data);
      });
    for (const operation of CONVERSATION_OPERATIONS)
      this.operationRouter.register(operation, (data) => {
        const handler = this.conversationHosting.handler(operation);
        if (handler === undefined) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
        return handler(data);
      });
    for (const operation of CONVERSATION_HOSTING_MAINTENANCE_OPERATIONS)
      this.operationRouter.register(operation, (data) => {
        const handler = this.conversationHosting.handler(operation);
        if (handler === undefined) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
        return handler(data);
      });
    this.operationRouter.registerAll(this.runnerService.operations());
    this.operationRouter.registerAll(this.terminalService.operations());
    this.operationRouter.register('computer.use.open', (data) => {
      // Agent MCP and marctl share the Node switch; remote access still requires Node authorization.
      if (this.config?.computerUse?.enabled !== true) throw new Error('COMPUTER_USE_DISABLED');
      return this.terminalService.openComputer(
        data,
        (id) =>
          new RemoteComputerPipe(
            (signal) => this.computerUseProvider.bindRemote(`remote:${id}`, signal),
            () => this.computerUseProvider.releaseSession(`remote:${id}`)
          )
      );
    });
    this.operationRouter.registerAll(this.workspaceService.operations());
    this.operationRouter.registerAll(this.workspaceWorkbenchService.operations());
    this.operationRouter.registerAll(this.runWorkbenchService.operations());
    this.operationRouter.registerAll(this.nativeSessionWatchService.operations());
    this.operationRouter.registerAll(this.sessionQueryService.operations());
    this.operationRouter.registerAll(this.sessionLifecycleService.operations());
    this.operationRouter.registerAll(this.sessionMessageService.operations());
    this.operationRouter.registerAll(this.sessionCatalogService.operations());
    this.operationRouter.registerAll(this.sessionCommandService.operations());
    this.operationRouter.registerAll(this.workspaceQueueWorkbenchService.operations());
    this.operationRouter.registerAll(this.marAgentModelTransportTests.operations());
    this.operationRouter.registerAll(this.chatgptLogins.operations());
    this.operationRouter.registerAll(
      new ConversationHostingEnablementService({
        mutations: this.configMutations,
        config: () => this.config,
        setConfig: (config) => (this.config = config),
        configPath: this.configPath,
        platform: () => this.capabilities.platform,
        capability: () => this.capabilities.conversationHosting,
        initialize: async () => {
          await this.conversationHosting.initialize();
          this.capabilities = await this.conversationHosting.project(this.capabilities);
        },
        prepareForDisable: () => this.conversationHosting.prepareForDisable(),
        publishCapabilities: () => this.send('capabilities', this.capabilities)
      }).operations()
    );
    this.operationRouter.registerAll(this.computerUseEnablement.operations());
    this.operationRouter.registerAll(
      new SkillNodeOperationService(requireDatabase, () => {
        if (this.config === undefined) throw new Error('NODE_CONFIG_UNAVAILABLE');
        return this.config;
      }).operations()
    );
    this.operationRouter.registerAll(new McpNodeOperationService(requireDatabase).operations());
    this.operationRouter.register('node.metrics', () => ({
      metrics: {
        ...this.metrics.snapshot(),
        activeRuns: this.runtime.activeExecutionCount(),
        workspaceLeases: this.runtime.activeWorkspaceLeaseCount()
      }
    }));
    this.operationRouter.register('node.upgrade.request', (data) =>
      this.upgradeCoordinator.request(data)
    );
    this.operationRouter.register('node.upgrade.cancel', () => this.upgradeCoordinator.cancel());
    this.operationRouter.register('node.workbench.capabilities', async () => ({
      manifest: await this.workbenchManifestService.read()
    }));
    this.operationAdmission = new NodeOperationAdmission(
      () => this.stopped,
      () => this.database !== undefined,
      () => this.config?.nodeId,
      this.restartHandoff,
      this.upgradeCoordinator,
      this.gitOperationService,
      this.operationRouter
    );
    // Lifecycle is connected last; start() is the only resource activation boundary.
    this.lifecycle = new NodeLifecycle(
      () => this.startResources(),
      () => {
        this.continuousRunCoordinator.suspend();
        this.goalCoordinator.freeze();
        void this.workspaceSessionService.stop();
      },
      {
        waitForRecovery: () => this.restartHandoff.wait(),
        drainInput: async () => {
          this.sessionMessageService.setAccepting(false);
          await this.operationAdmission.drain();
          await this.sessionMessageService.drain();
          await this.workspaceSessionService.stop();
        },
        closeResume: () => this.externalSessionResumeService.close(),
        capture: () => {
          if (!this.config?.nodeId) return;
          return this.restartHandoff.capture();
        },
        dispose: () => this.disposeRuntime(),
        publish: (snapshot) => this.restartHandoff.publish(snapshot),
        diagnose: (stage, error) =>
          nodeLog('node.shutdown.failed', {
            stage,
            errorCode: safeErrorCode(error, 'NODE_SHUTDOWN_FAILED'),
            ...(stage === 'capture' ? plannedRestartCaptureDiagnostic(error) : undefined)
          })
      }
    );
  }

  private projectComputerUseCapability(capabilities: NodeCapabilities): NodeCapabilities {
    return this.projectRemoteDesktopCapability({
      ...capabilities,
      computerUse: this.computerUseEnablement.capability()
    });
  }

  private projectRemoteDesktopCapability(capabilities: NodeCapabilities): NodeCapabilities {
    try {
      if (this.desktopRuntime && (this.directTransferService || this.relayDesktopService)) {
        this.desktopRuntime.describe();
        const transports: Array<'DIRECT' | 'RELAY'> = [];
        if (this.directTransferService) transports.push('DIRECT');
        if (this.relayDesktopService) transports.push('RELAY');
        return {
          ...capabilities,
          remoteDesktop: {
            apiVersion: 1,
            available: true,
            nodeGeneration: this.nodeGeneration,
            backend:
              this.desktopRuntime instanceof WindowsRemoteDesktopRuntime
                ? 'ULTRAVNC'
                : this.desktopRuntime instanceof MacosRemoteDesktopRuntime
                  ? 'MACVNC'
                  : 'TIGERVNC_X0',
            supportsView: true,
            supportsControl: true,
            supportsMultiDisplay: !(this.desktopRuntime instanceof MacosRemoteDesktopRuntime),
            supportsUnicodePaste: !(this.desktopRuntime instanceof MacosRemoteDesktopRuntime),
            transports
          }
        };
      }
    } catch {
      // A temporarily unavailable topology is not a usable desktop.
    }
    return {
      ...capabilities,
      remoteDesktop: {
        apiVersion: 1,
        available: false,
        nodeGeneration: this.nodeGeneration,
        reasonCode: 'DESKTOP_UNAVAILABLE'
      }
    };
  }

  start(): Promise<void> {
    return this.lifecycle.start();
  }

  private async startResources(): Promise<void> {
    if (this.nodeGenerationRetired) {
      this.nodeGeneration = crypto.randomUUID().replace(/-/g, '');
      this.nodeGenerationRetired = false;
    }
    this.capabilities = this.projectRemoteDesktopCapability(this.capabilities);
    this.workspaceSessionService.resume();
    this.continuousRunCoordinator.resumeScheduling();
    this.sessionMessageService.setAccepting(true);
    this.config ??= await loadNodeConfig(this.configPath);
    this.promptCompletion.initializeJournal(nodeDataDirectory(this.config, this.configPath));
    await this.upgradeCoordinator.loadResult();
    await assertLocalSqlitePath(nodeDatabasePath(this.config, this.configPath));
    this.database ??= new NodeDatabase(
      nodeDatabasePath(this.config, this.configPath),
      () => this.config?.nodeId ?? 'unregistered'
    );
    this.usageOutbox?.disconnected();
    this.usageOutbox = new ModelUsageOutbox({
      database: () => this.database?.raw,
      namespace: () =>
        this.config?.nodeId
          ? JSON.stringify([this.config.serverUrl, this.config.nodeId])
          : undefined,
      send: (type, payload) => this.send(type, payload),
      diagnose: (code) => nodeLog('model.usage.diagnostic', { code })
    });
    this.usageOutbox.recoverInterrupted();
    this.database.closeRunningTerminalSessions();
    await this.restartHandoff.load();
    await this.conversationHosting.initialize();
    this.capabilities = await this.conversationHosting.project(this.capabilities);
    await this.initializeDesktopRuntime();
    this.directTransferService ??= await this.createDirectTransferService();
    this.capabilities = { ...this.capabilities, conversationDirectGeneration: this.nodeGeneration };
    await this.initializeBrowser();
    this.initializeDesktopRelay();
    this.capabilities = this.projectRemoteDesktopCapability(this.capabilities);
    await this.terminalManager.warmup();
    await this.connectorSync.start();
    this.capabilities = { ...this.capabilities, connectors: this.connectorSync.capability() };
    this.connectionLifecycle.start();
    this.controlChannel.connect();
  }

  /** Discover the current process's existing GUI using only packaged native resources. */
  private initializeDesktopRuntime(): Promise<void> {
    if (this.desktopDiscovery) return this.desktopDiscovery;
    const epoch = this.desktopDiscoveryEpoch;
    const cancel = new AbortController();
    this.desktopDiscoveryAbort = cancel;
    const discovery = this.discoverDesktopRuntime(epoch, cancel.signal).finally(() => {
      if (this.desktopDiscovery === discovery) this.desktopDiscovery = undefined;
      if (this.desktopDiscoveryAbort === cancel) this.desktopDiscoveryAbort = undefined;
    });
    this.desktopDiscovery = discovery;
    return discovery;
  }

  private async discoverDesktopRuntime(epoch: number, signal: AbortSignal): Promise<void> {
    const display = process.env.DISPLAY;
    const cancelled = () => signal.aborted || this.stopped || epoch !== this.desktopDiscoveryEpoch;
    if (
      cancelled() ||
      (process.platform !== 'linux' &&
        process.platform !== 'win32' &&
        process.platform !== 'darwin')
    )
      return;
    if (process.platform === 'linux' && !display) return;
    try {
      const previous = this.desktopRuntime;
      if (previous) {
        try {
          if (
            previous instanceof WindowsRemoteDesktopRuntime ||
            previous instanceof MacosRemoteDesktopRuntime
          )
            await previous.refresh(signal);
          previous.describe();
          return;
        } catch {
          // Keep ownership on cleanup failure; a later refresh can retry disposal.
          await previous.dispose();
          if (this.desktopRuntime === previous) this.desktopRuntime = undefined;
        }
      }
      if (cancelled()) return;
      const binaries =
        process.platform === 'win32'
          ? await windowsManagedDesktopBinaries()
          : process.platform === 'darwin'
            ? await macosManagedDesktopBinaries()
            : await linuxManagedDesktopBinaries();
      if (!binaries || cancelled()) return;
      const starting = (async () => {
        let runtime:
          X11RemoteDesktopRuntime | WindowsRemoteDesktopRuntime | MacosRemoteDesktopRuntime;
        try {
          const fence = (code: string) => {
            this.directTransferService?.invalidateDesktop(code);
            this.relayDesktopService?.invalidate(code);
          };
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
          runtime =
            process.platform === 'win32'
              ? await WindowsRemoteDesktopRuntime.start(
                  { binaryPath: binaries.binaryPath, maxPixels: 67_108_864, fence },
                  deadline
                )
              : process.platform === 'darwin'
                ? await MacosRemoteDesktopRuntime.start(
                    {
                      binaryPath: binaries.binaryPath,
                      topologyBinary:
                        'topologyBinary' in binaries && typeof binaries.topologyBinary === 'string'
                          ? binaries.topologyBinary
                          : '',
                      maxPixels: 67_108_864,
                      fence
                    },
                    deadline
                  )
                : await X11RemoteDesktopRuntime.start(
                    {
                      ...binaries,
                      topologyBinary:
                        'topologyBinary' in binaries && typeof binaries.topologyBinary === 'string'
                          ? binaries.topologyBinary
                          : '',
                      display: display!,
                      xAuthority: resolve(
                        process.env.XAUTHORITY || resolve(homedir(), '.Xauthority')
                      ),
                      maxPixels: 67_108_864,
                      fence
                    },
                    deadline
                  );
        } catch (error) {
          if (cancelled()) return;
          throw error;
        }
        if (cancelled() || this.desktopRuntime) await runtime.dispose();
        else this.desktopRuntime = runtime;
      })();
      this.desktopStarting = starting;
      try {
        await starting;
      } finally {
        if (this.desktopStarting === starting) this.desktopStarting = undefined;
      }
    } catch {
      // No accessible existing GUI or managed backend: advertise unavailable.
    }
  }

  private createDirectTransferService(): Promise<DirectTransferService> {
    const nodeGeneration = this.nodeGeneration;
    return DirectTransferService.create({
      nodeGeneration: () => nodeGeneration,
      send: (type, payload) => this.send(type, payload),
      acceptConversationFile: (kind, grant, binding, signal) =>
        this.conversationHosting.consumeFileStream(kind, grant, { binding, signal }),
      acceptBrowserFile: (kind, grant, binding, signal) =>
        this.browserService?.consumeFileStream(kind, grant, { binding, signal }),
      acceptBrowserPicture: (grant, route) =>
        this.browserService?.consumePictureStream(grant, route),
      desktop: {
        registry: this.desktopAttachmentRegistry,
        isCurrent: (command) => this.isCurrentDesktop(command, nodeGeneration),
        createAttachment: (command, stream, callbacks) =>
          this.createDesktopAttachment(command, stream, callbacks, nodeGeneration),
        emit: (event) => this.emitDesktopEvent(event, nodeGeneration)
      },
      terminalManager: this.terminalManager,
      sendTerminalReady: (directSessionId, phase) =>
        this.send('terminal.direct.ready', { directSessionId, ...(phase ? { phase } : {}) }),
      udpPortRange: () => directTransferUdpPortRange(this.config),
      openUpload: (descriptor) => this.workspaceWorkbenchService.openFileUpload(descriptor),
      openDownload: async (descriptor) => {
        if (this.workspaceWorkbenchService === undefined)
          throw new Error('DIRECT_RESOURCE_UNAVAILABLE');
        return this.workspaceWorkbenchService.directDownload(descriptor);
      }
    });
  }

  /** Owns both path adapters; a real runtime and capability must independently permit admission. */
  private initializeDesktopRelay(): void {
    const config = this.config;
    if (this.relayDesktopService || !config?.nodeId || !config.credential || this.stopped) return;
    const nodeId = config.nodeId;
    const nodeGeneration = this.nodeGeneration;
    this.relayDesktopService = new RelayDesktopService({
      registry: this.desktopAttachmentRegistry,
      nodeId,
      nodeGeneration: () => nodeGeneration,
      connect: () =>
        new WebSocket(nodeDesktopRelayEndpoint(config.serverUrl), {
          maxPayload: 16_384,
          perMessageDeflate: false
        }),
      credential: () => {
        if (
          this.config?.nodeId !== nodeId ||
          this.config.serverUrl !== config.serverUrl ||
          this.config.credential !== config.credential
        )
          throw new RemoteDesktopError('DESKTOP_UNAVAILABLE');
        return config.credential!;
      },
      isCurrent: (command) =>
        this.config?.nodeId === nodeId &&
        this.config.serverUrl === config.serverUrl &&
        this.config.credential === config.credential &&
        this.isCurrentDesktop(command, nodeGeneration),
      createAttachment: (command, stream, callbacks) =>
        this.createDesktopAttachment(command, stream, callbacks, nodeGeneration),
      emit: (event) => this.emitDesktopEvent(event, nodeGeneration)
    });
  }

  private async initializeBrowser(): Promise<void> {
    const { browser: _previous, ...capabilities } = this.capabilities;
    const config = this.config;
    if (!config) {
      this.capabilities = capabilities;
      return;
    }
    const service = new BrowserNodeService({
      root: resolve(nodeDataDirectory(config, this.configPath), 'browser'),
      database: this.database?.raw,
      conversationLocation: (userId, target) =>
        this.conversationHosting.browserLocation(userId, target),
      generation: this.nodeGeneration,
      requireWorkspace: (id) => {
        this.workspaceCoordinator.require(id);
      },
      workspacePath: (id) => this.database?.getWorkspace(id)?.path,
      workspaceFilesChanged: (id) => this.invalidateWorkspaceFiles(id),
      failed: (error) =>
        nodeLog('browser.failed', { errorCode: safeErrorCode(error, 'BROWSER_FAILED') })
    });
    if (!(await service.probe())) {
      await service
        .shutdown()
        .catch((error: unknown) =>
          nodeLog('browser.failed', { errorCode: safeErrorCode(error, 'BROWSER_FAILED') })
        );
      this.capabilities = capabilities;
      return;
    }
    this.browserService = service;
    this.capabilities = { ...capabilities, ...this.browserCapability() };
  }

  private browserCapability(): Pick<NodeCapabilities, 'browser' | 'browserSettings'> {
    return this.browserService
      ? {
          browserSettings: true,
          browser: {
            ...(this.database && { bookmarks: true as const }),
            opusAudio: true,
            pageMode: true,
            apiVersion: 1,
            nodeGeneration: this.nodeGeneration,
            ice: this.directTransferService !== undefined
          }
        }
      : {};
  }

  private isCurrentDesktop(command: DesktopPrepare, nodeGeneration: string): boolean {
    return (
      !this.stopped &&
      this.nodeGeneration === nodeGeneration &&
      command.nodeGeneration === nodeGeneration &&
      this.capabilities.remoteDesktop?.available === true &&
      this.capabilities.remoteDesktop.nodeGeneration === nodeGeneration &&
      this.controlChannel.connected() &&
      this.desktopRuntime?.isCurrent(command) === true
    );
  }

  private createDesktopAttachment(
    command: DesktopPrepare,
    stream: Parameters<X11RemoteDesktopRuntime['createAttachment']>[1],
    callbacks: Parameters<X11RemoteDesktopRuntime['createAttachment']>[2],
    nodeGeneration: string
  ): ReturnType<X11RemoteDesktopRuntime['createAttachment']> {
    const runtime = this.desktopRuntime;
    if (!runtime || !this.isCurrentDesktop(command, nodeGeneration))
      throw new RemoteDesktopError('DESKTOP_UNAVAILABLE');
    return runtime.createAttachment(command, stream, callbacks);
  }

  private emitDesktopEvent(event: { readonly type: string }, nodeGeneration: string): boolean {
    if (this.nodeGeneration !== nodeGeneration || !this.controlChannel.connected()) return false;
    this.send(event.type, event);
    return true;
  }

  private handleDirectTransfer(envelope: NodeEnvelope): boolean {
    const command = {
      type: envelope.type,
      ...(typeof envelope.payload === 'object' && envelope.payload !== null ? envelope.payload : {})
    };
    if (this.directTransferService !== undefined) return this.directTransferService.handle(command);
    const parsed = directNodeCommandSchema.safeParse(command);
    if (!parsed.success) return false;
    this.send('direct.error', {
      type: 'direct.error',
      directSessionId: parsed.data.directSessionId,
      code: 'DIRECT_TRANSFER_CONTROL_UNAVAILABLE',
      message: 'The direct transfer service is unavailable.'
    });
    return true;
  }

  private handleTerminalDirect(envelope: NodeEnvelope): boolean {
    const command = {
      type: envelope.type,
      ...(typeof envelope.payload === 'object' && envelope.payload !== null ? envelope.payload : {})
    };
    return this.directTransferService?.handleTerminal(command) ?? false;
  }

  private handleDesktopDirect(envelope: NodeEnvelope): boolean {
    const command = {
      ...(typeof envelope.payload === 'object' && envelope.payload !== null
        ? envelope.payload
        : {}),
      type: envelope.type
    };
    return this.directTransferService?.handleDesktop(command) ?? false;
  }

  private handleDesktopRelay(envelope: NodeEnvelope): boolean {
    const command = {
      ...(typeof envelope.payload === 'object' && envelope.payload !== null
        ? envelope.payload
        : {}),
      type: envelope.type
    };
    return this.relayDesktopService?.handle(command) ?? false;
  }

  stop(options: { readonly handoff?: boolean } = {}): Promise<void> {
    this.desktopDiscoveryEpoch++;
    this.desktopDiscoveryAbort?.abort();
    return this.lifecycle.stop(options.handoff === true);
  }

  private disposeRuntime(): Promise<void> {
    this.nodeGenerationRetired = true;
    this.controlChannel.muteInbound();
    this.nodeRequests.disconnect();
    // Earlier shutdown stages may fail; disposal must still join internal reads before DB release.
    const historySearchDrain = this.sessionQueryService.stop();
    const workspaceSessionDrain = this.workspaceSessionService.stop();
    this.recentRunProjectionService.dispose();
    this.upgradeCoordinator.stop();
    this.connectionLifecycle.stop();
    const connectorSyncDrain = this.connectorSync.stop();
    this.nativeSessionWatchService.clear();
    this.promptCompletion.dispose();
    this.sessionIdentityService.dispose();
    this.sessionLifecycleService.clear();
    this.continuousRunCoordinator.clear();
    this.gitOperationService.clear();
    this.goalCoordinator.dispose();
    this.runEventService.clear();
    this.agentNetworkProjection.dispose();
    this.sessionContextService.dispose();
    this.runAttachmentService.dispose();
    this.modelResourcePublicationService.dispose();
    const marAgentDrain = this.marAgentRunController.dispose();
    const conversationHostingDrain = this.conversationHosting.dispose();
    const uploadDrain = this.workspaceUploadService.shutdown();
    this.workspaceFileService.dispose();
    this.workspaceWatchService.clearAll();
    this.workspaceWorkbenchService.clear();
    this.workspaceSessionService.clear();
    this.workspaceChangeService.clear();
    const runnerDrain = this.runners.stop();
    const goalMcpDrain = this.goalMcpBridge.close();
    const scheduleMcpDrain = this.scheduleMcpBridge.close();
    // close() transitions metadata before awaiting process-tree termination,
    // so the lifecycle is persisted before this synchronous shutdown returns.
    const terminalDrain = this.terminalManager.shutdown();
    this.fileChannel.disconnect();
    this.dataChannel.disconnect();
    this.terminalService.streams.clear();
    this.workspaceWorkbenchService.fileStreams.clear();
    this.conversationHosting.clearFileStreamGrants();
    this.memoryChannel.close();
    this.runtimeCredentials.close();
    this.chatgptLogins.close();
    this.workSignals.close();
    this.scheduledRunAuthorization.close();
    this.notificationChannelControl.close();
    this.marctlExecutionCredentials.disconnected();
    this.operator.disconnect();
    this.browserUse.disconnect();
    this.upgradeCredentials.disconnect();
    const marMcpDrain = this.marMcpBridge.close();
    const webToolDrain = this.webToolService.close();
    const browserDrain = this.browserService?.shutdown();
    this.browserService = undefined;
    const desktopShutdown = AbortSignal.timeout(10_000);
    const directDrain = this.directTransferService?.shutdown(desktopShutdown);
    const relayDrain = this.relayDesktopService?.shutdown(desktopShutdown);
    const desktopRuntime = this.desktopRuntime;
    this.directTransferService = undefined;
    this.relayDesktopService = undefined;
    this.desktopRuntime = undefined;
    const controlDrain = Promise.allSettled([directDrain, relayDrain, this.desktopStarting])
      .then(async (results) => {
        const runtime = await Promise.allSettled([desktopRuntime?.dispose()]);
        const failure = [...results, ...runtime].find((result) => result.status === 'rejected');
        if (failure) throw failure.reason;
      })
      .finally(() => this.controlChannel.stop());
    const database = this.database;
    const drains = Promise.allSettled([
      historySearchDrain,
      workspaceSessionDrain,
      this.automationAdmission.drain(),
      marAgentDrain,
      runnerDrain,
      terminalDrain,
      uploadDrain,
      this.marctlGuideMcp.close(),
      goalMcpDrain,
      scheduleMcpDrain,
      marMcpDrain,
      webToolDrain,
      browserDrain,
      connectorSyncDrain,
      this.connectorIpc.close(),
      controlDrain
    ]);
    return (async () => {
      const hosting = await Promise.allSettled([conversationHostingDrain]);
      const results = await drains;
      this.database = undefined;
      const git = await Promise.allSettled([this.gitExecutionService?.close()]);
      this.usageOutbox?.disconnected();
      this.usageOutbox = undefined;
      this.modelUsage.clear();
      const failed = [...hosting, ...results, ...git].find(
        (result) => result.status === 'rejected'
      );
      try {
        database?.close();
      } catch (error) {
        if (failed === undefined) throw error;
      }
      if (failed !== undefined) throw failed.reason;
    })();
  }

  /** @internal Thin compatibility delegates; all behavior remains in the extracted services. */
  private readonly handleMessage = (raw: string): void => this.controlMessages.handle(raw);
  private readonly emitRunEvent = (
    runId: string,
    eventType: string,
    payload: unknown,
    status?: RunnerExecutionStatus
  ): void => this.runEventBridge.emitRun(runId, eventType, payload, status);
  private readonly emitConversationItem = (runId: string, item: unknown): void =>
    this.executionLifecycle.emitItem(runId, item);
  private readonly emitConversationTurn = (turn: unknown): void => {
    this.emitWorkbenchEvent('conversation', { turn });
  };
  private readonly publishWorkbenchEvent = (
    category: WorkbenchEventCategory,
    payload: unknown
  ): void => {
    if (category === 'session') {
      this.emitSessionWorkbenchEvent(payload);
      return;
    }
    this.emitWorkbenchEvent(category, payload);
  };
  private readonly emitSessionWorkbenchEvent = (payload: unknown): void =>
    this.publishWorkspaceSession(payload);
  private wakeAutomationScheduler(): void {
    // Availability hints are independent of Run facts and Workbench subscriptions.
    if (!this.stopped && this.controlChannel.connected())
      this.send('automation.execution.wake', null);
  }
  private readonly emitWorkbenchEvent = (
    category: WorkbenchEventCategory,
    payload: unknown
  ): void => this.workbenchEventService.dispatch(category, payload);
  private readonly discoverWorkspaceSessions = (
    workspaceId: string,
    onRunnerDiscovered?: (
      runner: NodeAgentSession['runner'],
      sessions: readonly NodeAgentSession[]
    ) => void,
    signal?: AbortSignal,
    markIncomplete?: () => void
  ): Promise<readonly NodeAgentSession[]> =>
    this.nativeSessionProjectionService.discoverWorkspace(
      workspaceId,
      onRunnerDiscovered,
      false,
      signal,
      markIncomplete
    );
  private readonly invalidateWorkspaceWatchTopics = (workspaceId: string): void =>
    this.workspaceCoordinator.invalidate(workspaceId);
  private readonly startCapabilityRefresh = (): void =>
    this.connectionLifecycle.startCapabilityRefresh();
  private readonly refreshCapabilities = (): Promise<void> =>
    this.connectionLifecycle.refreshCapabilities();

  private executeNodeOperation(operation: string, data: unknown): Promise<unknown> {
    return this.operationAdmission.execute(operation, data);
  }

  private gitExecution(): GitExecutionService {
    this.gitExecutionService ??= new GitExecutionService({
      ...(this.config === undefined
        ? {}
        : { directory: resolve(nodeDataDirectory(this.config, this.configPath), 'git-runtime') })
    });
    return this.gitExecutionService;
  }

  private send(type: string, payload: unknown, replyTo?: string): string | undefined {
    return this.controlChannel.send(type, payload, replyTo);
  }

  private sendEnvelope(envelope: NodeEnvelope): void {
    this.controlChannel.sendEnvelope(envelope);
  }
}

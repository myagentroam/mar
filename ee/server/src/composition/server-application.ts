import { registerNetworkProxyRoutes } from '@myagentroam/server-core/network-proxy-routes';
import { conversationBrowserTarget, isConversationAutomationScope } from '@myagentroam/protocol';
import { conversationDirectoryMessageSchema } from '@myagentroam/protocol';
import { randomBytes } from 'node:crypto';
import {
  registerMemoryRoutes,
  MemoryRuntime,
  removeMemorySource
} from '@myagentroam/server-core/memory';
import { deliverInitialAdminPassword } from './initial-admin-password.js';
import { registerUserApiKeyRoutes } from '@myagentroam/server-core/user-api-key-routes';
import { UserApiKeyService } from '@myagentroam/server-core/user-api-key-service';
import { registerConnectorRoutes } from '@myagentroam/server-core/connector-routes';
import { connectorCatalog } from '@myagentroam/server-core/connector-catalog';
import { AutomationWebhookStore } from '@myagentroam/server-core/automation-webhook-store';
import { conversationAutomations } from '@myagentroam/server-core/conversation-automation';
import { AutomationDispatchBridge } from '@myagentroam/server-core/automation-dispatch-bridge';
import {
  AutomationScheduler,
  AutomationSessionPins
} from '@myagentroam/server-core/automation-scheduler';
import { AutomationStore } from '@myagentroam/server-core/automation-store';
import { AutomationCommands } from '@myagentroam/server-core/automation-commands';
import { registerAutomationRoutes } from '@myagentroam/server-core/automation-routes';
import { requestUserNode } from '@myagentroam/server-core/workspace-http-support';
import { composeServerCatalog } from './server-catalog.js';
import { composeServerAccess } from './server-access.js';
import { composeServerModels } from './server-models.js';
import { ServerMaintenance } from './server-maintenance.js';
import { readMysqlUserLocale } from '@myagentroam/server-core/mysql-authentication';
import { composeServerNotifications } from './server-notifications.js';
import { ModelUsageQueryService } from '@myagentroam/server-core/model-usage-query';
import { ModelUsageGrants } from '@myagentroam/server-core/model-usage-grant';
import { ModelUsageStore } from '@myagentroam/server-core/model-usage-store';
import { registerModelUsageRoutes } from '@myagentroam/server-core/model-usage-routes';
import serverPackage from '../../package.json' with { type: 'json' };
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import {
  PromptCompletionSettings,
  createPromptCompletionReadiness,
  serverWorkbenchCapabilities
} from '@myagentroam/server-core/runner-capabilities';
import { createNodeControl } from './node-control-factory.js';
import type { NodeControl } from '../node-control.js';
import type { NodeRequestAuthorization } from '@myagentroam/server-core/node-access-contracts';
import { registerAuthRoutes } from '../route/auth-routes.js';
import {
  IntelligentUiPreferenceStore,
  registerIntelligentUiPreferenceRoutes
} from '@myagentroam/server-core/intelligent-ui-preference';
import { registerManagementRoutes } from '../route/management-routes.js';
import { registerRealtimeRoutes } from '../route/realtime-routes.js';
import { registerNodeRoutes } from '../route/node-routes.js';
import { registerNodeRegistrationRoute } from '@myagentroam/server-core/node-registration-route';
import { registerWorkspaceRoutes } from '../route/workspace-routes.js';
import { registerSessionRunRoutes } from '../route/session-run-routes.js';
import { BackgroundExecutionPreparationService } from '../service/background-execution-preparation-service.js';
import { registerRunControlRoutes } from '../route/run-control-routes.js';
import { registerEnvironmentSecretRoutes } from '../route/environment-secret-routes.js';
import { prepareMysqlDatabase } from '../mysql/connection.js';
import type { MysqlServerDatabase } from '../mysql/server-database.js';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { MysqlEnvironmentSecretService } from '../mysql/environment-secret-service.js';
import { lockOrganizationReference } from '../rbac/organization-reference.js';
import { OrganizationService } from '../rbac/organization-service.js';
import { registerOrganizationRoutes } from '../route/organization-routes.js';
import { EnterpriseUserService } from '../rbac/enterprise-user-service.js';
import { registerEnterpriseUserRoutes } from '../route/enterprise-user-routes.js';
import { ResourceGrantService } from '../rbac/resource-grant-service.js';
import { grantedMiniAppIds, miniAppEntitlements } from '../rbac/resource-grant-query.js';
import { registerResourceGrantRoutes } from '../route/resource-grant-routes.js';
import { OAuthService } from '../oauth/oauth-service.js';
import { registerOAuthRoutes } from '../route/oauth-routes.js';
import { AuditService } from '../audit/audit-service.js';
import {
  NodeUpgradeService,
  NodeUpgradeRegistry
} from '@myagentroam/server-core/node-upgrade-service';
import { registerAuditRoutes } from '../route/audit-routes.js';
import { registerSkillSourceRoutes } from '../route/skill-source-routes.js';
import { registerSkillFavoriteRoutes } from '../route/skill-favorite-routes.js';
import { registerSkillTargetRoutes } from '../route/skill-target-routes.js';
import { registerSystemSettingsRoutes } from '../route/system-settings-routes.js';
import { MailSmtpService } from '@myagentroam/server-core/mail-smtp-service';
import type { WebPushTransport } from '@myagentroam/server-core/web-push-dispatcher';
import { MailTemplateService } from '@myagentroam/server-core/mail-template-service';
import { registerMailRoutes } from '@myagentroam/server-core/mail-routes';
import { NotificationChannelService } from '@myagentroam/server-core/notification-channel-service';
import { HtmlPreviewOrigin } from '@myagentroam/server-core/html-preview-origin';
import { registerHtmlPreviewRoutes } from '@myagentroam/server-core/html-preview-routes';
import { SessionShares } from '@myagentroam/server-core/session-shares';
import { MysqlSessionShares } from '@myagentroam/server-core/mysql-session-shares';
import { SessionInputService } from '@myagentroam/server-core/session-input-service';
import { InboundChannel } from '@myagentroam/server-core/inbound-channel';
import { registerSessionShareRoutes } from '@myagentroam/server-core/session-share-routes';
import { MarctlUserCredentials } from '@myagentroam/server-core/marctl-user-credentials';
import {
  registerMarctlRoutes,
  createNodeAccess,
  openCliTerminal
} from '@myagentroam/server-core/marctl-routes';
import { registerMcpRoutes } from '../route/mcp-routes.js';
import { registerQuickPromptRoutes } from '../route/quick-prompt-routes.js';
import { QuickPromptService } from '../service/quick-prompt-service.js';
import { registerWorkbenchOperator } from '@myagentroam/server-core/workbench-operator';
import { registerMiniAppRoutes } from '@myagentroam/server-core/mini-apps';
import { registerPersonalInstructionRoutes } from '../route/personal-instruction-routes.js';
import { PersonalInstructionService } from '../service/personal-instruction-service.js';
import { PersonalGitService } from '@myagentroam/server-core/personal-git-service';
import { GitExecutionForwarding } from '@myagentroam/server-core/git-execution-forwarding';
import { registerPersonalGitRoutes } from '@myagentroam/server-core/personal-git-routes';
import { MarAgentResourceInputService } from '@myagentroam/server-core/mar-agent-resource-input-service';
import { loadOrCreateRuntimeCredentialHmacKey } from '@myagentroam/server-core/runtime-credential-service';
import { registerMarAgentModelRoutes } from '../route/mar-agent-model-routes.js';
import type { PromptCompletionChangedMessage } from '@myagentroam/protocol';
import { registerPromptCompletionRoutes } from '@myagentroam/server-core/prompt-completion-routes';
import { registerCodexCredentialRoutes } from '../route/codex-credential-routes.js';
import { RecentRunService } from '@myagentroam/server-core/recent-run-service';
import { databaseError, type LoginRateRecord } from '../util/http-request.js';
import { SystemStatus, registerSystemStatusRoutes } from '@myagentroam/server-core/system-status';
import { createServerHttp } from './server-http.js';
import { registerWebSearchRoutes, SearxngPreferences } from '../route/web-search-routes.js';
import {
  createQuickStartNodeBootstrap,
  type QuickStartNodeBootstrap
} from './quick-start-node-bootstrap.js';
import { ConversationTemplateService } from '../service/conversation-template-service.js';
import { registerConversationTemplateRoutes } from '../route/conversation-template-routes.js';
import {
  authorizeConversationRelayTarget,
  registerConversationRoutes
} from '../route/conversation-routes.js';
import { PersonalAgentWake } from '@myagentroam/server-core/personal-agent-wake';
import { WorkspaceOperations } from '@myagentroam/server-core/workspace-operations';
import { ConversationCollaborationService } from '@myagentroam/server-core/conversation-collaboration-service';
import { ConversationDirectoryService } from '@myagentroam/server-core/conversation-directory-service';
import { ConversationActivityService } from '../service/conversation-activity-service.js';
import { NodeUpgradeProgress } from '@myagentroam/server-core/node-upgrade-progress';
import { NodeIdleUpgradeConfiguration } from '@myagentroam/server-core/node-idle-upgrade-configuration';
import { NodeIdleUpgradeScheduler } from '@myagentroam/server-core/node-idle-upgrade-scheduler';
import { safeErrorCode } from '@myagentroam/server-core/http-errors';
const serverVersion = typeof serverPackage.version === 'string' ? serverPackage.version : 'unknown';
const SERVER_WORKBENCH_CAPABILITIES = serverWorkbenchCapabilities(serverVersion);
// HTTP paths are request diagnostics, never business audit actions.
export function auditedAction(_method: string, _route: string): undefined {
  return undefined;
}
export interface ServerAppOptions {
  readonly collectSystemStatus?: boolean;
  readonly webRoot?: string;
  readonly dataDirectory?: string;
  readonly databaseUrl?: string;
  readonly secureCookies?: boolean;
  readonly publicOrigin?: string;
  readonly quickStartLocalServerUrl?: string;
  readonly readQuickStartLocalNodeId?: () => Promise<string | undefined>;
  readonly logger?: boolean;
  readonly now?: () => number;
  readonly productUuid?: string | null;
  readonly nodeUpgrades?: Pick<NodeUpgradeService, 'availability'>;
  readonly webSearchEndpoint?: string;
  readonly canRequestWebSearch?: () => boolean;
  readonly webSearchFetch?: typeof fetch;
  readonly webPushTransport?: WebPushTransport;
  readonly webPushSubject?: string;
}
export interface ServerApplication extends FastifyInstance {
  shutdown(): Promise<void>;
}
export interface ServerApplicationStorage {
  readonly database: MysqlServerDatabase;
  readonly pool: Pool;
}
export interface ServerComposition {
  readonly app: ServerApplication;
  readonly quickStartNode?: QuickStartNodeBootstrap;
}
/** Compose the complete MySQL-backed Server product and own construction/shutdown order.
 * Domain services own authorization and execution-preparation workflows. NodeControl consumers
 * are runtime ports: constructors store them; HTTP/Node input starts only after composition.
 */
export async function composeServerApplication(
  options: ServerAppOptions,
  storage: ServerApplicationStorage,
  quickStart = false
): Promise<ServerComposition> {
  const database = storage.database;
  const mysqlPool = storage.pool;
  const intelligentUiPreferences = new IntelligentUiPreferenceStore(mysqlPool);
  const intelligentUiEnabled = (userId: number) => intelligentUiPreferences.enabled(userId);
  const now = options.now ?? Date.now;
  const webSearchEndpoint = quickStart
    ? (options.webSearchEndpoint ?? null)
    : (options.webSearchEndpoint ?? process.env['MAR_SEARXNG_URL'] ?? 'http://searxng:8080');
  // Keep the execution protocol unchanged. This flag describes configuration, not health.
  const searchProjection = quickStart
    ? { searchBackendAvailable: () => webSearchEndpoint !== null }
    : {};
  const dataDirectory = resolve(options.dataDirectory ?? process.env['MAR_DATA_DIR'] ?? './data');
  const skillCacheDirectory = resolve(dataDirectory, 'skills');
  const publicOrigin = options.publicOrigin ?? process.env['MAR_PUBLIC_ORIGIN'];
  // Quick Start reads its managed identity from the owned Node config at credential preparation time.
  const marctlServerUrlForNode = async (nodeId: string): Promise<string | undefined> =>
    quickStart && (await options.readQuickStartLocalNodeId?.()) === nodeId
      ? (options.quickStartLocalServerUrl ?? publicOrigin)
      : publicOrigin;
  // The listener is HTTP; external HTTPS termination must declare its public origin.
  // The public browser origin, not the proxy's internal HTTP hop, owns Cookie transport policy.
  const secureCookies =
    options.secureCookies ??
    (process.env['MAR_SECURE_COOKIES'] === undefined
      ? publicOrigin?.startsWith('https:') === true
      : process.env['MAR_SECURE_COOKIES'] !== 'false');
  const runtimeCredentialHmacKey = loadOrCreateRuntimeCredentialHmacKey(dataDirectory);
  const userCredentials = new MarctlUserCredentials(mysqlPool, runtimeCredentialHmacKey, now);
  const loginRate = new Map<string, LoginRateRecord>();
  const status =
    options.collectSystemStatus === false ? undefined : new SystemStatus(mysqlPool, now);
  const { app: httpApp, traffic } = createServerHttp({
    ...(status ? { status } : {}),
    dataDirectory,
    ...(options.webRoot === undefined ? {} : { webRoot: options.webRoot }),
    ...(options.logger === undefined ? {} : { logger: options.logger })
  });
  const app = httpApp as unknown as ServerApplication;
  let constructedNodeControl: NodeControl | undefined;
  let constructedAutomationScheduler: AutomationScheduler | undefined;
  let constructedAutomationSessionPins: AutomationSessionPins | undefined;
  let constructedRecentRuns: RecentRunService | undefined;
  let constructedMaintenance: ServerMaintenance | undefined;
  let constructedNotifications: ReturnType<typeof composeServerNotifications> | undefined;
  let constructedIdleUpgradeScheduler: NodeIdleUpgradeScheduler<WebSocket> | undefined;
  try {
    const upgrades = new NodeUpgradeService(serverVersion);
    const nodeUpgradeRegistry = new NodeUpgradeRegistry(
      database,
      (registry) => upgrades.setRegistry(registry),
      now
    );
    const nodeUpgrades = options.nodeUpgrades ?? upgrades;
    const {
      product,
      licenses,
      authorization,
      networkProxies,
      codexCredentials,
      resources,
      directory,
      mutations,
      localNodeBootstrapAdmission,
      personalHostingAdmission
    } = composeServerAccess({
      database,
      now,
      chatgptNodeRequest: async (actor, nodeId, operation, data) => {
        if (nodeControl.nodeCapabilities(nodeId)?.chatgptLogin?.apiVersion !== 3)
          throw new Error('CHATGPT_LOGIN_UNAVAILABLE');
        return nodeControl.requestNode(
          nodeId,
          operation,
          data,
          { userId: actor.userId, sessionHash: actor.sessionFingerprint },
          45_000
        );
      },
      projectVersion: serverVersion,
      ...(quickStart ? { quickStart: true as const } : {}),
      ...(process.env['MAR_LICENSE_PUBLIC_KEY'] === undefined
        ? {}
        : { publicKey: process.env['MAR_LICENSE_PUBLIC_KEY'] }),
      ...(options.productUuid === undefined ? {} : { productUuid: options.productUuid })
    });
    let nodeControl!: ReturnType<typeof createNodeControl>;
    const automationDispatch = new AutomationDispatchBridge({
      connection: (nodeId) => nodeControl.automationConnection(nodeId),
      send: (nodeId, connection, payload, signal) =>
        nodeControl.dispatchAutomation(nodeId, connection, payload, signal),
      conversation: (input, authorize) => hostedAutomations.dispatch(input, authorize),
      authorize: (nodeId, request) => executionPreparation.prepareSchedule(nodeId, request),
      fence: (nodeId, executionId) => nodeControl.fenceAutomation(nodeId, executionId)
    });
    const automationStore = new AutomationStore(mysqlPool, now);
    const invalidateAutomations = ({
      nodeId,
      workspaceId
    }: {
      nodeId: string;
      workspaceId: string;
    }) => nodeControl.invalidateWorkbenchAutomations(nodeId, workspaceId);
    const channels: InboundChannel = new InboundChannel({
      get sessions() {
        return inputs;
      },
      get conversations() {
        return conversationRuntime;
      },
      dispatch: automationDispatch.dispatch
    });
    const automationScheduler = new AutomationScheduler({
      now,
      ...(status ? { status } : {}),
      store: automationStore,
      dispatch: automationDispatch.dispatch,
      channels,
      onChanged: invalidateAutomations,
      onError: () =>
        app.log.warn({ code: 'SCHEDULE_TICK_FAILED' }, 'Automation scheduling pass failed')
    });
    constructedAutomationScheduler = automationScheduler;
    const automationSessionPins = new AutomationSessionPins({
      store: automationStore,
      now,
      deliver: ({ nodeId, ...pin }) => nodeControl.pinAutomationSession(nodeId, pin),
      onError: () =>
        app.log.warn(
          { code: 'SCHEDULE_PIN_WRITE_FAILED' },
          'Automation Session pin delivery failed'
        )
    });
    constructedAutomationSessionPins = automationSessionPins;
    const automationChanged = (scope: { nodeId: string; workspaceId: string }) => {
      automationScheduler.changed(scope.nodeId);
      automationSessionPins.changed();
      invalidateAutomations(scope);
    };
    const automationTimezone = ({ nodeId }: { nodeId: string }) =>
      nodeControl.nodeCapabilities(nodeId)?.automationExecution?.timezone ??
      Intl.DateTimeFormat().resolvedOptions().timeZone;
    const automationCommands = new AutomationCommands({
      store: automationStore,
      canUse: async ({ userId, nodeId, workspaceId, conversation }) => {
        if (!conversation) return resources.canUseScheduledWorkspace(userId, nodeId, workspaceId);
        const template = await conversationTemplates.assertCanUse(userId, conversation.templateId);
        return template.available && template.nodeId === nodeId;
      },
      timezone: automationTimezone,
      changed: automationChanged,
      audits: database,
      fence: (scope, taskId, revision) =>
        automationDispatch.fenceAdmissions(automationStore, scope, taskId, revision)
    });
    const nodeIdleUpgradeConfiguration = new NodeIdleUpgradeConfiguration(database, now);
    const nodeUpgradeProgress = new NodeUpgradeProgress(
      database,
      now,
      async (nodeId, userId, sessionHash) => {
        if (!database.isSessionHashActive(userId, sessionHash)) return false;
        try {
          await resources.assertCanManageNode(userId, nodeId);
          return true;
        } catch {
          return false;
        }
      },
      (nodeId, snapshot) => nodeControl.broadcastUpgrade(nodeId, snapshot)
    );
    const nodeIdleUpgradeScheduler = new NodeIdleUpgradeScheduler<WebSocket>({
      progress: nodeUpgradeProgress,
      upgrades: nodeUpgrades,
      policyEnabled: async () =>
        (await nodeIdleUpgradeConfiguration.read()).enabled &&
        (await licenses.status()).state !== 'ENTERPRISE_FROZEN',
      connectedNodeIds: () => nodeControl.connectedNodeIds(),
      lookupNode: (nodeId) => nodeControl.idleUpgradeCandidate(nodeId),
      dispatch: (nodeId, data, connection) =>
        nodeControl.requestNodeIdleUpgrade(nodeId, data, connection),
      onError: (nodeId, error) =>
        app.log.warn(
          { nodeId, code: safeErrorCode(error, 'NODE_IDLE_UPGRADE_FAILED') },
          'Idle upgrade evaluation failed'
        )
    });
    constructedIdleUpgradeScheduler = nodeIdleUpgradeScheduler;
    function canAccessConversation(
      user: { userId: number; sessionHash: string },
      nodeId: string,
      conversationId: string
    ): Promise<boolean> {
      return authorizeConversationRelayTarget(
        { templates: conversationTemplates, nodeControl },
        user,
        {
          nodeId,
          conversationId
        }
      ).then(
        () => true,
        () => false
      );
    }
    const authorizeNodeRequest: NodeRequestAuthorization = resources.canRelay.bind(resources);
    const personalGit = new PersonalGitService(database);
    const modelUsage = new ModelUsageStore(
      mysqlPool,
      new ModelUsageGrants(runtimeCredentialHmacKey, now),
      now
    );
    let notificationChannels: NotificationChannelService;
    nodeControl = createNodeControl(
      database,
      authorizeNodeRequest,
      {
        ...(status ? { status } : {}),
        nodeUpgradeProgress,
        nodeIdleUpgradeConsider: (nodeId) => nodeIdleUpgradeScheduler.consider(nodeId),
        authorizeConversation: (userId, nodeId, templateId) =>
          authorizeConversation(userId, nodeId, templateId),
        modelUsage,
        notificationChannels: { send: (...args) => notificationChannels.send(...args) },
        automationDispatch,
        workSignal: async (nodeId, id) => workWake.subscriptions.signal(nodeId, id),
        workApproval: async (nodeId, registration) => workWake.approval(nodeId, registration),
        personalAgentTool: (nodeId, input) => collaboration.invoke(nodeId, input),
        operator: (node, type, value) => operator.receive(node, type, value),
        operatorDisconnect: (node) => operator.disconnect(node),
        invalidateMiniAppLogin: (hash) => {
          operator.logout(hash);
          miniApps.invalidateLogin(hash);
        },
        miniAppRecovery: (nodeId) => miniApps.chat.schedule(nodeId),
        automationTool: (nodeId, input) =>
          'conversationId' in input
            ? automationCommands.invokeConversation(nodeId, input)
            : automationCommands.invokeTool(nodeId, input),
        automationRunFact: async (nodeId, { workspaceId, executionId, ...fact }) => {
          const scope = { nodeId, workspaceId };
          try {
            if (await automationStore.receiveRunFact(scope, executionId, fact))
              invalidateAutomations(scope);
          } catch (error) {
            app.log.warn(
              { nodeId, executionId, code: safeErrorCode(error, 'SCHEDULE_RUN_FACT_FAILED') },
              'Automation Run fact could not be persisted'
            );
            throw error;
          }
        },
        allowedConversationCleanup: async (nodeId, ids) =>
          automationStore.withoutScheduledConversations(
            nodeId,
            await conversationDirectory.allowedConversationCleanup(nodeId, ids)
          ),
        automationAvailabilityChanged: (nodeId) => automationScheduler.changed(nodeId),
        checkAutomationSessionPin: (nodeId, { workspaceId, sessionId, receiptId }) =>
          automationStore.checkSessionPin({ nodeId, workspaceId }, sessionId, receiptId),
        automationSessionRemoved: async (nodeId, workspaceId, sessionId) => {
          operator.removed({ nodeId, workspaceId, sessionId });
          const scope = { nodeId, workspaceId };
          if (await automationStore.unbindRemovedSession(scope, sessionId))
            automationChanged(scope);
        },
        temporaryEnvironment: async (nodeId, target) => {
          const { userId } = target;
          if (
            'conversationId' in target &&
            !(await authorizeOwnedConversation(userId, nodeId, target.conversationId))
          )
            throw new Error('CONVERSATION_NOT_FOUND');
          const base =
            'workspaceId' in target
              ? await environmentSecrets.resolve(userId, nodeId, target.workspaceId)
              : await environmentSecrets.resolvePersonal(userId);
          return {
            secretEnvironment: await environmentSecrets.composerSecrets.resolve(
              userId,
              { ...target, nodeId },
              base
            )
          };
        },
        executionPreparer: (nodeId, request) => executionPreparation.prepare(nodeId, request),
        browserUseAllowed: async (nodeId, { userId, workspaceId }) => {
          const chat = conversationBrowserTarget(workspaceId);
          const allowed = chat
            ? await authorizeConversation(userId, nodeId, chat.templateId)
            : await authorizeNodeRequest(
                userId,
                nodeId,
                'browser.resource',
                { workspaceId },
                workspaceId
              );
          return allowed && database.browserUseEnabled(userId);
        },
        marctlExecutionCredential: (nodeId, request) =>
          userCredentials.deriveExecution({
            ...request,
            nodeId,
            authorize: (userId, targetNode, workspaceId) =>
              Promise.resolve(
                authorizeNodeRequest(userId, targetNode, 'session.start', {}, workspaceId)
              )
          }),
        notification: (nodeId, payload) => notifications.consume(nodeId, payload),
        automationNotification: async (nodeId, event) => {
          const scope = { nodeId, workspaceId: event.workspaceId };
          const target =
            event.kind === 'terminal'
              ? await automationStore.terminalNotificationTarget(scope, event)
              : await automationStore.proposalNotificationTarget(
                  scope,
                  event.taskId,
                  event.proposalId
                );
          if (target !== undefined) await notifications.consumeAutomation(nodeId, target);
        },
        runtimeCredentials: {
          activateNodeConnection: (nodeId) => runtimeCredentials.activateNodeConnection(nodeId),
          deactivateNodeConnection: (nodeId) => runtimeCredentials.deactivateNodeConnection(nodeId),
          resolve: (nodeId, payload) => runtimeCredentials.resolve(nodeId, payload)
        },
        readConversationItem: (userId, nodeId, id) =>
          conversationDirectory.readItem(userId, nodeId, id),
        memoryRecall: (node, payload) => memoryRuntime.recall(node, payload),
        memoryReady: (nodeId, change) => memoryRuntime.report(nodeId, change),
        conversationChange: (nodeId, change) =>
          conversationDirectory.applyNodeChange(nodeId, change),
        revalidateAssistantEvents: async (scope) => {
          await Promise.all([workWake.revalidate(scope), collaboration.revalidate(scope)]);
        },
        clearConversationActivity: (nodeId) => conversationActivity.disconnect(nodeId),
        conversationActivity: (nodeId, payload) => conversationActivity.consume(nodeId, payload),
        recentRuns: (nodeId, payload) => recentRuns.consume(nodeId, payload),
        recentRunDisconnected: (nodeId) => recentRuns.disconnected(nodeId),
        sessionGroupChanged: async (change) => {
          await Promise.all([recentRuns.reclassify(change), notifications.reclassify(change)]);
        }
      },
      {
        usageGrants: modelUsage.grants,
        gitForwarding: new GitExecutionForwarding(personalGit),
        browserUseEnabled: (userId) => database.browserUseEnabled(userId),
        authorizeConversationTransport: canAccessConversation,
        authorizeConversationBrowser: async (actor, nodeId, target) => {
          await authorizeConversationRelayTarget(
            { templates: conversationTemplates, nodeControl },
            actor,
            { nodeId, conversationId: target.conversationId },
            target.templateId
          );
        },
        browserSettings: (userId) => database.browserSettings(userId)
      },
      (event, fields) => app.log.info({ event, ...fields }),
      traffic
    );
    constructedNodeControl = nodeControl;
    const recentRuns = new RecentRunService(
      database,
      authorizeNodeRequest,
      (userId, message) => nodeControl.pushUserWorkbench(userId, message),
      now,
      async (userId, nodeId, id) => {
        const item = await conversationDirectory.readItem(userId, nodeId, id);
        return item && (await authorizeConversation(userId, nodeId, item.templateId))
          ? item.title
          : undefined;
      }
    );
    constructedRecentRuns = recentRuns;
    const environmentSecrets = new MysqlEnvironmentSecretService(database, {
      canManageNode: async (userId, nodeId) => {
        try {
          return await resources.canManageNodeSecrets(userId, nodeId);
        } catch {
          return false;
        }
      },
      canUseNode: (userId, nodeId) => resources.canUseNode(userId, nodeId),
      managedOrganizationIds: (userId) => authorization.managedOrganizationIds(userId),
      canManageOrganization: async (userId, organizationId) =>
        (
          await authorization.authorize(userId, 'SECRET_MANAGE', {
            ownerType: 'ORGANIZATION',
            organizationId
          })
        ).allowed,
      canManageWorkspace: (userId, nodeId, workspaceId) =>
        resources.canManageWorkspace(userId, nodeId, workspaceId),
      canUseWorkspace: (userId, nodeId, workspaceId) =>
        resources.canUseWorkspace(userId, nodeId, workspaceId)
    });
    const oauth = new OAuthService(database, authorization, licenses, fetch, now);
    const audits = new AuditService(database, authorization, now);
    const { skillSources, skillDiscovery, skillFavorites, skillArtifacts, mcps } =
      composeServerCatalog({
        database,
        authorization,
        cacheDirectory: skillCacheDirectory,
        cacheMaxBytes:
          positiveEnvironmentInteger('MAR_SKILL_CACHE_MAX_BYTES') ?? 10 * 1024 * 1024 * 1024,
        warnCacheUsage: (usedBytes, maxBytes) =>
          app.log.warn({ usedBytes, maxBytes }, 'Skill cache usage exceeded 80%'),
        now
      });
    const quickPrompts = new QuickPromptService(database, now);
    const personalInstructions = new PersonalInstructionService(database, now);
    {
      registerPersonalGitRoutes({
        app,
        database,
        service: personalGit,
        publicOrigin,
        databaseError
      });
    }
    const {
      models: marAgentModels,
      connectors,
      uploads,
      runtimeCredentials,
      runtimeModels: marAgentRuntimeModels
    } = composeServerModels({
      onConnectorBudgetExceeded: (packageId, version) =>
        app.log.warn(
          { code: 'CONNECTOR_PAYLOAD_LIMIT', packageId, version },
          'Skipped connector exceeding the preparation budget'
        ),
      database,
      credentials: codexCredentials,
      networkProxies,
      resources,
      community: async () => (await licenses.status()).edition === 'COMMUNITY',
      personalHostingAdmission,
      nodeCapability: (nodeId) => nodeControl.runtimeCredentialCapability(nodeId),
      nodeCapabilities: (nodeId) => nodeControl.nodeCapabilities(nodeId),
      runtimeCredentialHmacKey,
      now
    });
    const memory = registerMemoryRoutes({
      app,
      database,
      publicOrigin,
      key: runtimeCredentialHmacKey,
      canManage: (user, id) => marAgentModels.assertCanManage(user, id),
      models: {
        readModel: (id) => marAgentModels.stored(id),
        canUseModel: (user, id, credentialId) => resources.canUseModel(user, id, credentialId),
        resolveNetworkProxy: (owner, id) => marAgentModels.resolveNetworkProxy(owner, id),
        resolveCredential: (id, reason, userId) => codexCredentials.resolve(id, reason, userId),
        usage: modelUsage
      },
      ...(status ? { status } : {})
    });
    registerModelUsageRoutes({
      app,
      database,
      usage: new ModelUsageQueryService(database.usageReads, now, async (db, ids) => {
        const [rows] = await db.query<RowDataPacket[]>(
          'SELECT id,username FROM users WHERE id IN (?)',
          [ids]
        );
        return new Map(rows.map((row) => [Number(row.id), String(row.username)]));
      })
    });
    const maintenance = new ServerMaintenance(
      app,
      modelUsage,
      codexCredentials,
      audits,
      skillFavorites
    );
    constructedMaintenance = maintenance;
    const executionPreparation = new BackgroundExecutionPreparationService({
      ...searchProjection,
      authorize: authorizeNodeRequest,
      serverUrl: publicOrigin,
      marctlServerUrlForNode,
      secrets: environmentSecrets,
      credentials: userCredentials,
      instructions: personalInstructions,
      git: personalGit,
      runtimeModels: marAgentRuntimeModels,
      usageGrants: modelUsage.grants
    });
    const conversationTemplates = new ConversationTemplateService(
      database,
      resources,
      marAgentModels,
      now,
      undefined,
      connectors,
      (nodeId) =>
        nodeControl.nodeCapabilities(nodeId)?.conversationHosting
          ?.supportsOptionalTemplateModels === true
    );
    const checkConversationAccess = async (
      userId: number,
      nodeId: string,
      templateId: string
    ): Promise<boolean> => {
      try {
        return (await conversationTemplates.assertCanUse(userId, templateId)).nodeId === nodeId;
      } catch (error) {
        const code = safeErrorCode(error);
        if (
          code === 'CONVERSATION_TEMPLATE_NOT_FOUND' ||
          code === 'CONVERSATION_TEMPLATE_NOT_AUTHORIZED'
        )
          return false;
        throw error;
      }
    };
    const authorizeConversation = (userId: number, nodeId: string, templateId: string) =>
      checkConversationAccess(userId, nodeId, templateId).catch(() => false);
    const conversationActivity = new ConversationActivityService(
      conversationTemplates,
      (userId, message) => nodeControl.pushUserWorkbench(userId, message),
      (...args) => workWake.idle(...args)
    );
    const conversationDirectory = new ConversationDirectoryService(
      mysqlPool,
      authorizeConversation,
      (userId, message) => {
        if ('type' in message && message.type === 'conversation.personal-agent')
          workWake.invalidate(userId);
        nodeControl.pushUserWorkbench(userId, message);
        const parsed = conversationDirectoryMessageSchema.safeParse(message);
        if (parsed.success) {
          const { nodeId, conversationId, item } = parsed.data;
          if (!item) operator.removed({ nodeId, conversationId });
          void recentRuns.directoryChanged(userId, nodeId, conversationId, item?.title ?? null);
        }
      },
      now,
      removeMemorySource,
      conversationActivity
    );
    const memoryRuntime = new MemoryRuntime(
      memory,
      {
        read: async (source, data) => {
          // Background reads have no browser session. Use a fresh 32-byte relay identity
          // for both the ownership probe and the authorized history read.
          const actor = {
            userId: source.userId,
            sessionHash: randomBytes(32).toString('base64url')
          };
          const templateId = await authorizeConversationRelayTarget(
            { templates: conversationTemplates, nodeControl },
            actor,
            source
          );
          return nodeControl.requestConversationNode(
            source.nodeId,
            'conversation.runtime.memory',
            { ...data, __sourceTemplateId: templateId },
            actor
          );
        }
      },
      (failure) => app.log.warn(failure, 'Conversation memory processing failed'),
      status
    );
    app.addHook('preClose', async () => memoryRuntime.close());
    const smtp = new MailSmtpService(database, runtimeCredentialHmacKey);
    const mailTemplates = new MailTemplateService(database);
    const {
      notifications,
      configuration: webPushConfiguration,
      dispatcher: webPushDispatcher,
      delivery: notificationDelivery
    } = (constructedNotifications = composeServerNotifications({
      onWorkEvent: (event, target) => workWake.notify(event, target),
      ...(status ? { status } : {}),
      app,
      database,
      nodeControl,
      recentRuns,
      smtp,
      mailTemplates,
      authorize: authorizeNodeRequest,
      authorizeConversation: authorizeConversation,
      conversationTitle: async (userId, nodeId, id, templateId) => {
        const item = await conversationDirectory.readItem(userId, nodeId, id);
        return item?.templateId === templateId ? item.title : undefined;
      },
      runtimeCredentialHmacKey,
      publicOrigin,
      now,
      transport: options.webPushTransport,
      webPushSubject:
        options.webPushSubject ?? (process.env['MAR_WEB_PUSH_SUBJECT'] || publicOrigin)
    }));
    {
      app.addHook('onReady', async () => {
        await prepareMysqlDatabase(mysqlPool);
        await database.initialize((password) =>
          deliverInitialAdminPassword(dataDirectory, password)
        );
        // The settings table exists only after schema initialization, including on first boot.
        upgrades.setRegistry(await nodeUpgradeRegistry.read());
        await status?.start().catch(() => app.log.warn({ event: 'system.status.unavailable' }));
        await automationScheduler.start();
        automationSessionPins.changed();
        database.startLoginSessionExpiration((hash) => nodeControl.invalidateLoginSession(hash));
        // Scheduler lifecycle follows the Server: start after migrations, stop on close.
        nodeIdleUpgradeScheduler.start();
      });
    }
    maintenance.registerModelUsage();
    product.registerLicenseManagement(app, publicOrigin);
    registerAuthRoutes({
      app,
      store: database,
      audit: { record: (event) => database.audit(event) },
      nodeControl,
      publicOrigin,
      secureCookies,
      now,
      loginRate,
      productCapabilities: product.capabilities,
      browserUsePreferences: database,
      browserSettings: database,
      notifications
    });
    registerIntelligentUiPreferenceRoutes({
      app,
      sessions: database,
      store: intelligentUiPreferences,
      publicOrigin
    });
    registerSystemStatusRoutes(app, database, status);
    registerManagementRoutes({
      app,
      database,
      nodeControl,
      nodeUpgrades,
      nodeUpgradeProgress,
      resources,
      directory,
      users: {
        list: async (query) => {
          const result = await database.listUsers(query);
          return 'users' in result ? result : { users: result };
        },
        deletionSummary: (userId) => database.userDeletionSummary(userId)
      },
      traffic,
      publicOrigin
    });
    const workDirectory = {
      nodes: async (userId: number) =>
        (await resources.listVisibleNodes(userId)).map(({ node, usable }) => ({
          id: node.id,
          name: node.displayName ?? node.id,
          connected: nodeControl.isNodeConnected(node.id),
          canUseNode: usable
        })),
      workspaces: async (userId: number, nodeId: string) =>
        resources.projectNodeWorkspaces(
          userId,
          nodeId,
          await automationStore.registeredWorkspaces(nodeId)
        )
    };
    const canUseWorkspace = resources.canUseWorkspace.bind(resources);
    const inputs = new SessionInputService({
      intelligentUiEnabled,
      ...searchProjection,
      nodeControl,
      secrets: environmentSecrets,
      publicOrigin,
      marctlServerUrlForNode,
      userCredentials,
      personalInstructions,
      marAgentModels,
      marAgentRuntimeModels,
      audits
    });
    const workspaceOptions = {
      canUseWorkspace,
      ...searchProjection,
      publicOrigin,
      marctlServerUrlForNode,
      secrets: environmentSecrets,
      personalInstructions,
      marAgentModels,
      marAgentRuntimeModels,
      audits,
      automation: automationCommands.execute.bind(automationCommands)
    };
    const nodeAccess = {
      listNodes: () => nodeControl.listNodes(),
      canUseNode: resources.canUseNode.bind(resources),
      nodeControl
    };
    const { openComputer } = createNodeAccess(nodeAccess);
    const work = new WorkspaceOperations({
      sessions: {
        ...workspaceOptions,
        credentials: userCredentials,
        requestNode: nodeControl.requestNode.bind(nodeControl)
      },
      openComputer: (user, nodeId) => openComputer(user, nodeId, 2, true),
      openTerminal: async (user, target) => {
        const { nodeId } = target;
        const terminalId = await openCliTerminal(
          {
            nodeControl,
            secrets: environmentSecrets,
            userCredentials,
            // A PA terminal inherits target secrets and Git identity, not a standalone CLI login.
            publicOrigin: undefined
          },
          user,
          target
        );
        return nodeControl.createTerminalTicket({
          nodeId,
          terminalId,
          user,
          cli: true,
          delegated: true
        });
      },
      overview: {
        runs: (userId) => recentRuns.list(userId),
        notifications: (userId) => notifications.list(userId)
      },
      wake: () => workWake,
      inputs,
      canUseWorkspace,
      requestNode: (...args) => nodeControl.requestNode(...args),
      ...workDirectory
    });
    const collaboration = new ConversationCollaborationService(
      mysqlPool,
      checkConversationAccess,
      work
    );
    const marctl = registerMarctlRoutes({
      ...workspaceOptions,
      ...nodeAccess,
      workDirectory,
      app,
      userCredentials,
      ownsWorkbenchConnection: nodeControl.ownsWorkbenchConnection.bind(nodeControl),
      nodeControl: {
        requestNode: nodeControl.requestNode.bind(nodeControl),
        createTerminalTicket: nodeControl.createTerminalTicket.bind(nodeControl),
        closeTerminal: nodeControl.closeTerminal.bind(nodeControl),
        attachWorkbench: nodeControl.attachBrowserWorkbench.bind(nodeControl)
      },
      onError: databaseError,
      collaboration: work.invokeWorkspace.bind(work)
    });
    const searchTarget = {
      endpoint: webSearchEndpoint,
      ...(options.canRequestWebSearch ? { canRequest: options.canRequestWebSearch } : {}),
      ...(options.webSearchFetch ? { request: options.webSearchFetch } : {})
    };
    const searchPreferences = new SearxngPreferences(database, searchTarget);
    registerWebSearchRoutes({ app, database, ...searchTarget, preferences: searchPreferences });
    registerNodeRegistrationRoute({
      app,
      sessions: database,
      publicOrigin,
      requireDisplayName: true,
      authorize: (userId, ownership) => resources.assertOwnershipSelection(userId, ownership),
      createToken: (userId, ttlMs, ownership, displayName) =>
        database.createNodeRegistrationToken(userId, ttlMs, ownership, displayName),
      onError: databaseError
    });
    registerNodeRoutes({
      app,
      database,
      nodeControl,
      nodeUpgrades,
      nodeUpgradeProgress,
      publicOrigin,
      marctlServerUrlForNode,
      capabilities: SERVER_WORKBENCH_CAPABILITIES,
      promptCompletionReadiness: createPromptCompletionReadiness(database.raw, marAgentModels),
      secrets: environmentSecrets,
      userCredentials,
      marAgentModels,
      resources,
      mutations
    });
    const projectLiveWorkspaces: Parameters<
      typeof registerWorkspaceRoutes
    >[0]['resources']['projectNodeWorkspaces'] = async (userId, nodeId, workspaces) => {
      await mutations.backfillNodeWorkspaces(nodeId, workspaces);
      return resources.projectNodeWorkspaces(userId, nodeId, workspaces);
    };
    registerWorkspaceRoutes({
      app,
      database,
      nodeControl,
      publicOrigin,
      resources: {
        projectNodeWorkspaces: projectLiveWorkspaces,
        resolveWorkspaceOwnership: resources.resolveWorkspaceOwnership.bind(resources),
        assertCanManageWorkspace: resources.assertCanManageWorkspace.bind(resources),
        assertCanUnregisterWorkspace: resources.assertCanUnregisterWorkspace.bind(resources),
        registerWorkspace: mutations.registerWorkspace.bind(mutations),
        unregisterWorkspace: mutations.unregisterWorkspace.bind(mutations),
        updateWorkspaceGroupName: mutations.updateWorkspaceGroupName.bind(mutations),
        updateWorkspace: mutations.updateWorkspace.bind(mutations)
      }
    });
    const htmlPreviewOrigin = new HtmlPreviewOrigin(database);
    const sessionShares = new SessionShares({
      store: new MysqlSessionShares(database, runtimeCredentialHmacKey),
      nodeControl,
      now,
      authorize: async (userId, target, operation) =>
        authorizeNodeRequest(
          userId,
          target.nodeId,
          operation,
          { workspaceId: target.workspaceId, sessionId: target.sessionId },
          target.workspaceId
        ),
      invalidate: (shareId, code) => nodeControl.invalidateSessionShare(shareId, code)
    });
    const operator = registerWorkbenchOperator(app, {
      routeKey: runtimeCredentialHmacKey,
      database,
      publicOrigin,
      pages: nodeControl.workbenchPages,
      send: (id, type, value) => nodeControl.sendAuthenticatedNode(id, type, value),
      authorize: async (actor, target) => {
        if ('conversationId' in target)
          return authorizeOwnedConversation(actor.userId, target.nodeId, target.conversationId);
        const { nodeId, workspaceId, sessionId } = target;
        const result = (await requestUserNode(nodeControl, actor, nodeId, 'session.get', {
          workspaceId,
          sessionId,
          registeredOnly: true
        })) as { session?: { runner: string; id: string } };
        return result.session?.id === sessionId && result.session.runner === 'mar-agent';
      }
    });
    const miniApps = registerMiniAppRoutes(app, {
      ownsOperator: (id, connection): boolean => operator.owns(id, connection),
      pages: nodeControl.workbenchPages,
      authorizeCommand: async (nodeId, input) => {
        if (!nodeControl.supportsMiniApps(nodeId)) return false;
        const chat = await conversationDirectory.readItem(
          input.userId,
          nodeId,
          input.conversationId
        );
        return (
          !!chat &&
          chat.templateId === input.templateId &&
          !!(await authorizeConversation(input.userId, nodeId, chat.templateId))
        );
      },
      webRoot: options.webRoot,
      lockOrganizationTree: (db) => lockOrganizationReference(db, 1),
      entitlements: miniAppEntitlements,
      membersInSubtree: async (db, organization, users) => {
        const [rows] = await db.query<RowDataPacket[]>(
          `WITH RECURSIVE subtree AS (
          SELECT id FROM organizations WHERE id=? UNION ALL
          SELECT child.id FROM organizations child JOIN subtree parent ON child.parent_organization_id=parent.id
        ) SELECT id FROM users WHERE id IN (?) AND organization_id IN (SELECT id FROM subtree)`,
          [organization, users]
        );
        return rows.map((row) => Number(row.id));
      },
      removeGrants: async (db, id) => {
        await db.execute('DELETE FROM resource_grants WHERE mini_app_id=?', [id]);
      },
      organizationDirectory: async (ids) => {
        const [rows] = await mysqlPool.query<RowDataPacket[]>(
          'SELECT id,name,parent_organization_id FROM organizations WHERE id IN (?) ORDER BY id',
          [ids]
        );
        const visible = new Set(ids);
        return rows.map((row) => ({
          id: Number(row.id),
          name: String(row.name),
          parentOrganizationId: visible.has(Number(row.parent_organization_id))
            ? Number(row.parent_organization_id)
            : null
        }));
      },
      organizations: async (user, db) => {
        const status = await licenses.status();
        if (status.edition === 'COMMUNITY' || status.state === 'ENTERPRISE_FROZEN')
          return { member: null, managed: [] };
        const actor = await authorization.actorContext(user, db);
        return {
          member: actor?.organizationId ?? null,
          granted: actor ? await grantedMiniAppIds(db ?? mysqlPool, user) : [],
          managed:
            actor && actor.role !== 'MEMBER'
              ? await authorization.managedOrganizationIds(user, db)
              : []
        };
      },
      conversationRuntime: () => conversationRuntime,
      supportsDelivery: (nodeId) => nodeControl.supportsMiniApps(nodeId),
      canBind: authorizeOwnedConversation,
      settingsKey: runtimeCredentialHmacKey,
      pool: mysqlPool,
      database,
      now,
      publicOrigin,
      push: (user, event) => nodeControl.pushUserWorkbench(user, event)
    });
    registerRealtimeRoutes({
      registerMiniAppLive: miniApps.registerLive,
      app,
      database,
      nodeControl,
      publicOrigin,
      sessionShares,
      relayAccess: {
        credentials: userCredentials,
        canUseNode: (userId, nodeId) => resources.canUseNode(userId, nodeId),
        canAccessNodeContainer: (userId, nodeId) =>
          resources.canAccessNodeContainer(userId, nodeId),
        canAccessConversation
      },
      attachMarctlLive: marctl.attachLive
    });
    registerHtmlPreviewRoutes({
      app,
      database,
      nodeControl,
      originSetting: htmlPreviewOrigin,
      shares: sessionShares,
      publicOrigin,
      databaseError
    });
    const conversationRuntime = {
      publicOrigin,
      accountLocale: (userId: number) => readMysqlUserLocale(mysqlPool, userId),
      directoryBaseline: conversationDirectory.readBaseline.bind(conversationDirectory),
      collaborationRevision: collaboration.revision.bind(collaboration),
      prepareMemory: memoryRuntime.prepareContext.bind(memoryRuntime),
      composerSecrets: environmentSecrets.composerSecrets,
      personalEnvironment: (userId: number) => environmentSecrets.resolvePersonal(userId),
      git: personalGit,
      conversationInstructions: (userId: number) => personalInstructions.forConversation(userId),
      ...searchProjection,
      intelligentUiEnabled,
      templates: conversationTemplates,
      models: marAgentModels,
      marAgentRuntimeModels,
      nodeControl
    };
    {
      registerSessionShareRoutes({
        app,
        database,
        nodeControl,
        shares: sessionShares,
        issueFileStream: nodeControl.createShareFileStreamTicket.bind(nodeControl),
        channels,
        profiles: {
          secrets: environmentSecrets,
          models: marAgentModels
        },
        publicOrigin,
        secureCookies
      });
    }
    const workWake: PersonalAgentWake = new PersonalAgentWake(
      mysqlPool,
      channels,
      conversationRuntime.collaborationRevision,
      (node, input) => collaboration.invoke(node, input),
      {
        binding: (...args) => conversationDirectory.autoTarget(...args),
        pending: (nodeId, request) => nodeControl.notificationAttentionPending(nodeId, request),
        authorized: async (event) =>
          event.conversationId !== undefined
            ? !!event.templateId &&
              authorizeConversation(event.userId, event.nodeId, event.templateId)
            : authorizeNodeRequest(
                event.userId,
                event.nodeId,
                'workbench.event.receive',
                event,
                event.attention?.workspaceId ?? event.workspaceId
              ),
        report: () => app.log.warn('Personal Agent event delivery failed')
      },
      {
        read: (...args) => work.readWorkspaceReceipt(...args),
        deliver: (...args) => work.deliverWorkspaceReceipt(...args)
      }
    );
    app.addHook('onReady', async () => workWake.subscriptions.start());
    app.addHook('preClose', async () => {
      workWake.close();
      await workWake.subscriptions.close();
    });
    const hostedAutomations = conversationAutomations(
      conversationRuntime,
      (nodeId) => nodeControl.automationConnection(nodeId) !== undefined
    );
    const canVerifyWebhook = async (
      scope: import('@myagentroam/server-core/automation-webhook-store').AutomationWebhookScope
    ) => {
      if (!isConversationAutomationScope(scope.workspaceId))
        return resources.canUseScheduledWorkspace(
          scope.ownerUserId,
          scope.nodeId,
          scope.workspaceId
        );
      const task = await automationStore.get(scope, scope.taskId);
      return (
        !!task?.conversation &&
        !!task.sessionId &&
        task.ownerUserId === scope.ownerUserId &&
        authorizeConversation(scope.ownerUserId, scope.nodeId, task.conversation.templateId)
      );
    };
    registerAutomationRoutes({
      conversations: {
        ...hostedAutomations,
        nodes: (userId) => automationStore.conversationNodes(userId)
      },
      app,
      database,
      databaseError,
      publicOrigin,
      now,
      store: automationStore,
      timezone: automationTimezone,
      resolveSession: (actor, { nodeId, workspaceId }, sessionId) =>
        requestUserNode(nodeControl, actor, nodeId, 'session.get', {
          workspaceId,
          sessionId,
          registeredOnly: true
        }),
      canUse: (userId, { nodeId, workspaceId }) =>
        resources.canUseScheduledWorkspace(userId, nodeId, workspaceId),
      requireEditableNode: (nodeId) => {
        if (nodeControl.automationConnection(nodeId) !== undefined) return;
        throw new Error(
          nodeControl.isNodeConnected(nodeId) ? 'CAPABILITY_UNAVAILABLE' : 'NODE_OFFLINE'
        );
      },
      fenceAdmissions: (scope, taskId, revision) =>
        automationDispatch.fenceAdmissions(automationStore, scope, taskId, revision),
      changed: automationChanged,
      audits: database,
      webhooks: {
        store: new AutomationWebhookStore(mysqlPool, runtimeCredentialHmacKey, now),
        deliver: async (scope, delivery) => {
          if (delivery.verificationOnly && !(await canVerifyWebhook(scope)))
            throw Object.assign(new Error('AUTOMATION_WEBHOOK_DISABLED'), {
              code: 'AUTOMATION_WEBHOOK_DISABLED'
            });
          if (nodeControl.automationConnection(scope.nodeId) === undefined)
            throw new Error('AUTOMATION_WEBHOOK_UNAVAILABLE');
          return automationScheduler.webhook(scope, delivery);
        }
      },
      directory: async (userId) => {
        const nodes = await resources.listVisibleNodes(userId);
        const visible = await Promise.all(
          nodes.map(async ({ node }) => {
            const supported = nodeControl.automationConnection(node.id) !== undefined;
            const workspaces = await resources.projectNodeWorkspaces(
              userId,
              node.id,
              await automationStore.registeredWorkspaces(node.id)
            );
            const nodeInfo = {
              id: node.id,
              name: node.displayName ?? node.id,
              connected: nodeControl.isNodeConnected(node.id),
              supported,
              newSessionSupported: supported,
              webhookSupported: true,
              webhookContextSupported: supported,
              hourlySupported: true
            };
            return {
              node: nodeInfo,
              workspaces: workspaces.map((workspace) => ({
                nodeId: node.id,
                nodeName: nodeInfo.name,
                workspaceId: workspace.id,
                workspaceName: workspace.displayName ?? workspace.id
              }))
            };
          })
        );
        return {
          nodes: visible.map((entry) => entry.node),
          workspaces: visible.flatMap((entry) => entry.workspaces)
        };
      }
    });
    registerSessionRunRoutes({
      ...searchProjection,
      intelligentUiEnabled,
      app,
      database,
      nodeControl,
      secrets: environmentSecrets,
      userCredentials,
      personalInstructions,
      marAgentModels,
      marAgentRuntimeModels,
      audits,
      publicOrigin,
      marctlServerUrlForNode
    });
    registerRunControlRoutes({
      ...searchProjection,
      app,
      database,
      authorizeNodeRequest,
      nodeControl,
      secrets: environmentSecrets,
      userCredentials,
      marAgentModels,
      marAgentRuntimeModels,
      audits,
      publicOrigin,
      marctlServerUrlForNode
    });
    async function authorizeOwnedConversation(
      userId: number,
      nodeId: string,
      conversationId: string
    ) {
      const item = await conversationDirectory.readItem(userId, nodeId, conversationId);
      return !!item && authorizeConversation(userId, nodeId, item.templateId);
    }
    registerEnvironmentSecretRoutes({
      app,
      database,
      secrets: environmentSecrets,
      composer: {
        resolver: environmentSecrets,
        authorizeChat: authorizeOwnedConversation
      },
      publicOrigin
    });
    const predictionSettings = new PromptCompletionSettings(database.raw, marAgentModels);
    const broadcastPrediction = (enabled: boolean) =>
      nodeControl.workbenchPages.broadcast({
        type: 'promptCompletion.changed',
        enabled
      } satisfies PromptCompletionChangedMessage);
    // Eligibility is personal. Broadcast only the deployment flag and let each page re-read its capability.
    const onModelAccessChanged = () => {
      void predictionSettings
        .readConfiguration()
        .then((config) => {
          if (config.enabled) broadcastPrediction(true);
        })
        .catch(() => app.log.warn('Prediction access refresh unavailable'));
    };
    {
      registerOrganizationRoutes({
        onModelAccessChanged,
        app,
        database,
        organizations: new OrganizationService(database, authorization, now, miniApps.membership),
        publicOrigin,
        nodeControl
      });
      registerEnterpriseUserRoutes({
        onModelAccessChanged,
        app,
        database,
        suspended(userId, sessions, nodes) {
          miniApps.invalidateUser(userId);
          for (const hash of sessions) nodeControl.invalidateLoginSession(hash);
          nodeControl.closeUserSessions(userId);
          workWake.invalidate(userId);
          for (const node of nodes) automationScheduler.changed(node);
        },
        users: new EnterpriseUserService(database, authorization, now, miniApps.membership),
        publicOrigin,
        nodeControl
      });
    }
    {
      registerResourceGrantRoutes({
        onModelAccessChanged,
        app,
        database,
        directory,
        grants: new ResourceGrantService(
          database,
          authorization,
          codexCredentials,
          now,
          miniApps.membership
        ),
        nodeControl,
        nodeUpgrades,
        nodeUpgradeProgress,
        publicOrigin
      });
    }
    {
      registerConversationTemplateRoutes({
        app,
        database,
        templates: conversationTemplates,
        nodeControl,
        publicOrigin
      });
    }
    {
      registerConversationRoutes({
        htmlPreviewOrigin,
        ...conversationRuntime,
        directory: conversationDirectory,
        app,
        database,
        directFiles: {
          generation: async (user, nodeId, conversationId) => {
            const ok = await canAccessConversation(user, nodeId, conversationId);
            const caps = nodeControl.nodeCapabilities(nodeId);
            return ok ? caps?.conversationDirectGeneration : undefined;
          },
          open: (target, user) => nodeControl.openConversationDirectFile(target, user),
          close: (ticket, user) => nodeControl.closeConversationDirectFile(ticket, user)
        },
        issueFileStreamTicket: (ticket) => nodeControl.createConversationFileStreamTicket(ticket),
        publicOrigin
      });
    }
    {
      registerOAuthRoutes({
        app,
        database,
        oauth,
        nodeControl,
        publicOrigin,
        secureCookies,
        notifications
      });
    }
    {
      registerAuditRoutes({
        app,
        database,
        audits
      });
    }
    {
      registerSkillSourceRoutes({
        app,
        database,
        sources: skillSources,
        discovery: skillDiscovery,
        publicOrigin
      });
    }
    {
      notificationChannels = new NotificationChannelService({
        database,
        authorize: authorizeNodeRequest,
        notifications,
        now
      });
      registerSystemSettingsRoutes({
        app,
        search: searchPreferences,
        resourceInput: new MarAgentResourceInputService(database),
        database,
        audits,
        smtp,
        webPush: webPushConfiguration,
        htmlPreviewOrigin,
        nodeIdleUpgrade: nodeIdleUpgradeConfiguration,
        nodeUpgradeRegistry,
        publicOrigin
      });
      registerMailRoutes({
        app,
        database,
        smtp,
        templates: mailTemplates,
        publicOrigin
      });
    }
    {
      registerSkillFavoriteRoutes({
        app,
        database,
        favorites: skillFavorites,
        publicOrigin
      });
    }
    {
      registerSkillTargetRoutes({
        app,
        database,
        nodeControl,
        resources,
        favorites: skillFavorites,
        artifacts: skillArtifacts,
        publicOrigin
      });
    }
    {
      registerMcpRoutes({
        app,
        database,
        service: mcps,
        nodeControl,
        secrets: environmentSecrets,
        resources,
        ...(publicOrigin === undefined ? {} : { publicOrigin })
      });
      app.addHook('onReady', async () => mcps.ensureOfficialSource());
    }
    app.addHook('onReady', async () => memoryRuntime.start());
    registerQuickPromptRoutes({
      app,
      database,
      prompts: quickPrompts,
      publicOrigin
    });
    registerPersonalInstructionRoutes({
      app,
      database,
      instructions: personalInstructions,
      publicOrigin
    });
    const keys = new UserApiKeyService(mysqlPool, now);
    registerUserApiKeyRoutes(app, database, keys, publicOrigin);
    registerNetworkProxyRoutes({
      app,
      database,
      publicOrigin,
      service: networkProxies
    });
    registerConnectorRoutes({
      keys,
      uploads,
      async keyAccess() {
        const status = await licenses.status();
        return {
          fixedAdminOnly: status.edition === 'COMMUNITY',
          writable: status.managementWritable
        };
      },
      app,
      database,
      configuration: connectors,
      packages: connectorCatalog.packages,
      archive: connectorCatalog.archive,
      admitted: (nodeId) => nodeControl.nodeCapabilities(nodeId) !== undefined,
      resolveConnector: (nodeId, raw) =>
        runtimeCredentials.resolveConnectorStaticCredential(nodeId, raw),
      ...(publicOrigin === undefined ? {} : { publicOrigin })
    });
    registerMarAgentModelRoutes({
      onModelAccessChanged,
      app,
      onPromptCompletionChanged: broadcastPrediction,
      database,
      authorizeNodeRequest,
      models: marAgentModels,
      runtimeModels: marAgentRuntimeModels,
      nodeControl,
      ...(publicOrigin === undefined ? {} : { publicOrigin })
    });
    registerPromptCompletionRoutes({
      app,
      database,
      databaseError,
      models: marAgentModels,
      runtimeModels: marAgentRuntimeModels,
      resources,
      nodeControl,
      ...(status ? { status } : {}),
      ...(publicOrigin === undefined ? {} : { publicOrigin })
    });
    registerCodexCredentialRoutes({
      onModelAccessChanged,
      app,
      database,
      credentials: codexCredentials,
      models: marAgentModels,
      ...(publicOrigin === undefined ? {} : { publicOrigin })
    });
    maintenance.registerRemaining(environmentSecrets.composerSecrets);
    let shutdownPromise: Promise<void> | undefined;
    app.decorate('shutdown', () => {
      shutdownPromise ??= (async () => {
        // Fastify waits for upgraded WebSocket connections before its `onClose`
        // hook. Close Node sockets and all HTTP/SSE clients before asking
        // Fastify to stop accepting connections.
        let listenerError: unknown;
        try {
          app.server.closeAllConnections?.();
        } catch (error) {
          listenerError = error;
        }
        try {
          await app.close();
        } catch (error) {
          if (listenerError !== undefined)
            throw new AggregateError([listenerError, error], 'Failed to shut down Server', {
              cause: listenerError
            });
          throw error;
        }
        if (listenerError !== undefined) throw listenerError;
      })();
      return shutdownPromise;
    });
    // Fastify waits for upgraded WebSocket connections before its `onClose`
    // hook. Close Node sockets in `preClose` so SIGTERM cannot deadlock behind
    // a still-connected Node, then release the database only after the listener ends.
    const closeErrors: unknown[] = [];
    let admissionStopped = false;
    app.addHook('preClose', async () => {
      if (admissionStopped) return;
      admissionStopped = true;
      status?.stop();
      automationScheduler.stop();
      automationSessionPins.stop();
      for (const stop of [
        () => database.stopLoginSessionExpiration(),
        () => nodeIdleUpgradeScheduler.stop(),
        () => maintenance.stop(),
        () => notificationDelivery.stop(),
        () => webPushDispatcher.close()
      ]) {
        try {
          stop();
        } catch (error) {
          closeErrors.push(error);
        }
      }
      try {
        nodeControl.close();
      } catch (error) {
        closeErrors.push(error);
      }
    });
    app.addHook('onClose', async () => {
      const attempt = async (action: () => void | Promise<void>): Promise<void> => {
        try {
          await action();
        } catch (error) {
          closeErrors.push(error);
        }
      };
      await attempt(() => maintenance.stop());
      // stop() ends the triggers; the drain joins an in-flight attempt write before the
      // database closes. Shutdown never waits for a Node restart.
      await attempt(() => nodeIdleUpgradeScheduler.drain());
      await Promise.all([
        attempt(() => notificationDelivery.close()),
        attempt(() => webPushDispatcher.close())
      ]);
      await attempt(() => traffic.close());
      await attempt(() => nodeControl.drainProjections());
      await attempt(() => automationScheduler.drain());
      await attempt(() => automationSessionPins.drain());
      await attempt(() => recentRuns.dispose());
      // Failures are reported by the owning startup or interval; drain before pool release.
      await maintenance.drain();
      // Keep notification rechecks and late subscription expiry ahead of pool release.
      await attempt(async () => webPushDispatcher.flush());
      if (status) await attempt(() => status.close());
      await attempt(() => database.close());
      if (closeErrors.length === 1) throw closeErrors[0];
      if (closeErrors.length > 1)
        throw new AggregateError(closeErrors, 'Failed to close Server resources', {
          cause: closeErrors[0]
        });
    });
    return {
      app,
      ...(quickStart
        ? {
            quickStartNode: createQuickStartNodeBootstrap({
              isLocalAdmin: localNodeBootstrapAdmission,
              assertOwnershipSelection: (userId, ownership) =>
                resources.assertOwnershipSelection(userId, ownership),
              createNodeRegistrationToken: (userId, ttlMs, ownership, name) =>
                database.createNodeRegistrationToken(userId, ttlMs, ownership, name),
              recoverPersonalNodeRegistrationToken: (token, userId, ttlMs) =>
                database.recoverPersonalNodeRegistrationToken(token, userId, ttlMs),
              isNodeConnected: (nodeId) => nodeControl.nodeCapabilities(nodeId) !== undefined
            })
          }
        : {})
    };
  } catch (error) {
    const errors: unknown[] = [error];
    for (const cleanup of [
      () => constructedIdleUpgradeScheduler?.stop(),
      () => constructedIdleUpgradeScheduler?.drain(),
      () => constructedMaintenance?.stop(),
      () => constructedNotifications?.delivery.close(),
      () => constructedNotifications?.dispatcher.close(),
      () => constructedAutomationScheduler?.stop(),
      () => constructedAutomationSessionPins?.stop(),
      () => constructedNodeControl?.close(),
      () => traffic.close(),
      () => constructedNodeControl?.drainProjections(),
      () => constructedAutomationScheduler?.drain(),
      () => constructedAutomationSessionPins?.drain(),
      () => constructedRecentRuns?.dispose(),
      () => constructedMaintenance?.drain(),
      () => constructedNotifications?.dispatcher.flush(),
      () => app.close()
    ]) {
      try {
        await cleanup();
      } catch (cleanupError) {
        errors.push(cleanupError);
      }
    }
    if (errors.length > 1)
      throw new AggregateError(errors, 'Failed to construct Server application', { cause: error });
    throw error;
  }
}
function positiveEnvironmentInteger(name: string): number | undefined {
  const value = process.env[name];
  if (value === undefined || !/^[1-9][0-9]*$/u.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

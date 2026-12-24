import type { ConversationCleanupCandidate } from '@myagentroam/protocol';
import { conversationQuota } from '../hosting/conversation-quota.js';
import type { NodeCapabilities } from '@myagentroam/protocol';
import type { NodeDatabase } from '../database.js';
import { conversationStorePath, nodeDataDirectory, type NodeConfig } from '../config.js';
import type { NodeOperationHandler } from '../application/node-operation-contracts.js';
import { ConversationStore } from '../hosting/conversation-store.js';
import { ConversationTemplateNodeService } from './conversation-template-node-service.js';
import { ConversationNodeService } from '../hosting/conversation-node-service.js';
import { ConversationDirectoryOutbox } from '../hosting/conversation-directory-outbox.js';
import { ConversationHostingMaintenanceService } from './conversation-hosting-maintenance-service.js';
import { MarAgentConversationRuntime } from '../runner/mar-agent/conversation-runtime.js';
import { BubblewrapSandboxExecutor } from '@myagentroam/agent/sandbox/linux';
import { conversationSandboxProfile } from '../hosting/conversation-sandbox-profile.js';
import {
  conversationHostingCapability,
  type ConversationHostingProbe
} from './conversation-hosting-capability-service.js';
import { nodeLog } from '../operational.js';
import { safeErrorCode } from '../util/safe-error.js';

interface Options {
  readonly config: () => NodeConfig | undefined;
  readonly configPath: string | undefined;
  readonly database: () => NodeDatabase | undefined;
  readonly capabilities: () => NodeCapabilities;
  readonly probe: ConversationHostingProbe;
  readonly runtime: ConstructorParameters<typeof MarAgentConversationRuntime>[0];
  readonly host: Pick<
    ConstructorParameters<typeof ConversationNodeService>[0],
    | 'browser'
    | 'temporaryEnvironment'
    | 'scheduling'
    | 'personalAgentTool'
    | 'automationTool'
    | 'operator'
    | 'miniApps'
    | 'notify'
    | 'memoryRecall'
    | 'modelUsage'
    | 'acquireConnectors'
    | 'nodeGeneration'
    | 'sessionWatchSlots'
    | 'emitWatchEvent'
    | 'recentRuns'
    | 'nextWorkbenchEvent'
    | 'emitWorkbenchEvent'
    | 'readImage'
    | 'assertCanStartWork'
  > & {
    readonly allowedConversationCleanup?: (
      candidates: ConversationCleanupCandidate[]
    ) => Promise<string[]>;
    readonly sendConversationDirectoryChange: (
      type: string,
      payload: unknown
    ) => string | undefined;
    readonly controlConnected: () => boolean;
  };
}
interface Resources {
  readonly runtime: MarAgentConversationRuntime;
  readonly service: ConversationNodeService;
  readonly maintenance: ConversationHostingMaintenanceService;
  readonly directoryOutbox: ConversationDirectoryOutbox;
  readonly operations: Readonly<Record<string, NodeOperationHandler>>;
}

/** Owns the hosting resource lifetime, including partial initialization and hot reconfiguration. */
export class ConversationHostingLifecycleService {
  private resources: Resources | undefined;
  private failureCode: string | undefined;
  private initializing: Promise<void> | undefined;
  private closing: Promise<void> | undefined;
  private closed = false;
  constructor(private readonly options: Options) {}

  async browserLocation(userId: number, target: { conversationId: string; templateId: string }) {
    if (!this.resources) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
    return this.resources.service.browserLocation(userId, target);
  }

  handler(operation: string): NodeOperationHandler | undefined {
    return this.resources?.operations[operation];
  }
  consumeFileStream(
    kind: string,
    grant: string,
    direct?: { binding: string; signal: AbortSignal }
  ) {
    return this.resources?.service.consumeFileStream(kind, grant, direct);
  }
  clearFileStreamGrants(): void {
    this.resources?.service.clearFileStreamGrants();
  }
  controlConnected(): void {
    this.resources?.directoryOutbox.connected();
    this.resources?.service.replayActiveConversations();
  }
  controlDisconnected(): void {
    this.resources?.directoryOutbox.disconnected();
  }
  directoryChangeAck(payload: unknown, replyTo: string | undefined): boolean {
    return this.resources?.directoryOutbox.acknowledge(payload, replyTo) ?? false;
  }
  prepareForDisable(): (() => void) | undefined {
    return this.resources?.service.prepareForDisable() ?? (this.resources ? undefined : () => {});
  }
  /** Uninitialized hosting owns no Runs; an initializing owner has not accepted work yet. */
  approvalPending(userId: number, id: string, runId: string, approvalId: string) {
    return this.resources?.service.approvalPending(userId, id, runId, approvalId) === true;
  }
  hasActiveRuns(): boolean {
    return this.resources?.service.active === true;
  }
  initialize(): Promise<void> {
    if (this.closed) return Promise.resolve();
    const work = (this.initializing ?? Promise.resolve()).then(() => this.rebuild());
    this.initializing = work;
    return work.finally(() => {
      if (this.initializing === work) this.initializing = undefined;
    });
  }
  dispose(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    const current = this.resources;
    this.resources = undefined;
    this.closing = (async () => {
      try {
        await this.initializing;
      } finally {
        await this.release(current);
      }
    })();
    return this.closing;
  }
  private async release(resources: Resources | undefined): Promise<void> {
    if (!resources) return;
    try {
      resources.directoryOutbox.dispose();
    } finally {
      try {
        await resources.maintenance.dispose();
      } finally {
        try {
          await resources.service.dispose();
        } finally {
          await resources.runtime.dispose().catch(() => undefined);
        }
      }
    }
  }
  private async rebuild(): Promise<void> {
    if (this.closed) return;
    const previous = this.resources;
    this.resources = undefined;
    this.failureCode = undefined;
    await this.release(previous);
    if (this.closed) return;
    const config = this.options.config();
    const database = this.options.database();
    if (
      config?.conversationHosting?.enabled === true &&
      this.options.capabilities().platform === 'linux'
    ) {
      if (config.nodeId === undefined) {
        this.failureCode = 'NODE_UNAUTHENTICATED';
      } else {
        let runtime: MarAgentConversationRuntime | undefined;
        let conversationService: ConversationNodeService | undefined;
        let maintenanceService: ConversationHostingMaintenanceService | undefined;
        try {
          if (database === undefined) throw new Error('NODE_DATABASE_UNAVAILABLE');
          const rootDirectory = conversationStorePath(config, this.options.configPath);
          if (rootDirectory === undefined)
            throw new Error('CONVERSATION_HOSTING_STORAGE_UNAVAILABLE');
          let directoryOutbox: ConversationDirectoryOutbox | undefined;
          const socket = config.conversationHosting.projectQuotaSocket;
          const store = new ConversationStore({
            ...(socket === undefined
              ? {}
              : { projectQuota: conversationQuota(rootDirectory, socket) }),
            dataDirectory: nodeDataDirectory(config, this.options.configPath),
            rootDirectory,
            nodeId: config.nodeId,
            database,
            onDirectoryChangeQueued: () => directoryOutbox?.flush()
          });
          directoryOutbox = new ConversationDirectoryOutbox({
            store,
            connected: this.options.host.controlConnected,
            send: this.options.host.sendConversationDirectoryChange
          });
          await store.initialize();
          const templateService = new ConversationTemplateNodeService({
            database: database,
            store,
            nodeId: () => this.options.config()?.nodeId ?? 'unregistered'
          });
          await templateService.recoverInterruptedPublications();
          await store.rebuildConversationIndex();
          runtime = new MarAgentConversationRuntime({
            ...this.options.runtime
          });
          conversationService = new ConversationNodeService({
            ...this.options.host,
            relayServerUrl: config.serverUrl,
            database: database,
            store,
            runtime,
            nodeId: () => this.options.config()?.nodeId ?? 'unregistered',
            nodeAppVersion: () => this.options.capabilities().nodeAppVersion ?? 'unknown',
            processExecutorFactory: (input) =>
              new BubblewrapSandboxExecutor({
                profile: conversationSandboxProfile(input)
              }),
            assertCanCreate: () => {
              if (maintenanceService === undefined)
                throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
              return maintenanceService.assertCanCreate();
            }
          });
          maintenanceService = new ConversationHostingMaintenanceService({
            store,
            inactiveRetentionDays: config.conversationHosting.inactiveRetentionDays ?? 60,
            isConversationInUse: (conversationId) =>
              conversationService?.isConversationInUse(conversationId) ?? true,
            allowedConversationCleanup: this.options.host.allowedConversationCleanup,
            beginConversationCleanup: (conversationId) =>
              conversationService?.beginConversationCleanup(conversationId),
            releaseConversation: (conversation) => {
              if (conversationService === undefined)
                throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
              return conversationService.releaseConversationForCleanup(conversation);
            },
            onAutomaticCleanupError: (error) =>
              nodeLog('conversation.hosting.cleanup.failed', {
                nodeId: config.nodeId,
                code: safeErrorCode(error, 'CONVERSATION_HOSTING_CLEANUP_FAILED')
              })
          });
          await maintenanceService.start();
          if (directoryOutbox === undefined) throw new Error('CONVERSATION_HOSTING_UNAVAILABLE');
          if (this.closed) {
            await this.release({
              runtime,
              service: conversationService,
              maintenance: maintenanceService,
              directoryOutbox,
              operations: {}
            });
            return;
          }
          this.resources = {
            runtime,
            service: conversationService,
            maintenance: maintenanceService,
            directoryOutbox,
            operations: {
              ...templateService.operations(),
              ...conversationService.operations(),
              ...maintenanceService.operations()
            }
          };
          if (this.options.host.controlConnected()) directoryOutbox.connected();
        } catch (error) {
          try {
            await maintenanceService?.dispose();
          } catch (cleanupError) {
            nodeLog('conversation.hosting.cleanup.failed', {
              nodeId: config.nodeId,
              code: safeErrorCode(cleanupError, 'CONVERSATION_HOSTING_CLEANUP_FAILED')
            });
          } finally {
            try {
              await conversationService?.dispose();
            } catch (cleanupError) {
              nodeLog('conversation.hosting.cleanup.failed', {
                nodeId: config.nodeId,
                code: safeErrorCode(cleanupError, 'CONVERSATION_HOSTING_CLEANUP_FAILED')
              });
            } finally {
              await runtime?.dispose().catch(() => undefined);
            }
          }
          if (this.closed) return;
          this.failureCode = safeErrorCode(error, 'CONVERSATION_HOSTING_RECOVERY_FAILED');
          nodeLog('conversation.hosting.initialization.failed', {
            nodeId: config.nodeId,
            code: this.failureCode
          });
        }
      }
    }
  }

  async project(capabilities: NodeCapabilities): Promise<NodeCapabilities> {
    const current = this.resources;
    let ready = current !== undefined;
    let failureCode = this.failureCode;
    let capacity: NonNullable<NodeCapabilities['conversationHosting']>['capacity'] = 'AVAILABLE';
    if (current) {
      try {
        capacity = (await current.maintenance.filesystemStorageCapacity()).capacity;
      } catch (error) {
        ready = false;
        failureCode = safeErrorCode(error, 'CONVERSATION_HOSTING_STORAGE_UNAVAILABLE');
      }
    }
    const conversationHosting = await conversationHostingCapability(
      capabilities,
      this.options.config(),
      ready,
      failureCode,
      this.options.probe,
      capacity
    );
    if (current !== this.resources) return this.project(capabilities);
    return { ...capabilities, conversationHosting };
  }
}

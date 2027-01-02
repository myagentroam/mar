import { clientMessageIdSchema, runnerNameSchema } from './work-input.js';
export * from './work-input.js';
export * from './session-reference.js';
import { wireInteger, utcTimestamp, wireUrl } from './wire-values.js';
import { miniAppPaletteSchema } from './mini-apps.js';
import { miniAppsApiVersion } from './mini-app-commands.js';
import { conversationWorkSourceSchema } from './personal-agent.js';
export * from './personal-agent.js';
export * from './system-status-delta.js';
import { memorySettlementSchema } from './memory.js';
export * from './memory.js';
import { runtimeCredentialTicketSchema } from './runtime-credential-ticket.js';
import { connectorCapabilitySchema, preparedConnectorsSchema } from './connectors.js';
export * from './runtime-credential-ticket.js';
export * from './connectors.js';
export * from './user-api-keys.js';
import { modelUsageGrantSchema, usageCountSchema } from './model-usage.js';
import { personalGitRuntimeSchema } from './git-identity.js';
import { z } from 'zod';
import { automationExecutionCapabilitySchema } from './automation-dispatch.js';
import { fileChangeDiffSchema } from './tool-result-resource.js';
export * from './tool-result-resource.js';
import { resourceOwnershipSchema, type ResourceOwnership } from './enterprise.js';
import { workspaceDirectTransferCapabilitySchema } from './direct-transfer.js';
import { terminalDirectCapabilitySchema } from './terminal-direct.js';
import { remoteDesktopCapabilitySchema } from './remote-desktop.js';
import { browserCapabilitySchema } from './browser-attachment.js';
import { chatgptLoginCapabilitySchema } from './chatgpt-oauth.js';
import { modelSocks5UrlSchema } from './network-proxy.js';
import { networkProxyReferenceSchema } from './network-proxy.js';
export * from './model-connection.js';
export * from './network-proxy.js';
export * from './chatgpt-oauth.js';
export const XAI_SUBSCRIPTION_PROXY_BASE_URL = 'https://cli-chat-proxy.grok.com/v1';
export const XAI_SUBSCRIPTION_BASE_URL = XAI_SUBSCRIPTION_PROXY_BASE_URL;
export * from './composer-tags.js';
export * from './session-shares.js';
import { automationWebhookChannelSchema } from './scheduled-time.js';
export * from './scheduled-time.js';
export * from './automation-dispatch.js';
export * from './scheduled-recurrence.js';

export * from './enterprise.js';
export * from './skill.js';
export * from './mcp.js';
export * from './git-identity.js';
export * from './direct-transfer.js';
export * from './terminal-direct.js';
export * from './terminal-copy.js';
export * from './byte-frame.js';
export * from './file-relay.js';
export * from './remote-desktop.js';
export * from './browser-frame.js';
export * from './browser-input.js';
export * from './browser-attachment.js';
export * from './browser-data.js';
export * from './browser-control.js';
export * from './browser-settings.js';
export * from './browser-files.js';
export * from './marctl-execution-credential.js';
export * from './notification-channels.js';
export * from './web-push.js';
export * from './workbench-notification.js';
export * from './mini-apps.js';
export * from './session-group.js';
import { QUICK_OPEN_SCORE } from './quick-open.js';
export * from './quick-open.js';
export * from './model-usage.js';
export * from './prepared-execution.js';
export * from './management-pagination.js';

export const healthStatusSchema = z.object({
  status: z.literal('ok')
});

export type HealthStatus = z.infer<typeof healthStatusSchema>;

/** The Node control envelope version written by this build. */
export const NODE_PROTOCOL_VERSION = 3;
export const WORKBENCH_PROTOCOL_VERSION = 1;

export const nodePlatformSchema = z.enum(['windows', 'linux', 'macos']);
export const runnerAvailabilitySchema = z.object({
  available: z.boolean(),
  version: z.string().optional()
});
const nonnegativeSafeIntegerSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positiveSafeIntegerSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const boundedIdentifierSchema = z.string().trim().min(1).max(128);
const utf8ByteLength = (value: string): number => new TextEncoder().encode(value).byteLength;
const runtimeCredentialHttpVersionSchema = z.enum(['1.1', '2']);
export const marAgentResponsesServiceTierSchema = z.enum([
  'auto',
  'default',
  'flex',
  'priority',
  'fast',
  'ultrafast'
]);
export type MarAgentResponsesServiceTier = z.infer<typeof marAgentResponsesServiceTierSchema>;
// Strip additive or retired fields without compatibility exceptions; consumers decide feature use.
export const marAgentRuntimeCredentialCapabilitySchema = z.object({
  apiVersion: z.literal(1),
  websocket: z.boolean(),
  serviceTiers: z.array(marAgentResponsesServiceTierSchema).min(1).max(6).optional(),
  namespacedTools: z.boolean().optional(),
  responsesOptionalParameters: z.boolean().optional(),
  responsesHttpContinuation: z.boolean().optional(),
  modelSocks5Proxy: z.boolean().optional(),
  resourceInput: z.boolean().optional(),
  httpVersions: z
    .array(runtimeCredentialHttpVersionSchema)
    .min(1)
    .max(2)
    .superRefine((versions, context) => {
      if (new Set(versions).size !== versions.length)
        context.addIssue({ code: 'custom', message: 'HTTP versions must be unique' });
    })
});
export type MarAgentRuntimeCredentialCapability = z.infer<
  typeof marAgentRuntimeCredentialCapabilitySchema
>;
export const conversationHostingCapabilitySchema = z
  .object({
    state: z.enum(['DISABLED', 'UNAVAILABLE', 'AVAILABLE']),
    apiVersion: wireInteger.positive(),
    sandboxBackend: z.literal('BUBBLEWRAP').optional(),
    sandboxPolicyVersion: wireInteger.positive().optional(),
    acceptsNewConversations: z.boolean(),
    supportsExistingConversations: z.boolean(),
    supportsOptionalTemplateModels: z.boolean().optional(),
    capacity: z.enum(['AVAILABLE', 'HIGH', 'FULL']),
    reasonCode: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,79}$/)
      .optional()
  })
  .superRefine((capability, context) => {
    if (capability.state === 'AVAILABLE') {
      if (
        capability.sandboxBackend !== 'BUBBLEWRAP' ||
        capability.sandboxPolicyVersion === undefined ||
        !capability.supportsExistingConversations ||
        capability.reasonCode !== undefined
      )
        context.addIssue({
          code: 'custom',
          message: 'available conversation hosting requires a healthy Bubblewrap backend'
        });
      if (capability.acceptsNewConversations !== (capability.capacity !== 'FULL'))
        context.addIssue({
          code: 'custom',
          path: ['acceptsNewConversations'],
          message: 'conversation hosting creation availability must match capacity'
        });
      return;
    }
    if (capability.acceptsNewConversations || capability.supportsExistingConversations)
      context.addIssue({
        code: 'custom',
        message: 'disabled or unavailable conversation hosting cannot run conversations'
      });
    if (capability.state === 'UNAVAILABLE' && capability.reasonCode === undefined)
      context.addIssue({
        code: 'custom',
        message: 'unavailable conversation hosting requires a reason'
      });
    if (
      capability.state === 'DISABLED' &&
      (capability.sandboxBackend !== undefined ||
        capability.sandboxPolicyVersion !== undefined ||
        capability.reasonCode !== undefined)
    )
      context.addIssue({
        code: 'custom',
        message: 'disabled conversation hosting cannot expose sandbox state'
      });
  });
export type ConversationHostingCapability = z.infer<typeof conversationHostingCapabilitySchema>;
const legacyComputerUseProbeSchema = z
  .object({
    /** v1 is the legacy PyAutoGUI Node; v2 is the Cua-only Node. */
    apiVersion: z.union([z.literal(1), z.literal(2)]),
    enabled: z.boolean(),
    state: z.enum(['DISABLED', 'INITIALIZING', 'AVAILABLE', 'UNAVAILABLE']),
    backend: z.enum(['PYAUTOGUI', 'CUA']),
    supportsScreenshot: z.boolean(),
    supportsInput: z.boolean(),
    /** v1 only; Cua delivers text directly and has no clipboard prerequisite. */
    supportsUnicodePaste: z.boolean().optional(),
    supportsPrimaryDisplay: z.boolean(),
    runtimeVersion: z.string().trim().min(1).max(128).optional(),
    reasonCode: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,79}$/)
      .optional(),
    measuredAt: nonnegativeSafeIntegerSchema
  })
  .superRefine((capability, context) => {
    const legacy = capability.apiVersion === 1;
    if (legacy !== (capability.backend === 'PYAUTOGUI'))
      context.addIssue({
        code: 'custom',
        path: ['backend'],
        message: 'apiVersion 1 reports PyAutoGUI; apiVersion 2 reports Cua'
      });
    if (legacy && typeof capability.supportsUnicodePaste !== 'boolean')
      context.addIssue({
        code: 'custom',
        path: ['supportsUnicodePaste'],
        message: 'v1 capabilities report Unicode clipboard support'
      });
    if (!legacy && capability.supportsUnicodePaste !== undefined)
      context.addIssue({
        code: 'custom',
        path: ['supportsUnicodePaste'],
        message: 'v2 delivers text directly and does not report clipboard support'
      });
    if (capability.state === 'DISABLED') {
      if (
        capability.enabled ||
        capability.reasonCode !== undefined ||
        capability.supportsScreenshot ||
        capability.supportsInput ||
        capability.supportsPrimaryDisplay ||
        // v1 made Unicode paste part of the probe; v2 has no such capability.
        (legacy && capability.supportsUnicodePaste === true)
      )
        context.addIssue({
          code: 'custom',
          message: 'disabled Computer Use cannot expose runtime support'
        });
      return;
    }
    if (!capability.enabled)
      context.addIssue({
        code: 'custom',
        path: ['enabled'],
        message: 'active Computer Use states require enabled configuration'
      });
    if (capability.state === 'AVAILABLE') {
      if (
        capability.reasonCode !== undefined ||
        !capability.supportsScreenshot ||
        !capability.supportsInput ||
        !capability.supportsPrimaryDisplay ||
        (legacy && capability.supportsUnicodePaste !== true)
      )
        context.addIssue({
          code: 'custom',
          message: 'available Computer Use requires complete desktop support'
        });
      return;
    }
    if (capability.state === 'INITIALIZING') {
      if (
        capability.reasonCode !== undefined ||
        capability.supportsScreenshot ||
        capability.supportsInput ||
        capability.supportsPrimaryDisplay ||
        (legacy && capability.supportsUnicodePaste === true)
      )
        context.addIssue({
          code: 'custom',
          message: 'initializing Computer Use cannot expose a completed probe'
        });
      return;
    }
    if (capability.reasonCode === undefined)
      context.addIssue({
        code: 'custom',
        path: ['reasonCode'],
        message: 'unavailable Computer Use requires a reason code'
      });
  });
// The switch report has its own version so extensions can be stripped without
// treating malformed legacy probes as valid switch reports. CLI execution stays v2.
export const computerUseCapabilitySchema = z.union([
  z.object({ apiVersion: z.literal(3), enabled: z.boolean() }),
  legacyComputerUseProbeSchema
]);
export type ComputerUseCapability = z.infer<typeof computerUseCapabilitySchema>;
export const computerUseEnableInputSchema = z.object({ enabled: z.literal(true) }).strict();
export type ComputerUseEnableInput = z.infer<typeof computerUseEnableInputSchema>;
export const computerUseDisableInputSchema = z.object({}).strict();
export type ComputerUseDisableInput = z.infer<typeof computerUseDisableInputSchema>;
export const computerUseEnableResultSchema = z
  .object({ capability: computerUseCapabilitySchema })
  .strict();
export type ComputerUseEnableResult = z.infer<typeof computerUseEnableResultSchema>;
export const conversationHostingEnableInputSchema = z
  .object({
    enabled: z.literal(true)
  })
  .strict();
export type ConversationHostingEnableInput = z.infer<typeof conversationHostingEnableInputSchema>;
export const conversationHostingDisableInputSchema = z.object({}).strict();
export type ConversationHostingDisableInput = z.infer<typeof conversationHostingDisableInputSchema>;
export const conversationHostingEnableResultSchema = z
  .object({
    capability: conversationHostingCapabilitySchema
  })
  .strict();
export type ConversationHostingEnableResult = z.infer<typeof conversationHostingEnableResultSchema>;
export const conversationHostingStorageCapacitySchema = z
  .object({
    hostedStorageUsedBytes: nonnegativeSafeIntegerSchema,
    filesystemTotalBytes: positiveSafeIntegerSchema,
    filesystemAvailableBytes: nonnegativeSafeIntegerSchema,
    filesystemUsageBasisPoints: z.number().int().min(0).max(10_000),
    capacity: z.enum(['AVAILABLE', 'HIGH', 'FULL']),
    acceptsNewConversations: z.boolean(),
    automaticCleanupInactiveDays: z.number().int().min(1).max(365),
    measuredAt: nonnegativeSafeIntegerSchema
  })
  .strict()
  .superRefine((storage, context) => {
    if (storage.filesystemAvailableBytes > storage.filesystemTotalBytes)
      context.addIssue({
        code: 'custom',
        path: ['filesystemAvailableBytes'],
        message: 'available filesystem bytes cannot exceed total bytes'
      });
    const expectedUsageBasisPoints = Number(
      (BigInt(storage.filesystemTotalBytes - storage.filesystemAvailableBytes) * 10_000n) /
        BigInt(storage.filesystemTotalBytes)
    );
    if (storage.filesystemUsageBasisPoints !== expectedUsageBasisPoints)
      context.addIssue({
        code: 'custom',
        path: ['filesystemUsageBasisPoints'],
        message: 'filesystem usage does not match total and available bytes'
      });
    const expected =
      storage.filesystemUsageBasisPoints >= 9_500
        ? 'FULL'
        : storage.filesystemUsageBasisPoints >= 8_500
          ? 'HIGH'
          : 'AVAILABLE';
    if (storage.capacity !== expected)
      context.addIssue({
        code: 'custom',
        path: ['capacity'],
        message: 'conversation hosting capacity does not match filesystem usage'
      });
    if (storage.acceptsNewConversations !== (storage.capacity !== 'FULL'))
      context.addIssue({
        code: 'custom',
        path: ['acceptsNewConversations'],
        message: 'conversation hosting creation availability does not match capacity'
      });
  });
export type ConversationHostingStorageCapacity = z.infer<
  typeof conversationHostingStorageCapacitySchema
>;
export const conversationHostingCleanupPreviewInputSchema = z
  .object({
    inactiveDays: z.number().int().min(1).max(365)
  })
  .strict();
export type ConversationHostingCleanupPreviewInput = z.infer<
  typeof conversationHostingCleanupPreviewInputSchema
>;
export const conversationHostingCleanupExecuteInputSchema =
  conversationHostingCleanupPreviewInputSchema;
export type ConversationHostingCleanupExecuteInput = z.infer<
  typeof conversationHostingCleanupExecuteInputSchema
>;
export const conversationHostingCleanupPreviewSchema = z
  .object({
    inactiveDays: z.number().int().min(1).max(365),
    cutoffAt: nonnegativeSafeIntegerSchema,
    candidateConversationCount: nonnegativeSafeIntegerSchema,
    reclaimableBytes: nonnegativeSafeIntegerSchema,
    measuredAt: nonnegativeSafeIntegerSchema
  })
  .strict();
export type ConversationHostingCleanupPreview = z.infer<
  typeof conversationHostingCleanupPreviewSchema
>;
export const conversationHostingCleanupResultSchema = z
  .object({
    inactiveDays: z.number().int().min(1).max(365),
    cutoffAt: nonnegativeSafeIntegerSchema,
    deletedConversationCount: nonnegativeSafeIntegerSchema,
    releasedBytes: nonnegativeSafeIntegerSchema,
    skippedConversationCount: nonnegativeSafeIntegerSchema,
    completedAt: nonnegativeSafeIntegerSchema
  })
  .strict();
export type ConversationHostingCleanupResult = z.infer<
  typeof conversationHostingCleanupResultSchema
>;
export const runtimeCommandSchema = z.object({
  id: z.enum(['npx', 'git', 'python', 'pip']),
  command: z.string().trim().min(1).max(128),
  available: z.boolean(),
  version: z.string().trim().min(1).max(512).optional(),
  path: z.string().trim().min(1).max(2048).optional()
});
export type RuntimeCommand = z.infer<typeof runtimeCommandSchema>;
export const DEFAULT_NODE_UPGRADE_REGISTRY = 'https://registry.npmjs.org/';
/** A registry is a credential-free HTTPS base directory, never a package specifier. */
export function normalizeNodeUpgradeRegistry(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    value.length > 512 ||
    !/^https:\/\/[^/]/iu.test(value) ||
    /[\s\x00-\x1f\x7f\\?#]/u.test(value) ||
    value.split('/')[2]?.includes('@')
  )
    return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return undefined;
    if (!url.pathname.endsWith('/')) url.pathname += '/';
    return url.href.length <= 512 ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export const nodeUpgradeStatusSchema = z.object({
  state: z.enum(['IDLE', 'WAITING_FOR_RUNS', 'READY_TO_RESTART', 'FAILED']),
  targetVersion: z
    .string()
    .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u)
    .optional(),
  activeRunCount: wireInteger.nonnegative().optional(),
  attemptId: z.guid().optional(),
  errorCode: z.string().trim().min(1).max(80).optional(),
  updatedAt: wireInteger.nonnegative()
});
export type NodeUpgradeStatus = z.infer<typeof nodeUpgradeStatusSchema>;
const nodeUpgradeResultSchema = z.discriminatedUnion('state', [
  z.object({ attemptId: z.guid(), state: z.literal('SUCCEEDED') }),
  z.object({
    attemptId: z.guid(),
    state: z.literal('FAILED'),
    errorCode: z
      .string()
      .regex(/^NODE_UPGRADE_[A-Z0-9_]+$/u)
      .max(80)
  })
]);
export type NodeUpgradeResult = z.infer<typeof nodeUpgradeResultSchema>;
export type LegacyNodeUpgradeResult = NodeUpgradeResult;

/** Shared wire identity for the restricted idle-only upgrade request. */
export const NODE_IDLE_UPGRADE_REQUESTER = {
  userId: 0,
  sessionHash: 'node-idle-upgrade'
} as const;
export const sessionAsideCapabilitySchema = z.object({ apiVersion: z.literal(1) });
export const promptCompletionCapabilitySchema = z.object({
  apiVersion: z.literal(1),
  contextVersion: z.union([z.literal(2), z.literal(3)]).optional(),
  automaticTriggers: z.literal(true).optional()
});
export const nodeMetadataSchema = z
  .object({
    platform: nodePlatformSchema.optional(),
    architecture: z.string().trim().min(1).max(128).optional(),
    nodeAppVersion: z.string().trim().min(1).max(128).optional(),
    nodeVersion: z.string().trim().min(1).max(128).optional(),
    osRelease: z.string().max(256).optional(),
    osVersion: z.string().max(256).optional(),
    codex: runnerAvailabilitySchema.optional(),
    claudeCode: runnerAvailabilitySchema.optional(),
    openCode: runnerAvailabilitySchema.optional(),
    marAgent: runnerAvailabilitySchema.optional(),
    runtimeCommands: z.array(runtimeCommandSchema).max(16).optional(),
    /** Display context of the Node process, not permission to automate it. */
    desktopSession: z.enum(['AVAILABLE', 'UNAVAILABLE', 'UNKNOWN']).optional(),
    supervisedUpgrade: z.boolean().optional(),
    upgradeProgress: z
      .object({ apiVersion: z.literal(1) })
      // Progress extensions do not grant permission to start an upgrade.
      .optional(),
    /** Both the Node and its current Supervisor support a per-upgrade npm registry. */
    upgradeRegistry: z.literal(true).optional(),
    /** Node-owned idle admission, independent of live Supervisor progress. */
    idleOnlyUpgrade: z.literal(true).optional(),
    supervisorVersion: z.string().trim().min(1).max(128).optional(),
    // A completed local installation, replayable over the authenticated control connection.
    upgradeRecovery: nodeUpgradeResultSchema.optional(),
    legacyUpgradeResult: nodeUpgradeResultSchema.optional(),
    legacyUpgradeStartup: z
      .object({
        processId: z.guid(),
        // Omitted when startup could not rule out a staged install; null proves no marker.
        lastAttemptId: z.guid().nullable().optional()
      })
      .optional(),
    upgradeAttemptId: z.guid().optional(),
    upgrade: nodeUpgradeStatusSchema.optional()
  })
  .partial()
  .optional();
// Apply the same unknown-field policy to nested capabilities and metadata, not just this wrapper.
export const nodeCapabilitiesSchema = z
  .object({
    platform: nodePlatformSchema,
    architecture: z.string().min(1).max(128),
    nodeAppVersion: z.string().trim().min(1).max(128).optional(),
    nodeVersion: z.string().min(1).max(128),
    metadata: nodeMetadataSchema,
    codex: runnerAvailabilitySchema,
    claudeCode: runnerAvailabilitySchema,
    openCode: runnerAvailabilitySchema.optional(),
    marAgent: runnerAvailabilitySchema.optional(),
    miniApps: z.object({ apiVersion: z.literal(miniAppsApiVersion) }).optional(),
    conversationHosting: conversationHostingCapabilitySchema.optional(),
    computerUse: computerUseCapabilitySchema.optional(),
    marAgentRuntimeCredentials: marAgentRuntimeCredentialCapabilitySchema.optional(),
    connectors: connectorCapabilitySchema.optional(),
    promptCompletion: promptCompletionCapabilitySchema.optional(),
    chatgptLogin: chatgptLoginCapabilitySchema.optional(),
    conversationDirectGeneration: z
      .string()
      .regex(/^[A-Za-z0-9_-]{8,128}$/)
      .optional(),
    workspaceDirectTransfer: workspaceDirectTransferCapabilitySchema.optional(),
    terminalDirect: terminalDirectCapabilitySchema.optional(),
    browser: browserCapabilitySchema.optional(),
    browserSettings: z.literal(true).optional(),
    remoteDesktop: remoteDesktopCapabilitySchema.optional(),
    sessionAside: sessionAsideCapabilitySchema.optional(),
    sessionCollaboration: z.literal(true).optional(),
    automationExecution: automationExecutionCapabilitySchema.optional(),
    sessionGroups: z.object({ apiVersion: z.literal(1) }).optional(),
    systemStatus: z.object({ apiVersion: z.literal(1) }).optional()
  })
  .superRefine((capabilities, context) => {
    if (
      capabilities.platform !== 'linux' &&
      capabilities.conversationHosting?.state === 'AVAILABLE'
    )
      context.addIssue({
        code: 'custom',
        path: ['conversationHosting'],
        message: 'conversation hosting is Linux-only'
      });
    if (
      capabilities.conversationHosting?.state === 'AVAILABLE' &&
      capabilities.marAgent?.available !== true
    )
      context.addIssue({
        code: 'custom',
        path: ['marAgent'],
        message: 'conversation hosting requires MAR Agent'
      });
  });
export type NodeCapabilities = z.infer<typeof nodeCapabilitiesSchema>;

export const workspaceKindSchema = z.enum(['DIRECTORY', 'GIT_WORKSPACE']);
export type WorkspaceKind = z.infer<typeof workspaceKindSchema>;

export const gitSummarySchema = z.object({
  repositoryRoot: z.string().optional(),
  commonDir: z.string(),
  head: z.string(),
  branch: z.string().nullable(),
  dirty: z.boolean(),
  snapshot: z.string()
});
export type GitSummary = z.infer<typeof gitSummarySchema>;

/** Runner names are deliberately closed in the first implementation. */

export type RunnerName = z.infer<typeof runnerNameSchema>;
export const workspaceSessionCleanupResultSchema = z
  .object({
    deleted: nonnegativeSafeIntegerSchema,
    skipped: nonnegativeSafeIntegerSchema,
    failed: nonnegativeSafeIntegerSchema,
    timedOut: z.literal(true).optional(),
    remaining: nonnegativeSafeIntegerSchema.optional(),
    deletedByRunner: z
      .object({
        codex: nonnegativeSafeIntegerSchema,
        'claude-code': nonnegativeSafeIntegerSchema,
        opencode: nonnegativeSafeIntegerSchema,
        'mar-agent': nonnegativeSafeIntegerSchema
      })
      .partial()
      .strict()
  })
  .strict()
  .superRefine((result, context) => {
    if (result.remaining !== undefined && result.timedOut !== true)
      context.addIssue({
        code: 'custom',
        path: ['remaining'],
        message: 'Remaining candidates are only reported for a time-limited cleanup'
      });
    const runnerDeleted = Object.values(result.deletedByRunner).reduce<number>(
      (total, count) => total + (count ?? 0),
      0
    );
    if (runnerDeleted !== result.deleted)
      context.addIssue({
        code: 'custom',
        path: ['deletedByRunner'],
        message: 'Runner deletion counts must equal the deleted total'
      });
  });
export type WorkspaceSessionCleanupResult = z.infer<typeof workspaceSessionCleanupResultSchema>;

/** Account-level quota visibility is intentionally separate from a Runner's execution availability. */
export const runnerUsageStatusSchema = z.object({
  runner: runnerNameSchema,
  available: z.boolean(),
  reasonCode: z.string().min(1).max(80).nullable()
});
export type RunnerUsageStatus = z.infer<typeof runnerUsageStatusSchema>;

export const runnerUsageWindowSchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().min(1).max(128),
  usedPercentage: z.number().finite().min(0).max(100),
  resetsAt: wireInteger.nonnegative().nullable()
});
export type RunnerUsageWindow = z.infer<typeof runnerUsageWindowSchema>;

export const runnerUsageSchema = z.object({
  runner: runnerNameSchema,
  windows: z.array(runnerUsageWindowSchema).min(1).max(8),
  fetchedAt: wireInteger.nonnegative(),
  cached: z.boolean()
});
export type RunnerUsage = z.infer<typeof runnerUsageSchema>;

/** What the runner can do in an existing native conversation. */
export const runnerControlLevelSchema = z.enum(['OBSERVE', 'MESSAGE', 'INTERRUPT']);
export type RunnerControlLevel = z.infer<typeof runnerControlLevelSchema>;

export const runnerCapabilitiesSchema = z.object({
  available: z.boolean(),
  version: z.string().max(128).optional(),
  controlLevel: runnerControlLevelSchema,
  supportsResume: z.boolean(),
  supportsExternalSession: z.boolean()
});
export type RunnerCapabilities = z.infer<typeof runnerCapabilitiesSchema>;

/** Fixed runner contracts; implementations are supplied by later runner tasks. */
export const runnerDefinitionSchema = z.object({
  name: runnerNameSchema,
  capabilities: runnerCapabilitiesSchema
});
export type RunnerDefinition = z.infer<typeof runnerDefinitionSchema>;

export const runnerDefinitions: Readonly<Record<RunnerName, RunnerDefinition>> = {
  codex: {
    name: 'codex',
    capabilities: {
      available: false,
      controlLevel: 'INTERRUPT',
      supportsResume: true,
      supportsExternalSession: true
    }
  },
  'claude-code': {
    name: 'claude-code',
    capabilities: {
      available: false,
      controlLevel: 'INTERRUPT',
      supportsResume: true,
      supportsExternalSession: true
    }
  },
  opencode: {
    name: 'opencode',
    capabilities: {
      available: false,
      controlLevel: 'INTERRUPT',
      supportsResume: true,
      supportsExternalSession: true
    }
  },
  'mar-agent': {
    name: 'mar-agent',
    capabilities: {
      available: false,
      controlLevel: 'INTERRUPT',
      supportsResume: true,
      supportsExternalSession: false
    }
  }
};

export const marAgentModelProtocolSchema = z.enum(['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES']);
export const marAgentInputCapabilitySchema = z.enum(['TEXT', 'IMAGE', 'AUDIO', 'VIDEO']);
const inputCapabilitiesSchema = z
  .array(marAgentInputCapabilitySchema)
  .min(1)
  .max(4)
  .refine(
    (items) => items.includes('TEXT') && new Set(items).size === items.length,
    'Input capabilities must be unique and include TEXT'
  );
export const marAgentOutputCapabilitySchema = z.literal('TEXT');
export const marAgentReasoningEffortSchema = z.enum([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra'
]);
export type MarAgentReasoningEffort = z.infer<typeof marAgentReasoningEffortSchema>;
export function resolveMarAgentDefaultReasoningEffort(
  value: unknown,
  reasoningEfforts: readonly string[]
): MarAgentReasoningEffort {
  const parsed = marAgentReasoningEffortSchema.safeParse(value);
  if (parsed.success && (reasoningEfforts.length === 0 || reasoningEfforts.includes(parsed.data)))
    return parsed.data;
  if (reasoningEfforts.includes('medium')) return 'medium';
  const first = marAgentReasoningEffortSchema.safeParse(reasoningEfforts[0]);
  return first.success ? first.data : 'medium';
}
export const marAgentResponsesTransportSchema = z.discriminatedUnion('transport', [
  z.object({ transport: z.literal('WEBSOCKET') }).strip(),
  z
    .object({
      transport: z.literal('HTTP'),
      httpVersion: runtimeCredentialHttpVersionSchema
    })
    .strip()
]);
export type MarAgentResponsesTransport = z.infer<typeof marAgentResponsesTransportSchema>;
export const runtimeCredentialResolveRequestSchema = z
  .object({
    ticket: runtimeCredentialTicketSchema,
    modelId: boundedIdentifierSchema,
    runtimeScopeId: boundedIdentifierSchema,
    executionId: boundedIdentifierSchema,
    reason: z.enum(['REQUEST', 'UNAUTHORIZED', 'RECONNECT'])
  })
  .strict()
  .superRefine((request, context) => {
    if (request.runtimeScopeId !== request.ticket.runtimeScopeId)
      context.addIssue({
        code: 'custom',
        path: ['runtimeScopeId'],
        message: 'runtime scope must match the credential ticket'
      });
    if (!request.ticket.allowedModelIds.includes(request.modelId))
      context.addIssue({
        code: 'custom',
        path: ['modelId'],
        message: 'model is not allowed by the credential ticket'
      });
  });
export type RuntimeCredentialResolveRequest = z.infer<typeof runtimeCredentialResolveRequestSchema>;
const runtimeCredentialHeadersSchema = z
  .record(
    z
      .string()
      .min(1)
      .max(128)
      .regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u),
    z.string().max(16_384)
  )
  .superRefine((headers, context) => {
    const entries = Object.entries(headers);
    if (entries.length > 32)
      context.addIssue({ code: 'custom', message: 'too many runtime credential headers' });
    const serializedSize = entries.reduce(
      (size, [name, value]) => size + utf8ByteLength(name) + utf8ByteLength(value),
      0
    );
    if (serializedSize > 65_536)
      context.addIssue({ code: 'custom', message: 'runtime credential headers are too large' });
  });
export const resolvedRuntimeCredentialSchema = z
  .object({
    bearer: z.string().min(1).max(65_536),
    headers: runtimeCredentialHeadersSchema,
    socks5Url: wireUrl
      .max(2048)
      .refine((value) => new URL(value).protocol === 'socks5:', 'SOCKS5 URL is required')
      .optional(),
    expiresAt: positiveSafeIntegerSchema,
    revision: positiveSafeIntegerSchema
  })
  .strict();
export type ResolvedRuntimeCredential = z.infer<typeof resolvedRuntimeCredentialSchema>;
const runtimeCredentialResolveErrorSchema = z
  .object({
    code: z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/u),
    message: z.string().min(1).max(512),
    recoverable: z.boolean(),
    retryAfterMs: positiveSafeIntegerSchema.optional()
  })
  .strict();
export const runtimeCredentialResolveResponseSchema = z.union([
  z
    .object({
      credential: resolvedRuntimeCredentialSchema,
      nextTicket: runtimeCredentialTicketSchema
    })
    .strict(),
  z.object({ error: runtimeCredentialResolveErrorSchema }).strict()
]);
export type RuntimeCredentialResolveResponse = z.infer<
  typeof runtimeCredentialResolveResponseSchema
>;
// Bound to the authenticated Node. No prompt or values are accepted from the caller.
export const temporaryEnvironmentRequestSchema = z.union([
  z.object({ userId: positiveSafeIntegerSchema, workspaceId: z.string().min(1).max(512) }).strict(),
  z
    .object({ userId: positiveSafeIntegerSchema, conversationId: z.string().min(1).max(512) })
    .strict()
]);
export type TemporaryEnvironmentRequest = z.infer<typeof temporaryEnvironmentRequestSchema>;
export const executionPrepareRequestSchema = z
  .object({
    userId: positiveSafeIntegerSchema,
    sessionId: boundedIdentifierSchema,
    workspaceId: boundedIdentifierSchema,
    runner: runnerNameSchema,
    modelId: z.string().max(256).nullable()
  })
  .strict();
export type ExecutionPrepareRequest = z.infer<typeof executionPrepareRequestSchema>;
export const executionPrepareResponseSchema = z.union([
  z
    .object({
      context: z
        .object({
          usageGrant: modelUsageGrantSchema.optional(),
          secretEnvironment: z.record(z.string().min(1).max(256), z.string().max(65_536)),
          personalInstructions: z.unknown().optional(),
          gitConfiguration: personalGitRuntimeSchema.optional(),
          marAgentModel: z.unknown().optional(),
          marAgentModels: z.unknown().optional(),
          marAgentCompact: z.unknown().optional(),
          connectors: preparedConnectorsSchema.optional(),
          marAgentRuntimeScopeId: z.unknown().optional(),
          searchBackendAvailable: z.boolean().optional()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      error: z
        .object({
          code: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u),
          message: z.string().min(1).max(512)
        })
        .strict()
    })
    .strict()
]);
export type ExecutionPrepareResponse = z.infer<typeof executionPrepareResponseSchema>;
const marAgentInlineApiKeyCredentialSchema = z
  .object({
    type: z.literal('INLINE_API_KEY'),
    value: z.string().min(1).max(16_384)
  })
  .strict();
export const marAgentModelCredentialSchema = z.discriminatedUnion('type', [
  marAgentInlineApiKeyCredentialSchema,
  z
    .object({
      type: z.literal('CREDENTIAL_REF'),
      credentialId: boundedIdentifierSchema
    })
    .strict()
]);
export type MarAgentModelCredential = z.infer<typeof marAgentModelCredentialSchema>;
const marAgentRuntimeCredentialSchema = z.union([
  marAgentInlineApiKeyCredentialSchema,
  z
    .object({
      type: z.literal('RUNTIME_TICKET'),
      credentialId: boundedIdentifierSchema,
      ticket: runtimeCredentialTicketSchema
    })
    .strict()
    .superRefine((credential, context) => {
      if (credential.credentialId !== credential.ticket.credentialId)
        context.addIssue({
          code: 'custom',
          path: ['credentialId'],
          message: 'credential ID must match the runtime ticket'
        });
    })
]);
const imageModelIdSchema = z.string().trim().min(1).max(256);
const imageApiKeySchema = z.string().trim().min(1).max(16384).optional();
export const imageGenerationConfigurationSchema = z
  .object({
    provider: z.literal('OPENAI'),
    config: z.discriminatedUnion('authType', [
      z
        .object({
          authType: z.literal('CODEX_OAUTH'),
          credentialId: boundedIdentifierSchema,
          modelId: imageModelIdSchema
        })
        .strict(),
      z
        .object({
          authType: z.literal('API_KEY'),
          modelId: imageModelIdSchema,
          apiKey: imageApiKeySchema,
          hasApiKey: z.boolean().optional(),
          socks5Url: modelSocks5UrlSchema.nullable().optional(),
          hasSocks5Url: z.boolean().optional()
        })
        .strict()
    ])
  })
  .strict();
export type ImageGenerationConfiguration = z.infer<typeof imageGenerationConfigurationSchema>;
const imageGenerationModelFields = {
  id: boundedIdentifierSchema,
  name: z.string().trim().min(1).max(128),
  enabled: z.boolean(),
  ownership: resourceOwnershipSchema.optional(),
  sortOrder: wireInteger.optional()
};
export const imageGenerationModelSchema = imageGenerationConfigurationSchema.extend(
  imageGenerationModelFields
);
export type ImageGenerationModel = z.infer<typeof imageGenerationModelSchema>;
export const imageGenerationCatalogSchema = z
  .array(imageGenerationModelSchema)
  .max(100)
  .superRefine((models, context) => {
    if (new Set(models.map((model) => model.id)).size !== models.length)
      context.addIssue({ code: 'custom', message: 'Image model IDs must be unique.' });
  });
export const marAgentContextGcModeSchema = z.enum(['off', 'auto']);
export type MarAgentContextGcMode = z.infer<typeof marAgentContextGcModeSchema>;

// Keep the runtime wire spelling understood by existing Nodes. Older Servers may still send auto.
const runtimeContextGcModeSchema = z.enum(['off', 'auto', 'with_thought']);
type RuntimeContextGcMode = z.infer<typeof runtimeContextGcModeSchema>;
export function encodeMarAgentRuntimeContextGcMode(
  mode: MarAgentContextGcMode | undefined
): 'off' | 'with_thought' {
  return mode === 'auto' ? 'with_thought' : 'off';
}

export function resolveMarAgentRuntimeContextGcMode(
  mode: RuntimeContextGcMode | undefined
): MarAgentContextGcMode {
  return mode === 'with_thought' || mode === 'auto' ? 'auto' : 'off';
}

const marAgentModelShape = {
  metadata: z
    .object({ useResourceUrl: z.boolean().default(false) })
    .strict()
    .optional(),
  id: z.string().min(1).max(128),
  name: z.string().trim().min(1).max(128),
  protocol: marAgentModelProtocolSchema,
  modelId: z.string().trim().min(1).max(256),
  contextWindowTokens: wireInteger.positive(),
  maxOutputTokens: wireInteger.positive(),
  inputCapabilities: inputCapabilitiesSchema,
  outputCapabilities: z.tuple([marAgentOutputCapabilitySchema]),
  reasoningEfforts: z.array(marAgentReasoningEffortSchema).max(6),
  defaultReasoningEffort: marAgentReasoningEffortSchema.optional(),
  conversationModel: z.boolean().default(true),
  subagentModel: z.boolean().default(false),
  unifiedCompact: z.boolean().default(false),
  titleGeneration: z.boolean().default(false),
  codeMode: z.boolean().default(false),
  contextGcMode: marAgentContextGcModeSchema.optional(),
  serviceTier: marAgentResponsesServiceTierSchema.optional(),
  hostedWebSearch: z.boolean(),
  responsesTransport: marAgentResponsesTransportSchema.optional(),
  responsesNativeVideo: z.boolean().optional(),
  responsesPreviousResponseId: z.boolean().default(false),
  enabled: z.boolean()
} as const;
function refineMarAgentModel<
  T extends z.ZodType<Omit<z.output<z.ZodObject<typeof marAgentModelShape>>, 'contextGcMode'>>
>(schema: T) {
  return schema.superRefine((value, context) => {
    if (value.maxOutputTokens >= value.contextWindowTokens)
      context.addIssue({ code: 'custom', message: 'output must be smaller than context' });
    if (new Set(value.reasoningEfforts).size !== value.reasoningEfforts.length)
      context.addIssue({ code: 'custom', message: 'reasoning efforts must be unique' });
    if (
      value.defaultReasoningEffort !== undefined &&
      value.reasoningEfforts.length > 0 &&
      !value.reasoningEfforts.includes(value.defaultReasoningEffort)
    )
      context.addIssue({
        code: 'custom',
        path: ['defaultReasoningEffort'],
        message: 'default reasoning effort must be exposed when choices are configured'
      });
    if (value.protocol === 'ANTHROPIC_MESSAGES' && value.hostedWebSearch)
      context.addIssue({
        code: 'custom',
        message: 'Anthropic compatibility hosted web unsupported'
      });
    if (value.protocol !== 'OPENAI_RESPONSES' && value.responsesTransport !== undefined)
      context.addIssue({
        code: 'custom',
        message: 'Responses transport requires OpenAI Responses'
      });
    if (
      value.responsesNativeVideo &&
      (value.protocol !== 'OPENAI_RESPONSES' || !value.inputCapabilities.includes('VIDEO'))
    )
      context.addIssue({ code: 'custom', message: 'Native video requires Responses and VIDEO' });
    if (
      (value.protocol !== 'OPENAI_RESPONSES' || value.responsesNativeVideo === false) &&
      value.inputCapabilities.includes('VIDEO') &&
      !value.inputCapabilities.includes('IMAGE')
    )
      context.addIssue({ code: 'custom', message: 'Local video requires IMAGE' });
    if (value.protocol !== 'OPENAI_RESPONSES' && value.responsesPreviousResponseId)
      context.addIssue({ code: 'custom', message: 'Responses continuation requires Responses' });
    if (value.protocol !== 'OPENAI_RESPONSES' && value.serviceTier !== undefined)
      context.addIssue({ code: 'custom', message: 'Service tier requires OpenAI Responses' });
  });
}
const marAgentModelSummaryShape = {
  ...marAgentModelShape,
  baseUrl: wireUrl.max(2048),
  sortOrder: wireInteger,
  credentialType: z.enum(['INLINE_API_KEY', 'CREDENTIAL_REF']).optional(),
  credentialConfigured: z.boolean().optional(),
  proxyConfigured: z.boolean().optional(),
  lastTestedAt: wireInteger.nonnegative().nullable().optional(),
  lastTestStatus: z.enum(['UNVERIFIED', 'SUCCEEDED', 'FAILED']).nullable().optional(),
  lastTestCode: z.string().max(80).nullable().optional()
} as const;
export const marAgentNodeModelSummarySchema = refineMarAgentModel(
  z
    .object({
      ...marAgentModelSummaryShape,
      hostedPersonal: z.literal(true).optional(),
      contextGcMode: runtimeContextGcModeSchema.optional(),
      access: z.never().optional(),
      apiKey: z.never().optional(),
      socks5Url: z.never().optional(),
      credential: z.never().optional(),
      imageGeneration: z.never().optional()
    })
    .strip()
);
export const marAgentModelSummarySchema = refineMarAgentModel(
  z
    .object({
      ...marAgentModelSummaryShape,
      ownership: resourceOwnershipSchema.optional(),
      access: z.enum(['PUBLIC', 'RESTRICTED'])
    })
    .strict()
);
export interface MarAgentModelSummary {
  metadata?: { useResourceUrl: boolean };
  id: string;
  name: string;
  protocol: 'OPENAI_RESPONSES' | 'ANTHROPIC_MESSAGES';
  baseUrl: string;
  modelId: string;
  contextWindowTokens: number;
  maxOutputTokens: number;
  inputCapabilities: z.infer<typeof marAgentInputCapabilitySchema>[];
  outputCapabilities: ['TEXT'];
  reasoningEfforts: MarAgentReasoningEffort[];
  defaultReasoningEffort?: MarAgentReasoningEffort;
  conversationModel?: boolean;
  subagentModel?: boolean;
  unifiedCompact?: boolean;
  titleGeneration: boolean;
  codeMode: boolean;
  contextGcMode?: MarAgentContextGcMode;
  serviceTier?: MarAgentResponsesServiceTier;
  hostedWebSearch: boolean;
  responsesTransport?: MarAgentResponsesTransport;
  responsesNativeVideo?: boolean;
  responsesPreviousResponseId?: boolean;
  enabled: boolean;
  sortOrder: number;
  access: 'PUBLIC' | 'RESTRICTED';
  credentialType?: 'INLINE_API_KEY' | 'CREDENTIAL_REF';
  credentialConfigured?: boolean;
  proxyConfigured?: boolean;
  lastTestedAt?: number | null;
  lastTestStatus?: 'UNVERIFIED' | 'SUCCEEDED' | 'FAILED' | null;
  lastTestCode?: string | null;
  ownership?: ResourceOwnership;
}
export type MarAgentNodeModelSummary = Omit<MarAgentModelSummary, 'access' | 'contextGcMode'> & {
  hostedPersonal?: true;
  contextGcMode?: RuntimeContextGcMode;
};
export const marAgentRuntimeModelConfigurationSchema = refineMarAgentModel(
  z
    .object({
      ...marAgentModelShape,
      hostedPersonal: z.literal(true).optional(),
      contextGcMode: runtimeContextGcModeSchema.optional(),
      baseUrl: wireUrl.max(2048),
      useResourceUrl: z.boolean().default(false),
      credential: marAgentRuntimeCredentialSchema,
      socks5Url: modelSocks5UrlSchema.optional(),
      responsesToolNamespace: z
        .string()
        .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/u)
        .optional(),
      responsesConfigurationUpdates: z.boolean().optional(),
      responsesOptionalParameters: z
        .object({
          reasoningEffort: z.boolean(),
          reasoningSummary: z.boolean(),
          textVerbosity: z.boolean(),
          promptCacheKey: z.boolean(),
          nativeTools: z.boolean().optional()
        })
        .strip()
        .optional(),
      imageGeneration: z.never().optional()
    })
    .strip()
).superRefine((configuration, context) => {
  if (configuration.socks5Url !== undefined && configuration.credential.type !== 'INLINE_API_KEY')
    context.addIssue({
      code: 'custom',
      path: ['socks5Url'],
      message: 'Model proxies require an inline API key'
    });
  if (
    configuration.responsesToolNamespace !== undefined &&
    configuration.protocol !== 'OPENAI_RESPONSES'
  )
    context.addIssue({
      code: 'custom',
      path: ['responsesToolNamespace'],
      message: 'Tool namespaces require Standard OpenAI Responses'
    });
});
export type MarAgentRuntimeModelConfiguration = z.infer<
  typeof marAgentRuntimeModelConfigurationSchema
>;
export const marAgentCompactConfigurationSchema = z
  .object({
    enabled: z.boolean(),
    modelId: boundedIdentifierSchema.nullable(),
    reasoningEffort: marAgentReasoningEffortSchema.nullable()
  })
  .strict()
  .superRefine((value, context) => {
    if (value.enabled && (value.modelId === null || value.reasoningEffort === null))
      context.addIssue({
        code: 'custom',
        message: 'Enabled compaction requires a model and reasoning effort'
      });
  });
export type MarAgentCompactConfiguration = z.infer<typeof marAgentCompactConfigurationSchema>;
export const memoryConfigurationSchema = z
  .object({
    enabled: z.boolean(),
    modelId: boundedIdentifierSchema.nullable(),
    reasoningEffort: marAgentReasoningEffortSchema.nullable()
  })
  .strict()
  .refine(
    (value) =>
      (value.modelId === null) === (value.reasoningEffort === null) &&
      (!value.enabled || value.modelId !== null),
    {
      message: 'Enabled memory requires a model and reasoning effort'
    }
  );
export type MemoryConfiguration = z.infer<typeof memoryConfigurationSchema>;
export const promptCompletionChangedMessageSchema = z.strictObject({
  type: z.literal('promptCompletion.changed'),
  enabled: z.boolean()
});
export type PromptCompletionChangedMessage = z.infer<typeof promptCompletionChangedMessageSchema>;

export const promptCompletionConfigurationSchema = z
  .object({
    enabled: z.boolean(),
    modelId: boundedIdentifierSchema.nullable(),
    reasoningEffort: marAgentReasoningEffortSchema.nullable()
  })
  .strict()
  .refine((value) => (value.modelId === null) === (value.reasoningEffort === null), {
    message: 'A completion model and reasoning effort must be configured together'
  });
export type PromptCompletionConfiguration = z.infer<typeof promptCompletionConfigurationSchema>;
export const promptCompletionPreferencesSchema = z
  .object({
    work: z.boolean()
  })
  .strict();
export type PromptCompletionPreferences = z.infer<typeof promptCompletionPreferencesSchema>;

export const promptCompletionAttentionSchema = z
  .object({
    fileId: boundedIdentifierSchema.optional(),
    worktreePath: z.string().max(1024).optional(),
    kind: z.enum(['FILE', 'DIFF']),
    path: z.string().min(1).max(1024),
    observedAt: nonnegativeSafeIntegerSchema,
    revision: z.string().min(1).max(128).optional(),
    startLine: z.number().int().positive().max(10_000_000).optional(),
    endLine: z.number().int().positive().max(10_000_000).optional(),
    source: z.enum(['WORKING_TREE', 'HISTORY', 'TOOL_CHANGE']).optional()
  })
  .strict()
  .refine(
    (value) =>
      (value.startLine === undefined) === (value.endLine === undefined) &&
      (value.startLine === undefined || value.endLine! >= value.startLine),
    'Invalid visible range'
  );
export type PromptCompletionAttention = z.infer<typeof promptCompletionAttentionSchema>;

export const promptCompletionRequestSchema = z
  .object({
    trigger: z.enum(['MANUAL', 'AUTO']),
    completionMode: z.enum(['NEXT', 'COMPLETE', 'REWRITE']),
    attention: z.array(promptCompletionAttentionSchema).max(20).optional(),
    draft: z
      .string()
      .max(8192)
      .refine((value) => utf8ByteLength(value) <= 8192),
    cursorPosition: nonnegativeSafeIntegerSchema,
    draftRevision: nonnegativeSafeIntegerSchema,
    contextVersion: boundedIdentifierSchema,
    historyGeneration: boundedIdentifierSchema,
    requestId: boundedIdentifierSchema,
    pageEpoch: boundedIdentifierSchema,
    intentSequence: positiveSafeIntegerSchema,
    runner: runnerNameSchema,
    sessionId: boundedIdentifierSchema.nullable()
  })
  .strict()
  .superRefine((value, context) => {
    if (value.trigger === 'AUTO' && value.draft !== '')
      context.addIssue({
        code: 'custom',
        path: ['draft'],
        message: 'Automatic prediction requires an empty draft'
      });
    const offset = value.cursorPosition;
    const before = value.draft.charCodeAt(offset - 1);
    const after = value.draft.charCodeAt(offset);
    if (
      offset > value.draft.length ||
      (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['cursorPosition'],
        message: 'Invalid draft cursor'
      });
    }
    if ((value.completionMode === 'NEXT') !== (value.draft.length === 0)) {
      context.addIssue({
        code: 'custom',
        path: ['completionMode'],
        message: 'Completion mode must match the draft'
      });
    }
  });
export type PromptCompletionRequest = z.infer<typeof promptCompletionRequestSchema>;
export const promptCompletionCancelSchema = z
  .object({
    requestId: boundedIdentifierSchema,
    pageEpoch: boundedIdentifierSchema,
    intentSequence: positiveSafeIntegerSchema
  })
  .strict();
export type PromptCompletionCancel = z.infer<typeof promptCompletionCancelSchema>;
export const promptCompletionContextSchema = z
  .object({
    contextVersion: boundedIdentifierSchema,
    historyGeneration: boundedIdentifierSchema,
    progressRevision: nonnegativeSafeIntegerSchema
  })
  .strict();
export type PromptCompletionContext = z.infer<typeof promptCompletionContextSchema>;
const promptCompletionResponseIdentity = {
  requestId: boundedIdentifierSchema,
  contextVersion: boundedIdentifierSchema,
  historyGeneration: boundedIdentifierSchema,
  draftRevision: nonnegativeSafeIntegerSchema,
  cursorPosition: nonnegativeSafeIntegerSchema
};
export const promptCompletionResponseSchema = z.discriminatedUnion('status', [
  z
    .object({
      ...promptCompletionResponseIdentity,
      status: z.literal('ready'),
      suggestion: z.string().min(1).max(4000),
      source: z.enum(['generated', 'cache']),
      expiresAt: nonnegativeSafeIntegerSchema
    })
    .strict(),
  z.object({ ...promptCompletionResponseIdentity, status: z.literal('empty') }).strict(),
  z.object({ ...promptCompletionResponseIdentity, status: z.literal('cancelled') }).strict(),
  z
    .object({
      ...promptCompletionResponseIdentity,
      status: z.literal('skipped'),
      reason: z.enum(['IN_FLIGHT', 'RATE_LIMITED', 'STALE_CONTEXT', 'UNAVAILABLE', 'CAPACITY']),
      retryAfterMs: nonnegativeSafeIntegerSchema.optional()
    })
    .strict()
]);
export type PromptCompletionResponse = z.infer<typeof promptCompletionResponseSchema>;
export const promptCompletionTargetSchema = z
  .object({ kind: z.literal('WORKSPACE'), workspaceId: boundedIdentifierSchema })
  .strict();
export type PromptCompletionTarget = z.infer<typeof promptCompletionTargetSchema>;
export const promptCompletionContextInputSchema = z
  .object({
    target: promptCompletionTargetSchema,
    runner: runnerNameSchema,
    sessionId: boundedIdentifierSchema.nullable(),
    workbenchConnectionId: boundedIdentifierSchema,
    pageEpoch: boundedIdentifierSchema
  })
  .strict();
export type PromptCompletionContextInput = z.infer<typeof promptCompletionContextInputSchema>;
export const promptCompletionGenerateInputSchema = z
  .object({
    target: promptCompletionTargetSchema,
    workbenchConnectionId: boundedIdentifierSchema,
    request: promptCompletionRequestSchema
  })
  .strict();
export type PromptCompletionGenerateInput = z.infer<typeof promptCompletionGenerateInputSchema>;
/** Server-only execution authority; never part of a browser response or Session DTO. */
export const promptCompletionRuntimeSchema = z
  .object({
    workspaceId: boundedIdentifierSchema,
    authorizationView: boundedIdentifierSchema,
    expiresAt: nonnegativeSafeIntegerSchema,
    runtimeScopeId: boundedIdentifierSchema,
    modelRevision: boundedIdentifierSchema,
    credentialScope: boundedIdentifierSchema,
    model: marAgentRuntimeModelConfigurationSchema,
    reasoningEffort: marAgentReasoningEffortSchema
  })
  .strict();
export type PromptCompletionRuntime = z.infer<typeof promptCompletionRuntimeSchema>;
export const marAgentRuntimeCompactConfigurationSchema = z
  .object({
    model: marAgentRuntimeModelConfigurationSchema,
    reasoningEffort: marAgentReasoningEffortSchema
  })
  .strict();
export type MarAgentRuntimeCompactConfiguration = z.infer<
  typeof marAgentRuntimeCompactConfigurationSchema
>;
export const marAgentModelTransportTestInputSchema = z
  .object({
    runtimeScopeId: boundedIdentifierSchema,
    executionId: boundedIdentifierSchema,
    model: marAgentRuntimeModelConfigurationSchema
  })
  .strict();
export type MarAgentModelTransportTestInput = z.infer<typeof marAgentModelTransportTestInputSchema>;
export const marAgentModelTransportTestResultSchema = z.discriminatedUnion('success', [
  z
    .object({
      success: z.literal(true),
      code: z.null(),
      message: z.null(),
      httpStatus: z.null(),
      requestId: z.string().min(1).max(128).optional()
    })
    .strict(),
  z
    .object({
      success: z.literal(false),
      code: z.string().trim().min(1).max(80),
      message: z.string().trim().min(1).max(1_000),
      httpStatus: z.number().int().min(100).max(599).nullable(),
      requestId: z.string().min(1).max(128).optional(),
      response: z
        .object({
          body: z.string().max(4096),
          bodyTruncated: z.boolean(),
          contentType: z.string().max(256).nullable(),
          requestId: z.string().max(256).nullable(),
          retryAfter: z.string().max(128).nullable()
        })
        .strict()
        .optional()
    })
    .strict()
]);
export type MarAgentModelTransportTestResult = z.infer<
  typeof marAgentModelTransportTestResultSchema
>;
export const marAgentStoredModelConfigurationSchema = refineMarAgentModel(
  z
    .object({
      ...marAgentModelShape,
      baseUrl: wireUrl.max(2048),
      credential: marAgentModelCredentialSchema,
      socks5Url: modelSocks5UrlSchema.optional(),
      networkProxyId: boundedIdentifierSchema.optional()
    })
    .strict()
).superRefine((configuration, context) => {
  if (configuration.socks5Url !== undefined && configuration.networkProxyId !== undefined)
    context.addIssue({
      code: 'custom',
      path: ['networkProxyId'],
      message: 'A network proxy reference cannot be combined with an inline proxy URL'
    });
  if (
    (configuration.socks5Url !== undefined || configuration.networkProxyId !== undefined) &&
    configuration.credential.type !== 'INLINE_API_KEY'
  )
    context.addIssue({
      code: 'custom',
      path: configuration.networkProxyId === undefined ? ['socks5Url'] : ['networkProxyId'],
      message: 'Model proxies require an inline API key'
    });
});
export type MarAgentStoredModelConfiguration = z.infer<
  typeof marAgentStoredModelConfigurationSchema
>;

const codexCredentialProxySummarySchema = z.union([
  z.object({ configured: z.literal(false) }).strict(),
  z
    .object({
      configured: z.literal(true),
      host: z.string().trim().min(1).max(253),
      port: z.number().int().min(1).max(65_535),
      hasUsername: z.boolean()
    })
    .strict()
]);
export const codexCredentialOwnershipSchema = z.discriminatedUnion('ownerType', [
  z.object({ ownerType: z.literal('PERSONAL'), ownerUserId: positiveSafeIntegerSchema }).strict(),
  z
    .object({
      ownerType: z.literal('ORGANIZATION'),
      ownerOrganizationId: positiveSafeIntegerSchema
    })
    .strict()
]);
export type CodexCredentialOwnership = z.infer<typeof codexCredentialOwnershipSchema>;
export const codexCredentialSummarySchema = z
  .object({
    id: boundedIdentifierSchema,
    name: z.string().trim().min(1).max(128),
    type: z.enum(['CODEX_OAUTH', 'CHATGPT_OAUTH', 'XAI_OAUTH']),
    authorization: z.enum(['AUTHORIZED', 'UNAUTHORIZED']).optional(),
    ownership: codexCredentialOwnershipSchema,
    status: z.enum(['ACTIVE', 'DEGRADED', 'REAUTH_REQUIRED']),
    accessTokenExpiresAt: nonnegativeSafeIntegerSchema.nullable(),
    earliestRefreshAt: nonnegativeSafeIntegerSchema.nullable().optional(),
    lastRefreshAt: nonnegativeSafeIntegerSchema.nullable(),
    lastCheckedAt: nonnegativeSafeIntegerSchema.nullable(),
    accountId: z.string().trim().min(1).max(512),
    proxy: codexCredentialProxySummarySchema,
    revision: positiveSafeIntegerSchema
  })
  .strict();
export type CodexCredentialSummary = z.infer<typeof codexCredentialSummarySchema>;
export const codexCredentialDetailsSchema = z
  .object({
    credential: codexCredentialSummarySchema,
    socks5Url: wireUrl.max(2048).nullable(),
    networkProxy: networkProxyReferenceSchema.optional()
  })
  .strict()
  .superRefine((details, context) => {
    if (details.socks5Url === null) {
      if (details.credential.proxy.configured)
        context.addIssue({
          code: 'custom',
          path: ['socks5Url'],
          message: 'configured inline proxy requires a SOCKS5 URL'
        });
      return;
    }
    if (details.networkProxy !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['networkProxy'],
        message: 'a credential cannot use both inline and referenced proxies'
      });
      return;
    }
    let url: URL;
    try {
      url = new URL(details.socks5Url);
    } catch {
      context.addIssue({
        code: 'custom',
        path: ['socks5Url'],
        message: 'valid SOCKS5 proxy URL is required'
      });
      return;
    }
    if (url.protocol !== 'socks5:') {
      context.addIssue({
        code: 'custom',
        path: ['socks5Url'],
        message: 'SOCKS5 proxy is required'
      });
      return;
    }
    const proxy = details.credential.proxy;
    if (
      !proxy.configured ||
      proxy.host !== url.hostname ||
      proxy.port !== Number(url.port || 1080) ||
      proxy.hasUsername !== url.username.length > 0
    )
      context.addIssue({
        code: 'custom',
        path: ['credential', 'proxy'],
        message: 'proxy summary must match the SOCKS5 URL'
      });
  });
export type CodexCredentialDetails = z.infer<typeof codexCredentialDetailsSchema>;
const codexUsageDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
export const codexUsageDailyBucketSchema = z
  .object({
    startDate: codexUsageDateSchema,
    tokens: nonnegativeSafeIntegerSchema
  })
  .strict();
export type CodexUsageDailyBucket = z.infer<typeof codexUsageDailyBucketSchema>;
export const codexUsageProfileSchema = z
  .object({
    lifetimeTokens: nonnegativeSafeIntegerSchema.nullable(),
    currentDayTokens: nonnegativeSafeIntegerSchema.nullable(),
    lastSevenDaysTokens: nonnegativeSafeIntegerSchema.nullable(),
    statsAsOf: codexUsageDateSchema.nullable(),
    dailyUsageBuckets: z.array(codexUsageDailyBucketSchema).max(730)
  })
  .strict()
  .superRefine((profile, context) => {
    const dates = profile.dailyUsageBuckets.map((bucket) => bucket.startDate);
    if (new Set(dates).size !== dates.length)
      context.addIssue({
        code: 'custom',
        path: ['dailyUsageBuckets'],
        message: 'daily usage dates must be unique'
      });
  });
export type CodexUsageProfile = z.infer<typeof codexUsageProfileSchema>;
export const codexCredentialUsageSchema = runnerUsageSchema
  .extend({
    windows: z.array(runnerUsageWindowSchema).max(8),
    profile: codexUsageProfileSchema,
    subscription: z
      .object({
        provider: z.literal('XAI'),
        period: z.enum(['WEEKLY', 'MONTHLY', 'UNKNOWN']),
        startsAt: nonnegativeSafeIntegerSchema.nullable(),
        resetsAt: nonnegativeSafeIntegerSchema.nullable(),
        usedPercentage: z.number().finite().min(0).max(100).nullable(),
        prepaidBalanceCents: nonnegativeSafeIntegerSchema.nullable()
      })
      .strict()
      .optional()
  })
  .superRefine((usage, context) => {
    if (!usage.subscription && usage.windows.length === 0)
      context.addIssue({ code: 'custom', message: 'Usage requires a window or subscription data' });
  });
export type CodexCredentialUsage = z.infer<typeof codexCredentialUsageSchema>;
export const codexLoginAttemptSchema = z
  .object({
    id: boundedIdentifierSchema,
    status: z.enum(['PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED']),
    type: z.enum(['CODEX_OAUTH', 'CHATGPT_OAUTH', 'XAI_OAUTH']).optional(),
    userCode: z.string().trim().min(1).max(128).optional(),
    verificationUri: wireUrl.max(2048).optional(),
    expiresAt: nonnegativeSafeIntegerSchema.optional(),
    pollIntervalMs: positiveSafeIntegerSchema.max(60_000).optional(),
    credentialId: boundedIdentifierSchema.optional(),
    code: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,79}$/u)
      .optional(),
    message: z.string().min(1).max(512).optional()
  })
  .strict()
  .superRefine((attempt, context) => {
    if (
      attempt.status === 'PENDING' &&
      ((attempt.type !== 'CHATGPT_OAUTH' && attempt.userCode === undefined) ||
        attempt.verificationUri === undefined ||
        attempt.expiresAt === undefined ||
        attempt.pollIntervalMs === undefined)
    )
      context.addIssue({ code: 'custom', message: 'pending login attempt is incomplete' });
    if (attempt.status === 'SUCCEEDED' && attempt.credentialId === undefined)
      context.addIssue({ code: 'custom', message: 'successful login attempt needs a credential' });
    if (attempt.status !== 'SUCCEEDED' && attempt.credentialId !== undefined)
      context.addIssue({
        code: 'custom',
        path: ['credentialId'],
        message: 'only a successful login attempt may expose a credential'
      });
  });
export type CodexLoginAttempt = z.infer<typeof codexLoginAttemptSchema>;
const codexModelCandidateSchema = z
  .object({
    upstreamModelId: z.string().trim().min(1).max(256),
    displayName: z.string().trim().min(1).max(256),
    description: z.string().max(4096).optional(),
    contextWindowTokens: positiveSafeIntegerSchema.optional(),
    maxOutputTokens: positiveSafeIntegerSchema.optional(),
    reasoningEfforts: z.array(marAgentReasoningEffortSchema).max(6),
    defaultReasoningEffort: marAgentReasoningEffortSchema.optional(),
    unsupportedReasoningEfforts: z.array(z.string().trim().min(1).max(128)).max(16),
    inputCapabilities: inputCapabilitiesSchema,
    hostedWebSearch: z.boolean(),
    warnings: z.array(z.string().trim().min(1).max(512)).max(32),
    requiredInputs: z.array(z.literal('contextWindowTokens')).max(1)
  })
  .strict()
  .superRefine((model, context) => {
    if (new Set(model.reasoningEfforts).size !== model.reasoningEfforts.length)
      context.addIssue({ code: 'custom', message: 'reasoning efforts must be unique' });
    if (
      model.defaultReasoningEffort !== undefined &&
      model.reasoningEfforts.length > 0 &&
      !model.reasoningEfforts.includes(model.defaultReasoningEffort)
    )
      context.addIssue({
        code: 'custom',
        path: ['defaultReasoningEffort'],
        message: 'default reasoning effort must be exposed when choices are configured'
      });
    if (
      new Set(model.unsupportedReasoningEfforts).size !== model.unsupportedReasoningEfforts.length
    )
      context.addIssue({ code: 'custom', message: 'unsupported reasoning efforts must be unique' });
    if (new Set(model.requiredInputs).size !== model.requiredInputs.length)
      context.addIssue({ code: 'custom', message: 'required inputs must be unique' });
    if (
      model.contextWindowTokens !== undefined &&
      model.maxOutputTokens !== undefined &&
      model.maxOutputTokens >= model.contextWindowTokens
    )
      context.addIssue({ code: 'custom', message: 'output must be smaller than context' });
    if (
      model.requiredInputs.includes('contextWindowTokens') !==
      (model.contextWindowTokens === undefined)
    )
      context.addIssue({
        code: 'custom',
        path: ['requiredInputs'],
        message: 'context window requirement does not match the catalog value'
      });
  });
export const codexModelCatalogSchema = z
  .object({
    catalogHash: z.string().regex(/^[a-f0-9]{64}$/u),
    fetchedAt: nonnegativeSafeIntegerSchema,
    models: z.array(codexModelCandidateSchema).max(256)
  })
  .strict()
  .superRefine((catalog, context) => {
    const ids = catalog.models.map((model) => model.upstreamModelId);
    if (new Set(ids).size !== ids.length)
      context.addIssue({ code: 'custom', path: ['models'], message: 'model IDs must be unique' });
  });
export type CodexModelCatalog = z.infer<typeof codexModelCatalogSchema>;
const codexModelImportItemSchema = z
  .object({
    upstreamModelId: z.string().trim().min(1).max(256),
    name: z.string().trim().min(1).max(128).optional(),
    contextWindowTokens: positiveSafeIntegerSchema.optional(),
    enabled: z.boolean()
  })
  .strict();
export const codexModelImportRequestSchema = z
  .object({
    catalogHash: z.string().regex(/^[a-f0-9]{64}$/u),
    ownership: resourceOwnershipSchema.optional(),
    models: z.array(codexModelImportItemSchema).min(1).max(64)
  })
  .strict()
  .superRefine((request, context) => {
    const ids = request.models.map((model) => model.upstreamModelId);
    if (new Set(ids).size !== ids.length)
      context.addIssue({ code: 'custom', path: ['models'], message: 'model IDs must be unique' });
  });
export type CodexModelImportRequest = z.infer<typeof codexModelImportRequestSchema>;
const codexModelImportResultItemSchema = z
  .object({
    upstreamModelId: z.string().trim().min(1).max(256),
    status: z.enum(['CREATED', 'UPDATED', 'UNCHANGED', 'BLOCKED']),
    modelId: boundedIdentifierSchema.optional(),
    code: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,79}$/u)
      .optional()
  })
  .strict()
  .superRefine((item, context) => {
    if (item.status === 'BLOCKED') {
      if (item.modelId !== undefined)
        context.addIssue({ code: 'custom', path: ['modelId'], message: 'blocked model has no ID' });
      if (item.code === undefined)
        context.addIssue({ code: 'custom', path: ['code'], message: 'blocked model needs a code' });
      return;
    }
    if (item.modelId === undefined)
      context.addIssue({
        code: 'custom',
        path: ['modelId'],
        message: 'imported model needs an ID'
      });
    if (item.code !== undefined)
      context.addIssue({ code: 'custom', path: ['code'], message: 'imported model has no error' });
  });
export const codexModelImportResultSchema = z
  .object({
    items: z.array(codexModelImportResultItemSchema).min(1).max(64)
  })
  .strict();
export type CodexModelImportResult = z.infer<typeof codexModelImportResultSchema>;

export const agentRunStatusSchema = z.enum([
  'RUNNING',
  'CANCELLING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'INTERRUPTED'
]);
export type AgentRunStatus = z.infer<typeof agentRunStatusSchema>;

export const SESSION_TITLE_BATCH_LIMIT = 100;
export const sessionTitlesQuerySchema = z.object({
  workspaceId: z.string().min(1).max(128),
  sessionIds: z.array(z.string().min(1).max(512)).min(1).max(SESSION_TITLE_BATCH_LIMIT)
});
export const sessionTitlesRequestSchema = sessionTitlesQuerySchema
  .extend({
    nodeId: z.string().min(1).max(128)
  })
  .strict();
export const sessionTitlesResultSchema = z.object({
  titles: z
    .array(z.object({ id: z.string().min(1).max(512), title: z.string().min(1) }))
    .max(SESSION_TITLE_BATCH_LIMIT)
});

export const workspaceSessionNavigationQuerySchema = z
  .object({
    sessionIds: z.array(z.string().min(1).max(512)),
    summaryAnchors: z.array(z.string().min(1).max(512)),
    treeAnchor: z.string().min(1).max(512).optional(),
    collaboration: z
      .object({ boardSessionId: z.string().min(1).max(512).optional() })
      .strict()
      .optional(),
    limit: z.number().int().min(1).max(100)
  })
  .strict()
  .refine((query) => query.collaboration === undefined || query.treeAnchor !== undefined);
export type WorkspaceSessionNavigationQuery = z.infer<typeof workspaceSessionNavigationQuerySchema>;

const collaborationSessionIdSchema = z.string().min(1).max(512);
export const sessionCollaborationEdgeSchema = z
  .object({
    ownerSessionId: collaborationSessionIdSchema,
    followerSessionId: collaborationSessionIdSchema
  })
  .strict();
export type SessionCollaborationEdge = z.infer<typeof sessionCollaborationEdgeSchema>;

export const collaborationWhiteboardChangeOperationSchema = z
  .discriminatedUnion('op', [
    z
      .object({
        op: z.enum(['add', 'update']),
        id: z.string().min(1).max(64),
        content: z.string().max(512).nullable(),
        contentTruncated: z.literal(true).optional()
      })
      .strict(),
    z.object({ op: z.literal('del'), id: z.string().min(1).max(64) }).strict(),
    z.object({ op: z.literal('clear') }).strict()
  ])
  .refine((op) => !('content' in op) || op.content !== null || op.contentTruncated === undefined);
export type CollaborationWhiteboardChangeOperation = z.infer<
  typeof collaborationWhiteboardChangeOperationSchema
>;

export const collaborationWhiteboardChangeDetailsSchema = z
  .array(
    z
      .object({
        revision: wireInteger.nonnegative(),
        operations: z.array(collaborationWhiteboardChangeOperationSchema).min(1).max(32),
        omittedOperations: wireInteger.positive().optional()
      })
      .strict()
  )
  .max(10);
export type CollaborationWhiteboardChangeDetails = z.infer<
  typeof collaborationWhiteboardChangeDetailsSchema
>;
export type CollaborationWhiteboardChangeDetail = z.infer<
  typeof collaborationWhiteboardChangeDetailsSchema
>[number];

export const collaborationWhiteboardSchema = z
  .object({
    sessionId: collaborationSessionIdSchema,
    title: z.string(),
    revision: wireInteger.nonnegative(),
    entries: z.array(z.object({ id: z.string(), content: z.string().max(1024) }).strict()).max(32),
    recentChanges: z
      .array(
        z
          .object({
            revision: wireInteger.nonnegative(),
            actorTitle: z.string().optional(),
            at: wireInteger.nonnegative(),
            summary: z.string()
          })
          .strict()
      )
      .max(10)
  })
  .strict();
export type CollaborationWhiteboard = z.infer<typeof collaborationWhiteboardSchema>;

export const recentRunAttentionSchema = z.enum(['APPROVAL', 'USER_INPUT', 'BOTH']);
export type RecentRunAttention = z.infer<typeof recentRunAttentionSchema>;

const recentRunFields = z.object({
  runId: z.string().min(1).max(128),
  nodeId: z.string().min(1).max(128),
  workspaceId: z.string().min(1).max(128),
  workspaceName: z.string().max(128).optional(),
  sessionId: z.string().min(1).max(128),
  sessionTitle: z.string().min(1).max(160),
  sessionGroup: z.enum(['MAIN', 'CHILD']).optional(),
  userMessage: z.string().max(500).optional(),
  runner: runnerNameSchema,
  status: agentRunStatusSchema,
  pendingAttention: recentRunAttentionSchema.optional(),
  interruptionReason: z.literal('USER_STOP').optional(),
  createdAt: wireInteger.nonnegative(),
  startedAt: wireInteger.nonnegative(),
  completedAt: wireInteger.nonnegative().nullable(),
  sortAt: wireInteger.nonnegative(),
  updatedAt: wireInteger.nonnegative(),
  version: wireInteger.nonnegative()
});
// Hosted Runs have no public Workspace or Session identity. Only the Server owns
// their directory titles; the Node sends runtime facts without a cached title.
const workRecentRun = recentRunFields.extend({
  targetType: z.literal('WORKSPACE_SESSION').optional(),
  conversationId: z.never().optional()
});
const hostedRecentRun = recentRunFields.extend({
  targetType: z.literal('CONVERSATION'),
  conversationId: z.string().min(1).max(128),
  runner: z.literal('mar-agent'),
  workspaceId: z.never().optional(),
  workspaceName: z.never().optional(),
  sessionId: z.never().optional(),
  sessionGroup: z.never().optional(),
  pendingAttention: z.never().optional()
});
const recentRunAttentionValid = (
  run: Pick<z.infer<typeof recentRunFields>, 'pendingAttention' | 'status'>
): boolean => run.pendingAttention === undefined || run.status === 'RUNNING';
export const recentRunSchema = z
  .union([workRecentRun, hostedRecentRun])
  .refine(recentRunAttentionValid);
export type RecentRun = z.infer<typeof recentRunSchema>;

const recentRunOwner = { userId: wireInteger.positive() };
export const recentRunProjectionSchema = z
  .union([
    workRecentRun.omit({ workspaceName: true }).extend(recentRunOwner),
    hostedRecentRun.omit({ sessionTitle: true }).extend(recentRunOwner)
  ])
  .refine(recentRunAttentionValid);
export type RecentRunProjection = z.infer<typeof recentRunProjectionSchema>;

export const recentRunProjectionMessageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('UPDATE'), run: recentRunProjectionSchema }),
  z.object({ kind: z.literal('SNAPSHOT'), runs: z.array(recentRunProjectionSchema) })
]);
export type RecentRunProjectionMessage = z.infer<typeof recentRunProjectionMessageSchema>;

/** Process-local Workspace FIFO projection; queue contents never enter SQLite. */
export const workspaceQueueItemSchema = z.object({
  queueItemId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128),
  workspaceId: z.string().min(1).max(128),
  runner: runnerNameSchema,
  clientMessageId: clientMessageIdSchema,
  sessionTitle: z.string().max(160),
  content: z.string().min(1).max(20_000),
  createdAt: wireInteger.nonnegative()
});
export const workspaceQueueSchema = z.object({
  version: wireInteger.nonnegative(),
  paused: z.boolean(),
  items: z.array(workspaceQueueItemSchema)
});
export type WorkspaceQueue = z.infer<typeof workspaceQueueSchema>;

export const runEventSchema = z.object({
  runId: z.string().min(1).max(128),
  sequence: wireInteger.positive(),
  eventType: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/),
  payload: z.unknown().optional(),
  status: agentRunStatusSchema.optional(),
  createdAt: wireInteger.nonnegative().optional(),
  version: wireInteger.nonnegative().optional()
});
export type RunEvent = z.infer<typeof runEventSchema>;

/** One normalized request's reported usage, replaced atomically, never zero-filled. */
export const runPerformanceUsageSchema = z
  .object({
    inputTokens: usageCountSchema.optional(),
    outputTokens: usageCountSchema.optional(),
    cacheReadTokens: usageCountSchema.optional()
  })
  .refine((value) => Object.values(value).some((count) => count !== undefined));

/** Independent latest observations for the active Run, never a history item. */
export const runPerformanceSchema = z
  .object({
    runId: z.string().min(1).max(128),
    lastVisibleResponseAt: nonnegativeSafeIntegerSchema.nullable().optional(),
    latencyMs: wireInteger.nonnegative().optional(),
    tokensPerSecond: z.number().finite().nonnegative().optional(),
    usage: runPerformanceUsageSchema.optional()
  })
  .refine(
    (value) =>
      value.lastVisibleResponseAt !== undefined ||
      value.latencyMs !== undefined ||
      value.tokensPerSecond !== undefined ||
      value.usage !== undefined
  );
export type RunPerformance = z.infer<typeof runPerformanceSchema>;

/**
 * Node-to-Workbench asynchronous notifications.  This is deliberately a
 * small envelope: business payloads remain owned by the Node and Server only
 * authenticates and relays them to an Admin page connection.
 */
export const workbenchEventCategorySchema = z.enum([
  'node',
  'session',
  'conversation',
  'conversation',
  'run',
  'queue',
  'workspace'
]);
export type WorkbenchEventCategory = z.infer<typeof workbenchEventCategorySchema>;

export const workbenchEventSchema = z.object({
  sequence: wireInteger.positive(),
  category: workbenchEventCategorySchema,
  payload: z.unknown().optional()
});
export type WorkbenchEvent = z.infer<typeof workbenchEventSchema>;

export const watchAcceptedSchema = z
  .object({
    accepted: z.literal(true),
    watchId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
    nodeGeneration: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
    expiresAt: wireInteger.positive()
  })
  .strict();
export type WatchAccepted = z.infer<typeof watchAcceptedSchema>;

const watchEventIdentitySchema = z
  .object({
    workbenchConnectionId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
    watchId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
    nodeGeneration: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
    nodeId: z.string().min(1).max(160)
  })
  .strict();
const conversationWatchIdentitySchema = watchEventIdentitySchema.extend({
  templateId: z.string().min(1).max(160)
});

const watchFailedEventSchema = watchEventIdentitySchema
  .extend({
    type: z.literal('watch.failed'),
    watchType: z.enum(['workspace', 'session', 'conversation']),
    workspaceId: z.string().min(1).max(160).optional(),
    sessionId: z.string().min(1).max(512).optional(),
    conversationId: z.string().min(1).max(160).optional(),
    templateId: z.string().min(1).max(160).optional(),
    topic: z.enum(['sessions', 'files', 'changes', 'sessionNavigation']).optional(),
    code: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/),
    message: z.string().min(1).max(1000)
  })
  .superRefine((event, context) => {
    const valid =
      (event.watchType === 'workspace' &&
        event.workspaceId !== undefined &&
        event.sessionId === undefined &&
        event.conversationId === undefined &&
        event.templateId === undefined) ||
      (event.watchType === 'session' &&
        event.workspaceId !== undefined &&
        event.sessionId !== undefined &&
        event.conversationId === undefined &&
        event.templateId === undefined &&
        event.topic === undefined) ||
      (event.watchType === 'conversation' &&
        event.workspaceId === undefined &&
        event.sessionId === undefined &&
        event.conversationId !== undefined &&
        event.templateId !== undefined &&
        event.topic === undefined);
    if (!valid)
      context.addIssue({
        code: 'custom',
        message: 'watch failure identity does not match the watch type'
      });
  });

const previewIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u);
export const watchEventSchema = z.union([
  watchEventIdentitySchema.extend({
    type: z.literal('watch.workspace.snapshot'),
    workspaceId: z.string().min(1).max(160),
    topic: z.enum(['sessions', 'files', 'changes', 'sessionNavigation']),
    revision: wireInteger.nonnegative(),
    snapshotSequence: wireInteger.positive(),
    expiresAt: wireInteger.positive(),
    payload: z.unknown().optional()
  }),
  watchEventIdentitySchema.extend({
    type: z.literal('watch.session.snapshot'),
    workspaceId: z.string().min(1).max(160),
    sessionId: z.string().min(1).max(512),
    historyReset: z.literal(true).optional(),
    revision: wireInteger.nonnegative(),
    snapshotSequence: wireInteger.positive(),
    expiresAt: wireInteger.positive(),
    payload: z.unknown().optional()
  }),
  watchEventIdentitySchema.extend({
    type: z.literal('watch.session.event'),
    workspaceId: z.string().min(1).max(160),
    sessionId: z.string().min(1).max(512),
    expiresAt: wireInteger.positive(),
    event: workbenchEventSchema
  }),
  conversationWatchIdentitySchema.extend({
    type: z.literal('watch.conversation.snapshot'),
    conversationId: z.string().min(1).max(160),
    revision: wireInteger.nonnegative(),
    snapshotSequence: wireInteger.positive(),
    expiresAt: wireInteger.positive(),
    payload: z.unknown().optional()
  }),
  conversationWatchIdentitySchema.extend({
    type: z.literal('watch.conversation.event'),
    conversationId: z.string().min(1).max(160),
    expiresAt: wireInteger.positive(),
    event: workbenchEventSchema
  }),
  watchFailedEventSchema
]);
export type WatchEvent = z.infer<typeof watchEventSchema>;

const capabilityAvailabilityBaseSchema = z.object({
  available: z.boolean(),
  reasonCode: z.string().min(1).max(80).nullable()
});

function refineCapabilityAvailability<T extends z.ZodObject>(schema: T) {
  return schema.superRefine((value, context) => {
    if (value.available && value.reasonCode !== null) {
      context.addIssue({ code: 'custom', message: 'available capability cannot have reasonCode' });
    }
    if (!value.available && value.reasonCode === null) {
      context.addIssue({ code: 'custom', message: 'unavailable capability requires reasonCode' });
    }
  });
}

function capabilitySchemaWith<T extends z.ZodRawShape>(shape: T) {
  return refineCapabilityAvailability(capabilityAvailabilityBaseSchema.extend(shape));
}

export const capabilityAvailabilitySchema = refineCapabilityAvailability(
  capabilityAvailabilityBaseSchema
);
export type CapabilityAvailability = z.infer<typeof capabilityAvailabilitySchema>;

export const runnerCommandDescriptorSchema = z
  .object({
    id: z.string().min(1).max(128),
    runner: runnerNameSchema,
    label: z.string().min(1).max(128),
    stateLabel: z.string().min(1).max(128).optional(),
    description: z.string().max(500),
    /** Commands are entered exactly as the Runner documents them: `/name args`. */
    inputHint: z.string().max(200),
    source: z.enum(['CODEX_APP_SERVER', 'CLAUDE_AGENT_SDK', 'OPENCODE_SERVER', 'MAR_RUNTIME']),
    interaction: z.enum([
      'RUNNER_TEXT',
      'IMMEDIATE_ACTION',
      'DESTRUCTIVE_ACTION',
      'TOGGLE',
      'VALUE'
    ]),
    available: z.boolean(),
    reasonCode: z.string().min(1).max(80).nullable()
  })
  .superRefine((value, context) => {
    if (value.available && value.reasonCode !== null) {
      context.addIssue({ code: 'custom', message: 'available command cannot have reasonCode' });
    }
    if (!value.available && value.reasonCode === null) {
      context.addIssue({ code: 'custom', message: 'unavailable command requires reasonCode' });
    }
  });
export type RunnerCommandDescriptor = z.infer<typeof runnerCommandDescriptorSchema>;

export const runnerCommandStateSchema = z.object({
  commandId: z.string().min(1).max(128),
  active: z.boolean(),
  label: z.string().min(1).max(128),
  detail: z.string().max(500).nullable(),
  closable: z.boolean(),
  closeInput: z.string().min(2).max(20_000).nullable(),
  goal: z
    .object({
      id: z.guid(),
      objective: z.string().min(1).max(20_000),
      revision: wireInteger.positive(),
      status: z.enum(['active', 'completed', 'blocked']),
      turns: wireInteger.nonnegative().optional()
    })
    .optional(),
  /** A Node-declared, fixed continuation for a completed structured result. */
  continuation: z
    .object({
      label: z.string().min(1).max(128),
      prompt: z.string().min(1).max(20_000)
    })
    .nullable()
    .optional()
});
export type RunnerCommandState = z.infer<typeof runnerCommandStateSchema>;

export const runnerProfileSchema = z.object({
  runner: runnerNameSchema,
  models: z.array(
    z.object({
      id: z.string().min(1).max(128),
      label: z.string().min(1).max(128),
      upstreamModelId: z.string().trim().min(1).max(256).optional(),
      supportedEfforts: z.array(z.string().min(1).max(64)).max(32),
      isDefault: z.boolean().optional(),
      defaultEffort: z.string().min(1).max(64).optional(),
      subagentModel: z.boolean().optional(),
      contextGcMode: marAgentContextGcModeSchema.optional()
    })
  ),
  accessOptions: z.array(
    z.object({
      id: z.string().min(1).max(128),
      label: z.string().min(1).max(128),
      description: z.string().max(500)
    })
  ),
  commands: z.array(runnerCommandDescriptorSchema),
  capabilities: z.array(z.string().min(1).max(80)).max(64)
});
export type RunnerProfile = z.infer<typeof runnerProfileSchema>;

/** The last explicitly chosen Composer configuration belongs to one Node Runner. */
export const runnerDefaultConfigurationSchema = z
  .object({
    runner: runnerNameSchema,
    modelId: z.string().trim().min(1).max(128),
    /** Runners without a reasoning-variant dimension persist an empty effort value. */
    effort: z.string().trim().max(64),
    access: z.string().trim().min(1).max(128)
  })
  .strict();
export type RunnerDefaultConfiguration = z.infer<typeof runnerDefaultConfigurationSchema>;

/** A Runner command is selected from a Node-declared profile, never guessed from `/` text. */
export const runnerCommandExecutionSchema = z.object({
  commandId: z.string().min(1).max(128),
  input: z.string().min(2).max(20_000)
});
export type RunnerCommandExecution = z.infer<typeof runnerCommandExecutionSchema>;

export const serverWorkbenchCapabilitiesSchema = z.object({
  workbenchProtocolVersion: z.literal(WORKBENCH_PROTOCOL_VERSION),
  serverVersion: z.string().trim().min(1).max(128).optional(),
  conversationItemVersions: z.array(z.literal(2)).min(1),
  promptCompletionConfigured: z.boolean().optional(),
  promptCompletionEligible: z.boolean().optional(),
  supportsSessionDetailStream: z.boolean(),
  supportsTerminalBrowserRelay: z.boolean(),
  supportsTerminalNodeDataChannel: z.boolean(),
  maxSseSubscriptionsPerUser: z.number().int().positive().max(128),
  maxTerminalBrowserConnectionsPerUser: z.number().int().nonnegative().max(32)
});
export type ServerWorkbenchCapabilities = z.infer<typeof serverWorkbenchCapabilitiesSchema>;

export const nodeWorkbenchCapabilitiesSchema = z.object({
  manifestVersion: z.literal(1),
  revision: wireInteger.nonnegative(),
  observedAt: wireInteger.nonnegative(),
  nodeGeneration: z.string().min(8).max(128).optional(),
  platform: nodePlatformSchema,
  architecture: z.string().min(1).max(128),
  conversation: capabilitySchemaWith({
    itemVersions: z.array(z.literal(2)).min(1),
    supportsSessionCursor: z.boolean(),
    supportsHistoryPaging: z.boolean(),
    supportsItemFinalSnapshots: z.boolean(),
    maxPageSize: z.number().int().positive().max(500)
  }),
  runners: z.array(runnerProfileSchema),
  files: capabilitySchemaWith({
    supportsList: z.boolean(),
    supportsReadRange: z.boolean(),
    supportsSearch: z.boolean(),
    htmlPreview: z.literal(true).optional(),
    maxDirectoryPageSize: z.number().int().positive().max(1000),
    maxReadBytes: wireInteger.positive(),
    maxSearchResults: z.number().int().positive().max(10000)
  }),
  directTransfer: workspaceDirectTransferCapabilitySchema.optional(),
  terminalDirect: terminalDirectCapabilitySchema.optional(),
  browser: browserCapabilitySchema.optional(),
  browserViewportResize: z.literal(true).optional(),
  browserVnc: z.literal(true).optional(),
  browserTabIcons: z.literal(true).optional(),
  browserAgentActivity: z.literal(true).optional(),
  browserForegroundPresence: z.literal(true).optional(),
  browserNativeTouch: z.literal(true).optional(),
  browserContextMenu: z.literal(true).optional(),
  browserFind: z.literal(true).optional(),
  browserElementPick: z.literal(true).optional(),
  browserDownloadManagement: z.literal(true).optional(),
  browserDownloadProgress: z.literal(true).optional(),
  browserTabControls: z.literal(true).optional(),
  browserDownloadWorkspace: z.literal(true).optional(),
  remoteDesktop: remoteDesktopCapabilitySchema.optional(),
  sessionAside: sessionAsideCapabilitySchema.optional(),
  sessionCollaboration: z.literal(true).optional(),
  automationExecution: automationExecutionCapabilitySchema.optional(),
  sessionGroups: z.object({ apiVersion: z.literal(1) }).optional(),
  git: capabilitySchemaWith({
    supportsCurrentChanges: z.boolean(),
    supportsTurnChanges: z.boolean(),
    supportsHistory: z.boolean().optional(),
    maxDiffBytes: wireInteger.positive()
  }),
  terminal: capabilitySchemaWith({
    supportsPty: z.boolean(),
    supportsConPty: z.boolean(),
    supportsReplay: z.boolean(),
    supportsReadonlyAttach: z.boolean(),
    supportsTakeover: z.boolean(),
    maxTerminals: z.number().int().nonnegative().max(64),
    maxReplayBytes: wireInteger.nonnegative(),
    reconnectWindowMs: wireInteger.nonnegative(),
    profiles: z.array(
      z.object({
        id: z.string().min(1).max(128),
        label: z.string().min(1).max(128),
        isDefault: z.boolean()
      })
    )
  })
});
export type NodeWorkbenchCapabilities = z.infer<typeof nodeWorkbenchCapabilitiesSchema>;

export const sessionRuntimeCapabilitySchema = z.enum([
  'history.read',
  'events.live',
  'turn.start',
  'turn.queue',
  'turn.interrupt',
  'run.cancel',
  'approval.respond',
  'user-input.respond',
  'session.rename',
  'session.rewind',
  'session.rewind.running',
  'session.rollback',
  'session.remove',
  'session.pin',
  'session.prompt'
]);
export const sessionRuntimeCapabilitiesSchema = z.object({
  level: z.literal('MANAGED'),
  capabilities: z.array(sessionRuntimeCapabilitySchema),
  reasonCode: z.string().min(1).max(80).nullable()
});
export type SessionRuntimeCapabilities = z.infer<typeof sessionRuntimeCapabilitiesSchema>;

export const sessionActivityStateSchema = z.enum(['RUNNING', 'IDLE']);
export type SessionActivityState = z.infer<typeof sessionActivityStateSchema>;

export const eventCursorSchema = z.object({
  scope: z.enum(['RUN', 'SESSION', 'WORKSPACE_ACTIVITY']),
  streamId: z.string().min(1).max(128),
  cursor: z.string().min(1).max(1024)
});
export type EventCursor = z.infer<typeof eventCursorSchema>;

export const permissionStopSchema = z.object({
  action: z.enum(['ask', 'deny']),
  reason: z
    .string()
    .trim()
    .min(1)
    .refine((value) => [...value].length <= 240),
  source: z.object({
    sessionId: z.string().min(1).max(128),
    executionId: z.string().min(1).max(128),
    callId: z.string().min(1).max(128),
    toolName: z.string().min(1).max(128),
    parentCallId: z.string().min(1).max(128).optional()
  })
});
export type PermissionStop = z.infer<typeof permissionStopSchema>;

export const conversationProcessGroupSchema = z.object({
  id: z.string().min(1).max(128),
  isStart: z.literal(true).optional()
});
const conversationItemBaseSchema = z.object({
  id: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128),
  turnId: z.string().min(1).max(128),
  runId: z.string().min(1).max(128).nullable(),
  parentItemId: z.string().min(1).max(128).nullable(),
  sourceSequence: wireInteger.positive().nullable(),
  revision: wireInteger.nonnegative(),
  status: z.enum([
    'PENDING',
    'IN_PROGRESS',
    'COMPLETED',
    'FAILED',
    'DECLINED',
    'CANCELLED',
    'INTERRUPTED'
  ]),
  startedAt: wireInteger.nonnegative().nullable(),
  completedAt: wireInteger.nonnegative().nullable(),
  segmentId: z.string().min(1).max(256).optional(),
  segmentIndex: wireInteger.nonnegative().optional(),
  processGroup: conversationProcessGroupSchema.optional(),
  permissionStop: permissionStopSchema.optional()
});

export const contextReferenceSchema = z.object({
  type: z.enum(['file', 'directory', 'changes', 'diff', 'turn', 'message', 'terminal_selection']),
  referenceId: z.string().min(1).max(128),
  label: z.string().min(1).max(500),
  path: z.string().min(1).max(4096).optional(),
  startLine: wireInteger.positive().optional(),
  endLine: wireInteger.positive().optional()
});
export type ContextReference = z.infer<typeof contextReferenceSchema>;

export const imageRefSchema = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^(?:file|reader):[^\s]+$/u);

export const conversationImageAttachmentSchema = z
  .object({
    name: z.string().trim().min(1).max(512),
    mime: z.string().regex(/^image\/[A-Za-z0-9][A-Za-z0-9.+-]{0,127}$/u),
    byteSize: wireInteger.nonnegative().optional(),
    runId: z.string().min(1).max(128).optional(),
    imageIndex: wireInteger.nonnegative().optional(),
    imageRef: imageRefSchema.optional()
  })
  .strict()
  .superRefine((attachment, context) => {
    const selectors =
      Number(attachment.imageIndex !== undefined) + Number(attachment.imageRef !== undefined);
    if (selectors > 1 || (attachment.runId === undefined ? selectors !== 0 : selectors !== 1))
      context.addIssue({
        code: 'custom',
        message: 'runId must be paired with exactly one image selector'
      });
  });
export type ConversationImageAttachment = z.infer<typeof conversationImageAttachmentSchema>;

const assistantMessageItemSchema = conversationItemBaseSchema.extend({
  kind: z.literal('assistant_message'),
  payload: z.object({
    text: z.string(),
    format: z.literal('markdown'),
    model: z.string().max(128).nullable(),
    rewindAfter: z.string().min(1).max(256).optional(),
    phase: z.enum(['commentary', 'final_answer']).optional()
  })
});
const userMessageItemSchema = conversationItemBaseSchema.extend({
  kind: z.literal('user_message'),
  payload: z
    .object({
      clientMessageId: clientMessageIdSchema.nullable(),
      text: z.string(),
      contexts: z.array(contextReferenceSchema).max(64).default([]),
      attachments: z.array(conversationImageAttachmentSchema).max(32).optional(),
      // Parallel to attachments; null keeps the original file presentation unbound.
      attachmentFileIndexes: z.array(wireInteger.nonnegative().nullable()).max(32).optional(),
      source: z.literal('SCHEDULED').optional(),
      rewindBefore: z.string().min(1).max(256).optional(),
      delivery: z.enum(['PENDING', 'ACCEPTED', 'STEERED', 'QUEUED_NEXT_TURN', 'REJECTED'])
    })
    .refine(
      ({ attachments, attachmentFileIndexes }) =>
        attachmentFileIndexes === undefined || attachmentFileIndexes.length === attachments?.length,
      { path: ['attachmentFileIndexes'], message: 'Expected one file index per image attachment' }
    )
});
const planItemSchema = conversationItemBaseSchema.extend({
  kind: z.literal('plan'),
  payload: z.object({
    explanation: z.string().nullable(),
    steps: z.array(
      z.object({
        id: z.string().min(1).max(128),
        text: z.string(),
        status: z.enum(['PENDING', 'IN_PROGRESS', 'COMPLETED'])
      })
    )
  })
});
const protocolIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/);
export const conversationApprovalDecisionSchema = z.strictObject({
  conversationId: protocolIdSchema,
  runId: protocolIdSchema,
  approvalId: protocolIdSchema,
  decision: z.enum(['APPROVED', 'REJECTED'])
});
const toolApprovalItemSchema = conversationItemBaseSchema.extend({
  kind: z.literal('approval_request'),
  payload: z.object({
    approvalId: protocolIdSchema,
    approvalStatus: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'WITHDRAWN']),
    expiresAt: z.number().nonnegative().refine(Number.isInteger),
    approval: z.object({
      toolName: z.string(),
      reason: z.string(),
      input: z.unknown().optional(),
      source: z.unknown().optional()
    })
  })
});
const approvalItemSchema = conversationItemBaseSchema.extend({
  kind: z.literal('approval'),
  payload: z.object({
    approvalId: z.string().min(1).max(128),
    category: z.enum(['COMMAND', 'FILE_CHANGE', 'NETWORK', 'TOOL', 'OTHER']),
    reason: z.string().nullable(),
    expiresAt: wireInteger.nonnegative(),
    resolvedDecision: z.string().nullable()
  })
});
const summaryItemSchema = conversationItemBaseSchema.extend({
  kind: z.literal('turn_summary'),
  payload: z.object({
    status: agentRunStatusSchema,
    durationMs: wireInteger.nonnegative().nullable()
  })
});
const reasoningItemSchema = conversationItemBaseSchema.extend({
  kind: z.literal('reasoning'),
  payload: z.object({
    activityMode: z.literal(true).optional(),
    sections: z.array(z.object({ index: wireInteger.nonnegative(), text: z.string() })),
    representation: z.enum(['summary', 'visible_thinking', 'unspecified'])
  })
});
export const subagentOperationSchema = z.enum(['START', 'STATUS', 'CANCEL', 'MESSAGE', 'RESUME']);
export type SubagentOperation = z.infer<typeof subagentOperationSchema>;
/** Public message supplied to this call, not a message from the target agent. */
export const subagentCallDetailSchema = z.object({
  message: z.string().min(1).max(2000),
  messageTruncated: z.literal(true).optional()
});
/** Agent operations describe calls, not the lifecycle of their target Sessions. */
export const agentOperationPresentationSchema = z.object({
  action: z.enum(['START', 'SEND', 'WAIT', 'STOP', 'LIST', 'VIEW']),
  targets: z
    .array(
      z.object({
        agentId: z.string().min(1).max(128),
        sessionId: z.string().min(1).max(128).optional(),
        title: z.string().min(1).max(500).optional(),
        status: z.string().min(1).max(128).optional(),
        message: z.string().min(1).max(800).optional(),
        messageTruncated: z.literal(true).optional()
      })
    )
    .max(100),
  targetsTruncated: z.literal(true).optional(),
  scope: z.string().min(1).max(32).optional(),
  detail: z
    .object({
      title: z.string().min(1).max(500).optional(),
      message: z.string().min(1).max(2000).optional(),
      messageIsGoal: z.literal(true).optional(),
      messageTruncated: z.literal(true).optional(),
      delivery: z.enum(['QUEUE', 'STEER']).optional(),
      wait: z
        .object({
          waitFor: z.enum(['message', 'completion']),
          waitMs: z.number().int().min(0).max(300000),
          mode: z.enum(['any', 'all']).optional()
        })
        .optional(),
      failed: z.literal(true).optional(),
      error: z.string().max(500).optional()
    })
    .optional()
});
export type AgentOperationPresentation = z.infer<typeof agentOperationPresentationSchema>;
/** Public facts from one whiteboard call, not a live board or Session link. */
export const whiteboardOperationPresentationSchema = z.object({
  action: z.enum(['read', 'join', 'leave', 'update']).optional(),
  boardAgentId: z.string().min(1).max(256).optional(),
  boardRevision: wireInteger.nonnegative().optional(),
  entryCount: z.number().int().min(0).max(32).optional(),
  operationCount: z.number().int().min(1).max(128).optional(),
  changed: z.boolean().optional()
});
export type WhiteboardOperationPresentation = z.infer<typeof whiteboardOperationPresentationSchema>;
export const subagentLatestMessageSchema = z.object({
  itemId: z.string().min(1).max(128),
  turnId: z.string().min(1).max(128),
  phase: z.enum(['commentary', 'final_answer']),
  text: z
    .string()
    .refine((value) => [...value].length <= 10_000, 'Must contain at most 10000 characters'),
  timestamp: utcTimestamp,
  truncated: z.boolean().optional()
});
export type SubagentLatestMessage = z.infer<typeof subagentLatestMessageSchema>;
const executionOutputSchema = z
  .array(
    z
      .object({
        channel: z.enum(['STDOUT', 'STDERR', 'COMBINED', 'TEXT']),
        text: z.string().max(10000)
      })
      .strict()
  )
  .max(4)
  .superRefine((blocks, ctx) => {
    const channels = blocks.map((block) => block.channel);
    if (
      new Set(channels).size !== channels.length ||
      (channels.includes('COMBINED') &&
        (channels.includes('STDOUT') || channels.includes('STDERR')))
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Conflicting output channels' });
    }
  });
const executionErrorSchema = z
  .object({ code: z.string().min(1).max(80), message: z.string().max(1000) })
  .strict();
const executionTruncationSchema = z
  .object({
    input: z.boolean().optional(),
    output: z.enum(['HEAD', 'SOURCE']).optional()
  })
  .strict();
export const executionPresentationSchema = z
  .object({
    kind: z.literal('EXECUTION'),
    execution: z
      .object({
        kind: z.enum(['SHELL', 'CODE', 'CONTROL']),
        toolName: z.string().min(1).max(128).optional(),
        action: z.string().max(128).optional(),
        targetId: z.string().max(256).optional(),
        source: z
          .object({
            kind: z.enum(['SHELL', 'CODE']),
            text: z.string().max(10_000),
            cwd: z.string().max(10_000).optional(),
            truncated: z.boolean()
          })
          .strict()
          .optional(),
        output: executionOutputSchema.optional(),
        error: executionErrorSchema.optional(),
        truncation: executionTruncationSchema.optional()
      })
      .strict()
  })
  .strict()
  .refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).length <= 128 * 1024,
    'Execution presentation exceeds 128 KiB'
  );
export type ExecutionPresentation = z.infer<typeof executionPresentationSchema>;

const toolCallPresentationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('READ'),
    paths: z.array(z.string().min(1).max(4096)).max(16).optional(),
    results: z
      .array(
        z.object({
          path: z.string().min(1).max(4096),
          startLine: wireInteger.positive().optional(),
          endLine: wireInteger.positive().optional(),
          empty: z.literal(true).optional(),
          error: z.object({ code: z.string().max(80), message: z.string().max(1000) }).optional(),
          contentRange: z
            .object({
              channel: z.enum(['TEXT', 'STDOUT', 'STDERR', 'COMBINED']),
              start: z.number().int().min(0).max(10_000),
              end: z.number().int().min(0).max(10_000)
            })
            .refine((range) => range.start <= range.end)
            .optional()
        })
      )
      .max(16)
      .optional()
  }),
  z.object({
    kind: z.literal('WEB_SEARCH'),
    detailOnly: z.literal(true).optional(),
    sourcesOnly: z.literal(true).optional(),
    query: z.string().max(500).optional(),
    sourceCount: wireInteger.nonnegative().optional(),
    sources: z
      .array(
        z.object({
          url: z.string().min(1).max(8192),
          title: z.string().max(1000).optional(),
          snippet: z.string().max(2000).optional()
        })
      )
      .max(20)
      .optional()
  }),
  z.object({
    kind: z.literal('WEB_FETCH'),
    detailOnly: z.literal(true).optional(),
    requestUrl: z.string().max(8192).optional(),
    url: z.string().max(8192).optional(),
    title: z.string().max(1000).optional(),
    mode: z.enum(['http', 'browser']).optional(),
    status: z.number().int().min(100).max(599).optional(),
    contentType: z.string().max(256).optional()
  }),
  z.object({
    kind: z.literal('SKILL'),
    // Preserve the full catalog key: cr-<source ID>-<Skill directory>.
    name: z.string().max(196).optional(),
    description: z.string().max(2000).optional(),
    source: z.string().max(4096).optional()
  }),
  z.object({
    kind: z.literal('IMAGE_VIEW'),
    path: z.string().max(4096).optional(),
    resourceId: z.string().max(512).optional(),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']).optional(),
    width: wireInteger.positive().optional(),
    height: wireInteger.positive().optional(),
    sourceWidth: wireInteger.positive().optional(),
    sourceHeight: wireInteger.positive().optional(),
    region: z
      .object({
        x: wireInteger.nonnegative(),
        y: wireInteger.nonnegative(),
        width: wireInteger.positive(),
        height: wireInteger.positive()
      })
      .optional(),
    resize: z
      .object({
        maxWidth: wireInteger.positive().optional(),
        maxHeight: wireInteger.positive().optional()
      })
      .optional()
  }),
  z.object({
    kind: z.literal('TOOL_SEARCH'),
    query: z.string().max(500).optional(),
    tools: z.array(z.string().max(512)).max(20).optional()
  }),
  z.object({
    kind: z.literal('SLEEP'),
    durationMs: z.number().int().min(1).max(1800000).optional(),
    startedAt: utcTimestamp.optional(),
    elapsedMs: wireInteger.nonnegative().optional(),
    wakeReason: z.enum(['elapsed', 'steer', 'subagent_message', 'context_update']).optional()
  }),
  // Runner-owned public details; only the envelope belongs to the common protocol.
  z.object({
    kind: z.literal('EXTENSION'),
    name: z.string().min(1).max(128),
    data: z.record(z.string(), z.unknown())
  })
]);
export const toolPresentationSchema = z.union([
  toolCallPresentationSchema,
  executionPresentationSchema
]);
export type ToolPresentation = z.infer<typeof toolPresentationSchema>;
export const toolOutputSchema = z
  .object({
    blocks: executionOutputSchema,
    truncation: z.enum(['HEAD', 'SOURCE']).optional()
  })
  .strict()
  .refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).length <= 128 * 1024,
    'Tool output exceeds 128 KiB'
  );
export type ToolOutput = z.infer<typeof toolOutputSchema>;

/** Bound public channel tails before serialization, retaining SOURCE when its direction is unknown. */
export function boundToolOutput(
  blocks: ToolOutput['blocks'],
  truncation?: ToolOutput['truncation']
): ToolOutput {
  let clipped = false;
  const bounded: ToolOutput['blocks'] = [];
  for (const { channel, text } of blocks) {
    const existing = bounded.find((block) => block.channel === channel);
    const tail = text.slice(-10_000);
    const joined = (existing?.text ?? '') + tail;
    const value = joined.slice(-10_000).replace(/^[\uDC00-\uDFFF]/u, '');
    clipped ||= tail.length < text.length || value.length < joined.length;
    if (existing) existing.text = value;
    else bounded.push({ channel, text: value });
  }
  const make = (): ToolOutput => ({
    blocks: bounded,
    ...(truncation === 'SOURCE'
      ? { truncation: 'SOURCE' }
      : clipped || truncation === 'HEAD'
        ? { truncation: 'HEAD' }
        : {})
  });
  const size = () => new TextEncoder().encode(JSON.stringify(make())).length;
  for (const block of bounded) {
    if (size() <= 128 * 1024) break;
    clipped = true;
    const original = block.text;
    let low = 0;
    let high = original.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      block.text = original.slice(middle).replace(/^[\uDC00-\uDFFF]/u, '');
      if (size() <= 128 * 1024) high = middle;
      else low = middle + 1;
    }
    block.text = original.slice(low).replace(/^[\uDC00-\uDFFF]/u, '');
  }
  return toolOutputSchema.parse(make());
}

/** Append only true deltas; incompatible channel representations require a real snapshot. */
export function appendToolOutput(
  previous: ToolOutput | undefined,
  incoming: ToolOutput
): ToolOutput {
  const channels = new Map((previous?.blocks ?? []).map(({ channel, text }) => [channel, text]));
  for (const block of incoming.blocks)
    channels.set(block.channel, (channels.get(block.channel) ?? '') + block.text);
  const source = previous?.truncation === 'SOURCE' || incoming.truncation === 'SOURCE';
  return boundToolOutput(
    [...channels].map(([channel, text]) => ({ channel, text })),
    source ? 'SOURCE' : (previous?.truncation ?? incoming.truncation)
  );
}

/** An output delta must not erase independent input clipping facts. */
export function retainExecutionInputTruncation(previous: unknown, incoming: unknown): unknown {
  const before = executionPresentationSchema.safeParse(previous);
  const after = executionPresentationSchema.safeParse(incoming);
  if (
    !before.success ||
    !after.success ||
    before.data.execution.truncation?.input !== true ||
    after.data.execution.truncation?.input !== undefined
  )
    return incoming;
  return {
    ...after.data,
    execution: {
      ...after.data.execution,
      truncation: { ...after.data.execution.truncation, input: true }
    }
  };
}
const toolOutputSnapshotSchema = z
  .object({ text: z.string().max(10000), truncated: z.boolean() })
  .strict();
const readableToolOutputSchema = z.union([toolOutputSchema, toolOutputSnapshotSchema]);
const toolCallItemSchema = conversationItemBaseSchema.extend({
  kind: z.literal('tool_call'),
  // Validate the shared shape without dropping fields from the public Runner projection.
  payload: z.intersection(
    z.object({
      namespace: z.string().min(1).max(128),
      toolName: z.string().min(1).max(128),
      title: z.string().min(1).max(500),
      inputSummary: z.string().max(10000).nullable(),
      outputSummary: z.string().max(10000).nullable(),
      progressLabel: z.string().max(500).nullable(),
      errorCode: z.string().max(80).nullable(),
      errorMessage: z.string().max(1000).optional(),
      truncated: z.boolean().optional(),
      inputTruncated: z.literal(true).optional(),
      outputSummaryTruncated: z.literal(true).optional(),
      output: readableToolOutputSchema.optional(),
      toolCategory: z.enum(['IMAGE_GENERATION']).optional(),
      toolPresentation: toolCallPresentationSchema.optional(),
      agentOperation: agentOperationPresentationSchema.optional(),
      whiteboardOperation: whiteboardOperationPresentationSchema.optional(),
      subagentOperation: subagentOperationSchema.optional(),
      subagentCallDetail: subagentCallDetailSchema.optional(),
      subagentWait: z.boolean().optional(),
      subagentId: z.string().min(1).max(128).nullable().optional(),
      subagentSessionId: z.string().min(1).max(128).optional(),
      subagentModelId: z.string().min(1).max(128).optional(),
      subagentModelName: z.string().min(1).max(128).optional(),
      subagentReasoningEffort: z
        .enum(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
        .optional(),
      subagentLatestMessage: subagentLatestMessageSchema.optional(),
      attachments: z.array(conversationImageAttachmentSchema).max(32).optional()
    }),
    z.record(z.string(), z.unknown())
  )
});
/** Optional display hints for the original command or a control's source text. */
export const commandInputPresentationSchema = z.object({
  language: z.string().min(1).max(32),
  heredocRanges: z
    .array(z.tuple([wireInteger.nonnegative(), wireInteger.max(10_000)]))
    .max(128)
    .refine((ranges) =>
      ranges.every(([start, end], i) => start < end && (i === 0 || start >= ranges[i - 1]![1]))
    )
    .optional()
});
export type CommandInputPresentation = z.infer<typeof commandInputPresentationSchema>;

const commandExecutionItemSchema = conversationItemBaseSchema.extend({
  kind: z.literal('command_execution'),
  payload: z.object({
    activity: z.string().min(1).max(240).nullable().optional(),
    waitActivity: z.string().min(1).max(240).optional(),
    toolName: z.string().min(1).max(128).optional(),
    title: z.string().min(1).max(128).optional(),
    command: z.string().max(10000),
    cwd: z.string().max(4096).nullable(),
    outputPreview: z.string().max(10000).optional(),
    outputSummary: z.string().max(10000).nullable().optional(),
    outputSummaryTruncated: z.literal(true).optional(),
    exitCode: wireInteger.nullable(),
    durationMs: wireInteger.nonnegative().nullable(),
    truncated: z.boolean().optional(),
    output: readableToolOutputSchema.optional(),
    inputPresentation: commandInputPresentationSchema.optional(),
    toolPresentation: executionPresentationSchema.optional()
  })
});
const fileChangeItemSchema = conversationItemBaseSchema.extend({
  kind: z.literal('file_change'),
  payload: z.object({
    changes: z.array(
      z.object({
        path: z.string().min(1).max(4096),
        change: z.enum(['ADDED', 'MODIFIED', 'DELETED', 'RENAMED', 'COPIED', 'TYPE_CHANGED']),
        additions: wireInteger.nonnegative().nullable(),
        deletions: wireInteger.nonnegative().nullable(),
        changeId: z.guid().optional(),
        diff: fileChangeDiffSchema.optional()
      })
    )
  })
});
const userInputRequestItemSchema = conversationItemBaseSchema.extend({
  kind: z.literal('user_input_request'),
  payload: z.object({
    requestId: z.string().min(1).max(128),
    questions: z.array(
      z.object({
        id: z.string().min(1).max(128),
        prompt: z.string().max(5000),
        input: z.enum(['SINGLE_SELECT', 'MULTI_SELECT', 'SHORT_TEXT']),
        options: z.array(
          z.object({
            value: z.string().max(500),
            label: z.string().max(500),
            description: z.string().max(1000).nullable()
          })
        ),
        allowOther: z.boolean(),
        multiSelect: z.boolean().optional()
      })
    )
  })
});
const contextCompactionItemSchema = conversationItemBaseSchema.extend({
  kind: z.literal('context_compaction'),
  payload: z.object({
    phase: z.enum(['STARTED', 'COMPLETED']),
    summary: z.string().max(10000).nullable(),
    trigger: z.enum(['MANUAL', 'AUTOMATIC']).optional(),
    mode: z.enum(['BACKGROUND', 'BLOCKING']).optional(),
    stage: z.enum(['GENERATING', 'READY', 'WAITING']).optional(),
    anchorItemId: z.string().min(1).max(128).optional(),
    retainedContext: z.boolean().optional(),
    code: z.string().min(1).max(80).optional()
  })
});
const warningItemSchema = conversationItemBaseSchema.extend({
  kind: z.literal('warning'),
  payload: z.object({
    code: z.string().min(1).max(80),
    message: z.string().max(5000),
    recoverable: z.boolean()
  })
});
const errorItemSchema = conversationItemBaseSchema.extend({
  kind: z.literal('error'),
  payload: z.object({
    code: z.string().min(1).max(80),
    message: z.string().max(1000),
    httpStatus: z.number().int().min(100).max(599).nullable().optional(),
    recoverable: z.boolean(),
    retryAfterMs: wireInteger.nonnegative().nullable()
  })
});
const unknownItemSchema = conversationItemBaseSchema.extend({
  kind: z.literal('unknown'),
  payload: z.object({ sourceEventType: z.string().min(1).max(128), label: z.string().max(500) })
});

export const conversationItemSchema = z.discriminatedUnion('kind', [
  assistantMessageItemSchema,
  userMessageItemSchema,
  reasoningItemSchema,
  planItemSchema,
  toolCallItemSchema,
  commandExecutionItemSchema,
  fileChangeItemSchema,
  approvalItemSchema,
  toolApprovalItemSchema,
  userInputRequestItemSchema,
  contextCompactionItemSchema,
  warningItemSchema,
  errorItemSchema,
  summaryItemSchema,
  conversationItemBaseSchema
    .extend({ kind: z.literal('fork_boundary'), payload: z.object({}).strict() })
    .strict(),
  unknownItemSchema
]);
export type ConversationItem = z.infer<typeof conversationItemSchema>;

export const conversationTurnSchema = z.object({
  id: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128),
  runId: z.string().min(1).max(128).nullable(),
  userItemId: z.string().min(1).max(128).nullable(),
  status: z.enum([
    'PREPARING',
    'RUNNING',
    'WAITING_INPUT',
    'WAITING_APPROVAL',
    'SUCCEEDED',
    'FAILED',
    'CANCELLED',
    'INTERRUPTED',
    'LOST'
  ]),
  model: z.string().max(128).nullable(),
  effort: z.string().max(64).nullable(),
  access: z.string().max(128).nullable(),
  rewind: z
    .object({
      before: z.string().min(1).max(256).nullable(),
      after: z.string().min(1).max(256)
    })
    .optional(),
  rollbackBoundary: z.string().min(1).max(256).optional(),
  items: z.array(conversationItemSchema),
  startedAt: wireInteger.nonnegative().nullable(),
  completedAt: wireInteger.nonnegative().nullable()
});
export type ConversationTurn = z.infer<typeof conversationTurnSchema>;

const stableStorageKeySchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{7,159}$/);
const contentHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
// A directory segment may end in whitespace. Never normalize it into a sibling.
const conversationRelativePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      !path.startsWith('/') &&
      !path.includes('\\') &&
      !path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..') &&
      !/^[A-Za-z]:/u.test(path),
    'relative path is invalid'
  );
const uniqueProtocolIds = (
  values: readonly string[],
  context: z.RefinementCtx,
  path: (string | number)[]
) => {
  if (new Set(values).size !== values.length)
    context.addIssue({ code: 'custom', path, message: 'identifiers must be unique' });
};

export const conversationTemplateStatusSchema = z.enum(['ACTIVE', 'ARCHIVED', 'DELETED']);
export const conversationTemplateVersionStatusSchema = z.enum([
  'AVAILABLE',
  'DISABLED',
  'CORRUPTED',
  'RETAINED'
]);
export const conversationTemplateNetworkModeSchema = z.enum(['NONE', 'UNRESTRICTED']);
// Resolve on use, not parse: published manifests include the original quota object in their digest.
export const DEFAULT_CONVERSATION_MEMORY_BYTES = 1024 ** 3;
export const conversationTemplateQuotaSchema = z
  .object({
    maxMemoryBytes: z
      .number()
      .int()
      .safe()
      .min(1024 ** 2)
      .optional(),
    maxStorageBytes: wireInteger.positive(),
    maxUploadBytes: wireInteger.positive()
  })
  .strict()
  .superRefine((quota, context) => {
    if (quota.maxUploadBytes > quota.maxStorageBytes)
      context.addIssue({ code: 'custom', message: 'upload quota exceeds storage quota' });
  });

export const conversationTemplateModelReferenceSchema = z
  .object({
    // References the model configuration primary key, not its upstream modelId.
    modelId: protocolIdSchema,
    name: z.string().trim().min(1).max(128)
  })
  .strict();
export type ConversationTemplateModelReference = z.infer<
  typeof conversationTemplateModelReferenceSchema
>;

const conversationTemplateDraftBase = z
  .object({
    templateId: protocolIdSchema,
    nodeId: protocolIdSchema,
    workspaceId: protocolIdSchema,
    revision: wireInteger.positive(),
    name: z.string().trim().min(1).max(128),
    description: z.string().max(2000),
    icon: z.string().trim().min(1).max(128).optional(),
    // Snapshot wire compatibility: new snapshots carry only the optional default reference.
    allowedModels: z.array(conversationTemplateModelReferenceSchema).max(128),
    // Uses the same configuration primary key as allowedModels[].modelId.
    defaultModelId: protocolIdSchema.optional(),
    connectorIds: z.array(protocolIdSchema).max(128),
    networkMode: conversationTemplateNetworkModeSchema,
    quotas: conversationTemplateQuotaSchema,
    updatedAt: wireInteger.nonnegative()
  })
  .strict();
export const conversationTemplateDraftSchema = conversationTemplateDraftBase.superRefine(
  (draft, context) => {
    uniqueProtocolIds(
      draft.allowedModels.map((model) => model.modelId),
      context,
      ['allowedModels']
    );
    uniqueProtocolIds(draft.connectorIds, context, ['connectorIds']);
    if (
      draft.defaultModelId !== undefined &&
      !draft.allowedModels.some((model) => model.modelId === draft.defaultModelId)
    )
      context.addIssue({
        code: 'custom',
        path: ['defaultModelId'],
        message: 'default model must be allowed'
      });
  }
);
export type ConversationTemplateDraft = z.infer<typeof conversationTemplateDraftSchema>;

// The editor supplies an ID, never a model name. The Server resolves the snapshot reference.
export const conversationTemplateEditSchema = conversationTemplateDraftBase
  .omit({ allowedModels: true })
  .superRefine(({ connectorIds }, context) =>
    uniqueProtocolIds(connectorIds, context, ['connectorIds'])
  );

export const conversationTemplateSourceInspectInputSchema = z
  .object({
    mode: z.enum(['VALIDATE', 'DRAFT_TEST']),
    draft: conversationTemplateDraftSchema
  })
  .strict();
export type ConversationTemplateSourceInspectInput = z.infer<
  typeof conversationTemplateSourceInspectInputSchema
>;

// Historical manifests must validate the old selection before discarding it. Only
// the database's unversioned draft column accepts either generation of the DTO.
export const legacyConversationTemplateDraftSchema = conversationTemplateDraftBase
  .omit({ connectorIds: true })
  .extend({ mcpIds: z.array(protocolIdSchema).max(128) })
  .superRefine(({ mcpIds }, context) => uniqueProtocolIds(mcpIds, context, ['mcpIds']))
  .transform(({ mcpIds: _removed, ...draft }) => ({ ...draft, connectorIds: [] as string[] }))
  .pipe(conversationTemplateDraftSchema);
export const persistedConversationTemplateDraftSchema = conversationTemplateDraftSchema.or(
  legacyConversationTemplateDraftSchema
);
export const conversationTemplateConnectorOptionSchema = z
  .object({
    id: protocolIdSchema,
    name: z.string().trim().min(1).max(128),
    sourceId: protocolIdSchema
  })
  .strict();
export type ConversationTemplateConnectorOption = z.infer<
  typeof conversationTemplateConnectorOptionSchema
>;

export const conversationTemplateSourceInspectionSchema = z
  .object({
    valid: z.boolean(),
    code: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,79}$/)
      .nullable(),
    message: z.string().min(1).max(1000),
    checkedAt: wireInteger.nonnegative()
  })
  .strict()
  .superRefine((inspection, context) => {
    if (inspection.valid !== (inspection.code === null))
      context.addIssue({
        code: 'custom',
        path: ['code'],
        message: 'inspection code must match validity'
      });
  });
export type ConversationTemplateSourceInspection = z.infer<
  typeof conversationTemplateSourceInspectionSchema
>;

export const conversationTemplateSummarySchema = z
  .object({
    id: protocolIdSchema,
    nodeId: protocolIdSchema,
    name: z.string().trim().min(1).max(128),
    description: z.string().max(2000),
    icon: z.string().trim().min(1).max(128).optional(),
    status: conversationTemplateStatusSchema,
    currentVersionId: protocolIdSchema.nullable(),
    available: z.boolean(),
    createdAt: wireInteger.nonnegative(),
    updatedAt: wireInteger.nonnegative()
  })
  .strict()
  .superRefine((template, context) => {
    if (template.available && (template.status !== 'ACTIVE' || template.currentVersionId === null))
      context.addIssue({
        code: 'custom',
        path: ['available'],
        message: 'available template requires an active published version'
      });
  });
export type ConversationTemplateSummary = z.infer<typeof conversationTemplateSummarySchema>;

export const conversationTemplateVersionSchema = z
  .object({
    id: protocolIdSchema,
    templateId: protocolIdSchema,
    version: wireInteger.positive(),
    status: conversationTemplateVersionStatusSchema,
    contentHash: contentHashSchema,
    manifestHash: contentHashSchema,
    mcpConfigHash: contentHashSchema,
    fileCount: wireInteger.nonnegative(),
    totalBytes: wireInteger.nonnegative(),
    hostPolicyVersion: wireInteger.positive(),
    publishedByUserId: wireInteger.positive(),
    publishedAt: wireInteger.nonnegative()
  })
  .strict();
export type ConversationTemplateVersion = z.infer<typeof conversationTemplateVersionSchema>;

export const conversationTemplatePublishInputSchema = z
  .object({
    templateId: protocolIdSchema,
    draftRevision: wireInteger.positive(),
    requestId: protocolIdSchema
  })
  .strict();
export type ConversationTemplatePublishInput = z.infer<
  typeof conversationTemplatePublishInputSchema
>;

export const conversationTemplatePublishRequestSchema = z
  .object({
    templateId: protocolIdSchema,
    jobId: protocolIdSchema,
    draft: conversationTemplateDraftSchema,
    requestedByUserId: wireInteger.positive()
  })
  .strict()
  .superRefine((request, context) => {
    if (request.templateId !== request.draft.templateId)
      context.addIssue({
        code: 'custom',
        path: ['templateId'],
        message: 'publish template must match the draft'
      });
  });
export type ConversationTemplatePublishRequest = z.infer<
  typeof conversationTemplatePublishRequestSchema
>;

export const conversationTemplatePublishStatusInputSchema = z
  .object({
    templateId: protocolIdSchema,
    jobId: protocolIdSchema
  })
  .strict();
export type ConversationTemplatePublishStatusInput = z.infer<
  typeof conversationTemplatePublishStatusInputSchema
>;

export const conversationTemplatePublishJobSchema = z
  .object({
    id: protocolIdSchema,
    templateId: protocolIdSchema,
    draftRevision: wireInteger.positive(),
    stage: z.enum([
      'VALIDATING',
      'ENUMERATING',
      'COPYING',
      'SCANNING',
      'MANIFEST',
      'SEALED',
      'REGISTERED'
    ]),
    status: z.enum(['QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED']),
    versionId: protocolIdSchema.optional(),
    errorCode: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,79}$/)
      .nullable(),
    errorSummary: z.string().max(1000).optional(),
    createdAt: wireInteger.nonnegative(),
    updatedAt: wireInteger.nonnegative()
  })
  .strict()
  .superRefine((job, context) => {
    if (
      job.status === 'SUCCEEDED' &&
      (job.stage !== 'REGISTERED' || job.versionId === undefined || job.errorCode !== null)
    )
      context.addIssue({ code: 'custom', message: 'successful publish job is incomplete' });
    if (job.status === 'FAILED' && job.errorCode === null)
      context.addIssue({ code: 'custom', message: 'failed publish job requires an error code' });
    if (job.status !== 'FAILED' && job.errorCode !== null)
      context.addIssue({
        code: 'custom',
        path: ['errorCode'],
        message: 'only failed publish jobs may have an error code'
      });
  });
export type ConversationTemplatePublishJob = z.infer<typeof conversationTemplatePublishJobSchema>;

export const conversationTemplatePublishResultSchema = z
  .object({
    job: conversationTemplatePublishJobSchema,
    version: conversationTemplateVersionSchema.optional()
  })
  .strict()
  .superRefine((result, context) => {
    if (result.job.status === 'SUCCEEDED') {
      if (
        result.version === undefined ||
        result.version.id !== result.job.versionId ||
        result.version.templateId !== result.job.templateId ||
        result.version.status !== 'AVAILABLE'
      )
        context.addIssue({
          code: 'custom',
          path: ['version'],
          message: 'successful publish result requires its registered version'
        });
      return;
    }
    if (result.version !== undefined)
      context.addIssue({
        code: 'custom',
        path: ['version'],
        message: 'unfinished publish result cannot include a version'
      });
  });
export type ConversationTemplatePublishResult = z.infer<
  typeof conversationTemplatePublishResultSchema
>;

export const conversationStatusSchema = z.literal('ACTIVE');
export const conversationActivityStatusSchema = z.enum(['RUNNING', 'CANCELLING', 'IDLE']);
export const conversationActivitySchema = z
  .object({
    status: conversationActivityStatusSchema,
    version: wireInteger.nonnegative(),
    updatedAt: wireInteger.nonnegative()
  })
  .strict();
export type ConversationActivity = z.infer<typeof conversationActivitySchema>;

export const conversationActivityProjectionSchema = z
  .object({
    userId: wireInteger.positive(),
    templateId: protocolIdSchema,
    conversationId: protocolIdSchema,
    activity: conversationActivitySchema
  })
  .strict();
export type ConversationActivityProjection = z.infer<typeof conversationActivityProjectionSchema>;

export const conversationActivityMessageSchema = z
  .object({
    type: z.literal('conversation.activity'),
    nodeId: protocolIdSchema,
    conversationId: protocolIdSchema,
    activity: conversationActivitySchema
  })
  .strict();
export type ConversationActivityMessage = z.infer<typeof conversationActivityMessageSchema>;

const conversationBaseObjectSchema = z
  .object({
    id: protocolIdSchema,
    nodeId: protocolIdSchema,
    sessionId: protocolIdSchema,
    templateId: protocolIdSchema,
    templateName: z.string().trim().min(1).max(128),
    activeVersionId: protocolIdSchema,
    status: conversationStatusSchema,
    modelId: protocolIdSchema,
    createdAt: wireInteger.nonnegative(),
    updatedAt: wireInteger.nonnegative(),
    lastActivityAt: wireInteger.nonnegative()
  })
  .strict();
export const conversationRuntimeSummarySchema = conversationBaseObjectSchema
  .extend({
    activity: conversationActivitySchema.default({
      status: 'IDLE',
      version: 0,
      updatedAt: 0
    })
  })
  .strict();
export type ConversationRuntimeSummary = z.infer<typeof conversationRuntimeSummarySchema>;
const directoryFields = {
  agentCollaboration: z.boolean().optional(),
  title: z.string().trim().min(1).max(160),
  titleSource: z.enum(['DEFAULT', 'AUTO', 'CUSTOM']),
  pinnedAt: wireInteger.nonnegative().nullable(),
  projectId: protocolIdSchema.nullable(),
  directoryVersion: wireInteger.nonnegative()
};
export const conversationSummarySchema = conversationRuntimeSummarySchema.extend(directoryFields);
export type ConversationSummary = z.infer<typeof conversationSummarySchema>;

export const conversationManifestSchema = conversationBaseObjectSchema
  .extend({
    userStorageKey: stableStorageKeySchema,
    conversationStorageKey: stableStorageKeySchema,
    clientRequestId: protocolIdSchema.optional(),
    templateDeleted: z.boolean(),
    quota: z
      .object({
        usedBytes: wireInteger.nonnegative(),
        maxBytes: wireInteger.positive()
      })
      .strict()
  })
  .strict()
  .superRefine((manifest, context) => {
    if (manifest.quota.usedBytes > manifest.quota.maxBytes)
      context.addIssue({ code: 'custom', path: ['quota'], message: 'quota is exceeded' });
  });
export type ConversationManifest = z.infer<typeof conversationManifestSchema>;

// A logical sandbox path is a read target, never a host filename or a mutation key.
export const conversationFilePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      !/[\p{Cc}\\]/u.test(path) &&
      !/^[a-z]:/iu.test(path) &&
      path
        .replace(/^\//u, '')
        .split('/')
        .every((part) => part && part !== '.' && part !== '..')
  );

export const conversationFileProjectionSchema = z
  .object({
    logicalPath: conversationFilePathSchema.optional(),
    sitePath: conversationRelativePathSchema.optional(),
    deleteRevision: protocolIdSchema.optional(),
    id: protocolIdSchema,
    conversationId: protocolIdSchema,
    category: z.enum(['FILE', 'ATTACHMENT', 'UPLOAD', 'OUTPUT']),
    relativePath: conversationRelativePathSchema.refine((path) => path.trim().length > 0),
    displayName: z
      .string()
      .max(512)
      .refine((name) => name.trim().length > 0),
    mimeType: z.string().trim().min(1).max(255),
    size: wireInteger.nonnegative(),
    source: z.enum(['USER', 'AGENT', 'SYSTEM']).optional(),
    turnId: protocolIdSchema.optional(),
    itemId: protocolIdSchema.optional(),
    createdAt: wireInteger.nonnegative(),
    updatedAt: wireInteger.nonnegative()
  })
  .refine((file) =>
    file.logicalPath === undefined ? file.sitePath === undefined : file.deleteRevision === undefined
  );
export type ConversationFileProjection = z.infer<typeof conversationFileProjectionSchema>;

const conversationQueueSourceSchema = z.union([
  z.object({ kind: z.literal('user') }),
  conversationWorkSourceSchema,
  z.object({
    kind: z.literal('webhook'),
    provider: automationWebhookChannelSchema.optional(),
    sha: z
      .string()
      .regex(/^[a-fA-F0-9]{7}$/)
      .optional(),
    number: z.number().int().positive().safe().optional()
  })
]);
export type ConversationQueueSource = z.infer<typeof conversationQueueSourceSchema>;
export const conversationQueueSchema = z.object({
  goal: runnerCommandStateSchema
    .extend({ startedAt: wireInteger.nonnegative().optional() })
    .optional(),
  version: wireInteger.nonnegative(),
  paused: z.boolean(),
  items: z.array(
    z.object({
      queueItemId: protocolIdSchema,
      content: z.string().max(100_000),
      source: conversationQueueSourceSchema.optional(),
      createdAt: wireInteger.nonnegative().optional(),
      failed: z.boolean().optional()
    })
  )
});
export type ConversationQueue = z.infer<typeof conversationQueueSchema>;
export const conversationQueueCommandSchema = z
  .object({
    conversationId: protocolIdSchema,
    command: z.discriminatedUnion('action', [
      z
        .object({
          action: z.literal('edit'),
          queueItemId: protocolIdSchema,
          content: z.string().trim().min(1).max(100_000)
        })
        .strict(),
      z.object({ action: z.literal('delete'), queueItemId: protocolIdSchema }).strict(),
      z.object({ action: z.literal('execute'), queueItemId: protocolIdSchema }).strict(),
      z
        .object({
          action: z.literal('reorder'),
          expectedVersion: wireInteger.nonnegative(),
          queueItemIds: z.array(protocolIdSchema).max(32)
        })
        .strict()
    ])
  })
  .strict();
export type ConversationQueueCommand = z.infer<typeof conversationQueueCommandSchema>['command'];

function makeConversationSnapshot<
  T extends typeof conversationRuntimeSummarySchema | typeof conversationSummarySchema
>(summary: T) {
  return z
    .object({
      nodeAppVersion: z.string().trim().min(1).max(128).optional(),
      conversation: summary,
      browser: browserCapabilitySchema.optional(),
      queue: conversationQueueSchema.optional(),
      template: conversationTemplateSummarySchema,
      run: z
        .object({
          id: protocolIdSchema,
          status: agentRunStatusSchema,
          startedAt: wireInteger.nonnegative().nullable(),
          completedAt: wireInteger.nonnegative().nullable()
        })
        .strict()
        .nullable(),
      turns: z.array(conversationTurnSchema),
      pruned: z.literal(true).optional(),
      historyNextCursor: z.string().min(1).max(2048).nullable(),
      historyVersion: z.string().min(1).max(160).optional(),
      fileListing: z.literal('paged').optional(),
      files: z.array(conversationFileProjectionSchema),
      models: z.array(marAgentNodeModelSummarySchema),
      error: z
        .object({
          code: z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/),
          message: z.string().min(1).max(1000)
        })
        .strict()
        .nullable(),
      snapshotSequence: wireInteger.nonnegative()
    })
    .strict()
    .superRefine((snapshot, context) => {
      uniqueProtocolIds(
        snapshot.models.map((model) => model.id),
        context,
        ['models']
      );
    });
}
export const conversationRuntimeSnapshotSchema = makeConversationSnapshot(
  conversationRuntimeSummarySchema
);
export type ConversationRuntimeSnapshot = z.infer<typeof conversationRuntimeSnapshotSchema>;
export const conversationSnapshotSchema = makeConversationSnapshot(conversationSummarySchema);
export type ConversationSnapshot = z.infer<typeof conversationSnapshotSchema>;

export const conversationCreateInputSchema = z
  .object({
    templateId: protocolIdSchema,
    clientRequestId: protocolIdSchema,
    modelId: protocolIdSchema.optional(),
    fork: z
      .object({
        conversationId: protocolIdSchema,
        turnId: z.string().min(1).max(128),
        itemId: z.string().min(1).max(128)
      })
      .strict()
      .optional()
  })
  .strict();
export type ConversationCreateInput = z.infer<typeof conversationCreateInputSchema>;

export const conversationModelOptionsInputSchema = z
  .object({ templateId: protocolIdSchema })
  .strict();

export const conversationModelOptionsSchema = z
  .object({
    models: z.array(marAgentNodeModelSummarySchema),
    defaultModelId: protocolIdSchema.nullable()
  })
  .strict()
  .superRefine((options, context) => {
    uniqueProtocolIds(
      options.models.map((model) => model.id),
      context,
      ['models']
    );
    if (options.models.length === 0 && options.defaultModelId !== null)
      context.addIssue({ code: 'custom', path: ['defaultModelId'] });
    if (
      options.models.length > 0 &&
      (options.defaultModelId === null ||
        !options.models.some((model) => model.id === options.defaultModelId))
    )
      context.addIssue({ code: 'custom', path: ['defaultModelId'] });
  });
export type ConversationModelOptions = z.infer<typeof conversationModelOptionsSchema>;

export const conversationListInputSchema = z
  .object({
    limit: z.number().int().min(1).max(100).default(20),
    cursor: z.string().min(1).max(2048).optional()
  })
  .strict();
export type ConversationListInput = z.infer<typeof conversationListInputSchema>;

export const conversationSchema = conversationRuntimeSummarySchema
  .pick({
    id: true,
    nodeId: true,
    templateId: true,
    templateName: true,
    createdAt: true,
    lastActivityAt: true,
    updatedAt: true,
    activity: true
  })
  .extend(directoryFields);
export type Conversation = z.infer<typeof conversationSchema>;
const pinTarget = z.object({ nodeId: protocolIdSchema, id: protocolIdSchema }).strict();
const pinPosition = z.enum(['before', 'after']);
export const conversationPinMoveSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('project'),
      source: protocolIdSchema,
      target: protocolIdSchema,
      position: pinPosition
    })
    .strict(),
  z
    .object({
      kind: z.literal('conversation'),
      projectId: directoryFields.projectId,
      source: pinTarget,
      target: pinTarget,
      position: pinPosition
    })
    .strict()
]);
export type ConversationPinMove = z.infer<typeof conversationPinMoveSchema>;

export const conversationProjectSchema = z
  .object({
    id: protocolIdSchema,
    name: z.string().trim().min(1).max(128),
    createdAt: wireInteger.nonnegative(),
    pinnedAt: directoryFields.pinnedAt
  })
  .strict();
export type ConversationProject = z.infer<typeof conversationProjectSchema>;
const nextCursor = z.string().min(1).max(2048).nullable();
export const conversationProjectPageSchema = z
  .object({ items: z.array(conversationProjectSchema).max(100), nextCursor })
  .strict();
export type ConversationProjectPage = z.infer<typeof conversationProjectPageSchema>;
// Relevance belongs to a directory hit, never to a stored conversation or a Watch update.
const conversationDirectoryItemSchema = conversationSchema.extend({
  score: z
    .union([
      z.literal(QUICK_OPEN_SCORE.exact),
      z.literal(QUICK_OPEN_SCORE.prefix),
      z.literal(QUICK_OPEN_SCORE.substring)
    ])
    .optional()
});
export type ConversationDirectoryItem = z.infer<typeof conversationDirectoryItemSchema>;
export const conversationDirectoryPageSchema = z
  .object({
    items: z.array(conversationDirectoryItemSchema).max(100),
    nextCursor,
    projects: z.array(conversationProjectSchema).max(100).optional()
  })
  .strict();
export type ConversationDirectoryPage = z.infer<typeof conversationDirectoryPageSchema>;
export const conversationLocationSchema = z
  .object({
    conversation: conversationSchema,
    project: conversationProjectSchema.nullable()
  })
  .strict();
export type ConversationLocation = z.infer<typeof conversationLocationSchema>;
export const personalAgentTargetSchema = z
  .object({ nodeId: protocolIdSchema, conversationId: protocolIdSchema })
  .strict();
const personalAgentRevisionSchema = z.number().int().nonnegative().safe();
export const personalAgentChangeSchema = z
  .object({
    revision: personalAgentRevisionSchema,
    target: personalAgentTargetSchema.nullable(),
    autoHandle: z.boolean().optional(),
    autoRevision: z.number().int().nonnegative().safe().optional()
  })
  .strict()
  .refine(
    ({ autoHandle, autoRevision }) => (autoHandle === undefined) === (autoRevision === undefined),
    { path: ['autoRevision'] }
  );
export const personalAgentBindingSchema = z
  .object({
    revision: personalAgentRevisionSchema,
    autoHandle: z.boolean().default(false),
    autoRevision: z.number().int().nonnegative().safe().default(0),
    bound: z.boolean(),
    item: conversationSchema.nullable()
  })
  .strict();
export type PersonalAgentChange = z.infer<typeof personalAgentChangeSchema>;
export type PersonalAgentBinding = z.infer<typeof personalAgentBindingSchema>;
export const conversationDirectoryMessageSchema = z
  .object({
    type: z.literal('conversation.directory'),
    nodeId: protocolIdSchema,
    conversationId: protocolIdSchema,
    directoryVersion: directoryFields.directoryVersion,
    item: conversationSchema.nullable()
  })
  .strict();
export const conversationProjectMessageSchema = z
  .object({
    type: z.literal('conversation.project'),
    projectId: protocolIdSchema,
    operation: z.enum(['created', 'updated', 'deleted'])
  })
  .strict();
export const conversationDirectoryAckSchema = z.object({
  conversationId: protocolIdSchema,
  version: wireInteger.positive()
});
const change = conversationDirectoryAckSchema.extend({
  userId: wireInteger.positive(),
  templateId: protocolIdSchema
});
// Shares the ordered outbox and acknowledgement, but never enters the directory projection.
export const memoryReadySchema = change
  .extend({ kind: z.literal('memory'), memory: memorySettlementSchema })
  .strict();
export type MemoryReady = z.infer<typeof memoryReadySchema>;
export const conversationDirectoryChangeSchema = z.discriminatedUnion('kind', [
  change.extend({
    kind: z.literal('created'),
    forkSourceId: protocolIdSchema.optional(),
    clientRequestId: protocolIdSchema,
    createdAt: wireInteger.nonnegative(),
    templateName: conversationBaseObjectSchema.shape.templateName
  }),
  change.extend({ kind: z.literal('title'), title: directoryFields.title, final: z.boolean() }),
  change.extend({ kind: z.literal('activity'), lastActivityAt: wireInteger.nonnegative() }),
  change.extend({
    kind: z.literal('template'),
    previousTemplateId: protocolIdSchema,
    templateName: conversationBaseObjectSchema.shape.templateName
  }),
  change.extend({ kind: z.literal('deleted') })
]);
export type ConversationDirectoryChange = z.infer<typeof conversationDirectoryChangeSchema>;

export const conversationIdInputSchema = z
  .object({
    conversationId: protocolIdSchema
  })
  .strict();
export type ConversationIdInput = z.infer<typeof conversationIdInputSchema>;

export const conversationHistoryInputSchema = conversationIdInputSchema
  .extend({
    limit: z.number().int().min(1).max(100).default(10),
    cursor: z.string().min(1).max(2048).optional()
  })
  .strict();
export type ConversationHistoryInput = z.infer<typeof conversationHistoryInputSchema>;

export const conversationHistoryPageSchema = z
  .object({
    turns: z.array(conversationTurnSchema).max(100),
    nextCursor: z.string().min(1).max(2048).nullable(),
    pruned: z.literal(true).optional()
  })
  .strict();
export type ConversationHistoryPage = z.infer<typeof conversationHistoryPageSchema>;

export const sessionHistoryPruneResultSchema = z
  .object({
    pruned: z.boolean(),
    previousBytes: wireInteger.nonnegative(),
    retainedBytes: wireInteger.nonnegative(),
    removedResourceCount: wireInteger.nonnegative(),
    reason: z.enum(['below_threshold', 'no_eligible_boundary']).optional()
  })
  .strict();
export type SessionHistoryPruneResult = z.infer<typeof sessionHistoryPruneResultSchema>;

export const conversationRollbackInputSchema = conversationIdInputSchema
  .extend({
    turnId: z.string().min(1).max(128),
    itemId: z.string().min(1).max(128).optional(),
    boundary: z.string().min(1).max(256).nullable()
  })
  .strict();
export type ConversationRollbackInput = z.infer<typeof conversationRollbackInputSchema>;

export const imageResizeOptionsSchema = z
  .object({
    maxWidth: z.number().int().min(1).max(4096),
    maxHeight: z.number().int().min(1).max(4096)
  })
  .strict();
export const imagePreviewOptionsSchema = z.union([
  imageResizeOptionsSchema,
  z.object({ originalGif: z.literal(true) }).strict()
]);
export type ImageResizeOptions = z.infer<typeof imageResizeOptionsSchema>;
export type ImagePreviewOptions = z.infer<typeof imagePreviewOptionsSchema>;
export const runImageReadInputSchema = z.union([
  z
    .object({
      runId: protocolIdSchema,
      imageIndex: wireInteger.nonnegative(),
      preview: imagePreviewOptionsSchema.optional()
    })
    .strict(),
  z
    .object({
      runId: protocolIdSchema,
      imageRef: imageRefSchema,
      preview: imagePreviewOptionsSchema.optional()
    })
    .strict()
]);
export type RunImageReadInput = z.infer<typeof runImageReadInputSchema>;

const modelResourceInputSchema = z.object({
  sessionId: protocolIdSchema,
  resourceId: z.string().regex(/^[a-f0-9]{64}$/u),
  expiresAt: z.number().int().positive().safe(),
  signature: z.string().regex(/^[A-Za-z0-9_-]{43}$/u)
});
export const modelResourceReadInputSchema = z.union([
  modelResourceInputSchema.extend({ workspaceId: protocolIdSchema }).strict(),
  modelResourceInputSchema.extend({ conversationId: protocolIdSchema }).strict()
]);
export type ModelResourceReadInput = z.infer<typeof modelResourceReadInputSchema>;

export const conversationImageReadInputSchema = conversationIdInputSchema
  .extend({
    runId: protocolIdSchema,
    imageRef: imageRefSchema,
    preview: imagePreviewOptionsSchema.optional()
  })
  .strict();
export type ConversationImageReadInput = z.infer<typeof conversationImageReadInputSchema>;

export const conversationDeleteResultSchema = z
  .object({
    deletedConversationId: protocolIdSchema
  })
  .strict();
export type ConversationDeleteResult = z.infer<typeof conversationDeleteResultSchema>;

export const conversationMessageInputSchema = z
  .object({
    goal: z.enum(['begin', 'start', 'clear']).optional(),
    miniAppPalette: miniAppPaletteSchema.optional(),
    conversationId: protocolIdSchema,
    clientMessageId: protocolIdSchema,
    prompt: z.string().max(100_000),
    attachmentIds: z.array(protocolIdSchema).max(32).default([]),
    modelId: protocolIdSchema.optional(),
    reasoningEffort: marAgentReasoningEffortSchema.optional(),
    deliveryIntent: z.literal('REPLACE_CURRENT').optional()
  })
  .strict()
  .superRefine((input, context) => {
    if (input.prompt.trim().length === 0 && input.attachmentIds.length === 0)
      context.addIssue({ code: 'custom', message: 'message requires text or attachments' });
    if (
      input.goal &&
      (input.deliveryIntent ||
        (input.goal === 'start'
          ? !input.prompt.trim() || input.prompt.trim().length > 20_000
          : input.attachmentIds.length > 0))
    )
      context.addIssue({ code: 'custom', message: 'Invalid conversation Goal input' });
    uniqueProtocolIds(input.attachmentIds, context, ['attachmentIds']);
  });
export type ConversationMessageInput = z.infer<typeof conversationMessageInputSchema>;

export const conversationConfigUpdateInputSchema = z
  .object({
    conversationId: protocolIdSchema,
    modelId: protocolIdSchema
  })
  .strict();
export type ConversationConfigUpdateInput = z.infer<typeof conversationConfigUpdateInputSchema>;

export const conversationTemplateSwitchInputSchema = z
  .object({
    conversationId: protocolIdSchema,
    templateId: protocolIdSchema,
    expectedTemplateId: protocolIdSchema
  })
  .strict();
export type ConversationTemplateSwitchInput = z.infer<typeof conversationTemplateSwitchInputSchema>;

export const conversationRuntimeTemplateSwitchResultSchema = z
  .strictObject({
    conversation: conversationRuntimeSummarySchema,
    template: conversationTemplateSummarySchema,
    models: z.array(marAgentNodeModelSummarySchema)
  })
  .superRefine(({ conversation, template }, context) => {
    if (
      conversation.templateId !== template.id ||
      conversation.nodeId !== template.nodeId ||
      conversation.activeVersionId !== template.currentVersionId
    )
      context.addIssue({ code: 'custom', message: 'Inconsistent conversation template binding' });
  });
export type ConversationRuntimeTemplateSwitchResult = z.infer<
  typeof conversationRuntimeTemplateSwitchResultSchema
>;
export const conversationTemplateSwitchResultSchema =
  conversationRuntimeTemplateSwitchResultSchema.safeExtend({
    conversation: conversationSummarySchema
  });
export type ConversationTemplateSwitchResult = z.infer<
  typeof conversationTemplateSwitchResultSchema
>;

export const conversationMetadataUpdateInputSchema = z
  .object({
    conversationId: protocolIdSchema,
    title: z.string().trim().min(1).max(160).optional(),
    pinned: z.boolean().optional(),
    agentCollaboration: z.boolean().optional(),
    projectId: directoryFields.projectId.optional()
  })
  .strict()
  .superRefine((input, context) => {
    if (
      input.title === undefined &&
      input.pinned === undefined &&
      input.projectId === undefined &&
      input.agentCollaboration === undefined
    )
      context.addIssue({ code: 'custom', message: 'metadata update requires a change' });
  });
export type ConversationMetadataUpdateInput = z.infer<typeof conversationMetadataUpdateInputSchema>;

export const conversationWatchInputSchema = z
  .object({
    conversationId: protocolIdSchema,
    mode: z.enum(['initial', 'renew']),
    workbenchConnectionId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
    watchId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/)
  })
  .strict();
export type ConversationWatchInput = z.infer<typeof conversationWatchInputSchema>;

export const conversationUnwatchInputSchema = z
  .object({
    conversationId: protocolIdSchema,
    workbenchConnectionId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
    watchId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/)
  })
  .strict();
export type ConversationUnwatchInput = z.infer<typeof conversationUnwatchInputSchema>;

const htmlPreviewPath = conversationRelativePathSchema.refine((path) => !/[\p{Cc}:]/u.test(path));
const previewRange = {
  path: htmlPreviewPath,
  offset: wireInteger.nonnegative(),
  limit: z
    .number()
    .int()
    .positive()
    .max(512 * 1024)
};
// A document owns its dependency set, independently of a Workbench subscription.
const preview = { previewId: previewIdSchema, close: z.literal(true).optional() };
export const conversationPreviewSchema = z.object({
  ...preview,
  conversationId: conversationUnwatchInputSchema.shape.conversationId
});
export const workspacePreviewSchema = z.object({
  ...preview,
  workspaceId: z.string().min(1).max(160)
});
export const conversationPreviewReadSchema = conversationPreviewSchema
  .omit({ close: true })
  .extend(previewRange);
export const workspacePreviewReadSchema = workspacePreviewSchema
  .omit({ close: true })
  .extend(previewRange);

const conversationUploadFileSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .refine(
        (name) =>
          name !== '.' &&
          name !== '..' &&
          !name.includes('/') &&
          !name.includes('\\') &&
          !name.includes('\0'),
        'upload name is invalid'
      ),
    size: wireInteger.nonnegative(),
    mimeType: z.string().trim().min(1).max(255)
  })
  .strict();

export const conversationFilePageSize = 100;
export const conversationFilesInputSchema = z
  .object({
    conversationId: protocolIdSchema,
    path: z.union([z.literal(''), conversationRelativePathSchema]).optional(),
    cursor: z.string().min(1).max(160).optional(),
    view: z.enum(['directory', 'branch', 'search']).optional(),
    query: z.string().trim().min(1).max(256).optional(),
    refresh: z.boolean().optional()
  })
  .refine(
    (q) =>
      (q.view === 'search'
        ? q.query !== undefined && !q.cursor && !q.refresh && q.path === undefined
        : q.query === undefined) &&
      (!q.refresh || (!q.cursor && !q.path && (!q.view || q.view === 'directory'))) &&
      (q.view !== 'branch' || !!q.path)
  );
export type ConversationFilesInput = z.infer<typeof conversationFilesInputSchema>;
export const conversationFilesSchema = z
  .object({
    files: z.array(conversationFileProjectionSchema).max(conversationFilePageSize),
    matches: z
      .object({
        entries: z
          .array(
            z.object({
              path: conversationRelativePathSchema.refine((path) => path.length <= 4090),
              name: z.string().min(1).max(512),
              kind: z.enum(['FILE', 'DIRECTORY'])
            })
          )
          .max(10),
        truncated: z.boolean()
      })
      .optional(),
    directories: z.array(conversationRelativePathSchema).max(conversationFilePageSize).optional(),
    directoryRevision: protocolIdSchema.optional(),
    nextCursor: z.string().min(1).max(160).optional()
  })
  .refine(
    (page) => page.files.length + (page.directories?.length ?? 0) <= conversationFilePageSize
  );
export type ConversationFiles = z.infer<typeof conversationFilesSchema>;

export const conversationFileTargetInputSchema = conversationIdInputSchema
  .extend({ fileId: protocolIdSchema })
  .strict();

const conversationFilePathInputSchema = conversationIdInputSchema
  .extend({ path: conversationFilePathSchema })
  .strict();
export const conversationFileSourceSchema = z.union([
  conversationFileTargetInputSchema,
  conversationFilePathInputSchema
]);
export type ConversationFileSource = z.infer<typeof conversationFileSourceSchema>;

const fileReadOptions = {
  preview: imagePreviewOptionsSchema.optional(),
  offset: wireInteger.nonnegative().optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(512 * 1024)
    .optional()
};
export const conversationFileReadInputSchema = z.union([
  conversationFileTargetInputSchema.extend(fileReadOptions),
  conversationFilePathInputSchema.extend(fileReadOptions)
]);
export type ConversationFileReadInput = z.infer<typeof conversationFileReadInputSchema>;

const fileStreamOptions = {
  range: z
    .object({ offset: wireInteger.nonnegative(), length: wireInteger.nonnegative() })
    .strict()
    .optional()
};
export const conversationFileStreamInputSchema = z.union([
  conversationFileTargetInputSchema.extend(fileStreamOptions),
  conversationFilePathInputSchema.extend(fileStreamOptions)
]);
export type ConversationFileStreamInput = z.infer<typeof conversationFileStreamInputSchema>;

const conversationDirectoryPathSchema = conversationRelativePathSchema.refine(
  (path) => !path.includes('\0') && path.split('/', 1)[0] !== 'AGENTS.md'
);
export const conversationDirectoryDeleteInputSchema = z.object({
  conversationId: protocolIdSchema,
  path: conversationDirectoryPathSchema,
  expectedRevision: protocolIdSchema
});
export const conversationDirectoryDeleteResultSchema = z.object({
  deletedPath: conversationDirectoryPathSchema
});

export const conversationFileDeleteInputSchema = conversationFileTargetInputSchema.extend({
  expectedRevision: protocolIdSchema
});
export type ConversationFileDeleteInput = z.infer<typeof conversationFileDeleteInputSchema>;

export const conversationFileDeleteResultSchema = z
  .object({
    deletedFileId: protocolIdSchema,
    files: z.array(conversationFileProjectionSchema)
  })
  .strict()
  .superRefine((result, context) => {
    uniqueProtocolIds(
      result.files.map((file) => file.id),
      context,
      ['files']
    );
    if (result.files.some((file) => file.id === result.deletedFileId))
      context.addIssue({
        code: 'custom',
        path: ['files'],
        message: 'deleted file cannot remain projected'
      });
  });
export type ConversationFileDeleteResult = z.infer<typeof conversationFileDeleteResultSchema>;

export const conversationFileReadResultSchema = z
  .object({
    file: conversationFileProjectionSchema,
    bytes: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength <= 512 * 1024),
    offset: wireInteger.nonnegative(),
    nextOffset: wireInteger.nonnegative().nullable(),
    eof: z.boolean()
  })
  .strict()
  .superRefine((result, context) => {
    if (result.nextOffset !== null && result.nextOffset <= result.offset)
      context.addIssue({
        code: 'custom',
        path: ['nextOffset'],
        message: 'next offset must advance'
      });
  });
export type ConversationFileReadResult = z.infer<typeof conversationFileReadResultSchema>;

const conversationUploadPurpose = z.enum(['MESSAGE_ATTACHMENT', 'CONVERSATION_FILE']);
export type ConversationUploadPurpose = z.infer<typeof conversationUploadPurpose>;

export const conversationUploadPreflightInputSchema = conversationIdInputSchema
  .extend({
    purpose: conversationUploadPurpose.optional(),
    files: z.array(conversationUploadFileSchema).min(1).max(32)
  })
  .strict();
export type ConversationUploadPreflightInput = z.infer<
  typeof conversationUploadPreflightInputSchema
>;

export const conversationUploadPreflightResultSchema = z
  .object({
    files: z.array(
      z
        .object({
          name: conversationUploadFileSchema.shape.name,
          status: z.enum(['READY', 'INVALID_NAME', 'TOO_LARGE', 'QUOTA_EXCEEDED', 'CONFLICT'])
        })
        .strict()
    )
  })
  .strict();
export type ConversationUploadPreflightResult = z.infer<
  typeof conversationUploadPreflightResultSchema
>;

export const conversationUploadCreateInputSchema = conversationUploadFileSchema
  .extend({
    purpose: conversationUploadPurpose.optional(),
    conversationId: protocolIdSchema,
    clientRequestId: protocolIdSchema
  })
  .strict();
export type ConversationUploadCreateInput = z.infer<typeof conversationUploadCreateInputSchema>;

export const conversationUploadControlInputSchema = conversationIdInputSchema
  .extend({
    uploadId: protocolIdSchema
  })
  .strict();
export type ConversationUploadControlInput = z.infer<typeof conversationUploadControlInputSchema>;

export const conversationUploadSchema = z
  .object({
    uploadId: protocolIdSchema,
    conversationId: protocolIdSchema,
    name: conversationUploadFileSchema.shape.name,
    mimeType: conversationUploadFileSchema.shape.mimeType,
    receivedBytes: wireInteger.nonnegative(),
    size: wireInteger.nonnegative(),
    status: z.enum(['UPLOADING', 'COMPLETED', 'CANCELLED']),
    file: conversationFileProjectionSchema.optional()
  })
  .strict()
  .superRefine((upload, context) => {
    if (upload.receivedBytes > upload.size)
      context.addIssue({
        code: 'custom',
        path: ['receivedBytes'],
        message: 'received bytes exceed upload size'
      });
    if (upload.status === 'COMPLETED' && upload.file === undefined)
      context.addIssue({
        code: 'custom',
        path: ['file'],
        message: 'completed upload requires a file'
      });
    if (upload.status !== 'COMPLETED' && upload.file !== undefined)
      context.addIssue({
        code: 'custom',
        path: ['file'],
        message: 'unfinished upload cannot include a file'
      });
  });
export type ConversationUpload = z.infer<typeof conversationUploadSchema>;

export const conversationSegmentSchema = z.object({
  id: z.string().min(1).max(256),
  sessionId: z.string().min(1).max(128),
  turnId: z.string().min(1).max(128),
  runId: z.string().min(1).max(128).nullable(),
  index: wireInteger.nonnegative(),
  status: conversationTurnSchema.shape.status,
  rewind: conversationTurnSchema.shape.rewind,
  rollbackBoundary: conversationTurnSchema.shape.rollbackBoundary,
  items: z.array(conversationItemSchema),
  startedAt: wireInteger.nonnegative().nullable(),
  completedAt: wireInteger.nonnegative().nullable()
});
export type ConversationSegment = z.infer<typeof conversationSegmentSchema>;

export const conversationSegmentPageSchema = z.object({
  pruned: z.literal(true).optional(),
  unit: z.literal('SEGMENT'),
  segments: z.array(conversationSegmentSchema),
  nextCursor: z.string().max(4096).nullable(),
  snapshotSequence: wireInteger.nonnegative(),
  source: z.enum(['official', 'native', 'runtime']),
  readAt: wireInteger.nonnegative(),
  latestVisibleAt: wireInteger.nonnegative(),
  deferredOlderHistory: z.boolean().optional()
});
export type ConversationSegmentPage = z.infer<typeof conversationSegmentPageSchema>;

const sessionHistoryCursorSchema = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[A-Za-z0-9_-]+$/);
const sessionHistoryWorkspaceSchema = z.object({ workspaceId: z.string().min(1).max(128) });
const sessionHistorySearchInputBase = sessionHistoryWorkspaceSchema.extend({
  query: z.string().trim().min(1).max(256),
  cursor: sessionHistoryCursorSchema.optional(),
  scan: z
    .object({
      id: z.string().regex(/^(?:[0-9a-f]{32}|[0-9a-f]{64})$/),
      offset: wireInteger.nonnegative().optional(),
      cancel: z.literal(true).optional()
    })
    .refine(({ offset, cancel }) => !cancel || offset === undefined)
    .optional()
});
export const sessionHistorySearchInputSchema = sessionHistorySearchInputBase.refine(
  (input) => input.cursor === undefined || input.scan === undefined
);
export const scopedSessionHistorySearchInputSchema = sessionHistorySearchInputBase.extend({
  cursor: z.never().optional(),
  sessionId: conversationSegmentSchema.shape.sessionId,
  scan: sessionHistorySearchInputBase.shape.scan.unwrap()
});
const sessionHistoryAnchorSchema = z.object({
  segmentId: conversationSegmentSchema.shape.id,
  itemId: z.string().min(1).max(128)
});
const sessionHistoryMessageRefSchema = sessionHistoryCursorSchema.max(2048);
const sessionHistorySearchMatchSchema = z.object({
  sessionId: conversationSegmentSchema.shape.sessionId,
  title: z.string().max(256),
  timestamp: conversationSegmentSchema.shape.startedAt,
  snippet: z.object({
    before: z.string().max(81),
    match: z.string().min(1).max(256),
    after: z.string().max(81)
  })
});
export const sessionHistorySearchHitSchema = z.union([
  sessionHistorySearchMatchSchema.extend({
    messageRef: sessionHistoryMessageRefSchema,
    segmentId: z.never().optional(),
    itemId: z.never().optional()
  }),
  sessionHistorySearchMatchSchema.extend({
    ...sessionHistoryAnchorSchema.shape,
    messageRef: z.never().optional()
  })
]);
export type SessionHistorySearchHit = z.infer<typeof sessionHistorySearchHitSchema>;

export function historySearchHitKey(hit: SessionHistorySearchHit): string {
  return hit.messageRef !== undefined
    ? `${hit.sessionId}\0${hit.messageRef}`
    : `${hit.sessionId}\0${hit.segmentId}\0${hit.itemId}`;
}

/** Shared by Node's window selection and Web's cross-window merge. */
export function newestHistoryHitFirst(
  a: SessionHistorySearchHit,
  b: SessionHistorySearchHit
): number {
  const timeOrder = (b.timestamp ?? -1) - (a.timestamp ?? -1);
  if (timeOrder !== 0) return timeOrder;
  const left = historySearchHitKey(a);
  const right = historySearchHitKey(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

export const SESSION_HISTORY_SCAN_BATCH_SIZE = 100;
// A newer Server/Web must still accept batches from Nodes that predate fixed windows.
const LEGACY_SESSION_HISTORY_SCAN_BATCH_SIZE = 200;
const sessionHistorySearchPageBase = z.object({
  matches: z.array(sessionHistorySearchHitSchema).max(LEGACY_SESSION_HISTORY_SCAN_BATCH_SIZE),
  nextCursor: sessionHistoryCursorSchema.nullable(),
  partial: z.boolean(),
  scan: z
    .object({
      offset: wireInteger.nonnegative(),
      done: z.boolean(),
      truncated: z.literal(true).optional()
    })
    .optional()
});
export const sessionHistorySearchPageSchema = sessionHistorySearchPageBase.refine(
  ({ matches, nextCursor, scan }) =>
    scan === undefined ? matches.length <= 20 : nextCursor === null
);
export const marctlHistorySearchInputSchema = sessionHistorySearchInputBase.extend({
  view: z.literal('marctl'),
  sessionId: conversationSegmentSchema.shape.sessionId.optional(),
  cursor: z.never().optional(),
  scan: sessionHistorySearchInputBase.shape.scan.unwrap()
});
export const marctlHistorySearchPageSchema = sessionHistorySearchPageBase.extend({
  view: z.literal('marctl'),
  scan: sessionHistorySearchPageBase.shape.scan.unwrap(),
  nextCursor: z.null()
});
export const marctlHistoryQuerySchema =
  sessionHistorySearchInputBase.shape.query.regex(/^[^\r\n]+$/u);
export const marctlHistoryWindowSchema = z.object({
  view: z.literal('marctl'),
  anchor: sessionHistoryAnchorSchema,
  queryMatched: z.boolean().optional(),
  messages: z
    .array(
      sessionHistoryAnchorSchema.extend({
        kind: z.enum(['user_message', 'assistant_message']),
        text: z.string().max(4000),
        truncated: z.boolean()
      })
    )
    .max(7)
});
export type SessionHistorySearchPage = z.infer<typeof sessionHistorySearchPageSchema>;

export const sessionHistoryWindowInputSchema = sessionHistoryWorkspaceSchema
  .extend({
    sessionId: conversationSegmentSchema.shape.sessionId,
    segmentId: conversationSegmentSchema.shape.id.optional(),
    itemId: sessionHistoryAnchorSchema.shape.itemId.optional(),
    messageRef: sessionHistoryMessageRefSchema.optional(),
    cursor: sessionHistoryCursorSchema.optional()
  })
  .refine(({ segmentId, itemId, messageRef, cursor }) =>
    cursor !== undefined || messageRef !== undefined
      ? segmentId === undefined &&
        itemId === undefined &&
        (cursor === undefined || messageRef === undefined)
      : segmentId !== undefined && itemId !== undefined
  );
export type SessionHistoryWindowInput = z.infer<typeof sessionHistoryWindowInputSchema>;
export const sessionHistoryWindowSchema = z.object({
  segments: z.array(conversationSegmentSchema).max(13),
  anchor: sessionHistoryAnchorSchema.optional(),
  beforeCursor: sessionHistoryCursorSchema.nullable(),
  afterCursor: sessionHistoryCursorSchema.nullable()
});
export type SessionHistoryWindow = z.infer<typeof sessionHistoryWindowSchema>;

export const conversationItemDeltaSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('assistant_text_append'),
    itemId: z.string().min(1).max(128),
    itemRevision: wireInteger.nonnegative(),
    text: z.string()
  }),
  z.object({
    kind: z.literal('plan_replace'),
    itemId: z.string().min(1).max(128),
    itemRevision: wireInteger.nonnegative(),
    steps: z.array(
      z.object({
        id: z.string(),
        text: z.string(),
        status: z.enum(['PENDING', 'IN_PROGRESS', 'COMPLETED'])
      })
    )
  }),
  z.object({
    kind: z.literal('tool_progress_replace'),
    itemId: z.string().min(1).max(128),
    itemRevision: wireInteger.nonnegative(),
    label: z.string().max(500)
  })
]);
export type ConversationItemDelta = z.infer<typeof conversationItemDeltaSchema>;

export const terminalDataFrameSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('attach'),
    terminalId: z.string().min(1).max(128),
    afterSequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
  }),
  z.object({
    type: z.literal('resize'),
    terminalId: z.string().min(1).max(128),
    rows: z.number().int().positive().max(1000),
    cols: z.number().int().positive().max(1000)
  }),
  z.object({
    type: z.literal('input'),
    terminalId: z.string().min(1).max(128),
    data: z.instanceof(Uint8Array).refine((bytes) => bytes.length > 0 && bytes.length <= 65536)
  }),
  z.object({
    type: z.literal('eof'),
    terminalId: z.string().min(1).max(128)
  }),
  z.object({
    type: z.literal('output'),
    terminalId: z.string().min(1).max(128),
    sequence: wireInteger.positive(),
    stream: z.literal('stderr').optional(),
    data: z.instanceof(Uint8Array).refine((bytes) => bytes.length > 0 && bytes.length <= 65536)
  }),
  z.object({ type: z.literal('close'), terminalId: z.string().min(1).max(128) }),
  z.object({
    type: z.literal('exit'),
    terminalId: z.string().min(1).max(128),
    exitCode: wireInteger.nullable()
  }),
  z.object({
    type: z.literal('error'),
    terminalId: z.string().min(1).max(128),
    code: z.string().min(1).max(80)
  })
]);
export type TerminalDataFrame = z.infer<typeof terminalDataFrameSchema>;

export const terminalAttachTicketSchema = z
  .object({
    ticket: z.string().min(32).max(512),
    nodeId: z.string().min(1).max(128),
    terminalId: z.string().min(1).max(128),
    userSessionFingerprint: z.string().min(1).max(128),
    issuedAt: wireInteger.nonnegative(),
    expiresAt: wireInteger.positive()
  })
  .superRefine((value, context) => {
    if (value.expiresAt <= value.issuedAt) {
      context.addIssue({ code: 'custom', message: 'terminal ticket expiry must follow issuance' });
    }
  });
export type TerminalAttachTicket = z.infer<typeof terminalAttachTicketSchema>;

export const workspaceFileEntrySchema = z.object({
  path: z.string().min(1).max(4096),
  name: z.string().min(1).max(512),
  kind: z.enum(['FILE', 'DIRECTORY']),
  size: wireInteger.nonnegative().nullable(),
  modifiedAt: wireInteger.nonnegative().nullable(),
  score: z.number().min(0).max(256_000).optional()
});
export const workspaceFileListSchema = z.object({
  entries: z.array(workspaceFileEntrySchema),
  nextCursor: z.string().min(1).max(1024).nullable(),
  truncated: z.boolean(),
  indexState: z.enum(['BUILDING', 'READY']).optional()
});
export const WORKSPACE_SINGLE_CHILD_PAGE_LIMIT = 8;
export const workspaceSingleChildPagesSchema = z
  .array(
    workspaceFileListSchema.pick({ nextCursor: true, truncated: true }).extend({
      path: z.string().min(1).max(4096),
      entries: z
        .array(workspaceFileEntrySchema.pick({ path: true, name: true, kind: true, size: true }))
        .max(200)
    })
  )
  .max(WORKSPACE_SINGLE_CHILD_PAGE_LIMIT - 1);
export const workspaceContentMatchSchema = z.object({
  path: z.string().min(1).max(4096),
  line: wireInteger.positive(),
  column: wireInteger.positive(),
  preview: z.string().max(8192)
});
export const workspaceContentSearchSchema = z.object({
  matches: z.array(workspaceContentMatchSchema).max(200),
  engine: z.enum(['RIPGREP', 'GREP', 'POWERSHELL', 'NODE']),
  truncated: z.boolean(),
  skippedFiles: wireInteger.nonnegative()
});
export type WorkspaceContentMatch = z.infer<typeof workspaceContentMatchSchema>;
export type WorkspaceContentSearch = z.infer<typeof workspaceContentSearchSchema>;
export const workspaceFileReferenceSourceContextSchema = z
  .object({
    text: z
      .string()
      .min(1)
      .refine((value) => utf8ByteLength(value) <= 8 * 1024),
    position: wireInteger.nonnegative()
  })
  .strict();
export const workspaceFileReferenceSchema = z
  .object({
    languageId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
    extractorId: z.string().regex(/^[a-z][a-z0-9.-]{0,127}$/u),
    kind: z.enum(['relative-file', 'module', 'namespace', 'include']),
    anchor: z.string().min(1).max(1024).optional(),
    value: z.string().min(1).max(1024),
    from: z
      .number()
      .int()
      .nonnegative()
      .max(4 * 1024 * 1024),
    to: z
      .number()
      .int()
      .positive()
      .max(4 * 1024 * 1024),
    sourceContext: workspaceFileReferenceSourceContextSchema
  })
  .strict()
  .refine((reference) => reference.to > reference.from);
export type WorkspaceFileReference = z.infer<typeof workspaceFileReferenceSchema>;
export const workspaceSymbolDefinitionTargetSchema = z.object({
  path: z.string().min(1).max(4096),
  line: wireInteger.positive(),
  kind: z.string().min(1).max(128).optional(),
  scope: z.string().min(1).max(1024).optional(),
  preview: z.string().min(1).max(512).optional()
});
export const workspaceSymbolReferenceSchema = z.object({
  path: z.string().min(1).max(4096),
  line: wireInteger.positive(),
  column: wireInteger.positive(),
  preview: z.string().min(1).max(8192)
});
export const workspaceSymbolDefinitionSchema = z.object({
  state: z.enum(['UNAVAILABLE', 'BUILDING', 'READY', 'STALE', 'FAILED']),
  targets: z.array(workspaceSymbolDefinitionTargetSchema).max(20),
  references: z.array(workspaceSymbolReferenceSchema).max(100).default([]),
  referenceTruncated: z.boolean().default(false),
  paths: z.array(workspaceSymbolDefinitionTargetSchema).max(20).default([]),
  truncated: z.boolean(),
  failureCode: z.enum(['SYMBOL_INDEX_BUILD_FAILED', 'SYMBOL_INDEX_LIMIT_EXCEEDED']).optional()
});
export type WorkspaceSymbolDefinitionTarget = z.infer<typeof workspaceSymbolDefinitionTargetSchema>;
export type WorkspaceSymbolReference = z.infer<typeof workspaceSymbolReferenceSchema>;
export type WorkspaceSymbolDefinition = z.infer<typeof workspaceSymbolDefinitionSchema>;
export const workspaceSymbolIndexPreparationSchema = z
  .object({
    state: z.enum(['UNAVAILABLE', 'BUILDING', 'READY', 'STALE', 'FAILED']),
    failureCode: z.enum(['SYMBOL_INDEX_BUILD_FAILED', 'SYMBOL_INDEX_LIMIT_EXCEEDED']).optional()
  })
  .strict();
export type WorkspaceSymbolIndexPreparation = z.infer<typeof workspaceSymbolIndexPreparationSchema>;
export const workspaceFileReadSchema = z.object({
  path: z.string().min(1).max(4096),
  encoding: z.enum(['utf-8', 'base64']),
  size: wireInteger.nonnegative(),
  content: z.string(),
  truncated: z.boolean(),
  nextOffset: wireInteger.nonnegative().nullable()
});
export const workspaceUploadPreflightSchema = z.object({
  name: z.string().min(1).max(512),
  status: z.enum(['READY', 'EXISTS_FILE', 'EXISTS_DIRECTORY', 'INVALID_NAME']),
  path: z.string().min(1).max(4096).nullable()
});
export const workspaceUploadSchema = z.object({
  uploadId: z.guid(),
  path: z.string().min(1).max(4096),
  receivedBytes: wireInteger.nonnegative(),
  size: wireInteger.nonnegative()
});
export const workspaceChangeSchema = z.object({
  path: z.string().min(1).max(4096),
  state: z.enum(['STAGED', 'UNSTAGED', 'UNTRACKED']),
  change: z.enum(['ADDED', 'MODIFIED', 'DELETED', 'RENAMED', 'COPIED', 'TYPE_CHANGED']),
  additions: wireInteger.nonnegative().nullable(),
  deletions: wireInteger.nonnegative().nullable(),
  binary: z.boolean(),
  diffAvailable: z.boolean(),
  deleteUntrackedUnavailable: z.literal(true).optional(),
  restoreUnavailable: z.enum(['CONFLICT', 'RENAME', 'SUBMODULE', 'NO_HEAD', 'OCCUPIED']).optional()
});
export type WorkspaceFileEntry = z.infer<typeof workspaceFileEntrySchema>;
export type WorkspaceFileList = z.infer<typeof workspaceFileListSchema>;
export type WorkspaceFileRead = z.infer<typeof workspaceFileReadSchema>;
export type WorkspaceUploadPreflight = z.infer<typeof workspaceUploadPreflightSchema>;
export type WorkspaceUpload = z.infer<typeof workspaceUploadSchema>;
export type WorkspaceChange = z.infer<typeof workspaceChangeSchema>;

const workspaceRestorePathsSchema = z
  .array(
    z
      .string()
      .min(1)
      .max(4096)
      .refine(
        (path) =>
          !path.includes('\0') &&
          path
            .split('/')
            .every(
              (segment) =>
                segment !== '' && segment !== '.' && segment !== '..' && segment !== '.git'
            ),
        'Expected a repository-relative file path'
      )
  )
  .max(1000)
  .refine((paths) => new Set(paths).size === paths.length, 'Expected distinct paths');

export const workspaceChangeHeadRestoreSchema = z.object({
  restoreToHead: z
    .object({
      paths: workspaceRestorePathsSchema.refine((paths) => paths.length > 0),
      removeAdded: workspaceRestorePathsSchema
    })
    .refine(({ paths, removeAdded }) => {
      const selected = new Set(paths);
      return removeAdded.every((path) => selected.has(path));
    }, 'Expected removals to be a subset of the selected paths'),
  paths: z.never().optional(),
  path: z.never().optional(),
  state: z.never().optional(),
  deleteUntracked: z.never().optional()
});
export const workspaceChangeDeleteUntrackedSchema = z.object({
  deleteUntracked: z.object({
    paths: workspaceRestorePathsSchema.refine((paths) => paths.length > 0)
  }),
  restoreToHead: z.never().optional(),
  paths: z.never().optional(),
  path: z.never().optional(),
  state: z.never().optional()
});
export const workspaceGitWorktreeSummarySchema = z
  .object({
    directoryName: z.string().trim().min(1).max(512),
    branch: z.string().min(1).max(512).nullable(),
    head: z.string().regex(/^[0-9a-f]{40,64}$/),
    current: z.boolean(),
    status: z.enum(['CLEAN', 'DIRTY', 'UNAVAILABLE']),
    locked: z.boolean(),
    prunable: z.boolean()
  })
  .strict();
export type WorkspaceGitWorktreeSummary = z.infer<typeof workspaceGitWorktreeSummarySchema>;
const gitSyncCommitSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const workspaceGitTrackingSchema = z.object({
  upstreamHead: gitSyncCommitSchema.optional(),
  upstream: z.string().min(1).max(512),
  ahead: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  behind: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
});
export type WorkspaceGitTracking = z.infer<typeof workspaceGitTrackingSchema>;

// Sync carries the observed branch and commit, never a remote URL or an arbitrary refspec.
export const workspaceGitSyncSchema = workspaceGitTrackingSchema
  .extend({
    repositoryPath: z.string().max(4096),
    worktreePath: z.string().min(1).max(4096).optional(),
    branch: z.string().min(1).max(512),
    head: gitSyncCommitSchema,
    upstreamHead: gitSyncCommitSchema
  })
  .refine(
    (value) =>
      (value.worktreePath === undefined || value.repositoryPath === '') &&
      (value.ahead > 0 || value.behind > 0)
  );
export type WorkspaceGitSync = z.infer<typeof workspaceGitSyncSchema>;
export const workspaceGitSyncResultSchema = z.union([
  z.object({
    outcome: z.enum(['pushed', 'pulled']),
    count: z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
  }),
  z.object({
    outcome: z.enum([
      'current',
      'merged',
      'changed',
      'busy',
      'dirty',
      'conflict',
      'unsupported',
      'fetchFailed',
      'mergeFailed',
      'pushFailed',
      'mergedPushFailed',
      'unknown'
    ])
  })
]);
export type WorkspaceGitSyncResult = z.infer<typeof workspaceGitSyncResultSchema>;

export const workspaceChangesRepositorySchema = z
  .object({
    repositoryPath: z.string().max(4096),
    repositoryName: z.string().min(1).max(512),
    source: z.enum(['ROOT', 'SUBMODULE', 'WORKTREE']),
    worktreePath: z.string().min(1).max(4096).optional(),
    physicalPath: z.string().min(1).max(4096).optional(),
    current: z.boolean().optional(),
    branch: z.string().max(512).nullable(),
    tracking: workspaceGitTrackingSchema.optional(),
    head: z
      .string()
      .regex(/^[0-9a-f]{40,64}$/)
      .optional(),
    status: z.enum(['CLEAN', 'DIRTY', 'UNAVAILABLE']).optional(),
    locked: z.boolean().optional(),
    prunable: z.boolean().optional(),
    error: z.lazy(() => publicErrorSchema).optional(),
    changesTruncated: z.boolean().optional(),
    untrackedDirectories: z
      .array(
        z
          .string()
          .min(1)
          .max(4096)
          .refine(
            (path) =>
              !path.includes('\0') &&
              path
                .split('/')
                .every((part) => part !== '' && part !== '.' && part !== '..' && part !== '.git'),
            'Expected a repository-relative directory path without a trailing slash'
          )
      )
      .max(1000)
      .optional(),
    changes: z.array(workspaceChangeSchema)
  })
  .superRefine((repository, context) => {
    if (repository.source === 'SUBMODULE') {
      if (repository.repositoryPath.length === 0 || repository.worktreePath !== undefined)
        context.addIssue({ code: 'custom', message: 'Invalid submodule repository target' });
      return;
    }
    if (
      repository.repositoryPath.length !== 0 ||
      repository.physicalPath === undefined ||
      repository.current === undefined ||
      repository.status === undefined ||
      repository.locked === undefined ||
      repository.prunable === undefined
    )
      context.addIssue({ code: 'custom', message: 'Incomplete worktree repository metadata' });
    if (repository.source === 'ROOT') {
      if (repository.worktreePath !== undefined || repository.current !== true)
        context.addIssue({ code: 'custom', message: 'Invalid root repository target' });
      return;
    }
    if (
      repository.worktreePath === undefined ||
      repository.current !== false ||
      repository.head === undefined
    )
      context.addIssue({ code: 'custom', message: 'Invalid linked worktree repository target' });
  });
export type WorkspaceChangesRepository = z.infer<typeof workspaceChangesRepositorySchema>;
export const workspaceChangesSummarySchema = z.object({
  branch: z.string().max(512).nullable(),
  gitSync: z.boolean().optional(),
  restoreToHead: z.boolean().optional(),
  deleteUntrackedBatch: z.boolean().optional(),
  changes: z.array(workspaceChangeSchema),
  repositories: z.array(workspaceChangesRepositorySchema),
  worktrees: z.array(workspaceGitWorktreeSummarySchema).max(128).optional(),
  worktreesTruncated: z.boolean().optional(),
  partial: z.boolean().optional(),
  errors: z
    .array(z.lazy(() => publicErrorSchema))
    .max(16)
    .optional()
});
export type WorkspaceChangesSummary = z.infer<typeof workspaceChangesSummarySchema>;

export const gitHistoryRefSchema = z.object({
  name: z.string().min(1).max(512),
  displayName: z.string().min(1).max(512),
  kind: z.enum(['LOCAL', 'REMOTE']),
  hash: z.string().regex(/^[0-9a-f]{40,64}$/),
  current: z.boolean()
});
export type GitHistoryRef = z.infer<typeof gitHistoryRefSchema>;
export const gitHistoryCommitSchema = z.object({
  hash: z.string().regex(/^[0-9a-f]{40,64}$/),
  parents: z.array(z.string().regex(/^[0-9a-f]{40,64}$/)),
  subject: z.string().max(4096),
  authorName: z.string().max(512),
  authorEmail: z.string().max(512),
  committedAt: wireInteger.nonnegative(),
  refs: z.array(z.string().min(1).max(512))
});
export type GitHistoryCommit = z.infer<typeof gitHistoryCommitSchema>;
export const gitHistoryFileSchema = z.object({
  path: z.string().min(1).max(4096),
  previousPath: z.string().min(1).max(4096).optional(),
  change: z.enum(['ADDED', 'MODIFIED', 'DELETED', 'RENAMED', 'COPIED', 'TYPE_CHANGED'])
});
export type GitHistoryFile = z.infer<typeof gitHistoryFileSchema>;

export const workbenchNodeOperationSchema = z.enum([
  'agent.network',
  'workspace.git.settings.get',
  'workspace.git.settings.update',
  'node.workbench.capabilities',
  'runner.usage.status',
  'runner.usage.read',
  'workspace.directories.list',
  'workspace.remove',
  'workspace.watch',
  'workspace.html.preview',
  'workspace.html.read',
  'workspace.unwatch',
  'session.unwatch',
  'session.metadata.update',
  'session.work.subscribe',
  'session.work.receipt',
  'session.cli.context',
  'session.graph',
  'session.goal.get',
  'session.pin.move',
  'session.rewind',
  'session.rollback',
  'session.remove',
  'workspace.sessions.cleanup',
  'session.config.update',
  'session.turns.list',
  'session.history.window',
  'session.history.search',
  'workspace.sessions.history.search',
  'session.events.read',
  'session.context.read',
  'session.tool-resource.read',
  'session.command.execute',
  'runner.command.execute',
  'runner.profiles.list',
  'runner.defaults.save',
  'mar-agent.model.test',
  'prompt-completion.context',
  'prompt-completion.generate',
  'prompt-completion.cancel',
  'workspace.files.list',
  'workspace.file.read',
  'workspace.file.write',
  'workspace.file.content.read',
  'workspace.file.direct.metadata',
  'workspace.files.search',
  'workspace.files.mutate',
  'workspace.files.reveal',
  'workspace.content.search',
  'workspace.symbol.prepare',
  'workspace.symbol.definition',
  'workspace.files.upload.preflight',
  'workspace.files.upload.create',
  'workspace.files.upload.status',
  'workspace.files.upload.complete',
  'workspace.files.upload.cancel',
  'workspace.changes.current',
  'workspace.change.diff',
  'workspace.change.restore',
  'workspace.git.fetch',
  'workspace.git.sync',
  'workspace.git.refs.list',
  'workspace.git.history.list',
  'workspace.git.commit.files',
  'workspace.git.commit.file.diff',
  'workspace.git.commit.file.content.read',
  'workspace.git.commit.file.direct.metadata',
  'run.image.read',
  'model.resource.read',
  'terminal.open',
  'terminal.command.open',
  'terminal.list',
  'terminal.close',
  'terminal.attach.authorize',
  'terminal.direct.preflight',
  'desktop.describe',
  'node.upgrade.request',
  'node.upgrade.cancel',
  'node.skills.inspect',
  'node.skills.install',
  'node.skills.remove',
  'workspace.skills.inspect',
  'workspace.skills.install',
  'workspace.skills.remove',
  'workspace.skills.git-exclude-repair',
  'skill.install.job.get',
  'node.mcps.inspect',
  'node.mcps.install',
  'node.mcps.remove',
  'workspace.mcps.inspect',
  'workspace.mcps.install',
  'workspace.mcps.remove',
  'conversation.template.source.inspect',
  'conversation.template.publish',
  'conversation.template.publish.status',
  'conversation.template.version.inspect',
  'conversation.hosting.enable',
  'conversation.hosting.disable',
  'conversation.hosting.storage.inspect',
  'conversation.hosting.cleanup.preview',
  'conversation.hosting.cleanup.execute',
  'computer.use.enable',
  'computer.use.disable',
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
]);
export type WorkbenchNodeOperation = z.infer<typeof workbenchNodeOperationSchema>;

/**
 * A small, explicit envelope keeps WebSocket messages independently parseable
 * without rejecting a peer by version number. Message handlers still validate their payloads.
 */
export const nodeEnvelopeSchema = z.object({
  version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  id: z.string().min(1).max(128),
  type: z.string().min(1).max(80),
  replyTo: z.string().min(1).max(128).optional(),
  payload: z.unknown().optional()
});
export type NodeEnvelope = z.infer<typeof nodeEnvelopeSchema>;

const APPLICATION_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,127}$/u;
const PUBLIC_ERROR_CODE = /^[A-Za-z][A-Za-z0-9_]{0,127}$/u;

/** Accept bounded structured upstream codes without changing their case. */
export function isPublicErrorCode(value: unknown): value is string {
  return typeof value === 'string' && PUBLIC_ERROR_CODE.test(value);
}
const publicErrorTextSchema = z.string().trim().min(1).max(1_000);
const publicErrorParameterKeySchema = z.string().trim().min(1).max(128);
const publicErrorParametersSchema = z
  .record(publicErrorParameterKeySchema, z.union([z.string().max(1_000), z.number().finite()]))
  .superRefine((parameters, context) => {
    if (Object.keys(parameters).length > 32)
      context.addIssue({ code: 'custom', message: 'too many public error parameters' });
  });
export const publicErrorSchema = z
  .object({
    code: z.string().regex(PUBLIC_ERROR_CODE),
    message: publicErrorTextSchema,
    details: publicErrorTextSchema.optional(),
    parameters: publicErrorParametersSchema.optional()
  })
  .strict();
export type PublicError = z.infer<typeof publicErrorSchema>;
// Preserve the peer's known error instead of turning additive wire details into MESSAGE_INVALID.
export const nodeResponseErrorPayloadSchema = z.object({
  error: z.string().regex(PUBLIC_ERROR_CODE),
  message: publicErrorTextSchema,
  details: publicErrorTextSchema.optional(),
  parameters: publicErrorParametersSchema.optional()
});
export type NodeResponseErrorPayload = z.infer<typeof nodeResponseErrorPayloadSchema>;
export const httpErrorResponseSchema = z
  .object({
    error: publicErrorSchema
      .extend({
        requestId: z.string().min(1).max(128),
        upstreamRequestId: z.string().min(1).max(128).optional()
      })
      .strict()
  })
  .strict();
export type HttpErrorResponse = z.infer<typeof httpErrorResponseSchema>;

// Neither branch may silently discard a conflicting acknowledgement.
export const personalAgentResponseSchema = z.union([
  z.object({ result: z.record(z.string(), z.unknown()), error: z.never().optional() }),
  z.object({
    result: z.never().optional(),
    error: publicErrorSchema
      .strip()
      .extend({ upstreamRequestId: z.string().min(1).max(128).optional() })
  })
]);

const ERROR_SUBJECT_WORDS: Readonly<Record<string, string>> = {
  API: 'API',
  APP: 'app',
  CLI: 'CLI',
  CODEX: 'Codex',
  CSRF: 'CSRF',
  GIT: 'Git',
  HTTP: 'HTTP',
  HTTPS: 'HTTPS',
  ID: 'ID',
  JSON: 'JSON',
  JSONL: 'JSONL',
  MAR: 'MAR',
  MCP: 'MCP',
  MYSQL: 'MySQL',
  NODE: 'Node',
  OAUTH: 'OAuth',
  RPC: 'RPC',
  SDK: 'SDK',
  SQL: 'SQL',
  SQLITE: 'SQLite',
  URL: 'URL',
  UUID: 'UUID',
  WEBSOCKET: 'WebSocket',
  WORKBENCH: 'Workbench',
  WORKSPACE: 'Workspace'
};
const FIXED_PUBLIC_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  NETWORK_PROXY_DELETED:
    'The network proxy was deleted. Choose another proxy or remove the proxy setting if optional.',
  NETWORK_PROXY_DISABLED: 'The network proxy is disabled.',
  NETWORK_PROXY_ACCESS_DENIED: 'You do not have permission to use this network proxy.',
  NETWORK_PROXY_INVALID: 'Check the network proxy configuration.',
  NETWORK_PROXY_CONFLICT: 'The network proxy changed. Refresh and try again.',
  NETWORK_PROXY_REFERENCE_CHANGED:
    'The number of affected configurations changed. Review the impact and confirm again.',
  NETWORK_PROXY_TEST_FAILED:
    'The server could not connect through the proxy. Check the address, credentials and network.',
  NETWORK_PROXY_NAME_EXISTS: 'This owner already has a proxy with that name.',
  NETWORK_PROXY_NOT_FOUND: 'The network proxy was not found.',
  NETWORK_PROXY_RESOLUTION_FAILED: 'The network proxy could not be resolved.',
  SESSION_AUTOMATION_PIN_REQUIRED:
    'Pause or reschedule the upcoming automations before unpinning this session.',
  AUTOMATION_WEBHOOK_DISABLED: 'This Webhook is disabled or no longer authorized.',
  AUTOMATION_WEBHOOK_INVALID:
    'The Webhook request does not match the selected channel or resource.',
  AUTOMATION_WEBHOOK_RATE_LIMITED: 'Too many Webhook requests. Retry later.',
  AUTOMATION_WEBHOOK_SECRET_REQUIRED: 'Create a Secret before enabling this Webhook.',
  AUTOMATION_WEBHOOK_SIGNATURE_INVALID: 'The Webhook signature could not be verified.',
  AUTOMATION_WEBHOOK_UNAVAILABLE:
    'The Node could not confirm Webhook admission. Retry the delivery.',

  SESSION_HISTORY_INPUT_INVALID: 'Enter a valid history query or message location.',
  SESSION_HISTORY_ANCHOR_NOT_FOUND: 'The matched message is no longer available.',
  SESSION_HISTORY_SCAN_LIMIT: 'The history location could not be read within the scan limit.',
  SESSION_HISTORY_UNAVAILABLE: 'Some history is temporarily unavailable. Try again.',
  SESSION_RESTART_PENDING:
    'This session is being restored after a system restart. Wait before changing it.',
  NODE_STOPPED: 'This Node has stopped and cannot accept new operations.',
  GIT_CONFIGURATION_INVALID:
    'Check the Git identity, credential fields, and unique matching scopes.',
  GIT_CREDENTIAL_NOT_FOUND: 'This personal Git credential no longer exists.',
  GIT_CONFIGURATION_NODE_UNSUPPORTED: 'Update this Node to use personal Git configuration.',
  GIT_CREDENTIAL_CONTEXT_EXPIRED:
    'This Git credential context has expired. Start a new terminal or Agent execution.',
  GIT_CREDENTIAL_DIRECTORY_INVALID:
    'A private directory for Git keys could not be secured on this Node.',
  TERMINAL_GIT_OWNER_REQUIRED:
    'This terminal uses another user’s Git credentials. Open your own terminal.',
  TERMINAL_OWNER_REQUIRED: 'This terminal belongs to another user. Open your own terminal.',
  TERMINAL_COMMAND_INVALID: 'The remote command must be non-empty and at most 64 KiB.',
  TERMINAL_COMMAND_START_FAILED: 'The remote command could not be started.',
  COMPUTER_REMOTE_DISABLED: 'Remote Computer Use is disabled in the target Node configuration.',
  COMPUTER_USE_DISABLED:
    'Computer Use is off on the target Node. Enable Computer Use in Node details.',
  FILE_IS_DIRECTORY: 'The requested path is a folder, not a file.',
  FILE_REVEAL_INVALID: 'The Workspace file manager target is invalid.',
  FILE_RELAY_UNAVAILABLE:
    'The Node file connection is unavailable. Check that the Node and Server run the same release.',
  FILE_RELAY_BUSY:
    'The Node file connection has too many requests in flight. Try again when a transfer finishes.',
  FILE_MANAGER_UNAVAILABLE: 'The local file manager is unavailable in this Node desktop session.',
  EXTERNAL_SESSION_ACTIVE:
    'This native session is currently active in another client. Try again later.',
  RUNNER_RESUME_FAILED: 'The native session could not be activated. Try again later.',
  MESSAGE_SEND_CANCELLED: 'The message was stopped before it was saved.',
  APPROVAL_DECISION_OUTCOME_UNKNOWN:
    'The approval decision could not be confirmed. Check work history instead of retrying.',
  REMOTE_OPERATION_OUTCOME_UNKNOWN:
    'The remote operation could not be confirmed. Check the target before retrying.',
  MESSAGE_INPUT_NOT_CONFIRMED:
    'Could not confirm whether the message was saved. Check the conversation before resending.',
  SESSION_ACTIVATION_REQUIRED: 'Send a regular message before using this session command.',
  SESSION_PROMPT_INVALID:
    'Session Prompt must be text of at most 20,000 characters, or null to clear.',
  GIT_ENVIRONMENT_INVALID:
    'The existing Git process configuration is invalid or exceeds its supported size.',
  INTERNAL_ERROR: 'An internal error occurred.',
  UNAUTHENTICATED: 'Authentication is required.',
  FORBIDDEN: 'Access is forbidden.',
  INVALID_CREDENTIALS: 'Credentials are invalid.',
  GIT_SUBMODULE_MAPPING_MISSING:
    'This directory is tracked as a submodule, but .gitmodules has no complete path and URL mapping.',
  GIT_SUBMODULE_MAPPING_INVALID: 'The .gitmodules configuration cannot be read or parsed.',
  GIT_REPOSITORY_UNREADABLE:
    'This repository cannot be read. Check its directory, Git metadata, and permissions.',
  GIT_SUBMODULE_DISCOVERY_FAILED:
    'Some submodules could not be listed. Other available repository changes are still shown.',
  GIT_WORKTREE_DISCOVERY_FAILED:
    'Linked worktrees could not be listed. Other available repository changes are still shown.',
  GIT_SUBMODULE_LIMIT_EXCEEDED:
    'The submodule discovery limit was reached. Some repositories are not shown.'
};

function publicErrorSubject(code: string): string {
  return code
    .split('_')
    .filter((word) => word.length > 0)
    .map((word, index) => {
      const fixed = ERROR_SUBJECT_WORDS[word];
      if (fixed !== undefined) return fixed;
      const lower = word.toLowerCase();
      return index === 0 ? `${lower[0]?.toUpperCase() ?? ''}${lower.slice(1)}` : lower;
    })
    .join(' ');
}

/** Generates a readable English fallback for every stable application error code. */
export function publicErrorMessage(code: string): string {
  const safeCode = isPublicErrorCode(code) ? code.toUpperCase() : 'INTERNAL_ERROR';
  const fixed = FIXED_PUBLIC_ERROR_MESSAGES[safeCode];
  if (fixed !== undefined) return fixed;
  const endings = [
    ['_ALREADY_EXISTS', 'already exists.'],
    ['_ALREADY_DECIDED', 'has already been decided.'],
    ['_NOT_FOUND', 'was not found.'],
    ['_NOT_AUTHORIZED', 'is not authorized.'],
    ['_NOT_ALLOWED', 'is not allowed.'],
    ['_NOT_PUBLISHED', 'is not published.'],
    ['_LIMIT_EXCEEDED', 'limit was exceeded.'],
    ['_LIMIT_REACHED', 'limit was reached.'],
    ['_RATE_LIMITED', 'is rate limited.'],
    ['_TOO_LARGE', 'is too large.'],
    ['_IN_USE', 'is in use.'],
    ['_UNAVAILABLE', 'is unavailable.'],
    ['_UNSUPPORTED', 'is unsupported.'],
    ['_UNAUTHENTICATED', 'is unauthenticated.'],
    ['_FORBIDDEN', 'is forbidden.'],
    ['_REQUIRED', 'is required.'],
    ['_INVALID', 'is invalid.'],
    ['_EXPIRED', 'has expired.'],
    ['_DISABLED', 'is disabled.'],
    ['_OFFLINE', 'is offline.'],
    ['_CONFLICT', 'conflicts with the current state.'],
    ['_TIMEOUT', 'timed out.'],
    ['_TIMED_OUT', 'timed out.'],
    ['_FAILED', 'failed.'],
    ['_CANCELLED', 'was cancelled.'],
    ['_CLOSED', 'is closed.'],
    ['_BUSY', 'is busy.'],
    ['_FULL', 'is full.'],
    ['_STALE', 'is stale.'],
    ['_MISSING', 'is missing.'],
    ['_IMMUTABLE', 'is immutable.'],
    ['_MISMATCH', 'does not match.'],
    ['_VIOLATION', 'was violated.'],
    ['_UNKNOWN', 'is unknown.'],
    ['_DENIED', 'was denied.'],
    ['_ERROR', 'encountered an error.']
  ] as const;
  for (const [ending, predicate] of endings) {
    if (!safeCode.endsWith(ending)) continue;
    const subject = publicErrorSubject(safeCode.slice(0, -ending.length));
    return subject.length > 0 ? `${subject} ${predicate}` : publicErrorSubject(safeCode) + '.';
  }
  return `${publicErrorSubject(safeCode)}.`;
}

/** Builds the bounded public error shape shared by Node and Server boundaries. */
export function safePublicError(error: unknown, fallback = 'INTERNAL_ERROR'): PublicError {
  const record = publicErrorRecord(error);
  const code =
    error instanceof Error && APPLICATION_ERROR_CODE.test(error.message)
      ? error.message
      : isPublicErrorCode(record?.['code'])
        ? record['code']
        : isPublicErrorCode(fallback)
          ? fallback
          : 'INTERNAL_ERROR';
  const fallbackMessage = publicErrorMessage(code);
  const requestedMessage = boundedPublicErrorText(record?.['publicMessage']);
  const message = requestedMessage ?? fallbackMessage;
  const details =
    boundedPublicErrorText(record?.['publicDetails']) ??
    (error instanceof Error && error.message !== code
      ? boundedPublicErrorText(error.message)
      : undefined) ??
    publicErrorCauseDetails(record?.['cause']);
  const parameters = boundedPublicErrorParameters(
    record?.['publicParameters'] ?? record?.['parameters']
  );
  return {
    code,
    message,
    ...(details === undefined ? {} : { details }),
    ...(parameters === undefined ? {} : { parameters })
  };
}

function publicErrorRecord(error: unknown): Record<string, unknown> | undefined {
  return error !== null && typeof error === 'object'
    ? (error as Record<string, unknown>)
    : undefined;
}

function boundedPublicErrorText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 || trimmed.includes('\0') ? undefined : trimmed.slice(0, 1_000);
}

function publicErrorCauseDetails(value: unknown): string | undefined {
  const cause = publicErrorRecord(value);
  if (cause === undefined) return undefined;
  return boundedPublicErrorText(cause['publicDetails']) ?? boundedPublicErrorText(cause['message']);
}

function boundedPublicErrorParameters(
  value: unknown
): Readonly<Record<string, string | number>> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([key]) => key.trim().length > 0 && key.length <= 128 && !key.includes('\0'))
    .flatMap(([key, item]): Array<[string, string | number]> => {
      if (typeof item === 'number' && Number.isFinite(item)) return [[key, item]];
      const text = boundedPublicErrorText(item);
      return text === undefined ? [] : [[key, text]];
    })
    .slice(0, 32);
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

export const nodeErrorSchema = z.object({
  code: z.enum([
    'PROTOCOL_VERSION_UNSUPPORTED',
    'MESSAGE_TYPE_UNKNOWN',
    'MESSAGE_INVALID',
    'NODE_UNAUTHENTICATED',
    'NODE_DISABLED',
    'REGISTRATION_TOKEN_INVALID',
    'WORKSPACE_INVALID',
    'RUN_NOT_FOUND',
    'RUN_STATE_INVALID',
    'RUN_LOST',
    'APPROVAL_NOT_FOUND',
    'APPROVAL_EXPIRED',
    'APPROVAL_ALREADY_DECIDED',
    'APPROVAL_ALREADY_EXISTS',
    'WORKBENCH_PROTOCOL_UNSUPPORTED',
    'CAPABILITY_UNAVAILABLE',
    'CAPABILITY_VERSION_UNSUPPORTED',
    'CAPABILITY_STALE',
    'CONNECTOR_VERSION_UNAVAILABLE',
    'EVENT_CURSOR_INVALID',
    'EVENT_CURSOR_GAP',
    'SESSION_HISTORY_INPUT_INVALID',
    'SESSION_HISTORY_ANCHOR_NOT_FOUND',
    'SESSION_HISTORY_SCAN_LIMIT',
    'SESSION_HISTORY_UNAVAILABLE',
    'ITEM_REVISION_CONFLICT',
    'RUNNER_PROFILE_INVALID',
    'RUNNER_COMMAND_UNSUPPORTED',
    'FILE_NOT_FOUND',
    'FILE_IS_DIRECTORY',
    'FILE_NOT_REGULAR',
    'FILE_TOO_LARGE',
    'FILE_ENCODING_UNSUPPORTED',
    'FILE_PATH_ESCAPE',
    'FILE_REVEAL_INVALID',
    'FILE_MANAGER_UNAVAILABLE',
    'DIRECTORY_CURSOR_INVALID',
    'FILE_SEARCH_LIMIT_EXCEEDED',
    'GIT_CHANGE_RESTORE_UNAVAILABLE',
    'GIT_CHANGE_RESTORE_UNVERIFIED',
    'TERMINAL_UNAVAILABLE',
    'TERMINAL_LIMIT_REACHED',
    'TERMINAL_NOT_FOUND',
    'TERMINAL_ATTACH_CONFLICT',
    'TERMINAL_REPLAY_GAP',
    'TERMINAL_DATA_CHANNEL_UNAVAILABLE',
    'SKILL_TARGET_OFFLINE',
    'SKILL_TARGET_LIMIT_EXCEEDED',
    'SKILL_NAME_CONFLICT',
    'SKILL_PATH_UNSAFE',
    'SKILL_CONTENT_INVALID',
    'SKILL_INSTALL_PARTIAL',
    'SKILL_INSTALL_FAILED',
    'SKILL_INSTALL_VERSION_UNKNOWN',
    'SKILL_INSTALL_RECOVERY_REQUIRED',
    'SKILL_INSTALL_INVALID_LINK',
    'NODE_SKILL_LINK_UNAVAILABLE',
    'WORKSPACE_SKILL_GIT_EXCLUDE_FAILED',
    'WORKSPACE_SKILL_TRACKED_CONFIRM_REQUIRED',
    'CONVERSATION_HOSTING_UNAVAILABLE',
    'CONVERSATION_HOSTING_STORAGE_FULL',
    'CONVERSATION_TEMPLATE_NOT_FOUND',
    'CONVERSATION_TEMPLATE_NOT_AUTHORIZED',
    'CONVERSATION_TEMPLATE_NOT_PUBLISHED',
    'CONVERSATION_TEMPLATE_REVISION_CONFLICT',
    'CONVERSATION_TEMPLATE_VERSION_CORRUPTED',
    'CONVERSATION_NOT_FOUND',
    'CONVERSATION_DIRECTORY_NOT_FOUND',
    'CONVERSATION_PROJECT_NOT_FOUND',
    'CONVERSATION_PROJECT_NAME_CONFLICT',
    'CONVERSATION_CREATE_INTENT_CONFLICT',
    'PERSONAL_AGENT_REVISION_CONFLICT',
    'CONVERSATION_CHANGE_VERSION_GAP',
    'CONVERSATION_NOT_AUTHORIZED',
    'CONVERSATION_UPGRADE_FAILED',
    'CONVERSATION_QUOTA_EXCEEDED',
    'CONVERSATION_TEMPLATE_CONFLICT',
    'CONVERSATION_FILE_INVALID',
    'CONVERSATION_FILE_NOT_FOUND',
    'CONVERSATION_FILE_CONFLICT',
    'SANDBOX_UNAVAILABLE',
    'SANDBOX_POLICY_INVALID',
    'SANDBOX_RESOURCE_LIMIT',
    'INTERNAL_ERROR'
  ])
});

export function createEnvelope(
  type: string,
  payload: unknown,
  options: { id?: string; replyTo?: string } = {}
): NodeEnvelope {
  return {
    version: NODE_PROTOCOL_VERSION,
    id: options.id ?? crypto.randomUUID(),
    type,
    ...(options.replyTo === undefined ? {} : { replyTo: options.replyTo }),
    payload
  };
}
export * from './system-status.js';
export * from './mini-app-commands.js';
export * from './workbench-operator.js';

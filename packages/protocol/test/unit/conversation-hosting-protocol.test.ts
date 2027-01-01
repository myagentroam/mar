import { describe, expect, it } from 'vitest';
import {
  recentRunProjectionMessageSchema,
  recentRunSchema,
  memoryReadSchema,
  memoryPartPosition,
  parseMemoryPart,
  conversationFileProjectionSchema,
  conversationQueueSchema,
  conversationHostingCleanupExecuteInputSchema,
  conversationHostingDisableInputSchema,
  conversationHostingEnableInputSchema,
  conversationHostingEnableResultSchema,
  conversationHostingCleanupPreviewInputSchema,
  conversationHostingCleanupPreviewSchema,
  conversationHostingCleanupResultSchema,
  conversationHostingCapabilitySchema,
  conversationHostingStorageCapacitySchema,
  conversationTemplateQuotaSchema,
  conversationTemplateDraftSchema,
  conversationTemplateNetworkModeSchema,
  conversationTemplatePublishInputSchema,
  conversationTemplatePublishJobSchema,
  conversationTemplateSourceInspectionSchema,
  conversationTemplateSummarySchema,
  conversationTemplateVersionSchema,
  conversationConfigUpdateInputSchema,
  conversationCreateInputSchema,
  conversationDeleteResultSchema,
  conversationDirectoryPageSchema,
  conversationDirectoryDeleteInputSchema,
  conversationDirectoryDeleteResultSchema,
  conversationFileDeleteInputSchema,
  conversationFileDeleteResultSchema,
  conversationFileReadInputSchema,
  conversationFileReadResultSchema,
  conversationFilesSchema,
  conversationFilesInputSchema,
  conversationHistoryInputSchema,
  conversationHistoryPageSchema,
  sessionHistoryPruneResultSchema,
  conversationIdInputSchema,
  conversationListInputSchema,
  conversationDirectoryChangeSchema,
  conversationSchema,
  conversationRuntimeSummarySchema,
  conversationManifestSchema,
  conversationMessageInputSchema,
  conversationMetadataUpdateInputSchema,
  conversationRollbackInputSchema,
  conversationActivityMessageSchema,
  conversationActivityProjectionSchema,
  conversationActivitySchema,
  conversationSnapshotSchema,
  conversationSummarySchema,
  conversationUnwatchInputSchema,
  conversationUploadControlInputSchema,
  conversationUploadCreateInputSchema,
  conversationUploadPreflightInputSchema,
  conversationUploadPreflightResultSchema,
  conversationUploadSchema,
  conversationWatchInputSchema,
  nodeCapabilitiesSchema,
  nodeErrorSchema,
  watchEventSchema,
  workbenchNodeOperationSchema
} from '../../src/index.js';
import { resourceGrantSchema } from '../../src/enterprise.js';
import { preparedExecutionSchema } from '../../src/prepared-execution.js';

it('accepts queue provenance extensions without forwarding unrecognized data', () => {
  const source = { kind: 'approval', nodeId: 'work' };
  const hints = (value: unknown) => ({ dispatchHints: { queueSource: value } });
  expect(preparedExecutionSchema.parse(hints({ ...source, extra: 'omit' }))).toEqual(hints(source));
  expect(preparedExecutionSchema.safeParse(hints({ ...source, nodeId: 1 })).success).toBe(false);
  const queue = (value: unknown) => ({
    version: 1,
    paused: true,
    items: [{ queueItemId: 'q', content: 'message', source: value }]
  });
  for (const item of [
    source,
    { kind: 'user' },
    { kind: 'webhook', provider: 'github', sha: 'abc1234' }
  ]) {
    expect(conversationQueueSchema.parse(queue({ ...item, extra: 'omit' }))).toEqual(queue(item));
  }
  expect(
    conversationQueueSchema.safeParse(queue({ kind: 'webhook', sha: 'invalid' })).success
  ).toBe(false);
});

it('projects only valid prepared start sources', () => {
  const startSource = 'a'.repeat(64);
  expect(preparedExecutionSchema.parse({ dispatchHints: { startSource, future: true } })).toEqual({
    dispatchHints: { startSource }
  });
  expect(
    preparedExecutionSchema.safeParse({ dispatchHints: { startSource: 'invalid' } }).success
  ).toBe(false);
});

it('validates the hosted owner probe only as a trusted dispatch hint', () => {
  const dispatchHints = { conversationOwnerProbe: true };
  expect(
    preparedExecutionSchema.parse({ dispatchHints: { ...dispatchHints, future: true } })
  ).toEqual({ dispatchHints });
  expect(
    preparedExecutionSchema.safeParse({ dispatchHints: { conversationOwnerProbe: 'yes' } }).success
  ).toBe(false);
  expect(
    conversationIdInputSchema.safeParse({ conversationId: 'c', __conversationOwnerProbe: true })
      .success
  ).toBe(false);
});

const model = {
  id: 'model-1',
  name: 'Model 1',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://models.example.test',
  modelId: 'model-1',
  contextWindowTokens: 200_000,
  maxOutputTokens: 16_384,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['low', 'high'],
  hostedWebSearch: false,
  enabled: true,
  sortOrder: 0
} as const;

const templateSummary = {
  id: 'template-1',
  nodeId: 'node-1',
  name: 'Research',
  description: 'Research with a fixed corpus.',
  icon: 'search',
  status: 'ACTIVE',
  currentVersionId: 'version-2',
  available: true,
  createdAt: 1,
  updatedAt: 2
} as const;

const conversationSummary = {
  id: 'conversation-1',
  nodeId: 'node-1',
  sessionId: 'session-1',
  templateId: 'template-1',
  templateName: 'Research',
  activeVersionId: 'version-2',
  title: 'Quarterly research',
  titleSource: 'AUTO',
  pinnedAt: null,
  projectId: null,
  directoryVersion: 1,
  status: 'ACTIVE',
  modelId: 'model-1',
  createdAt: 1,
  updatedAt: 2,
  lastActivityAt: 2
} as const;

const { title, titleSource, pinnedAt, projectId, directoryVersion, ...runtimeSummary } =
  conversationSummary;
describe('conversation hosting protocol', () => {
  it('bounds recall windows and strips unknown extension fields', () => {
    const range = { id: 'r', start: 25000, end: 26200 };
    const input = { kind: 'recall', conversationId: 'c', refs: ['r'], ranges: [range] };
    expect(
      memoryReadSchema.parse({ ...input, extra: true, ranges: [{ ...range, extra: true }] })
    ).toEqual(input);
    for (const end of [25000, 26201])
      expect(memoryReadSchema.safeParse({ ...input, ranges: [{ ...range, end }] }).success).toBe(
        false
      );
  });
  it('models hosted directory activity independently from Watch and recent tasks', () => {
    expect(conversationSummarySchema.parse(conversationSummary).activity).toEqual({
      status: 'IDLE',
      version: 0,
      updatedAt: 0
    });
    expect(
      conversationActivitySchema.parse({
        status: 'RUNNING',
        version: 2,
        updatedAt: 3
      })
    ).toEqual({ status: 'RUNNING', version: 2, updatedAt: 3 });
    expect(
      conversationActivitySchema.safeParse({ status: 'STARTING', version: 2, updatedAt: 3 }).success
    ).toBe(false);
    expect(
      conversationActivityProjectionSchema.parse({
        userId: 7,
        templateId: 'template-1',
        conversationId: 'conversation-1',
        activity: {
          status: 'CANCELLING',
          version: 3,
          updatedAt: 4
        }
      })
    ).toMatchObject({ conversationId: 'conversation-1' });
    expect(
      conversationActivityMessageSchema.parse({
        type: 'conversation.activity',
        nodeId: 'node-1',
        conversationId: 'conversation-1',
        activity: {
          status: 'IDLE',
          version: 4,
          updatedAt: 5
        }
      })
    ).toMatchObject({ nodeId: 'node-1' });
    expect(
      conversationActivitySchema.safeParse({
        status: 'SUCCEEDED',
        version: 2,
        updatedAt: 3
      }).success
    ).toBe(false);
  });

  it('expresses Linux Bubblewrap hosting without introducing a Node type', () => {
    expect(
      conversationHostingCapabilitySchema.parse({
        state: 'AVAILABLE',
        apiVersion: 1,
        sandboxBackend: 'BUBBLEWRAP',
        sandboxPolicyVersion: 1,
        acceptsNewConversations: true,
        supportsExistingConversations: true,
        capacity: 'AVAILABLE'
      })
    ).toMatchObject({ sandboxBackend: 'BUBBLEWRAP' });
    expect(
      nodeCapabilitiesSchema.safeParse({
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: 'v24.0.0',
        codex: { available: false },
        claudeCode: { available: false },
        marAgent: { available: true, version: '0.9.26' },
        conversationHosting: {
          state: 'AVAILABLE',
          apiVersion: 1,
          sandboxBackend: 'BUBBLEWRAP',
          sandboxPolicyVersion: 1,
          acceptsNewConversations: true,
          supportsExistingConversations: true,
          capacity: 'AVAILABLE'
        }
      }).success
    ).toBe(true);
    expect(
      nodeCapabilitiesSchema.safeParse({
        platform: 'windows',
        architecture: 'x64',
        nodeVersion: 'v24.0.0',
        codex: { available: false },
        claudeCode: { available: false },
        marAgent: { available: true, version: '0.9.26' },
        conversationHosting: {
          state: 'AVAILABLE',
          apiVersion: 1,
          sandboxBackend: 'BUBBLEWRAP',
          sandboxPolicyVersion: 1,
          acceptsNewConversations: true,
          supportsExistingConversations: true,
          capacity: 'AVAILABLE'
        }
      }).success
    ).toBe(false);
    expect(
      nodeCapabilitiesSchema.safeParse({
        platform: 'macos',
        architecture: 'arm64',
        nodeVersion: 'v24.0.0',
        codex: { available: false },
        claudeCode: { available: false },
        marAgent: { available: true, version: '0.9.26' },
        conversationHosting: {
          state: 'AVAILABLE',
          apiVersion: 1,
          sandboxBackend: 'BUBBLEWRAP',
          sandboxPolicyVersion: 1,
          acceptsNewConversations: true,
          supportsExistingConversations: true,
          capacity: 'AVAILABLE'
        }
      }).success
    ).toBe(false);
    expect(
      conversationHostingCapabilitySchema.safeParse({
        state: 'AVAILABLE',
        apiVersion: 1,
        sandboxBackend: 'BUBBLEWRAP',
        sandboxPolicyVersion: 1,
        acceptsNewConversations: false,
        supportsExistingConversations: true,
        capacity: 'FULL'
      }).success
    ).toBe(true);
    expect(
      conversationHostingCapabilitySchema.safeParse({
        state: 'AVAILABLE',
        apiVersion: 1,
        sandboxBackend: 'BUBBLEWRAP',
        sandboxPolicyVersion: 1,
        acceptsNewConversations: false,
        supportsExistingConversations: true,
        capacity: 'HIGH'
      }).success
    ).toBe(false);
    expect(
      conversationHostingCapabilitySchema.safeParse({
        state: 'DISABLED',
        apiVersion: 1,
        sandboxBackend: 'BUBBLEWRAP',
        acceptsNewConversations: false,
        supportsExistingConversations: false,
        capacity: 'AVAILABLE'
      }).success
    ).toBe(false);
  });

  it('defines strict aggregate capacity and inactive cleanup contracts', () => {
    expect(conversationHostingEnableInputSchema.parse({ enabled: true })).toEqual({
      enabled: true
    });
    expect(conversationHostingEnableInputSchema.safeParse({ enabled: false }).success).toBe(false);
    expect(
      conversationHostingEnableInputSchema.safeParse({ enabled: true, storeDirectory: 'custom' })
        .success
    ).toBe(false);
    expect(conversationHostingDisableInputSchema.parse({})).toEqual({});
    expect(conversationHostingDisableInputSchema.safeParse({ enabled: false }).success).toBe(false);
    expect(
      conversationHostingEnableResultSchema.parse({
        capability: {
          state: 'AVAILABLE',
          apiVersion: 1,
          sandboxBackend: 'BUBBLEWRAP',
          sandboxPolicyVersion: 1,
          acceptsNewConversations: true,
          supportsExistingConversations: true,
          capacity: 'AVAILABLE'
        }
      })
    ).toMatchObject({ capability: { state: 'AVAILABLE' } });
    expect(
      conversationHostingStorageCapacitySchema.parse({
        hostedStorageUsedBytes: 4_096,
        filesystemTotalBytes: 100_000,
        filesystemAvailableBytes: 5_000,
        filesystemUsageBasisPoints: 9_500,
        capacity: 'FULL',
        acceptsNewConversations: false,
        automaticCleanupInactiveDays: 60,
        measuredAt: 1_000
      })
    ).toMatchObject({ capacity: 'FULL', automaticCleanupInactiveDays: 60 });
    expect(
      conversationHostingStorageCapacitySchema.safeParse({
        hostedStorageUsedBytes: 4_096,
        filesystemTotalBytes: 100_000,
        filesystemAvailableBytes: 5_000,
        filesystemUsageBasisPoints: 9_500,
        capacity: 'AVAILABLE',
        acceptsNewConversations: true,
        automaticCleanupInactiveDays: 60,
        measuredAt: 1_000
      }).success
    ).toBe(false);
    expect(
      conversationHostingStorageCapacitySchema.safeParse({
        hostedStorageUsedBytes: 4_096,
        filesystemTotalBytes: 100_000,
        filesystemAvailableBytes: 5_000,
        filesystemUsageBasisPoints: 9_000,
        capacity: 'HIGH',
        acceptsNewConversations: true,
        automaticCleanupInactiveDays: 60,
        measuredAt: 1_000
      }).success
    ).toBe(false);
    expect(
      conversationHostingStorageCapacitySchema.safeParse({
        hostedStorageUsedBytes: Number.MAX_SAFE_INTEGER + 1,
        filesystemTotalBytes: 100_000,
        filesystemAvailableBytes: 5_000,
        filesystemUsageBasisPoints: 9_500,
        capacity: 'FULL',
        acceptsNewConversations: false,
        automaticCleanupInactiveDays: 60,
        measuredAt: 1_000
      }).success
    ).toBe(false);
    expect(conversationHostingCleanupPreviewInputSchema.parse({ inactiveDays: 60 })).toEqual({
      inactiveDays: 60
    });
    expect(
      conversationHostingCleanupPreviewInputSchema.safeParse({ inactiveDays: 0 }).success
    ).toBe(false);
    expect(
      conversationHostingCleanupExecuteInputSchema.safeParse({
        inactiveDays: 366,
        conversationIds: ['conversation-1']
      }).success
    ).toBe(false);
    expect(
      conversationHostingCleanupPreviewSchema.parse({
        inactiveDays: 60,
        cutoffAt: 1_000,
        candidateConversationCount: 2,
        reclaimableBytes: 8_192,
        measuredAt: 2_000
      })
    ).toMatchObject({ candidateConversationCount: 2, reclaimableBytes: 8_192 });
    expect(
      conversationHostingCleanupPreviewSchema.safeParse({
        inactiveDays: 60,
        cutoffAt: 1_000,
        candidateConversationCount: 2,
        reclaimableBytes: Number.MAX_SAFE_INTEGER + 1,
        measuredAt: 2_000
      }).success
    ).toBe(false);
    expect(
      conversationHostingCleanupResultSchema.parse({
        inactiveDays: 60,
        cutoffAt: 1_000,
        deletedConversationCount: 1,
        releasedBytes: 4_096,
        skippedConversationCount: 1,
        completedAt: 2_000
      })
    ).toMatchObject({ deletedConversationCount: 1, skippedConversationCount: 1 });
    expect(
      conversationHostingCleanupResultSchema.safeParse({
        inactiveDays: 60,
        cutoffAt: 1_000,
        deletedConversationCount: 1,
        releasedBytes: Number.MAX_SAFE_INTEGER + 1,
        skippedConversationCount: 1,
        completedAt: 2_000
      }).success
    ).toBe(false);
    expect(workbenchNodeOperationSchema.parse('conversation.hosting.storage.inspect')).toBe(
      'conversation.hosting.storage.inspect'
    );
    expect(workbenchNodeOperationSchema.parse('conversation.hosting.enable')).toBe(
      'conversation.hosting.enable'
    );
    expect(workbenchNodeOperationSchema.parse('conversation.hosting.disable')).toBe(
      'conversation.hosting.disable'
    );
    expect(workbenchNodeOperationSchema.parse('conversation.hosting.cleanup.preview')).toBe(
      'conversation.hosting.cleanup.preview'
    );
    expect(workbenchNodeOperationSchema.parse('conversation.hosting.cleanup.execute')).toBe(
      'conversation.hosting.cleanup.execute'
    );
    expect(nodeErrorSchema.parse({ code: 'CONVERSATION_HOSTING_STORAGE_FULL' })).toEqual({
      code: 'CONVERSATION_HOSTING_STORAGE_FULL'
    });
  });

  it('preserves legacy quotas and validates independent sandbox memory limits', () => {
    const legacy = { maxStorageBytes: 100, maxUploadBytes: 50 };
    expect(conversationTemplateQuotaSchema.parse(legacy)).toStrictEqual(legacy);
    const quotas = { ...legacy, maxMemoryBytes: 1536 * 1024 * 1024 };
    expect(conversationTemplateQuotaSchema.parse(quotas)).toEqual(quotas);
    for (const maxMemoryBytes of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1024'])
      expect(conversationTemplateQuotaSchema.safeParse({ ...legacy, maxMemoryBytes }).success).toBe(
        false
      );
  });
  it('keeps hosted template network modes closed to NONE and UNRESTRICTED', () => {
    expect(conversationTemplateNetworkModeSchema.options).toEqual(['NONE', 'UNRESTRICTED']);
    expect(conversationTemplateNetworkModeSchema.safeParse('HOSTED_ONLY').success).toBe(false);
  });

  it('keeps the minimal draft, connector associations, immutable version and publish inputs strict', () => {
    expect(
      conversationTemplateDraftSchema.parse({
        templateId: 'template-1',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        revision: 3,
        name: 'Research',
        description: 'Research with a fixed corpus.',
        icon: 'search',
        allowedModels: [
          { modelId: 'coding', name: 'Coding' },
          { modelId: 'review', name: 'Review' }
        ],
        defaultModelId: 'coding',
        connectorIds: ['instance-local', 'instance-remote'],
        networkMode: 'UNRESTRICTED',
        quotas: {
          maxStorageBytes: 100_000_000,
          maxUploadBytes: 10_000_000
        },
        updatedAt: 3
      })
    ).toMatchObject({ revision: 3, networkMode: 'UNRESTRICTED' });
    expect(
      conversationTemplateDraftSchema.safeParse({
        templateId: 'template-1',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        revision: 3,
        name: 'Research',
        description: '',
        includePaths: ['knowledge'],
        allowedModels: [{ modelId: 'coding', name: 'Coding' }],
        defaultModelId: 'coding',
        connectorIds: [],
        networkMode: 'NONE',
        quotas: {
          maxStorageBytes: 1,
          maxUploadBytes: 1
        },
        updatedAt: 3
      }).success
    ).toBe(false);
    expect(
      conversationTemplateDraftSchema.safeParse({
        templateId: 'template-1',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        revision: 3,
        name: 'Research',
        description: '',
        allowedModels: [{ modelId: 'coding', name: 'Coding' }],
        defaultModelId: 'coding',
        connectorIds: ['instance-local', 'instance-local'],
        networkMode: 'NONE',
        quotas: {
          maxStorageBytes: 1,
          maxUploadBytes: 2
        },
        updatedAt: 3
      }).success
    ).toBe(false);
    expect(
      conversationTemplateDraftSchema.safeParse({
        templateId: 'template-1',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        revision: 3,
        name: 'Research',
        description: '',
        allowedModels: [
          { modelId: 'coding', name: 'Coding A' },
          { modelId: 'coding', name: 'Coding B' }
        ],
        defaultModelId: 'coding',
        connectorIds: [],
        networkMode: 'NONE',
        quotas: {
          maxStorageBytes: 2,
          maxUploadBytes: 1
        },
        updatedAt: 3
      }).success
    ).toBe(false);
    expect(
      conversationTemplateDraftSchema.safeParse({
        templateId: 'template-1',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        revision: 3,
        name: 'Research',
        description: '',
        allowedModels: [{ modelId: 'coding', name: 'Coding' }],
        defaultModelId: 'review',
        connectorIds: [],
        networkMode: 'NONE',
        quotas: {
          maxStorageBytes: 2,
          maxUploadBytes: 1
        },
        updatedAt: 3
      }).success
    ).toBe(false);
    expect(
      conversationTemplateDraftSchema.safeParse({
        templateId: 'template-1',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        revision: 3,
        name: 'Research',
        description: '',
        allowedModelIds: ['model-1'],
        defaultModelId: 'model-1',
        connectorIds: [],
        networkMode: 'NONE',
        quotas: {
          maxStorageBytes: 2,
          maxUploadBytes: 1
        },
        updatedAt: 3
      }).success
    ).toBe(false);
    expect(
      conversationTemplateSourceInspectionSchema.parse({
        valid: true,
        code: null,
        message: 'The draft source is valid.',
        checkedAt: 3
      })
    ).toMatchObject({ valid: true });
    expect(
      conversationTemplateSourceInspectionSchema.safeParse({
        valid: true,
        code: null,
        message: 'OK',
        checkedAt: 3,
        mcpServers: []
      }).success
    ).toBe(false);
    expect(
      conversationTemplateVersionSchema.parse({
        id: 'version-2',
        templateId: 'template-1',
        version: 2,
        status: 'AVAILABLE',
        contentHash: 'a'.repeat(64),
        manifestHash: 'b'.repeat(64),
        mcpConfigHash: 'c'.repeat(64),
        fileCount: 12,
        totalBytes: 4096,
        hostPolicyVersion: 1,
        publishedByUserId: 1,
        publishedAt: 5
      })
    ).toMatchObject({ version: 2, status: 'AVAILABLE' });
    expect(
      conversationTemplatePublishInputSchema.safeParse({
        templateId: 'template-1',
        draftRevision: 3,
        requestId: 'request-1',
        sourcePath: '/host/path'
      }).success
    ).toBe(false);
    expect(
      conversationTemplatePublishJobSchema.parse({
        id: 'job-1',
        templateId: 'template-1',
        draftRevision: 3,
        stage: 'REGISTERED',
        status: 'SUCCEEDED',
        versionId: 'version-2',
        errorCode: null,
        createdAt: 4,
        updatedAt: 5
      })
    ).toMatchObject({ status: 'SUCCEEDED' });
    expect(
      conversationTemplatePublishJobSchema.safeParse({
        id: 'job-1',
        templateId: 'template-1',
        draftRevision: 3,
        stage: 'SEALED',
        status: 'SUCCEEDED',
        versionId: 'version-2',
        errorCode: null,
        createdAt: 4,
        updatedAt: 5
      }).success
    ).toBe(false);
    expect(
      conversationTemplatePublishJobSchema.safeParse({
        id: 'job-1',
        templateId: 'template-1',
        draftRevision: 3,
        stage: 'VALIDATING',
        status: 'RUNNING',
        errorCode: 'TEMPLATE_PUBLISH_FAILED',
        createdAt: 4,
        updatedAt: 5
      }).success
    ).toBe(false);
  });

  it('keeps template grants independent from Node, Workspace and model grants', () => {
    expect(
      resourceGrantSchema.parse({
        id: 'grant-template',
        resourceType: 'TEMPLATE',
        templateId: 'template-1',
        targetType: 'ORGANIZATION',
        targetOrganizationId: 2,
        grantScopeOrganizationId: 1,
        createdByUserId: 1,
        createdAt: 2
      })
    ).toMatchObject({ resourceType: 'TEMPLATE', templateId: 'template-1' });
    expect(
      resourceGrantSchema.safeParse({
        id: 'grant-template-invalid',
        resourceType: 'TEMPLATE',
        templateId: 'template-1',
        nodeId: 'node-1',
        targetType: 'ORGANIZATION',
        targetOrganizationId: 2,
        grantScopeOrganizationId: 1,
        createdByUserId: 1,
        createdAt: 2
      }).success
    ).toBe(false);
  });

  it.each([
    { name: 'pendingVersionId', changes: { pendingVersionId: null } },
    { name: 'recoverableUntil', changes: { recoverableUntil: null } },
    { name: 'UPGRADE_PENDING', changes: { status: 'UPGRADE_PENDING' } },
    { name: 'UPGRADE_FAILED', changes: { status: 'UPGRADE_FAILED' } },
    { name: 'RECOVERABLE_DELETED', changes: { status: 'RECOVERABLE_DELETED' } },
    { name: 'DELETING', changes: { status: 'DELETING' } },
    { name: 'directory pin', changes: { pinnedAt: 5 } },
    { name: 'directory title', changes: { title: 'Private title' } }
  ])('rejects manifest $name independently of other invalid fields', ({ changes }) => {
    const manifest = {
      ...runtimeSummary,
      userStorageKey: 'user_XY12abc',
      conversationStorageKey: 'conversation_ZZ34def',
      templateDeleted: false,
      quota: { usedBytes: 1024, maxBytes: 100_000_000 }
    };
    expect(conversationManifestSchema.safeParse(manifest).success).toBe(true);
    expect(conversationManifestSchema.safeParse({ ...manifest, ...changes }).success).toBe(false);
  });

  it('models hosted manifests and related files without physical paths', () => {
    expect(conversationTemplateSummarySchema.parse(templateSummary)).toMatchObject({
      currentVersionId: 'version-2'
    });
    expect(
      conversationTemplateSummarySchema.safeParse({
        ...templateSummary,
        status: 'ARCHIVED'
      }).success
    ).toBe(false);
    expect(
      conversationTemplateSummarySchema.safeParse({
        ...templateSummary,
        currentVersionId: null
      }).success
    ).toBe(false);
    expect(conversationSummarySchema.parse(conversationSummary)).toMatchObject({
      sessionId: 'session-1'
    });
    expect(
      conversationSummarySchema.safeParse({
        ...conversationSummary,
        pendingVersionId: null
      }).success
    ).toBe(false);
    for (const status of ['UPGRADE_PENDING', 'UPGRADE_FAILED', 'RECOVERABLE_DELETED', 'DELETING'])
      expect(
        conversationSummarySchema.safeParse({
          ...conversationSummary,
          status
        }).success
      ).toBe(false);
    expect(
      conversationManifestSchema.parse({
        ...runtimeSummary,
        userStorageKey: 'user_XY12abc',
        conversationStorageKey: 'conversation_ZZ34def',
        templateDeleted: false,
        quota: {
          usedBytes: 1024,
          maxBytes: 100_000_000
        }
      })
    ).toMatchObject({ userStorageKey: 'user_XY12abc' });
    expect(
      conversationSummarySchema.parse({
        ...conversationSummary,
        titleSource: 'DEFAULT'
      })
    ).toMatchObject({ title: conversationSummary.title, titleSource: 'DEFAULT' });
    const projection = conversationFileProjectionSchema.parse({
      deleteRevision: 'rev-1',
      futureField: true,
      id: 'file-1',
      conversationId: 'conversation-1',
      category: 'OUTPUT',
      relativePath: 'reports/final.pdf',
      displayName: 'final.pdf',
      mimeType: 'application/pdf',
      size: 2048,
      source: 'AGENT',
      turnId: 'turn-1',
      itemId: 'item-1',
      createdAt: 2,
      updatedAt: 3
    });
    expect(projection).toMatchObject({
      relativePath: 'reports/final.pdf',
      deleteRevision: 'rev-1'
    });
    const link = {
      ...projection,
      category: 'FILE',
      logicalPath: '/tmp/ report.pdf',
      relativePath: ' report.pdf',
      displayName: ' report.pdf',
      deleteRevision: undefined
    };
    expect(conversationFileProjectionSchema.parse(link)).toMatchObject(link);
    for (const invalid of [
      { ...link, deleteRevision: 'rev-1' },
      { ...projection, sitePath: 'file' }
    ])
      expect(conversationFileProjectionSchema.safeParse(invalid).success).toBe(false);
    expect(projection).not.toHaveProperty('futureField');
    expect(
      conversationFileProjectionSchema.safeParse({ ...projection, deleteRevision: '' }).success
    ).toBe(false);
    expect(
      conversationFileProjectionSchema.safeParse({
        id: 'file-1',
        conversationId: 'conversation-1',
        category: 'OUTPUT',
        relativePath: '/srv/private/final.pdf',
        displayName: 'final.pdf',
        mimeType: 'application/pdf',
        size: 2048,
        source: 'AGENT',
        createdAt: 2,
        updatedAt: 3
      }).success
    ).toBe(false);
    expect(
      conversationFileProjectionSchema.safeParse({
        id: 'file-2',
        conversationId: 'conversation-1',
        category: 'WORK',
        relativePath: 'scratch.txt',
        displayName: 'scratch.txt',
        mimeType: 'text/plain',
        size: 1,
        source: 'AGENT',
        createdAt: 2,
        updatedAt: 3
      }).success
    ).toBe(false);
    expect(
      conversationSnapshotSchema.parse({
        nodeAppVersion: '0.9.55',
        conversation: conversationSummary,
        template: templateSummary,
        run: null,
        turns: [],
        historyNextCursor: null,
        files: [],
        models: [model],
        error: null,
        pruned: true,
        historyVersion: 'owner-epoch:1',
        snapshotSequence: 3
      })
    ).toMatchObject({
      nodeAppVersion: '0.9.55',
      pruned: true,
      historyVersion: 'owner-epoch:1',
      snapshotSequence: 3
    });
    expect(
      conversationSnapshotSchema.safeParse({
        conversation: conversationSummary,
        template: templateSummary,
        run: null,
        turns: [],
        historyNextCursor: null,
        files: [],
        models: [model, model],
        error: null,
        snapshotSequence: 3
      }).success
    ).toBe(false);
  });

  it('accepts only fixed hosted inputs, operations and the shared Session Watch slot', () => {
    const createInput = {
      templateId: 'template-1',
      clientRequestId: 'client-request-1'
    };
    expect(conversationCreateInputSchema.parse(createInput)).toEqual(createInput);
    const fork = { conversationId: 'source', turnId: 'turn-1', itemId: 'item-1' };
    expect(conversationCreateInputSchema.parse({ ...createInput, fork }).fork).toEqual(fork);
    expect(
      conversationCreateInputSchema.safeParse({
        ...createInput,
        fork: { ...fork, homeDirectory: '/private' }
      }).success
    ).toBe(false);
    expect(conversationCreateInputSchema.parse({ ...createInput, modelId: 'model-1' })).toEqual({
      ...createInput,
      modelId: 'model-1'
    });
    expect(
      conversationHistoryInputSchema.parse({
        conversationId: 'conversation-1',
        cursor: 'opaque-history-cursor'
      })
    ).toEqual({
      conversationId: 'conversation-1',
      limit: 10,
      cursor: 'opaque-history-cursor'
    });
    expect(
      conversationHistoryPageSchema.parse({
        turns: [],
        nextCursor: null
      })
    ).toEqual({ turns: [], nextCursor: null });
    expect(
      conversationHistoryPageSchema.parse({ turns: [], nextCursor: null, pruned: true })
    ).toEqual({ turns: [], nextCursor: null, pruned: true });
    expect(
      conversationHistoryPageSchema.safeParse({ turns: [], nextCursor: null, pruned: false })
        .success
    ).toBe(false);
    expect(
      sessionHistoryPruneResultSchema.parse({
        pruned: true,
        previousBytes: 1200,
        retainedBytes: 500,
        removedResourceCount: 2
      })
    ).toMatchObject({ pruned: true, previousBytes: 1200, retainedBytes: 500 });
    expect(
      sessionHistoryPruneResultSchema.safeParse({
        pruned: false,
        previousBytes: -1,
        retainedBytes: 0,
        removedResourceCount: 0
      }).success
    ).toBe(false);
    expect(
      conversationMessageInputSchema.parse({
        conversationId: 'conversation-1',
        clientMessageId: 'replacement-message-1',
        prompt: 'Replace the active Run.',
        attachmentIds: [],
        deliveryIntent: 'REPLACE_CURRENT'
      })
    ).toMatchObject({ deliveryIntent: 'REPLACE_CURRENT' });
    expect(
      conversationMessageInputSchema.safeParse({
        conversationId: 'conversation-1',
        clientMessageId: 'queued-message-1',
        prompt: 'Queue this message.',
        attachmentIds: [],
        deliveryIntent: 'QUEUE'
      }).success
    ).toBe(false);
    expect(
      conversationCreateInputSchema.safeParse({
        ...createInput,
        title: 'New conversation'
      }).success
    ).toBe(false);
    expect(
      conversationMessageInputSchema.safeParse({
        conversationId: 'conversation-1',
        clientMessageId: 'message-1',
        prompt: 'Create the report.',
        attachmentIds: ['attachment-1'],
        modelId: 'model-1',
        reasoningEffort: 'high',
        runner: 'codex',
        access: 'on-request',
        skillFilePath: '/tmp/skill.md'
      }).success
    ).toBe(false);
    expect(
      conversationConfigUpdateInputSchema.parse({
        conversationId: 'conversation-1',
        modelId: 'model-1'
      })
    ).toMatchObject({ modelId: 'model-1' });
    expect(
      conversationConfigUpdateInputSchema.safeParse({
        conversationId: 'conversation-1',
        reasoningEffort: 'low'
      }).success
    ).toBe(false);
    expect(
      conversationRollbackInputSchema.parse({
        conversationId: 'conversation-1',
        turnId: 'turn-2',
        boundary: 'turn-1'
      })
    ).toEqual({
      conversationId: 'conversation-1',
      turnId: 'turn-2',
      boundary: 'turn-1'
    });
    expect(
      conversationRollbackInputSchema.safeParse({
        conversationId: 'conversation-1',
        turnId: 'turn-2',
        boundary: 'turn-1',
        sessionId: 'session-1'
      }).success
    ).toBe(false);
    for (const agentCollaboration of [true, false]) {
      const input = { conversationId: 'conversation-1', agentCollaboration };
      expect(conversationMetadataUpdateInputSchema.parse(input)).toEqual(input);
    }
    expect(
      conversationMetadataUpdateInputSchema.safeParse({
        conversationId: 'conversation-1',
        agentCollaboration: 'true'
      }).success
    ).toBe(false);
    expect(
      conversationMetadataUpdateInputSchema.parse({
        conversationId: 'conversation-1',
        title: '  Renamed conversation  ',
        pinned: true
      })
    ).toEqual({
      conversationId: 'conversation-1',
      title: 'Renamed conversation',
      pinned: true
    });
    expect(
      conversationMetadataUpdateInputSchema.safeParse({
        conversationId: 'conversation-1'
      }).success
    ).toBe(false);
    expect(
      conversationMetadataUpdateInputSchema.safeParse({
        conversationId: 'conversation-1',
        title: '   '
      }).success
    ).toBe(false);
    expect(
      conversationWatchInputSchema.parse({
        conversationId: 'conversation-1',
        mode: 'initial',
        workbenchConnectionId: 'connection-1',
        watchId: 'watch-id-1'
      })
    ).toMatchObject({ mode: 'initial' });
    expect(workbenchNodeOperationSchema.parse('conversation.runtime.create')).toBe(
      'conversation.runtime.create'
    );
    expect(workbenchNodeOperationSchema.parse('conversation.runtime.model-options')).toBe(
      'conversation.runtime.model-options'
    );
    expect(workbenchNodeOperationSchema.parse('conversation.runtime.history')).toBe(
      'conversation.runtime.history'
    );
    for (const retired of ['conversation.runtime.metadata.update', 'conversation.runtime.list'])
      expect(workbenchNodeOperationSchema.safeParse(retired).success).toBe(false);
    expect(workbenchNodeOperationSchema.parse('conversation.runtime.rollback')).toBe(
      'conversation.runtime.rollback'
    );
    expect(workbenchNodeOperationSchema.parse('conversation.runtime.file.delete')).toBe(
      'conversation.runtime.file.delete'
    );
    expect(workbenchNodeOperationSchema.safeParse('conversation.runtime.restore').success).toBe(
      false
    );
    expect(
      conversationDeleteResultSchema.parse({
        deletedConversationId: 'conversation-1'
      })
    ).toEqual({ deletedConversationId: 'conversation-1' });
    expect(
      conversationDeleteResultSchema.safeParse({
        deletedConversationId: 'conversation-1',
        recoverableUntil: 30
      }).success
    ).toBe(false);
    expect(workbenchNodeOperationSchema.parse('conversation.template.publish')).toBe(
      'conversation.template.publish'
    );
    expect(
      watchEventSchema.safeParse({
        type: 'watch.conversation.snapshot',
        workbenchConnectionId: 'connection-1',
        watchId: 'watch-id-1',
        nodeGeneration: 'generation-1',
        nodeId: 'node-1',
        templateId: 'template-1',
        conversationId: 'conversation-1',
        revision: 1,
        snapshotSequence: 3,
        expiresAt: 10,
        payload: {}
      }).success
    ).toBe(true);
    expect(
      watchEventSchema.safeParse({
        type: 'watch.conversation.event',
        workbenchConnectionId: 'connection-1',
        watchId: 'watch-id-1',
        nodeGeneration: 'generation-1',
        nodeId: 'node-1',
        templateId: 'template-1',
        conversationId: 'conversation-1',
        expiresAt: 10,
        event: {
          sequence: 1,
          category: 'conversation',
          payload: { conversationId: 'conversation-1', kind: 'run' }
        }
      }).success
    ).toBe(true);
    expect(
      watchEventSchema.safeParse({
        type: 'watch.conversation.snapshot',
        workbenchConnectionId: 'connection-1',
        watchId: 'watch-id-1',
        nodeGeneration: 'generation-1',
        nodeId: 'node-1',
        conversationId: 'conversation-1',
        revision: 1,
        snapshotSequence: 3,
        expiresAt: 10,
        payload: {}
      }).success
    ).toBe(false);
    expect(
      watchEventSchema.safeParse({
        type: 'watch.failed',
        workbenchConnectionId: 'connection-1',
        watchId: 'watch-id-1',
        nodeGeneration: 'generation-1',
        nodeId: 'node-1',
        templateId: 'template-1',
        conversationId: 'conversation-1',
        watchType: 'conversation',
        code: 'SANDBOX_UNAVAILABLE',
        message: 'Sandbox is unavailable.'
      }).success
    ).toBe(true);
    expect(
      watchEventSchema.safeParse({
        type: 'watch.failed',
        workbenchConnectionId: 'connection-1',
        watchId: 'watch-id-1',
        nodeGeneration: 'generation-1',
        nodeId: 'node-1',
        templateId: 'template-1',
        workspaceId: 'workspace-1',
        conversationId: 'conversation-1',
        watchType: 'conversation',
        code: 'SANDBOX_UNAVAILABLE',
        message: 'Sandbox is unavailable.'
      }).success
    ).toBe(false);
  });

  it('defines closed list, file and chunked upload contracts without physical paths', () => {
    expect(conversationListInputSchema.parse({ limit: 20, cursor: 'opaque_cursor' })).toEqual({
      limit: 20,
      cursor: 'opaque_cursor'
    });
    expect(conversationListInputSchema.safeParse({ limit: 20, userId: 7 }).success).toBe(false);
    expect(conversationIdInputSchema.parse({ conversationId: 'conversation-1' })).toEqual({
      conversationId: 'conversation-1'
    });
    expect(
      conversationUnwatchInputSchema.parse({
        conversationId: 'conversation-1',
        workbenchConnectionId: 'connection_1234',
        watchId: 'watch_1234'
      })
    ).toMatchObject({ conversationId: 'conversation-1' });
    const linked = { conversationId: 'conversation-1', path: '/tmp/chart.svg' };
    expect(conversationFileReadInputSchema.parse(linked)).toEqual(linked);
    for (const path of ['/', '/tmp/../a', '//tmp/a', '/tmp/./a', '/tmp/a\\b', 'C:/a', 'a\0b'])
      expect(conversationFileReadInputSchema.safeParse({ ...linked, path }).success).toBe(false);
    expect(
      conversationFileReadInputSchema.safeParse({ ...linked, fileId: 'also-id' }).success
    ).toBe(false);
    expect(
      conversationFileReadInputSchema.safeParse({
        conversationId: 'conversation-1',
        fileId: 'file-1',
        path: '/host/output.txt'
      }).success
    ).toBe(false);
    expect(
      conversationFileDeleteInputSchema.parse({
        conversationId: 'conversation-1',
        expectedRevision: 'rev-1',
        fileId: 'file-1'
      })
    ).toEqual({
      conversationId: 'conversation-1',
      expectedRevision: 'rev-1',
      fileId: 'file-1'
    });
    expect(
      conversationFileDeleteInputSchema.safeParse({
        conversationId: 'conversation-1',
        expectedRevision: 'rev-1',
        fileId: 'file-1',
        relativePath: 'output.txt'
      }).success
    ).toBe(false);
    expect(
      conversationFileDeleteInputSchema.safeParse({
        conversationId: 'conversation-1',
        fileId: 'file-1'
      }).success
    ).toBe(false);
    const uploadInput = {
      conversationId: 'conversation-1',
      clientRequestId: 'upload-request-1',
      name: 'data.csv',
      size: 8,
      mimeType: 'text/csv'
    };
    for (const purpose of ['MESSAGE_ATTACHMENT', 'CONVERSATION_FILE'])
      expect(conversationUploadCreateInputSchema.parse({ ...uploadInput, purpose }).purpose).toBe(
        purpose
      );
    expect(
      conversationUploadCreateInputSchema.safeParse({ ...uploadInput, purpose: '../outside' })
        .success
    ).toBe(false);
    expect(
      conversationUploadPreflightInputSchema.parse({
        conversationId: 'conversation-1',
        files: [
          { name: 'input.csv', size: 1024, mimeType: 'text/csv' },
          { name: 'input.csv', size: 1024, mimeType: 'text/csv' }
        ]
      })
    ).toMatchObject({
      files: [{ name: 'input.csv' }, { name: 'input.csv' }]
    });
    expect(
      conversationUploadCreateInputSchema.safeParse({
        conversationId: 'conversation-1',
        clientRequestId: 'upload-request-1',
        name: 'input.csv',
        size: 1024,
        mimeType: 'text/csv',
        directory: '../outside'
      }).success
    ).toBe(false);
    expect(
      conversationUploadControlInputSchema.parse({
        conversationId: 'conversation-1',
        uploadId: 'upload-1'
      })
    ).toMatchObject({ uploadId: 'upload-1' });

    const { id, nodeId, templateId, templateName, createdAt, updatedAt, lastActivityAt } =
      runtimeSummary;
    const item = {
      id,
      nodeId,
      templateId,
      templateName,
      createdAt,
      updatedAt,
      lastActivityAt,
      title,
      titleSource,
      pinnedAt,
      projectId: null,
      directoryVersion: 1
    };
    expect(conversationRuntimeSummarySchema.safeParse(conversationSummary).success).toBe(false);
    expect(conversationSchema.safeParse({ ...item, sessionId: 'private' }).success).toBe(false);
    expect(
      conversationDirectoryPageSchema.parse({ items: [item], nextCursor: null }).items[0]
    ).toMatchObject(item);
    expect(
      conversationDirectoryPageSchema.safeParse({ items: Array(101).fill(item), nextCursor: null })
        .success
    ).toBe(false);
    const change = {
      kind: 'title',
      userId: 1,
      conversationId: id,
      templateId,
      version: 2,
      title,
      final: true
    };
    const created = {
      kind: 'created',
      userId: 1,
      conversationId: id,
      templateId,
      version: 1,
      clientRequestId: 'branch',
      createdAt: 1,
      templateName: 'Research',
      forkSourceId: 'source'
    };
    expect(conversationDirectoryChangeSchema.parse({ ...created, extra: true })).toEqual(created);
    expect(
      conversationDirectoryChangeSchema.safeParse({ ...created, forkSourceId: '' }).success
    ).toBe(false);
    expect(conversationDirectoryChangeSchema.parse({ ...change, extra: true })).toEqual(change);
    expect(conversationDirectoryChangeSchema.safeParse({ ...change, version: -1 }).success).toBe(
      false
    );
    expect(conversationDirectoryChangeSchema.safeParse({ ...change, title: '' }).success).toBe(
      false
    );
    expect(
      conversationDirectoryPageSchema.safeParse({
        items: [],
        nextCursor: null,
        failedNodeIds: ['node-1']
      }).success
    ).toBe(false);
    const file = {
      id: 'file-1',
      conversationId: 'conversation-1',
      category: 'UPLOAD',
      relativePath: 'input.csv',
      displayName: 'input.csv',
      mimeType: 'text/csv',
      size: 1024,
      source: 'USER',
      createdAt: 2,
      updatedAt: 2
    } as const;
    const query = { conversationId: file.conversationId, path: 'reports' };
    expect(conversationFilesInputSchema.parse({ ...query, extra: 1 })).toEqual(query);
    const search = { conversationId: file.conversationId, view: 'search', query: 'notes' };
    expect(conversationFilesInputSchema.parse({ ...search, extra: true })).toEqual(search);
    for (const invalid of [
      { query: '' },
      { query: 'x'.repeat(257) },
      { path: 'sub' },
      { cursor: 'x' },
      { refresh: true },
      { view: 'directory' }
    ])
      expect(conversationFilesInputSchema.safeParse({ ...search, ...invalid }).success).toBe(false);
    const matches = {
      entries: [{ path: 'notes', name: 'notes', kind: 'DIRECTORY' }],
      truncated: false
    };
    expect(
      conversationFilesSchema.parse({ files: [], matches: { ...matches, extra: true } })
    ).toEqual({ files: [], matches });
    expect(
      conversationFilesSchema.safeParse({
        files: [],
        matches: { ...matches, entries: Array(11).fill(matches.entries[0]) }
      }).success
    ).toBe(false);
    // Whitespace can distinguish siblings on disk, including in delete previews.
    const deletion = { ...query, expectedRevision: 'rev' };
    expect(conversationDirectoryDeleteInputSchema.parse({ ...deletion, extra: 1 })).toEqual(
      deletion
    );
    for (const path of [
      '',
      '.',
      '..',
      'a/../b',
      '/root',
      'AGENTS.md',
      'AGENTS.md/x',
      'a\\b',
      'a\0b'
    ])
      expect(conversationDirectoryDeleteInputSchema.safeParse({ ...deletion, path }).success).toBe(
        false
      );
    expect(
      conversationDirectoryDeleteResultSchema.parse({ deletedPath: 'reports', extra: 1 })
    ).toEqual({ deletedPath: 'reports' });
    expect(conversationDirectoryDeleteResultSchema.safeParse({ deletedPath: '' }).success).toBe(
      false
    );
    const siblings = ['reports', 'reports '];
    expect(conversationFilesSchema.parse({ files: [], directories: siblings }).directories).toEqual(
      siblings
    );
    expect(
      conversationFilesInputSchema.parse({ ...query, path: 'reports ', view: 'branch' }).path
    ).toBe('reports ');
    for (const path of ['../x', '/root', 'docs//photo'])
      expect(conversationFilesInputSchema.safeParse({ ...query, path }).success).toBe(false);
    expect(
      conversationFilesInputSchema.safeParse({ ...query, cursor: 'x', refresh: true }).success
    ).toBe(false);
    expect(conversationFilesSchema.parse({ files: [], directories: ['a'], extra: 1 })).toEqual({
      files: [],
      directories: ['a']
    });
    expect(
      conversationFilesSchema.safeParse({ files: Array(100).fill(file), directories: ['a'] })
        .success
    ).toBe(false);
    expect(conversationFilesSchema.parse({ files: [file] })).toEqual({ files: [file] });
    expect(
      conversationFileDeleteResultSchema.parse({
        deletedFileId: 'file-1',
        files: []
      })
    ).toEqual({
      deletedFileId: 'file-1',
      files: []
    });
    expect(
      conversationFileReadResultSchema.parse({
        file,
        bytes: new TextEncoder().encode('part'),
        offset: 0,
        nextOffset: 4,
        eof: false
      })
    ).toMatchObject({ file: { id: 'file-1' }, eof: false });
    expect(
      conversationUploadPreflightResultSchema.parse({
        files: [{ name: 'input.csv', status: 'READY' }]
      })
    ).toEqual({ files: [{ name: 'input.csv', status: 'READY' }] });
    expect(
      conversationUploadSchema.parse({
        uploadId: 'upload-1',
        conversationId: 'conversation-1',
        name: 'input.csv',
        mimeType: 'text/csv',
        receivedBytes: 512,
        size: 1024,
        status: 'UPLOADING'
      })
    ).toMatchObject({ status: 'UPLOADING' });
    expect(nodeErrorSchema.parse({ code: 'FILE_IS_DIRECTORY', extra: true })).toEqual({
      code: 'FILE_IS_DIRECTORY'
    });
    expect(nodeErrorSchema.parse({ code: 'CONVERSATION_FILE_NOT_FOUND' })).toEqual({
      code: 'CONVERSATION_FILE_NOT_FOUND'
    });
    expect(nodeErrorSchema.parse({ code: 'CONVERSATION_FILE_CONFLICT' })).toEqual({
      code: 'CONVERSATION_FILE_CONFLICT'
    });
  });

  it('validates hosted file bytes in browser runtimes without Node Buffer', () => {
    const file = {
      id: 'file-1',
      conversationId: 'conversation-1',
      category: 'OUTPUT',
      relativePath: 'result.txt',
      displayName: 'result.txt',
      mimeType: 'text/plain',
      size: 6,
      source: 'AGENT',
      createdAt: 2,
      updatedAt: 2
    } as const;
    const bufferDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'Buffer');
    let fileReadAccepted = false;
    let emptyFileReadAccepted = false;
    try {
      Object.defineProperty(globalThis, 'Buffer', {
        configurable: true,
        writable: true,
        value: undefined
      });
      fileReadAccepted = conversationFileReadResultSchema.safeParse({
        file,
        bytes: new TextEncoder().encode('result'),
        offset: 0,
        nextOffset: null,
        eof: true
      }).success;
      emptyFileReadAccepted = conversationFileReadResultSchema.safeParse({
        file: { ...file, size: 0 },
        bytes: new Uint8Array(0),
        offset: 0,
        nextOffset: null,
        eof: true
      }).success;
    } finally {
      if (bufferDescriptor === undefined) delete (globalThis as { Buffer?: unknown }).Buffer;
      else Object.defineProperty(globalThis, 'Buffer', bufferDescriptor);
    }

    expect(fileReadAccepted).toBe(true);
    expect(emptyFileReadAccepted).toBe(true);
    expect(
      conversationFileReadResultSchema.safeParse({
        file: { ...file, size: 512 * 1024 + 1 },
        bytes: new Uint8Array(512 * 1024 + 1),
        offset: 0,
        nextOffset: null,
        eof: true
      }).success
    ).toBe(false);
  });
});

it('keeps legacy Work snapshots and hosted targets distinct and strips unknown fields', () => {
  const common = {
    runId: 'r',
    nodeId: 'n',
    runner: 'mar-agent',
    status: 'RUNNING',
    createdAt: 1,
    startedAt: 1,
    updatedAt: 1,
    completedAt: null,
    sortAt: 1,
    version: 1,
    userId: 1
  };
  const work = { ...common, workspaceId: 'w', sessionId: 's', sessionTitle: 'Work' };
  const hosted = { ...common, targetType: 'CONVERSATION', conversationId: 'c' };
  expect(
    recentRunProjectionMessageSchema.parse({
      kind: 'SNAPSHOT',
      runs: [work, { ...hosted, extra: true }]
    })
  ).toEqual({ kind: 'SNAPSHOT', runs: [work, hosted] });
  expect(recentRunSchema.safeParse(hosted).success).toBe(false);
  expect(recentRunSchema.parse({ ...hosted, sessionTitle: 'Chat' })).not.toHaveProperty('userId');
  for (const run of [
    { ...hosted, conversationId: '' },
    { ...hosted, workspaceId: 'w' },
    { ...work, targetType: 'OTHER' },
    { ...hosted, status: 'FAILED', pendingAttention: 'BOTH' }
  ])
    expect(recentRunProjectionMessageSchema.safeParse({ kind: 'UPDATE', run }).success).toBe(false);
});

it('keeps colon-bearing admission and evidence IDs distinct in memory continuations', () => {
  expect(parseMemoryPart(memoryPartPosition(24000, 'rec:2', 'client:1'))).toEqual({
    offset: 24000,
    recordId: 'rec:2',
    clientId: 'client:1'
  });
  expect(parseMemoryPart('#part:24000:rec:2')).toEqual({
    offset: 24000,
    recordId: 'rec:2',
    clientId: undefined
  });
  expect(parseMemoryPart('#start:client:1')).toBeUndefined();
});

it('strips future project context fields and validates known fields', () => {
  const projectContext = { name: 'Example', summary: 'Facts' };
  expect(
    preparedExecutionSchema.parse({ projectContext: { ...projectContext, future: true } })
  ).toEqual({ projectContext });
  expect(preparedExecutionSchema.safeParse({ projectContext: { name: 123 } }).success).toBe(false);
});

it('bounds the hosted Web context and discards future hints', () => {
  for (const locale of ['zh-CN', 'en-US']) {
    const conversationWeb = { locale, origin: 'https://mar.example:8443' };
    expect(
      preparedExecutionSchema.parse({
        dispatchHints: { conversationWeb: { ...conversationWeb, extra: true }, future: true }
      })
    ).toEqual({ dispatchHints: { conversationWeb } });
  }
  for (const conversationWeb of [
    { locale: '../en-US' },
    ...[
      'file:///tmp',
      'https://example.org/path',
      'https://user@example.org',
      'https://example.org?query',
      'null'
    ].map((origin) => ({ locale: 'en-US', origin }))
  ])
    expect(preparedExecutionSchema.safeParse({ dispatchHints: { conversationWeb } }).success).toBe(
      false
    );
});

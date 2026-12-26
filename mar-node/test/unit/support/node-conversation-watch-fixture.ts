import { runtimeModelDefaults } from './runtime-model-defaults.js';
import { WorkbenchOperatorControl } from '../../../src/service/workbench-operator.js';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, vi } from 'vitest';
import type {
  ConversationTemplateDraft,
  MarAgentRuntimeModelConfiguration,
  WorkbenchEvent
} from '../../../../packages/protocol/src/index.js';
import { AutomationExecutionAdmission } from '../../../src/application/automation-execution-admission.js';
import { NodeDatabase } from '../../../src/database.js';
import { SessionWatchSlotCoordinator } from '../../../src/service/session-watch-slot-coordinator.js';
import {
  ConversationNodeService,
  type ConversationRuntime
} from '../../../src/hosting/conversation-node-service.js';
import { ConversationStore } from '../../../src/hosting/conversation-store.js';
import { WorkbenchEventService } from '../../../src/service/workbench-event-service.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map(async (path) => {
      await makeWritable(path).catch(() => undefined);
      await rm(path, { recursive: true, force: true });
    })
  );
});

export const model: MarAgentRuntimeModelConfiguration = {
  ...runtimeModelDefaults,
  id: 'model-1',
  name: 'Model One',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://models.example.test/v1',
  credential: { type: 'INLINE_API_KEY', value: 'secret' },
  modelId: 'model-one',
  contextWindowTokens: 100_000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['high'],
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true
};
const draft: ConversationTemplateDraft = {
  templateId: 'template-1',
  nodeId: 'node-1',
  workspaceId: 'workspace-1',
  revision: 1,
  name: 'Research',
  description: 'Research template',
  allowedModels: [{ modelId: 'model-1', name: 'Model One' }],
  defaultModelId: 'model-1',
  connectorIds: [],
  networkMode: 'NONE',
  quotas: {
    maxStorageBytes: 1_000_000,
    maxUploadBytes: 100_000
  },
  updatedAt: 1_000
};

export async function watchFixture(
  now?: () => number,
  projectQuota?: import('../../../src/hosting/conversation-quota.js').ConversationQuota,
  temporaryEnvironment?: import('../../../src/mcp/secret-environment.js').TemporaryEnvironmentReader,
  networkMode: ConversationTemplateDraft['networkMode'] = draft.networkMode
) {
  const directory = await mkdtemp(join(tmpdir(), 'mar-node-hosted-watch-'));
  directories.push(directory);
  const dataDirectory = join(directory, 'data');
  const database = new NodeDatabase(join(directory, 'node.sqlite'), 'node-1');
  const store = new ConversationStore({
    ...(projectQuota ? { projectQuota } : {}),
    dataDirectory,
    rootDirectory: join(dataDirectory, 'hosted'),
    nodeId: 'node-1',
    database
  });
  await store.initialize();
  await seedVersion(database, store, networkMode);
  let completeRun!: (completion: {
    status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
    completedAt: number;
  }) => void;
  const completion = new Promise<{
    status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
    completedAt: number;
  }>((resolve) => {
    completeRun = resolve;
  });
  const runtime = {
    createSession: vi.fn<ConversationRuntime['createSession']>(async () => ({
      sessionId: 'session-hosted-1'
    })),
    history: vi.fn<ConversationRuntime['history']>(async () => ({
      turns: [],
      nextCursor: null
    })),
    pruneSessionHistory: vi.fn<ConversationRuntime['pruneSessionHistory']>(async () => ({
      pruned: false,
      previousBytes: 0,
      retainedBytes: 0,
      removedResourceCount: 0,
      reason: 'below_threshold'
    })),
    rollback: vi.fn<ConversationRuntime['rollback']>(async () => ({
      lastActivityAt: 2_000
    })),
    startRun: vi.fn<ConversationRuntime['startRun']>(async (input) => {
      if (input.goal) input.reserveExecution?.();
      return {
        run: { id: 'run-1', status: 'RUNNING', startedAt: 2_000, completedAt: null },
        completion,
        cancel: vi.fn(() => true)
      };
    }),
    releaseSession: vi.fn<ConversationRuntime['releaseSession']>(async () => undefined)
  } satisfies ConversationRuntime;
  const frames: Array<Record<string, unknown>> = [];
  const events: WorkbenchEvent[] = [];
  const slots = new SessionWatchSlotCoordinator();
  const ordinaryDelivery = vi.fn(() => true);
  const workbench = new WorkbenchEventService({
    send: (envelope) => events.push(envelope.payload as WorkbenchEvent),
    accepts: () => true,
    projection: {
      getRun: () => undefined,
      conversationTurnForRun: () => undefined,
      progress: () => {
        throw new Error('unexpected ordinary progress query');
      }
    },
    emitRealtime: ordinaryDelivery
  });
  let id = 0;
  const recentRuns = { projectConversation: vi.fn(), forgetConversation: vi.fn() };
  const publishFact = vi.fn();
  const admission = new AutomationExecutionAdmission({
    database: () => database.raw,
    execution: { prepare: vi.fn(), submit: vi.fn() },
    prepare: vi.fn(),
    permit: vi.fn(),
    checkAvailability: vi.fn(),
    publishFact
  });
  const scheduling = {
    publishFact,
    supportsAutomation: () => true,
    supportsNotification: () => true,
    beginConversation: vi.fn(async () => vi.fn()),
    removeConversationQueueItem: vi.fn(admission.removeConversationQueueItem.bind(admission)),
    observeConversation: vi.fn(admission.observeConversation.bind(admission)),
    wake: vi.fn()
  };
  const processExecutorFactory = vi.fn(
    (
      _input: import('../../../src/hosting/conversation-templates.js').ConversationProcessExecutorInput
    ) => ({ spawn: vi.fn() }) as never
  );
  const automationTool = vi.fn();
  const browserClose = vi.fn(async (_id?: string): Promise<void> => {});
  const operator = new WorkbenchOperatorControl(vi.fn());
  const hosted = vi.spyOn(operator, 'hosted');
  const service = new ConversationNodeService({
    operator,
    browser: {
      capability: () => ({ apiVersion: 1, nodeGeneration: 'generation-hosted', ice: false }),
      close: browserClose,
      allowed: async () => false,
      execute: vi.fn()
    },
    ...(temporaryEnvironment ? { temporaryEnvironment } : {}),
    scheduling,
    personalAgentTool: async (request) => request,
    automationTool,
    recentRuns,
    database,
    store,
    runtime,
    nodeId: () => 'node-1',
    nodeGeneration: () => 'generation-hosted',
    sessionWatchSlots: slots,
    emitWatchEvent: (frame) => frames.push(frame as Record<string, unknown>),
    nextWorkbenchEvent: (payload) => workbench.next('conversation', payload),
    emitWorkbenchEvent: (event) => workbench.publish(event),
    processExecutorFactory,
    id: () => `conversation-${++id}`,
    ...(now === undefined ? {} : { now }),
    readImage: vi.fn(async () => undefined)
  });
  return {
    hosted,
    browserClose,
    automationTool,
    processExecutorFactory,
    database,
    store,
    runtime,
    frames,
    events,
    slots,
    recentRuns,
    service,
    scheduling,
    completeRun,
    workbench,
    ordinaryDelivery
  };
}

export async function createConversation(fixture: Awaited<ReturnType<typeof watchFixture>>) {
  const result = (await fixture.service.operations()['conversation.runtime.create']!({
    templateId: 'template-1',
    clientRequestId: 'create-watch-1',
    __requestUserId: 7,
    __template: {
      id: 'template-1',
      nodeId: 'node-1',
      name: 'Research',
      description: 'Research template',
      status: 'ACTIVE',
      currentVersionId: 'version-1',
      available: true,
      createdAt: 1_000,
      updatedAt: 1_000
    },
    __marAgentModels: [model]
  })) as { conversation: { id: string } };
  return result.conversation.id;
}

export async function seedUpgradeVersion(
  database: NodeDatabase,
  store: ConversationStore,
  draftOverride: Partial<ConversationTemplateDraft> = {}
) {
  const storageKey = 'template_version_2';
  const directory = store.templateVersionDirectory(storageKey);
  await Promise.all(
    ['content', 'content/files', 'content/scratch'].map((relativePath) =>
      mkdir(join(directory, relativePath), { recursive: true })
    )
  );
  const upgradedDraft = {
    ...draft,
    revision: 2,
    updatedAt: 1_500,
    ...draftOverride
  };
  const directories: string[] = [];
  const entries: Record<string, unknown>[] = [];
  const contentHash = createHash('sha256').update('').digest('hex');
  const manifest = {
    schemaVersion: 3,
    sourceWorkspacePath: '/projects/watch-template',
    templateId: 'template-1',
    versionId: 'version-2',
    versionNumber: 2,
    draftRevision: 2,
    hostPolicyVersion: 1,
    publishedByUserId: 1,
    publishedAt: 1_500,
    draft: upgradedDraft,
    directories,
    entries,
    contentHash
  };
  const manifestJson = JSON.stringify(manifest);
  const manifestHash = createHash('sha256').update(manifestJson).digest('hex');
  await writeFile(join(directory, 'manifest.json'), manifestJson);
  await sealTemplateFixture(directory);
  database.raw
    .prepare(
      `INSERT INTO conversation_template_versions
       (id,template_id,version_number,draft_revision,status,storage_key,manifest,content_hash,
        mcp_config_hash,manifest_hash,file_count,total_bytes,host_policy_version,published_by_user_id,
        published_at,reference_count)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`
    )
    .run(
      'version-2',
      'template-1',
      2,
      2,
      'AVAILABLE',
      storageKey,
      manifestJson,
      contentHash,
      EMPTY_MCP_CONFIG_HASH,
      manifestHash,
      0,
      0,
      1,
      1,
      1_500
    );
}
async function seedVersion(
  database: NodeDatabase,
  store: ConversationStore,
  networkMode: ConversationTemplateDraft['networkMode']
) {
  const storageKey = 'template_version_1';
  const directory = store.templateVersionDirectory(storageKey);
  await Promise.all(
    ['content', 'content/files', 'content/scratch'].map((relativePath) =>
      mkdir(join(directory, relativePath), { recursive: true })
    )
  );
  const content = Buffer.from('hosted');
  const sha256 = createHash('sha256').update(content).digest('hex');
  await writeFile(join(directory, 'content', 'instructions.md'), content);
  const files = [
    {
      relativePath: 'instructions.md',
      size: content.byteLength,
      executable: false,
      sha256
    }
  ];
  const directories: string[] = [];
  const entries = files.map((file) => ({ kind: 'FILE' as const, ...file }));
  const contentHash = createHash('sha256')
    .update(
      entries
        .map(
          (entry) =>
            `FILE\0${entry.relativePath}\0${entry.size}\0${entry.executable ? 1 : 0}\0${entry.sha256}`
        )
        .join('\n')
    )
    .digest('hex');
  const manifest = {
    schemaVersion: 3,
    sourceWorkspacePath: '/projects/watch-template',
    templateId: 'template-1',
    versionId: 'version-1',
    versionNumber: 1,
    draftRevision: 1,
    hostPolicyVersion: 1,
    publishedByUserId: 1,
    publishedAt: 1_001,
    draft: { ...draft, networkMode },
    directories,
    entries,
    contentHash
  };
  const manifestJson = JSON.stringify(manifest);
  const manifestHash = createHash('sha256').update(manifestJson).digest('hex');
  await writeFile(join(directory, 'manifest.json'), manifestJson);
  await sealTemplateFixture(directory);
  database.raw
    .prepare(
      `INSERT INTO conversation_template_versions
       (id,template_id,version_number,draft_revision,status,storage_key,manifest,content_hash,
        mcp_config_hash,manifest_hash,file_count,total_bytes,host_policy_version,published_by_user_id,
        published_at,reference_count)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`
    )
    .run(
      'version-1',
      'template-1',
      1,
      1,
      'AVAILABLE',
      storageKey,
      manifestJson,
      contentHash,
      EMPTY_MCP_CONFIG_HASH,
      manifestHash,
      files.length,
      content.byteLength,
      1,
      1,
      1_001
    );
}
const EMPTY_MCP_CONFIG_HASH = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
async function sealTemplateFixture(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (metadata.isDirectory()) {
    for (const entry of await readdir(path)) await sealTemplateFixture(join(path, entry));
    await chmod(path, 0o555);
    return;
  }
  await chmod(path, 0o444);
}
async function makeWritable(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink()) return;
  if (metadata.isDirectory()) {
    await chmod(path, 0o700);
    for (const entry of await readdir(path)) await makeWritable(join(path, entry));
    return;
  }
  await chmod(path, 0o600);
}

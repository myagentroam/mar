import { runtimeModelDefaults } from './runtime-model-defaults.js';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, vi } from 'vitest';
import type { ConversationRuntime } from '../../../src/hosting/conversation-node-service.js';
import { ConversationNodeService } from '../../../src/hosting/conversation-node-service.js';
import { ConversationStore } from '../../../src/hosting/conversation-store.js';
import { NodeDatabase } from '../../../src/database.js';
import type {
  ConversationTemplateDraft,
  MarAgentRuntimeModelConfiguration
} from '../../../../packages/protocol/src/index.js';

export const directories: string[] = [];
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
  name: 'Model',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://models.example.test/v1',
  credential: { type: 'INLINE_API_KEY', value: 'secret' },
  modelId: 'model',
  contextWindowTokens: 100_000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['high'],
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true
};

export async function fileFixture(
  quota: { maxStorageBytes: number; maxUploadBytes: number } = {
    maxStorageBytes: 1_000_000,
    maxUploadBytes: 100_000
  }
) {
  const directory = await temporaryDirectory();
  const dataDirectory = join(directory, 'data');
  const temporaryRootDirectory = join(directory, 'host-tmp');
  const database = new NodeDatabase(join(directory, 'node-runtime.sqlite'), 'node-1');
  const store = new ConversationStore({
    dataDirectory,
    rootDirectory: join(dataDirectory, 'hosted'),
    temporaryRootDirectory,
    nodeId: 'node-1',
    database
  });
  await store.initialize();
  const pending = deferredRun();
  const runtime = {
    createSession: vi.fn<ConversationRuntime['createSession']>(async () => ({
      sessionId: 'session-1'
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
    startRun: vi.fn<ConversationRuntime['startRun']>(async () => pending.handle),
    releaseSession: vi.fn<ConversationRuntime['releaseSession']>(async () => {
      await pending.handle.completion;
    })
  } satisfies ConversationRuntime;
  let id = 0;
  let currentNow: number | undefined;
  const readImage = vi.fn(async (): Promise<unknown | undefined> => undefined);
  const events: unknown[] = [];
  const service = new ConversationNodeService({
    database,
    store,
    runtime,
    emitWatchEvent: (event) => events.push(event),
    nodeId: () => 'node-1',
    now: () => currentNow ?? 2_000 + id,
    id: () => `id-${++id}`,
    processExecutorFactory: vi.fn(() => ({ spawn: vi.fn() }) as never),
    readImage
  });
  const templateDraft: ConversationTemplateDraft = {
    templateId: 'template-1',
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    revision: 1,
    name: 'Files',
    description: 'Files template',
    allowedModels: [{ modelId: model.id, name: model.name }],
    defaultModelId: model.id,
    connectorIds: [],
    networkMode: 'NONE',
    quotas: {
      maxStorageBytes: quota.maxStorageBytes,
      maxUploadBytes: quota.maxUploadBytes
    },
    updatedAt: 1_000
  };
  const storageKey = 'template_version_files';
  const templateDirectory = store.templateVersionDirectory(storageKey);
  await import('node:fs/promises').then(({ mkdir }) =>
    Promise.all(
      ['content', 'content/files', 'content/scratch'].map((relativePath) =>
        mkdir(join(templateDirectory, relativePath), { recursive: true })
      )
    )
  );
  const directories: string[] = [];
  const entries: Record<string, unknown>[] = [];
  const contentHash = createHash('sha256').update('').digest('hex');
  const manifest = {
    schemaVersion: 3,
    sourceWorkspacePath: '/projects/files-template',
    templateId: 'template-1',
    versionId: 'version-1',
    versionNumber: 1,
    draftRevision: 1,
    hostPolicyVersion: 1,
    publishedByUserId: 1,
    publishedAt: 1_000,
    draft: templateDraft,
    directories,
    entries,
    contentHash
  };
  const manifestJson = JSON.stringify(manifest);
  const manifestHash = createHash('sha256').update(manifestJson).digest('hex');
  await writeFile(join(templateDirectory, 'manifest.json'), manifestJson);
  await sealTemplateFixture(templateDirectory);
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
      0,
      0,
      1,
      1,
      1_000
    );
  return {
    directory,
    database,
    store,
    runtime,
    pending,
    service,
    events,
    readImage,
    setNow(value: number) {
      currentNow = value;
    }
  };
}
const EMPTY_MCP_CONFIG_HASH = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';

export async function createConversation(
  fixture: Awaited<ReturnType<typeof fileFixture>>,
  clientRequestId = 'create-files'
): Promise<string> {
  const result = (await fixture.service.operations()['conversation.runtime.create']!({
    templateId: 'template-1',
    clientRequestId,
    __requestUserId: 7,
    __template: {
      id: 'template-1',
      nodeId: 'node-1',
      name: 'Files',
      description: 'Files template',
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
function deferredRun() {
  let complete!: (value: {
    status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
    completedAt: number;
  }) => void;
  const completion = new Promise<{
    status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
    completedAt: number;
  }>((resolve) => (complete = resolve));
  return {
    complete,
    handle: {
      run: { id: 'run-1', status: 'RUNNING' as const, startedAt: 2_000, completedAt: null },
      completion,
      cancel: vi.fn(() => true)
    }
  };
}

export async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'mar-node-hosted-files-'));
  directories.push(path);
  return path;
}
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

export async function rootFiles(store: ConversationStore, conversationId: string, refresh = false) {
  return (await store.filePage(7, { conversationId, path: '', refresh })).files;
}

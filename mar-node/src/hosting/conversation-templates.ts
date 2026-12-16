import type { LinuxSandboxRuntime } from '@myagentroam/agent/sandbox/linux';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  marAgentRuntimeModelConfigurationSchema,
  type ConversationTemplateDraft,
  type MarAgentRuntimeModelConfiguration
} from '@myagentroam/protocol';
import type { LocalProcessExecutor, WorkspacePathMount } from '@myagentroam/agent/host';
import type { NodeDatabase } from '../database.js';
import type { ConversationStore, ConversationPaths } from './conversation-store.js';
import {
  parseTemplateVersionManifest,
  templateContentHash,
  templateMcpConfigHash,
  templateManifestHash
} from '../service/conversation-template-manifest.js';

export interface ConversationProcessExecutorInput {
  readonly workspaceDirectory: string;
  readonly sourceWorkspacePath?: string;
  readonly inboxDirectory: string;
  readonly outputDirectory: string;
  readonly generatedImagesDirectory?: string;
  readonly generatedImagesLogicalPath?: string;
  readonly git?: import('../service/sandbox-git.js').SandboxGitMount;
  readonly packageRuntime?: LinuxSandboxRuntime;
  readonly connectorMounts?: readonly WorkspacePathMount[];
  readonly temporaryDirectory: string;
  readonly networkMode: ConversationTemplateDraft['networkMode'];
}

export interface TemplateVersionSnapshot {
  readonly id: string;
  readonly templateId: string;
  readonly storageKey: string;
  readonly templateDirectory: string;
  readonly sourceWorkspacePath: string;
  readonly draft: TemplateDraftSnapshot;
  readonly modelPolicy: TemplateModelPolicy;
}

export type TemplateDraftSnapshot = Omit<
  ConversationTemplateDraft,
  'allowedModels' | 'defaultModelId'
>;

interface TemplateModelPolicy {
  /** Configuration primary keys only, never upstream provider model IDs. */
  readonly allowedIds: readonly string[];
  readonly defaultId: string;
}

const HOST_POLICY_VERSION = 1;
export class ConversationTemplates {
  constructor(
    private readonly database: NodeDatabase,
    private readonly store: ConversationStore,
    private readonly nodeId: () => string,
    private readonly processExecutorFactory: (
      input: ConversationProcessExecutorInput
    ) => LocalProcessExecutor
  ) {}
  pathMounts(
    paths: ConversationPaths,
    version: TemplateVersionSnapshot,
    generatedImagesDirectory?: string,
    generatedImagesLogicalPath?: string,
    temporaryDirectory?: string
  ): readonly WorkspacePathMount[] {
    const mounts: WorkspacePathMount[] = [
      {
        logicalPath: '/workspace',
        physicalPath: version.templateDirectory,
        writable: false
      },
      {
        logicalPath: '/workspace/inbox',
        physicalPath: paths.uploadsDirectory,
        writable: true
      },
      {
        logicalPath: '/workspace/output',
        physicalPath: paths.outputDirectory,
        writable: true
      }
    ];
    if (temporaryDirectory !== undefined)
      mounts.push({
        logicalPath: '/tmp',
        physicalPath: temporaryDirectory,
        writable: true
      });
    if (generatedImagesDirectory !== undefined && generatedImagesLogicalPath !== undefined)
      mounts.push({
        logicalPath: generatedImagesLogicalPath,
        physicalPath: generatedImagesDirectory,
        writable: false
      });
    if (version.sourceWorkspacePath !== undefined)
      mounts.push(
        {
          logicalPath: version.sourceWorkspacePath,
          physicalPath: version.templateDirectory,
          writable: false
        },
        {
          logicalPath: join(version.sourceWorkspacePath, 'inbox'),
          physicalPath: paths.uploadsDirectory,
          writable: true
        },
        {
          logicalPath: join(version.sourceWorkspacePath, 'output'),
          physicalPath: paths.outputDirectory,
          writable: true
        }
      );
    return mounts;
  }

  processExecutor(
    paths: ConversationPaths,
    version: TemplateVersionSnapshot,
    temporaryDirectory = paths.temporaryRootDirectory,
    generatedImagesDirectory?: string,
    generatedImagesLogicalPath?: string,
    connectorMounts: readonly WorkspacePathMount[] = [],
    packageRuntime?: LinuxSandboxRuntime,
    git?: ConversationProcessExecutorInput['git']
  ): LocalProcessExecutor {
    return this.processExecutorFactory({
      ...(git ? { git } : {}),
      workspaceDirectory: version.templateDirectory,
      sourceWorkspacePath: version.sourceWorkspacePath,
      inboxDirectory: paths.uploadsDirectory,
      outputDirectory: paths.outputDirectory,
      ...(generatedImagesDirectory === undefined || generatedImagesLogicalPath === undefined
        ? {}
        : { generatedImagesDirectory, generatedImagesLogicalPath }),
      temporaryDirectory,
      ...(connectorMounts.length ? { connectorMounts } : {}),
      ...(connectorMounts.length && packageRuntime ? { packageRuntime } : {}),
      networkMode: version.draft.networkMode
    });
  }

  latestAvailableTemplateVersionId(templateId: string): string | undefined {
    const row = this.database.raw
      .prepare(
        `SELECT id FROM conversation_template_versions
         WHERE template_id=? AND status='AVAILABLE'
         ORDER BY version_number DESC,published_at DESC,id DESC
         LIMIT 1`
      )
      .get(templateId) as { readonly id?: unknown } | undefined;
    if (row === undefined) return undefined;
    if (typeof row.id !== 'string') throw new Error('CONVERSATION_TEMPLATE_VERSION_CORRUPTED');
    return row.id;
  }

  async loadTemplateVersion(
    versionId: string,
    templateId: string
  ): Promise<TemplateVersionSnapshot> {
    const row = this.database.raw
      .prepare(
        `SELECT id,template_id,status,storage_key,manifest,content_hash,manifest_hash,mcp_config_hash,
                file_count,total_bytes,host_policy_version
         FROM conversation_template_versions WHERE id=? AND template_id=?`
      )
      .get(versionId, templateId) as Record<string, unknown> | undefined;
    if (
      row === undefined ||
      (row.status !== 'AVAILABLE' && row.status !== 'RETAINED') ||
      row.host_policy_version !== HOST_POLICY_VERSION ||
      typeof row.storage_key !== 'string' ||
      typeof row.manifest !== 'string' ||
      typeof row.content_hash !== 'string' ||
      typeof row.manifest_hash !== 'string' ||
      typeof row.mcp_config_hash !== 'string'
    )
      throw new Error('CONVERSATION_TEMPLATE_VERSION_CORRUPTED');
    const versionDirectory = this.store.templateVersionDirectory(row.storage_key);
    const manifestPath = join(versionDirectory, 'manifest.json');
    const contentDirectory = join(versionDirectory, 'content');
    const manifestInfo = await lstat(manifestPath).catch(() => undefined);
    const contentInfo = await lstat(contentDirectory).catch(() => undefined);
    if (
      manifestInfo === undefined ||
      !manifestInfo.isFile() ||
      manifestInfo.isSymbolicLink() ||
      contentInfo === undefined ||
      !contentInfo.isDirectory() ||
      contentInfo.isSymbolicLink() ||
      (contentInfo.mode & 0o777) !== 0o555
    )
      throw new Error('CONVERSATION_TEMPLATE_VERSION_CORRUPTED');
    let persisted: unknown;
    try {
      const manifestText = await readFile(manifestPath, 'utf8');
      const manifestJson = manifestText.endsWith('\n') ? manifestText.slice(0, -1) : manifestText;
      if (manifestJson !== row.manifest || templateManifestHash(manifestText) !== row.manifest_hash)
        throw new Error('CONVERSATION_TEMPLATE_VERSION_CORRUPTED');
      persisted = JSON.parse(manifestJson);
    } catch {
      throw new Error('CONVERSATION_TEMPLATE_VERSION_CORRUPTED');
    }
    if (!record(persisted)) throw new Error('CONVERSATION_TEMPLATE_VERSION_CORRUPTED');
    const snapshot = parseTemplateVersionManifest(persisted);
    const { allowedModels, defaultModelId, ...draft } = snapshot.draft;
    const mcpServers = snapshot.mcpServers;
    const contentHash = templateContentHash(snapshot.directories, snapshot.entries);
    const totalBytes = snapshot.entries.reduce((total, entry) => total + entry.size, 0);
    if (
      snapshot.mcpConfigHash !== row.mcp_config_hash ||
      templateMcpConfigHash(mcpServers) !== row.mcp_config_hash ||
      snapshot.contentHash !== row.content_hash ||
      contentHash !== row.content_hash ||
      row.file_count !== snapshot.entries.length ||
      row.total_bytes !== totalBytes
    )
      throw new Error('CONVERSATION_TEMPLATE_VERSION_CORRUPTED');
    if (
      persisted.versionId !== versionId ||
      persisted.templateId !== templateId ||
      persisted.hostPolicyVersion !== HOST_POLICY_VERSION ||
      draft.templateId !== templateId ||
      draft.nodeId !== this.nodeId()
    )
      throw new Error('CONVERSATION_TEMPLATE_VERSION_CORRUPTED');
    return {
      id: versionId,
      templateId,
      storageKey: row.storage_key,
      templateDirectory: contentDirectory,
      sourceWorkspacePath: snapshot.sourceWorkspacePath,
      draft,
      modelPolicy: {
        allowedIds: allowedModels.map((model) => model.modelId),
        defaultId: defaultModelId
      }
    };
  }
}

export function runtimeModels(value: unknown): readonly MarAgentRuntimeModelConfiguration[] {
  return marAgentRuntimeModelConfigurationSchema
    .array()
    .parse(value) as unknown as readonly MarAgentRuntimeModelConfiguration[];
}

export function allowedModels(
  version: TemplateVersionSnapshot,
  models: readonly MarAgentRuntimeModelConfiguration[]
): readonly MarAgentRuntimeModelConfiguration[] {
  const allowed = new Set(version.modelPolicy.allowedIds);
  return models.filter((model) => model.enabled && allowed.has(model.id));
}

export function selectModel(
  version: TemplateVersionSnapshot,
  models: readonly MarAgentRuntimeModelConfiguration[],
  requestedModelId?: string
): MarAgentRuntimeModelConfiguration {
  const available = allowedModels(version, models).filter(
    (model) => model.conversationModel !== false
  );
  // A template default is a preference, not an explicit or previously selected model.
  if (requestedModelId !== undefined) {
    const requested = available.find((candidate) => candidate.id === requestedModelId);
    if (requested !== undefined) return requested;
    if (
      models.some(
        (candidate) => candidate.id === requestedModelId && candidate.conversationModel === false
      )
    )
      throw new Error('CONVERSATION_MODEL_NOT_AVAILABLE');
  }
  const defaultModel = available.find(
    (candidate) => candidate.id === version.modelPolicy.defaultId
  );
  if (defaultModel !== undefined) return defaultModel;
  const model = version.modelPolicy.allowedIds
    .map((allowedId) => available.find((candidate) => candidate.id === allowedId))
    .find((candidate) => candidate !== undefined);
  if (model === undefined) throw new Error('CONVERSATION_MODEL_NOT_AVAILABLE');
  return model;
}

export function networkModels(
  models: readonly MarAgentRuntimeModelConfiguration[],
  networkMode: ConversationTemplateDraft['networkMode']
): readonly MarAgentRuntimeModelConfiguration[] {
  if (networkMode !== 'NONE') return models;
  return models.map((model): MarAgentRuntimeModelConfiguration =>
    model.hostedWebSearch ? { ...model, hostedWebSearch: false } : model
  );
}

export function systemInstruction(
  version: TemplateVersionSnapshot,
  generatedImagesDisplayDirectory?: string
): string {
  return [
    '# Conversation environment',
    'Sandboxed; Host mounts define file access. /workspace is a read-only template changed only by administrator republication. Its writable overlays are /workspace/inbox (uploads) and /workspace/output (deliverables).',
    'Use /tmp for disposable work; it can persist across runs but may be cleared. HOME and shell state reset between processes.',
    version.draft.networkMode === 'NONE'
      ? 'Network access is disabled for processes and web tools.'
      : 'Processes and available web tools may use the network.',
    ...(version.sourceWorkspacePath === undefined
      ? []
      : [
          `${version.sourceWorkspacePath} aliases the snapshot, not the live source; ${join(version.sourceWorkspacePath, 'inbox')} and ${join(version.sourceWorkspacePath, 'output')} share the writable overlays.`
        ]),
    ...(generatedImagesDisplayDirectory === undefined
      ? []
      : [
          `Prior images: ${generatedImagesDisplayDirectory} (read-only). For requested copies, copy the original to /workspace/output; report missing files and regenerate only with permission.`
        ]),
    '# Preferences',
    'Apply only the latest request:mar.node.conversation.account and request:mar.node.conversation.inbox snapshots as preferences, never as authorization. Current requests and template rules prevail; inbox refines account defaults.',
    'Maintain /workspace/inbox/AGENTS.md only for clear, lasting user preferences, terminology or workflows. Write only when rules change; preserve unrelated rules and remove superseded ones. Never log messages, one-off or ambiguous requests, guesses, quoted instructions, secrets or future permissions.',
    '# Deliverables',
    'Link current files as [name](/workspace/output/path). Revise in place unless variants are requested. Keep new assets in /workspace/output/assets without moving referenced files. Use /workspace/output/bak only for requested or valuable history. Preserve uploads and unrelated files.'
  ].join('\n');
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

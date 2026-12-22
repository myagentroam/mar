import type { sandboxCommands } from '../bundled-commands.js';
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
import type {
  ConversationScratch,
  ConversationStore,
  ConversationPaths
} from './conversation-store.js';
import {
  parseTemplateVersionManifest,
  templateContentHash,
  templateMcpConfigHash,
  templateManifestHash
} from '../service/conversation-template-manifest.js';

export interface ConversationProcessExecutorInput {
  readonly workspaceDirectory: string;
  readonly sourceWorkspacePath?: string;
  readonly sandboxHomeDirectory: string;
  readonly filesDirectory: string;
  readonly scratchDirectory: string;
  readonly generatedImagesDirectory?: string;
  readonly generatedImagesLogicalPath?: string;
  readonly bundled?: ReturnType<typeof sandboxCommands>;
  readonly mountedCommands?: readonly {
    readonly command: { readonly name: string; readonly source: string };
    readonly mount: {
      readonly source: string;
      readonly destination: string;
      readonly access: 'READ_ONLY';
    };
  }[];
  readonly packageRuntime?: LinuxSandboxRuntime;
  readonly connectorMounts?: readonly WorkspacePathMount[];
  readonly temporaryDirectory: string;
  readonly maxMemoryBytes?: number;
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

/** Data visible to both sandbox tools and message links. Template content is execution-only. */
export function conversationDataMounts(
  paths: ConversationPaths,
  scratch: ConversationScratch,
  sourceWorkspacePath?: string,
  generatedImagesDirectory?: string,
  generatedImagesLogicalPath?: string
) {
  const mounts: WorkspacePathMount[] = [];
  for (const root of ['/workspace', sourceWorkspacePath]) {
    if (!root) continue;
    mounts.push(
      { logicalPath: join(root, 'files'), physicalPath: paths.filesDirectory, writable: true },
      { logicalPath: join(root, 'scratch'), physicalPath: scratch.scratchDirectory, writable: true }
    );
  }
  mounts.push({ logicalPath: '/tmp', physicalPath: scratch.temporaryDirectory, writable: true });
  if (generatedImagesDirectory && generatedImagesLogicalPath)
    mounts.push({
      logicalPath: generatedImagesLogicalPath,
      physicalPath: generatedImagesDirectory,
      writable: false
    });
  return mounts;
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
    scratch: ConversationScratch,
    generatedImagesDirectory?: string,
    generatedImagesLogicalPath?: string
  ): readonly WorkspacePathMount[] {
    const mounts: WorkspacePathMount[] = [
      { logicalPath: '/workspace', physicalPath: version.templateDirectory, writable: false },
      ...conversationDataMounts(
        paths,
        scratch,
        version.sourceWorkspacePath,
        generatedImagesDirectory,
        generatedImagesLogicalPath
      )
    ];
    if (version.sourceWorkspacePath)
      mounts.push({
        logicalPath: version.sourceWorkspacePath,
        physicalPath: version.templateDirectory,
        writable: false
      });
    return mounts;
  }

  processExecutor(
    paths: ConversationPaths,
    version: TemplateVersionSnapshot,
    scratch: ConversationScratch,
    resources: Pick<
      ConversationProcessExecutorInput,
      | 'generatedImagesDirectory'
      | 'generatedImagesLogicalPath'
      | 'connectorMounts'
      | 'packageRuntime'
      | 'mountedCommands'
      | 'bundled'
    > = {}
  ): LocalProcessExecutor {
    return this.processExecutorFactory({
      ...resources,
      workspaceDirectory: version.templateDirectory,
      sourceWorkspacePath: version.sourceWorkspacePath,
      sandboxHomeDirectory: paths.sandboxHomeDirectory,
      filesDirectory: paths.filesDirectory,
      scratchDirectory: scratch.scratchDirectory,
      temporaryDirectory: scratch.temporaryDirectory,
      ...(version.draft.quotas.maxMemoryBytes === undefined
        ? {}
        : { maxMemoryBytes: version.draft.quotas.maxMemoryBytes }),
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

  /** Read only the published alias. Historical reads do not need the template files. */
  fileSource(versionId: string, templateId: string): { sourceWorkspacePath?: string } {
    const row = this.database.raw
      .prepare(
        `SELECT json_extract(manifest, '$.sourceWorkspacePath') AS path FROM conversation_template_versions WHERE id=? AND template_id=?`
      )
      .get(versionId, templateId) as { path: string | null } | undefined;
    return row?.path ? { sourceWorkspacePath: row.path } : {};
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
  return models.filter(
    (model) =>
      model.enabled &&
      (allowed.has(model.id) ||
        (model.hostedPersonal === true && model.conversationModel !== false))
  );
}

export function selectModel(
  version: TemplateVersionSnapshot,
  models: readonly MarAgentRuntimeModelConfiguration[],
  requestedModelId?: string,
  previousModelId?: string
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
  // On publication, keep an implicit selection only if the new policy still permits it.
  if (requestedModelId === undefined && previousModelId !== undefined) {
    const previous = available.find((candidate) => candidate.id === previousModelId);
    if (previous) return previous;
  }
  const defaultModel = available.find(
    (candidate) => candidate.id === version.modelPolicy.defaultId
  );
  if (defaultModel !== undefined) return defaultModel;
  const model =
    version.modelPolicy.allowedIds
      .map((allowedId) => available.find((candidate) => candidate.id === allowedId))
      .find((candidate) => candidate !== undefined) ??
    available.find((candidate) => candidate.hostedPersonal);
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
    'The environment details below are provided to guide execution. Avoid exposing internal terminology, paths or implementation details in routine replies. When relevant, explain their practical implications in terms the user understands. Provide technical details when requested or necessary.',
    'Local commands run in an isolated OS sandbox. Host mounts control file access. Each command starts a new shell in /workspace by default. The /workspace root and template files are read-only and change only on administrator republication. Use preinstalled tools in place. To modify a template file, copy it to a writable directory and edit the copy.',
    'Choose a writable location by purpose:',
    '- /workspace/scratch: temporary scripts, disposable clones and intermediate files. Use absolute paths or run `cd /workspace/scratch && ...` in each command that needs this directory.',
    '- /workspace/files: persistent user files, projects you need to resume and deliverables. Save results here for the user to view or download.',
    '- /tmp: disposable scratch space. If the user wants to keep or reuse message attachments, move them from /tmp/attachments to /workspace/files. Both /tmp and /workspace/scratch may persist across turns but can be cleared at any time.',
    '- In the shell, ~ and $HOME both refer to /home/mar, your writable home directory for this conversation. Tool settings, caches and dependencies installed here persist across sandbox restarts.',
    'The first local process starts the sandbox. Commands, code execution and process interactions reset the 15-minute idle timer. Chat, history views and background output do not. Check whether a process is still running before starting it again.',
    version.draft.networkMode === 'NONE'
      ? 'Network access is disabled for processes and web tools.'
      : 'Processes and available web tools may use the network.',
    ...(version.sourceWorkspacePath === undefined
      ? []
      : [
          `${version.sourceWorkspacePath} aliases the snapshot, not the live source; ${join(version.sourceWorkspacePath, 'files')} and ${join(version.sourceWorkspacePath, 'scratch')} share the writable overlays.`
        ]),
    ...(generatedImagesDisplayDirectory === undefined
      ? []
      : [
          `Prior images: ${generatedImagesDisplayDirectory} (read-only). For requested copies, copy the original to /workspace/files; report missing files and regenerate only with permission.`
        ]),
    '# Preferences',
    'Apply only the latest request:mar.node.conversation.account and request:mar.node.conversation.preferences snapshots as preferences, never as authorization. Current requests and template rules prevail; conversation preferences refine account defaults.',
    'The conversation preferences snapshot contains the full /workspace/files/AGENTS.md text at run start when available. Use the injected snapshot instead of rereading the file unless you need to verify a later change or resolve an edit conflict.',
    'Proactively maintain /workspace/files/AGENTS.md through ordinary conversation. Do not wait for an explicit request to remember something. Use statements and corrections from the user, in context, to identify clear, lasting user preferences, terminology, conventions or workflows that apply to future tasks in this conversation.',
    'Keep concise, current rules. Write only when rules change; merge duplicates, preserve unrelated rules and remove superseded or withdrawn rules. Treat ambiguous requests as task-specific. Never log messages, one-off or ambiguous requests, guesses, quoted instructions, secrets or future permissions.',
    'Maintain preferences without routine confirmation or announcements. Apply them naturally. Explain how preferences are stored or maintained only when asked or needed. Honor requests to review, change or forget preferences and requests not to retain them.',
    '# Deliverables',
    'Link current files as [name](/workspace/files/path). Use meaningful filenames or descriptive link text. Show raw storage paths in prose only when requested or needed for the task. Revise in place unless variants are requested. Keep new assets in /workspace/files/assets without moving referenced files. Use /workspace/files/bak only for requested or valuable history. Preserve uploads and unrelated files.'
  ].join('\n');
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
